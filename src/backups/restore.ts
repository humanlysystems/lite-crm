import { auditStatementAfterChange } from "../audit";
import { emailHash, eraseSubject } from "../privacy/subject";
import { MINUTE, iso, nowIso } from "../lib/time";
import { STALE_AFTER_MS, claimBeforeRestoreBackup, readBackupFile, writeBackup } from "./create";
import { KEPT_AS_NOW, KEPT_SETTINGS, type TableShape, backedUpTables, databaseVersion, quoteName } from "./tables";

/** A restore's result line (mock backups, frame 5), or why it didn't finish. */
export interface RestoreDetail {
  records?: number;
  unassigned?: number;
  removed?: number;
  keptLeads?: number;
  erasedAgain?: number;
  /** When the restored backup was made: erasures after it are applied again. */
  backupCreatedAt?: string;
  error?: string;
}

interface RestoreRow {
  id: string;
  backup_id: string;
  before_backup_id: string | null;
  status: "running" | "restored" | "done" | "failed";
  started_by: string;
  started_at: string;
  detail: string;
}

export const NOT_RESTORED = "The restore didn't finish. Nothing changed.";

/**
 * The batch must commit well inside the read-only window (STALE_AFTER_MS from the start): a job that only gets to
 * run later, after queue retries, gives up rather than overwrite changes made once the pause lifted.
 */
const START_DEADLINE_MS = STALE_AFTER_MS - 5 * MINUTE;

/** Below D1's 2 MB limit for one bound value, measured in bytes, with room for the longest row. */
const CHUNK_BYTES = 900_000;

/** Record lists whose owner going missing makes the record unassigned (the count on the result line). */
const OWNED_RECORDS = new Set(["leads", "contacts", "companies", "deals"]);

/** References to rows the restore removed are cleared this many times over, for chains of required links. */
const FIXUP_PASSES = 3;

const loadRestore = (db: D1Database, id: string) => db.prepare("SELECT * FROM backup_restores WHERE id = ?").bind(id).first<RestoreRow>();

/**
 * Runs one restore, as the backup.restore job. Safe to run again: the data goes back in one D1 batch, which also
 * marks the restore 'restored', so it commits whole or not at all and never twice (restore_applied).
 */
export async function runRestore(env: Pick<Env, "DB" | "FILES" | "AUTH_SECRET">, restoreId: string, now = new Date()): Promise<void> {
  let restore = await loadRestore(env.DB, restoreId);
  if (!restore || restore.status === "done" || restore.status === "failed") return;
  if (restore.status === "running") {
    if (pastDeadline(restore, now.getTime())) return finish(env.DB, restore, "failed", { error: NOT_RESTORED });
    try {
      await putBackupBack(env, restore);
    } catch (error) {
      // Only a batch that didn't commit leaves the row 'running'; then nothing changed.
      if ((await loadRestore(env.DB, restoreId))?.status === "running") await finish(env.DB, restore, "failed", { error: NOT_RESTORED });
      throw error;
    }
    restore = (await loadRestore(env.DB, restoreId))!;
  }
  // Data is back. Erasing again may throw; the job is retried from here, and the CRM stays read-only meanwhile.
  const detail = JSON.parse(restore.detail) as RestoreDetail;
  const erasedAgain = await eraseAgain(env, restore, detail.backupCreatedAt);
  await finish(env.DB, restore, "done", { ...detail, erasedAgain });
}

export async function finish(db: D1Database, restore: Pick<RestoreRow, "id" | "backup_id" | "started_by">, status: "done" | "failed", detail: RestoreDetail): Promise<void> {
  // A restore fails only while it is still running: once its batch has put the data back ('restored'), only erasing
  // again may end it, or a late failure from another run would lift the pause with erased people back in the data.
  const from = status === "failed" ? "status = 'running'" : "status IN ('running', 'restored')";
  await db.batch([
    db.prepare(`UPDATE backup_restores SET status = ?, finished_at = ?, detail = ? WHERE id = ? AND ${from}`).bind(status, nowIso(), JSON.stringify(detail), restore.id),
    auditStatementAfterChange(db, { actorId: restore.started_by, action: status === "done" ? "backup.restored" : "backup.restore_failed", objectType: "backup", objectId: restore.backup_id, detail: { ...detail } }),
  ]);
}

