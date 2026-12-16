/**
 * Which tables a backup holds and which a restore puts back, read from the live schema so a table a later
 * migration adds is backed up and restored without touching this file.
 */

/**
 * Rows that mean nothing at another moment: sign-in sessions and links, passkey and mailbox sign-in challenges, retry
 * keys; connected mailboxes, whose sealed access stays out of backup files and which a restore never reconnects; and
 * the day's email sends, which a restore must not rewind into a fresh daily allowance.
 */
const LEFT_OUT = new Set(["sessions", "login_tokens", "webauthn_challenges", "oauth_states", "mailboxes", "idempotency_keys", "api_idempotency", "backups", "backup_restores", "restore_carry", "restore_applied", "mail_sends"]);

/**
 * In the backup, but a restore leaves them as they are now (mock backups, frame 2): people and their sign-in
 * methods, so nobody is locked out and nobody removed comes back; API keys, which act as a person; outgoing and
 * incoming webhooks, whose secrets an Admin may have changed since (a restore must never bring back an old one);
 * and the audit log, which records what happened, including the restore itself, and is never rewound. Also the
 * synced emails people took off their timelines: a restore must not let those come back.
 */
export const KEPT_AS_NOW = new Set(["users", "passkeys", "api_keys", "webhooks", "inbound_hooks", "audit_log", "synced_email_removals"]);

export const KEEP_DAYS_KEY = "backup_keep_days";

/**
 * Settings a restore never rewinds: how long backups are kept, and every rule about who may sign in and see what
 * (passkey requirements, session limits, visibility) and where intake mail is taken. Rewinding these could weaken
 * security the Admin has tightened since the backup.
 */
export const KEPT_SETTINGS = [
  KEEP_DAYS_KEY,
  "require_passkey_admins",
  "require_passkey_everyone",
  "session_idle_minutes",
  "session_max_hours",
  "own_records_only",
  "related_records_of_others",
  "email_intake",
] as const;

export interface TableShape {
  name: string;
  columns: string[];
  notNull: Set<string>;
  /** The column that says when a row was made, if any: rows made during a restore are kept through it. */
  madeAt: string | null;
  foreignKeys: { column: string; parent: string; parentColumn: string }[];
}

const MADE_AT_COLUMNS = ["created_at", "added_at", "at"];

/** SQLite's own tables, D1's and wrangler's migration bookkeeping. */
const isInternal = (name: string) => name.startsWith("sqlite_") || name.startsWith("_cf_") || name === "d1_migrations";

/** Every table a backup holds, with its columns and foreign keys, in a stable order (by name). */
export async function backedUpTables(db: D1Database): Promise<TableShape[]> {
  const names = (await db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all<{ name: string }>()).results
    .map((r) => r.name)
    .filter((name) => !isInternal(name) && !LEFT_OUT.has(name));
  // Two PRAGMA reads per table in one batch. Names come from sqlite_master, never from a request.
  const results = await db.batch(names.flatMap((name) => [db.prepare(`PRAGMA table_info("${name}")`), db.prepare(`PRAGMA foreign_key_list("${name}")`)]));
  const infos = names.map((_, i) => results[2 * i]!.results as { name: string; notnull: number; pk: number }[]);
  // A foreign key that names no column points at its parent's primary key.
  const primaryKey = new Map(names.map((name, i) => [name, infos[i]!.find((c) => c.pk === 1)?.name ?? "rowid"]));
  return names.map((name, i) => {
    const columns = infos[i]!.map((c) => c.name);
    const keys = results[2 * i + 1]!.results as { from: string; table: string; to: string | null }[];
    return {
      name,
      columns,
      notNull: new Set(infos[i]!.filter((c) => c.notnull === 1).map((c) => c.name)),
      madeAt: MADE_AT_COLUMNS.find((c) => columns.includes(c)) ?? null,
      foreignKeys: keys.map((k) => ({ column: k.from, parent: k.table, parentColumn: k.to ?? primaryKey.get(k.table) ?? "rowid" })),
    };
  });
}

/** The newest migration applied, so a restore can tell an older backup from a newer one. */
export async function databaseVersion(db: D1Database): Promise<string> {
  const row = await db.prepare("SELECT name FROM d1_migrations ORDER BY id DESC LIMIT 1").first<{ name: string }>();
  return row?.name ?? "";
}

/** Double-quotes an identifier taken from the schema. */
export const quoteName = (name: string) => `"${name.replaceAll('"', '""')}"`;
