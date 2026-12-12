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
 * Issues a sign-in link token and returns the raw token for the email, or null when this person already has a live
 * sign-in link (sent less than SIGN_IN_LINK_MINUTES ago and not yet used). Then nothing is sent: the earlier link
 * still works, and asking again and again can't fill their inbox. Once that link is used or expires, a new one can
 * be issued. The check and the insert are one statement, so two requests at once can't both issue a link.
 * Invite tokens are left alone.
 */
export async function issueSignInToken(db: D1Database, userId: string): Promise<string | null> {
  const raw = randomToken(32);
  const now = new Date();
  const result = await db
    .prepare(
      `INSERT INTO login_tokens (token_hash, user_id, purpose, expires_at, created_at)
       SELECT ?1, ?2, 'sign_in', ?3, ?4
        WHERE NOT EXISTS (SELECT 1 FROM login_tokens WHERE user_id = ?2 AND purpose = 'sign_in' AND used_at IS NULL AND expires_at > ?4)`,
    )
    .bind(await sha256Hex(raw), userId, iso(addMs(now, SIGN_IN_LINK_MINUTES * MINUTE)), iso(now))
    .run();
  return result.meta.changes === 1 ? raw : null;
}

/**
 * Voids an unused sign-in token whose email could not be sent, so the next request can issue a fresh link instead
 * of being held back by one that never arrived.
 */
export async function voidUnsentSignInToken(db: D1Database, rawToken: string): Promise<void> {
  await db
    .prepare("DELETE FROM login_tokens WHERE token_hash = ? AND purpose = 'sign_in' AND used_at IS NULL")
    .bind(await sha256Hex(rawToken))
    .run();
}

/** How long after an invite goes out before Resend invite may send another (mock resend-invite). */
export const INVITE_RESEND_COOLDOWN_MINUTES = 5;

/**
 * Issues a fresh invite token for Resend invite and returns the raw token, or null when an invite went to this
 * person less than INVITE_RESEND_COOLDOWN_MINUTES ago. The check and the insert are one statement, so a double
 * click or two Admins at once send one email, and a session can't fill someone's inbox. Earlier links stay valid.
 */
export async function issueResentInviteToken(db: D1Database, userId: string): Promise<string | null> {
  const raw = randomToken(32);
  const now = new Date();
  const result = await db
    .prepare(
      `INSERT INTO login_tokens (token_hash, user_id, purpose, expires_at, created_at)
       SELECT ?1, ?2, 'invite', ?3, ?4
        WHERE NOT EXISTS (SELECT 1 FROM login_tokens WHERE user_id = ?2 AND purpose = 'invite' AND created_at > ?5)`,
    )
    .bind(await sha256Hex(raw), userId, iso(addMs(now, INVITE_LINK_MINUTES * MINUTE)), iso(now), iso(addMs(now, -INVITE_RESEND_COOLDOWN_MINUTES * MINUTE)))
    .run();
  return result.meta.changes === 1 ? raw : null;
}

/** Voids a resent invite token whose email could not be sent, so the Admin can try again without waiting out the cooldown. */
export async function voidUnsentInviteToken(db: D1Database, rawToken: string): Promise<void> {
  await db
    .prepare("DELETE FROM login_tokens WHERE token_hash = ? AND purpose = 'invite' AND used_at IS NULL")
    .bind(await sha256Hex(rawToken))
    .run();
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
/**
 * Returns the email a sign-in link belongs to, without using the link up. The landing page names the account before
 * the click, so nobody gets signed in to an account someone else sent them (login CSRF). Null for a used, expired
 * or unknown link, or a person who is no longer active.
 */
export async function loginTokenEmail(db: D1Database, raw: string): Promise<string | null> {
  const row = await db
    .prepare("SELECT u.email FROM login_tokens t JOIN users u ON u.id = t.user_id WHERE t.token_hash = ?1 AND t.used_at IS NULL AND t.expires_at > ?2 AND u.active = 1")
    .bind(await sha256Hex(raw), nowIso())
    .first<{ email: string }>();
  return row?.email ?? null;
}

export async function redeemLoginToken(db: D1Database, raw: string): Promise<string | null> {
  const row = await db
    .prepare("UPDATE login_tokens SET used_at = ?1 WHERE token_hash = ?2 AND used_at IS NULL AND expires_at > ?1 RETURNING user_id")
    .bind(nowIso(), await sha256Hex(raw))
    .first<{ user_id: string }>();
  return row?.user_id ?? null;
}
