import { randomToken, sha256Hex } from "../lib/crypto";
import { MINUTE, addMs, iso, nowIso } from "../lib/time";

export const SIGN_IN_LINK_MINUTES = 15;
export const INVITE_LINK_MINUTES = 72 * 60;

/** Stored with each token (migration 0009) so a new sign-in link can void older sign-in links without touching invites. */
export type LoginTokenPurpose = "sign_in" | "invite";

const LINK_MINUTES: Record<LoginTokenPurpose, number> = { sign_in: SIGN_IN_LINK_MINUTES, invite: INVITE_LINK_MINUTES };

function insertTokenStatement(db: D1Database, tokenHash: string, userId: string, purpose: LoginTokenPurpose, now: Date): D1PreparedStatement {
  return db
    .prepare("INSERT INTO login_tokens (token_hash, user_id, purpose, expires_at, created_at) VALUES (?, ?, ?, ?, ?)")
    .bind(tokenHash, userId, purpose, iso(addMs(now, LINK_MINUTES[purpose] * MINUTE)), iso(now));
}

/**
 * Issues a sign-in link token and returns the raw token for the email. Only the newest sign-in link works:
 * earlier unused ones are marked used in the same batch, so a link left in an old email (or a mailbox someone
 * else can read) stops working once the person asks for another. Invite tokens are left alone.
 */
export async function issueSignInToken(db: D1Database, userId: string): Promise<string> {
  const raw = randomToken(32);
  const now = new Date();
  await db.batch([
    db
      .prepare("UPDATE login_tokens SET used_at = ?1 WHERE user_id = ?2 AND purpose = 'sign_in' AND used_at IS NULL AND expires_at > ?1")
      .bind(iso(now), userId),
    insertTokenStatement(db, await sha256Hex(raw), userId, "sign_in", now),
  ]);
  return raw;
}

/** Issues an invite token (3 days) and returns the raw token for the email. Earlier tokens stay valid. */
export async function issueInviteToken(db: D1Database, userId: string): Promise<string> {
  const raw = randomToken(32);
  await insertTokenStatement(db, await sha256Hex(raw), userId, "invite", new Date()).run();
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