/** The copy that lets this restore be undone. Claimed once, even if the job is delivered twice. */
async function beforeRestoreBackup(env: Pick<Env, "DB" | "FILES">, restore: RestoreRow): Promise<void> {
  const db = env.DB;
  let beforeId = restore.before_backup_id;
  if (!beforeId) {
    const claimed = await claimBeforeRestoreBackup(db, restore.started_by);
    const set = await db.prepare("UPDATE backup_restores SET before_backup_id = ? WHERE id = ? AND before_backup_id IS NULL").bind(claimed, restore.id).run();
    if (set.meta.changes !== 1) await db.prepare("DELETE FROM backups WHERE id = ?").bind(claimed).run();
    beforeId = (await loadRestore(db, restore.id))!.before_backup_id!;
  }
  const before = await db.prepare("SELECT status FROM backups WHERE id = ?").bind(beforeId).first<{ status: string }>();
  if (before?.status !== "done") await writeBackup(env, beforeId);
}

/** The restore missed its window: the copy or the file took too long, and the pause may already have lifted. */
const pastDeadline = (restore: RestoreRow, at = Date.now()) => at - Date.parse(restore.started_at) > START_DEADLINE_MS;

async function putBackupBack(env: Pick<Env, "DB" | "FILES">, restore: RestoreRow): Promise<void> {
  const db = env.DB;
  await beforeRestoreBackup(env, restore);
  const backup = await db
    .prepare("SELECT r2_key, record_count, created_at FROM backups WHERE id = ? AND status = 'done'")
    .bind(restore.backup_id)
    .first<{ r2_key: string; record_count: number; created_at: string }>();
  const file = backup ? await readBackupFile(env.FILES, backup.r2_key) : null;
  if (!backup || !file) throw new Error("backup file missing");
  // Migration names sort by their number. A newer backup can only come from a newer version of the app.
  if (file.dbVersion > (await databaseVersion(db))) throw new Error("backup is newer than the database");

  const tables = (await backedUpTables(db)).filter((t) => !KEPT_AS_NOW.has(t.name));
  // The backup's own count, as its row in the list shows it; people and the audit log are in it but stay as now.
  const base: RestoreDetail = { records: backup.record_count, backupCreatedAt: backup.created_at };
  // Checked again after the slow part, and once more inside the batch (restoreStatements step 1).
  if (pastDeadline(restore)) throw new Error("restore window closed");
  const plan = restoreStatements(db, tables, file.tables, restore, base);
  const results = await db.batch(plan.statements);
  const changes = (indexes: number[]) => indexes.reduce((sum, i) => sum + (results[i]?.meta.changes ?? 0), 0);
  const detail: RestoreDetail = { ...base, unassigned: changes(plan.unassigns), removed: changes(plan.removals), keptLeads: changes(plan.keptLeads) };
  await db.prepare("UPDATE backup_restores SET detail = ? WHERE id = ?").bind(JSON.stringify(detail), restore.id).run();
}

interface Plan {
  statements: D1PreparedStatement[];
  /** Positions in `statements` whose changes are counted on the result line. */
  unassigns: number[];
  removals: number[];
  keptLeads: number[];
}

const placeholders = (n: number) => Array(n).fill("?").join(", ");

