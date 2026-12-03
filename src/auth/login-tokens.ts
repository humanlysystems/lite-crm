import { randomToken, sha256Hex } from "../lib/crypto";
import { MINUTE, addMs, iso, nowIso } from "../lib/time";

export const SIGN_IN_LINK_MINUTES = 15;
export const INVITE_LINK_MINUTES = 72 * 60;

/** Stores the hash of a new single-use token and returns the raw token for the email. */
export async function issueLoginToken(db: D1Database, userId: string, minutes: number): Promise<string> {
  const raw = randomToken(32);
  const now = new Date();
  await db
    .prepare("INSERT INTO login_tokens (token_hash, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)")
    .bind(await sha256Hex(raw), userId, iso(addMs(now, minutes * MINUTE)), iso(now))
    .run();
  return raw;
}

/**
 * Marks the token used and returns its user id, in one statement so two parallel
 * redeems cannot both succeed. Returns null for unknown, used or expired tokens.
 */
export async function redeemLoginToken(db: D1Database, raw: string): Promise<string | null> {
  const row = await db
    .prepare("UPDATE login_tokens SET used_at = ?1 WHERE token_hash = ?2 AND used_at IS NULL AND expires_at > ?1 RETURNING user_id")
    .bind(nowIso(), await sha256Hex(raw))
    .first<{ user_id: string }>();
  return row?.user_id ?? null;
}
