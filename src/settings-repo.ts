import { nowIso } from "./lib/time";

/** Shown in the sidebar, email footers and legal pages. Never on the sign-in screen (design §1). */
export const COMPANY_NAME_KEY = "company_name";

export async function getSetting(db: D1Database, key: string): Promise<string | null> {
  const row = await db.prepare("SELECT value FROM settings WHERE key = ?").bind(key).first<{ value: string }>();
  return row?.value ?? null;
}

/** Upsert as a statement, so callers batch it with its audit row. */
export function putSettingStatement(db: D1Database, key: string, value: string, actorId: string): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO settings (key, value, updated_at, updated_by) VALUES (?, ?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at, updated_by = excluded.updated_by`,
    )
    .bind(key, value, nowIso(), actorId);
}