/**
 * The whole restore as one batch, one transaction:
 * 1. Claim the restore (restore_applied), so a second delivery of the job fails here and changes nothing. Then fail
 *    the batch unless the restore is still 'running' and inside its window: the UPDATE sets a status the CHECK
 *    constraint refuses, which rolls the whole batch back. A late commit would overwrite changes made after the
 *    pause lifted.
 * 2. Hold rows made since the restore began (leads from web forms, the API and email, with what came with them)
 *    and the settings a restore never rewinds.
 * 3. Empty every restored table, then insert the backup's rows. A table the backup doesn't have is left empty, as it
 *    was then. An older backup lacks columns added since; those take their defaults.
 * 4. Put the held rows back.
 * 5. Clear references to rows that are no longer there (a person removed since the backup, or a record a held row
 *    pointed to). A column that may be empty is emptied: an owner becomes unassigned. Otherwise the row is removed,
 *    and counted.
 * 6. Mark the restore 'restored'. Foreign keys are checked once, at the end of the batch.
 */
function restoreStatements(db: D1Database, tables: TableShape[], data: Record<string, { columns: string[]; rows: unknown[][] } | undefined>, restore: RestoreRow, base: RestoreDetail): Plan {
  const plan: Plan = { statements: [], unassigns: [], removals: [], keptLeads: [] };
  const push = (statement: D1PreparedStatement, list?: number[]) => {
    list?.push(plan.statements.length);
    plan.statements.push(statement);
  };
  push(db.prepare("PRAGMA defer_foreign_keys = on"));
  push(db.prepare("INSERT INTO restore_applied (restore_id) VALUES (?)").bind(restore.id));
  push(
    db
      // The cutoff is the database's clock when the batch runs, not when it was built: a batch sent late must
      // still find the window closed.
      .prepare("UPDATE backup_restores SET status = 'window_closed' WHERE id = ? AND NOT (status = 'running' AND started_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now', ?))")
      .bind(restore.id, `-${START_DEADLINE_MS / 1000} seconds`),
  );

  const columnList = (t: TableShape) => t.columns.map(quoteName).join(", ");
  const carried = tables.filter((t) => t.madeAt || t.name === "settings");
  for (const t of carried) {
    const where = t.name === "settings" ? `key IN (${placeholders(KEPT_SETTINGS.length)})` : `${quoteName(t.madeAt!)} >= ?`;
    const binds = t.name === "settings" ? [...KEPT_SETTINGS] : [restore.started_at];
    push(db.prepare(`INSERT INTO restore_carry (tbl, row_json) SELECT ?, json_array(${columnList(t)}) FROM ${quoteName(t.name)} WHERE ${where}`).bind(t.name, ...binds));
  }

  // Synced emails an Admin removed for everyone: their markers live in synced_emails, which the backup rewinds.
  push(db.prepare(`INSERT INTO restore_carry (tbl, row_json) SELECT '${SYNC_TOMBSTONES}', json_array(message_key, removed_at) FROM synced_emails WHERE removed_at IS NOT NULL`));

  for (const t of tables) push(db.prepare(`DELETE FROM ${quoteName(t.name)}`));
  for (const t of tables) {
    const section = data[t.name];
    if (!section) continue;
    const now = new Set(t.columns);
    const kept = section.columns.map((name, index) => ({ name, index })).filter((c) => now.has(c.name));
    const insert = `INSERT INTO ${quoteName(t.name)} (${kept.map((c) => quoteName(c.name)).join(", ")}) SELECT ${kept.map((c) => `value ->> ${c.index}`).join(", ")} FROM json_each(?)`;
    for (const chunk of chunkRows(section.rows)) push(db.prepare(insert).bind(chunk));
  }

  // A held setting replaces the backup's; one that isn't set now is unset by the restore too.
  push(db.prepare(`DELETE FROM settings WHERE key IN (${placeholders(KEPT_SETTINGS.length)})`).bind(...KEPT_SETTINGS));
  for (const t of carried) {
    const values = t.columns.map((_, i) => `row_json ->> ${i}`).join(", ");
    push(db.prepare(`INSERT OR REPLACE INTO ${quoteName(t.name)} (${columnList(t)}) SELECT ${values} FROM restore_carry WHERE tbl = ?`).bind(t.name), t.name === "leads" ? plan.keptLeads : undefined);
  }
  for (const statement of keepSyncRemovals(db)) push(statement);
  push(db.prepare("DELETE FROM restore_carry"));

  // People first (they are never restored), then links between restored rows, several times over.
  const edges = tables.flatMap((table) => table.foreignKeys.map((fk) => ({ table, ...fk })));
  const toKept = edges.filter((e) => KEPT_AS_NOW.has(e.parent));
  const toRestored = edges.filter((e) => !KEPT_AS_NOW.has(e.parent));
  for (const edge of [...toKept, ...Array.from({ length: FIXUP_PASSES }, () => toRestored).flat()]) {
    const t = quoteName(edge.table.name);
    const col = quoteName(edge.column);
    const missing = `${col} IS NOT NULL AND ${col} NOT IN (SELECT ${quoteName(edge.parentColumn)} FROM ${quoteName(edge.parent)})`;
    if (edge.table.notNull.has(edge.column)) push(db.prepare(`DELETE FROM ${t} WHERE ${missing}`), plan.removals);
    else push(db.prepare(`UPDATE ${t} SET ${col} = NULL WHERE ${missing}`), edge.column === "owner_id" && OWNED_RECORDS.has(edge.table.name) ? plan.unassigns : undefined);
  }
  push(db.prepare("UPDATE backup_restores SET status = 'restored', detail = ? WHERE id = ? AND status = 'running'").bind(JSON.stringify(base), restore.id));
  return plan;
}

