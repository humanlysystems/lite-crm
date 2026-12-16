import { newId } from "../lib/ids";
import { MINUTE, iso, nowIso } from "../lib/time";
import { backedUpTables, databaseVersion, quoteName } from "./tables";

export type BackupKind = "nightly" | "manual" | "before_restore";

/** A backup or restore still marked running after this long crashed; it no longer blocks the next one. */
export const STALE_AFTER_MS = 15 * MINUTE;

export const BACKUP_FORMAT = "lite-crm-backup";
export const BACKUP_FORMAT_VERSION = 1;

/** What the gzipped file holds: one section per table, rows as arrays in `columns` order. */
export interface BackupFile {
  format: typeof BACKUP_FORMAT;
  version: typeof BACKUP_FORMAT_VERSION;
  createdAt: string;
  dbVersion: string;
  tables: Record<string, { columns: string[]; rows: unknown[][] }>;
}

/** Binary values (passkey public keys) as JSON. Restore never writes those tables back; the file keeps them whole. */
type Base64Value = { $base64: string };

const staleCutoff = (now: Date) => iso(new Date(now.getTime() - STALE_AFTER_MS));

/**
 * True while a backup or restore runs: only one at a time (mock backups, frame 3). Binds the stale cutoff twice.
 * Used inside INSERT … WHERE NOT EXISTS so checking and claiming are one statement.
 */
export const BUSY_SQL = `SELECT 1 FROM backups WHERE status = 'running' AND created_at > ?
  UNION ALL SELECT 1 FROM backup_restores WHERE (status = 'running' AND started_at > ?) OR status = 'restored'`;

/**
 * Claims a new backup row, or returns null when another backup or restore is running (or, for a nightly one,
 * when tonight's already exists). The caller then writes the file with writeBackup.
 */
export async function claimBackup(db: D1Database, kind: Exclude<BackupKind, "before_restore">, actorId: string | null, localDate: string | null, now = new Date()): Promise<string | null> {
  const id = newId(now);
  const result = await db
    .prepare(
      `INSERT OR IGNORE INTO backups (id, kind, status, created_at, created_by, local_date)
       SELECT ?, ?, 'running', ?, ?, ? WHERE NOT EXISTS (${BUSY_SQL})`,
    )
    .bind(id, kind, iso(now), actorId, localDate, staleCutoff(now), staleCutoff(now))
    .run();
  return result.meta.changes === 1 ? id : null;
}

/** The copy a restore makes of the CRM just before it: no busy check, the restore itself holds the lock. */
export async function claimBeforeRestoreBackup(db: D1Database, actorId: string): Promise<string> {
  const id = newId();
  await db.prepare("INSERT INTO backups (id, kind, status, created_at, created_by) VALUES (?, 'before_restore', 'running', ?, ?)").bind(id, nowIso(), actorId).run();
  return id;
}

export const backupKey = (id: string) => `backups/${id}.json.gz`;

/**
 * Reads every backed-up table and stores it gzipped in R2, then marks the row done with its size and record count.
 * A failure marks it failed (its row says "Didn't finish") and is thrown for the caller to log.
 */
export async function writeBackup(env: Pick<Env, "DB" | "FILES">, backupId: string): Promise<void> {
  try {
    const { bytes, records, dbVersion } = await readDatabase(env.DB);
    const key = backupKey(backupId);
    await env.FILES.put(key, bytes, { httpMetadata: { contentType: "application/gzip" } });
    await env.DB.prepare("UPDATE backups SET status = 'done', finished_at = ?, r2_key = ?, size_bytes = ?, record_count = ?, db_version = ? WHERE id = ?")
      .bind(nowIso(), key, bytes.byteLength, records, dbVersion, backupId)
      .run();
  } catch (error) {
    await env.DB.prepare("UPDATE backups SET status = 'failed', finished_at = ? WHERE id = ?").bind(nowIso(), backupId).run();
    throw error;
  }
}

async function readDatabase(db: D1Database): Promise<{ bytes: ArrayBuffer; records: number; dbVersion: string }> {
  const dbVersion = await databaseVersion(db);
  const file: BackupFile = { format: BACKUP_FORMAT, version: BACKUP_FORMAT_VERSION, createdAt: nowIso(), dbVersion, tables: {} };
  let records = 0;
  const tables = await backedUpTables(db);
  // One batch is one transaction: every table is read at the same moment, so a change made meanwhile (a deal and its
  // product lines) is in the copy whole or not at all. The file is built in memory anyway, so one big answer costs
  // no more than many pages.
  const results = await db.batch<Record<string, unknown>>(tables.map((t) => db.prepare(`SELECT ${t.columns.map(quoteName).join(", ")} FROM ${quoteName(t.name)} ORDER BY rowid`)));
  tables.forEach((table, i) => {
    const rows = results[i]!.results.map((row) => table.columns.map((column) => jsonValue(row[column])));
    // Each table's row objects go once converted, so only one table is ever held twice.
    results[i]!.results = [];
    file.tables[table.name] = { columns: table.columns, rows };
    records += rows.length;
  });
  return { bytes: await gzip(JSON.stringify(file)), records, dbVersion };
}

function jsonValue(value: unknown): unknown {
  if (value instanceof ArrayBuffer) return { $base64: toBase64(new Uint8Array(value)) } satisfies Base64Value;
  if (Array.isArray(value)) return { $base64: toBase64(Uint8Array.from(value as number[])) } satisfies Base64Value;
  return value;
}

const toBase64 = (bytes: Uint8Array) => btoa(Array.from(bytes, (b) => String.fromCharCode(b)).join(""));

async function gzip(text: string): Promise<ArrayBuffer> {
  const stream = new Blob([text]).stream().pipeThrough(new CompressionStream("gzip"));
  return new Response(stream).arrayBuffer();
}

/** Reads a backup file back from R2. Null when the object is gone. */
export async function readBackupFile(files: R2Bucket, key: string): Promise<BackupFile | null> {
  const object = await files.get(key);
  if (!object) return null;
  const text = await new Response(object.body.pipeThrough(new DecompressionStream("gzip"))).text();
  return JSON.parse(text) as BackupFile;
}
