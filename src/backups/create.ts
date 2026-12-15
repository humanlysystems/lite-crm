import { newId } from "../lib/ids";
import { MINUTE, iso, nowIso } from "../lib/time";
import { backedUpTables, databaseVersion, quoteName } from "./tables";

export type BackupKind = "nightly" | "manual" | "before_restore";

/** A backup or restore still marked running after this long crashed; it no longer blocks the next one. */
export const STALE_AFTER_MS = 15 * MINUTE;

/** Rows read per query, so one big table never makes one huge D1 response. */
const PAGE_ROWS = 2000;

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
  UNION ALL SELECT 1 FROM backup_restores WHERE status IN ('running', 'restored') AND started_at > ?`;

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
  for (const table of await backedUpTables(db)) {
    const rows = await readTable(db, table.name, table.columns);
    file.tables[table.name] = { columns: table.columns, rows };
    records += rows.length;
  }
  return { bytes: await gzip(JSON.stringify(file)), records, dbVersion };
}

/** Pages by rowid, so rows written while the backup runs never shift a page and get read twice or skipped. */
async function readTable(db: D1Database, name: string, columns: string[]): Promise<unknown[][]> {
  const select = columns.map(quoteName).join(", ");
  const rows: unknown[][] = [];
  let after = Number.MIN_SAFE_INTEGER;
  for (;;) {
    const page = await db
      .prepare(`SELECT rowid, ${select} FROM ${quoteName(name)} WHERE rowid > ? ORDER BY rowid LIMIT ${PAGE_ROWS}`)
      .bind(after)
      .raw<unknown[]>();
    for (const row of page) rows.push(row.slice(1).map(jsonValue));
    if (page.length < PAGE_ROWS) return rows;
    after = page.at(-1)![0] as number;
  }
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