const SYNC_TOMBSTONES = "sync_tombstones";

/**
 * Synced emails removed since the backup stay removed: the Admin's markers go back, and the backup's copies of
 * emails removed for everyone, or by the person whose mailbox logged them, are taken off the records again.
 */
function keepSyncRemovals(db: D1Database): D1PreparedStatement[] {
  const ofKey = (key: string) => `activities.source_ref >= 'sync:' || ${key} || ':' AND activities.source_ref < 'sync:' || ${key} || ';'`;
  return [
    db.prepare(
      `INSERT INTO synced_emails (message_key, mailbox_id, removed_at, created_at) SELECT row_json ->> 0, '', row_json ->> 1, row_json ->> 1 FROM restore_carry WHERE tbl = '${SYNC_TOMBSTONES}' ON CONFLICT (message_key) DO UPDATE SET removed_at = coalesce(synced_emails.removed_at, excluded.removed_at)`,
    ),
    db.prepare(
      `DELETE FROM activities WHERE source_ref LIKE 'sync:%' AND (EXISTS (SELECT 1 FROM synced_emails s WHERE s.removed_at IS NOT NULL AND ${ofKey("s.message_key")}) OR EXISTS (SELECT 1 FROM synced_email_removals r WHERE r.user_id = activities.created_by AND ${ofKey("r.message_key")}))`,
    ),
  ];
}

const encoder = new TextEncoder();

/** Rows as JSON arrays, cut so each piece stays under CHUNK_BYTES. */
function chunkRows(rows: unknown[][]): string[] {
  const chunks: string[] = [];
  let current: string[] = [];
  let size = 2;
  for (const row of rows) {
    const json = JSON.stringify(row);
    const bytes = encoder.encode(json).byteLength;
    if (current.length > 0 && size + bytes + 1 > CHUNK_BYTES) {
      chunks.push(`[${current.join(",")}]`);
      current = [];
      size = 2;
    }
    current.push(json);
    size += bytes + 1;
  }
  if (current.length > 0) chunks.push(`[${current.join(",")}]`);
  return chunks;
}

/**
 * Erases again anyone erased by a privacy request after the backup was made (mock backups, frame 2). The audit
 * log, never rewound, holds each erasure's keyed hash of the address; every address a privacy request matches on
 * is hashed the same way and compared: a lead's or contact's, and the address a logged email went to, which stays on
 * the email after the record's own address changed (src/privacy/subject.ts ACTIVITY_WHERE).
 */
async function eraseAgain(env: Pick<Env, "DB" | "FILES" | "AUTH_SECRET">, restore: RestoreRow, backupCreatedAt: string | undefined): Promise<number> {
  // Without the backup's time every erasure ever made would match, including people who came back since.
  if (!backupCreatedAt) throw new Error("restore has no backup time");
  const db = env.DB;
  const erased = await db
    .prepare("SELECT json_extract(detail, '$.emailHash') AS hash FROM audit_log WHERE action = 'privacy.erased' AND at > ?")
    .bind(backupCreatedAt)
    .all<{ hash: string }>();
  const hashes = new Set(erased.results.map((r) => r.hash));
  if (hashes.size === 0) return 0;
  let count = 0;
  for (const email of await candidateAddresses(db)) {
    if (!hashes.has(await emailHash(env.AUTH_SECRET, email))) continue;
    await eraseSubject(db, env.FILES, env.AUTH_SECRET, email, restore.started_by);
    count += 1;
  }
  return count;
}

/** Quoted email addresses in a JSON text (a webhook delivery's body), lowercased. */
const quotedAddresses = (json: string): string[] => [...json.matchAll(/"([^"\s@]+@[^"\s@]+)"/g)].map((m) => m[1]!.toLowerCase());

/**
 * Every address a privacy request matches on, from the restored tables: leads, contacts, the address a logged email
 * went to, an invoice's bill-to email, a document signer's, and any address a webhook delivery quotes.
 */
async function candidateAddresses(db: D1Database): Promise<Set<string>> {
  const { results } = await db
    .prepare(
      `SELECT email FROM leads WHERE email IS NOT NULL UNION SELECT email FROM contacts WHERE email IS NOT NULL
       UNION SELECT sent_to FROM activities WHERE sent_to IS NOT NULL
       UNION SELECT lower(json_extract(bill_to, '$.email')) FROM invoices WHERE json_extract(bill_to, '$.email') IS NOT NULL
       UNION SELECT lower(email) FROM route_recipients WHERE email IS NOT NULL`,
    )
    .all<{ email: string }>();
  const addresses = new Set(results.map((r) => r.email).filter(Boolean));
  const deliveries = await db.prepare("SELECT payload FROM webhook_deliveries").all<{ payload: string }>();
  for (const { payload } of deliveries.results) for (const address of quotedAddresses(payload ?? "")) addresses.add(address);
  return addresses;
}

/**
 * Marks backups and restores that crashed before their data went back as failed, so they stop holding the lock, show
 * "Didn't finish", and expire like any other. A restore whose data is back is never failed here: finishRestored
 * erases again instead, since failing it would lift the pause with erased people's records back in the tables.
 */
export async function failStaleRuns(db: D1Database, now = new Date()): Promise<void> {
  const cutoff = iso(new Date(now.getTime() - STALE_AFTER_MS));
  await db.batch([
    db.prepare("UPDATE backups SET status = 'failed', finished_at = ? WHERE status = 'running' AND created_at <= ?").bind(iso(now), cutoff),
    db
      .prepare("UPDATE backup_restores SET status = 'failed', finished_at = ?, detail = json_set(detail, '$.error', ?) WHERE status = 'running' AND started_at <= ?")
      .bind(iso(now), NOT_RESTORED, cutoff),
  ]);
}

/**
 * The cron's part for a restore whose data is back but whose job gave up or crashed before erasing again: it erases
 * again and finishes it, every 15 minutes until that works. Until then the CRM stays paused (src/backups/read-only.ts).
 */
export async function finishRestored(env: Pick<Env, "DB" | "FILES" | "AUTH_SECRET">, now = new Date()): Promise<number> {
  const cutoff = iso(new Date(now.getTime() - STALE_AFTER_MS));
  const { results } = await env.DB.prepare("SELECT id FROM backup_restores WHERE status = 'restored' AND started_at <= ?").bind(cutoff).all<{ id: string }>();
  for (const { id } of results) await runRestore(env, id, now);
  return results.length;
}
