import type { Context } from "hono";
import { effectiveRoles } from "./roles";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { randomToken, sha256Hex } from "../lib/crypto";
import { REQUIRE_PASSKEY_ADMINS_KEY, REQUIRE_PASSKEY_EVERYONE_KEY, passkeyPolicyFrom, passkeyRequiredFor } from "./passkey-policy";
import { HOUR, addMs, iso } from "../lib/time";
import { LONGEST_MAX_HOURS, getSessionLimits, idleCutoffSql, maxCutoffSql } from "./session-limits";
import type { AppEnv, SessionUser } from "../types";

export const SESSION_COOKIE = "__Host-session";
// How long a session lasts is an Admin setting (session-limits.ts): by default 15 minutes without a request and
// 24 hours after sign-in. Every API request counts as activity (the app doesn't poll).

/** How the person proved who they are for a session. A link session is refused once a passkey is required (readSession). */
export type SignInMethod = "link" | "passkey";

/**
 * Creates a session and returns the raw cookie value, or null when a passkey sign-in lost a race with an Admin
 * reset: the session row is written only while that passkey still exists, in the same statement, so a reset that
 * lands between the signature check and this insert leaves no session behind. Only the cookie's hash is stored.
 */
export async function createSession(db: D1Database, userId: string, method: SignInMethod, passkeyId: string | null = null): Promise<string | null> {
  const raw = randomToken(32);
  const hash = await sha256Hex(raw);
  const now = new Date();
  const { maxHours } = await getSessionLimits(db);
  const [inserted] = await db.batch([
    db
      .prepare(
        `INSERT INTO sessions (id_hash, user_id, created_at, last_seen_at, expires_at, sign_in_method)
         SELECT ?1, ?2, ?3, ?3, ?4, ?5 WHERE ?6 IS NULL OR EXISTS (SELECT 1 FROM passkeys WHERE id = ?6 AND user_id = ?2)`,
      )
      .bind(hash, userId, iso(now), iso(addMs(now, maxHours * HOUR)), method, passkeyId),
    // Settings › People says "Invited, not signed in yet" until this is set; it is never cleared.
    db
      .prepare("UPDATE users SET first_signed_in_at = ?1 WHERE id = ?2 AND first_signed_in_at IS NULL AND EXISTS (SELECT 1 FROM sessions WHERE id_hash = ?3)")
      .bind(iso(now), userId, hash),
  ]);
  return inserted!.meta.changes ? raw : null;
}

export interface LiveSession {
  user: SessionUser;
  hash: string;
  /** When the person signed in to make this session. Sensitive actions require it to be recent (see recent-sign-in.ts). */
  createdAt: string;
  /** The passkey policy covers this person and they have none yet: they may only add one (passkey-policy.ts). */
  mustAddPasskey: boolean;
}

/**
 * Returns the user for a live session, or null. A session dies when revoked, idle, past its absolute limit, or
 * its user is inactive. Reading counts as use (renews the idle clock) unless touch is false: the idle-screen
 * probe must not keep a session alive, or two idle tabs would renew it for each other forever.
 */
const TOUCH_EVERY_MS = 60_000;

export async function readSession(db: D1Database, raw: string, opts: { touch?: boolean } = {}): Promise<LiveSession | null> {
  const hash = await sha256Hex(raw);
  const now = iso(new Date());
  // The limits are read from settings inside each statement (session-limits.ts): checked against today's values,
  // not only expires_at (fixed at sign-in), so a shorter limit ends existing sessions at once.
  const withinLimits = `s.last_seen_at > ${idleCutoffSql("?1")} AND s.created_at > ${maxCutoffSql("?1")}`;
  const row = await db
    .prepare(
      // The passkey policy and count ride along in the same query: every signed-in request needs them.
      `SELECT u.id, u.email, u.name, u.role, u.extra_roles, s.created_at AS session_created_at, s.last_seen_at, s.sign_in_method,
              (SELECT COUNT(*) FROM passkeys p WHERE p.user_id = u.id) AS passkey_count,
              (SELECT value FROM settings WHERE key = ?3) AS require_admins,
              (SELECT value FROM settings WHERE key = ?4) AS require_everyone
         FROM sessions s JOIN users u ON u.id = s.user_id
        WHERE s.id_hash = ?2 AND s.revoked_at IS NULL AND s.expires_at > ?1 AND u.active = 1 AND ${withinLimits}`,
    )
    .bind(now, hash, REQUIRE_PASSKEY_ADMINS_KEY, REQUIRE_PASSKEY_EVERYONE_KEY)
    .first<Omit<SessionUser, "roles"> & { extra_roles: string; session_created_at: string; last_seen_at: string; sign_in_method: SignInMethod; passkey_count: number; require_admins: string | null; require_everyone: string | null }>();
  if (!row) {
    await revokeRefused(db, hash, now);
    return null;
  }
  const policy = passkeyPolicyFrom(row.require_admins, row.require_everyone);
  // A link session ends as soon as the requirement covers its person and they have a passkey, however that came
  // about: a promotion, a policy change, or a passkey added in another session. Checked here on every request,
  // not by revoking at the moment of change, so a link sign-in racing that change can't slip past it.
  if (row.sign_in_method === "link" && row.passkey_count > 0 && passkeyRequiredFor(policy, row.role)) {
    await revokeRefused(db, hash, now);
    return null;
  }
  // Renewed at most once a minute: a write on every request is a second trip to the database each time, and the
  // idle limit counts in minutes. A session idles out at most a minute early, never late.
  if (opts.touch !== false && Date.parse(now) - Date.parse(row.last_seen_at) >= TOUCH_EVERY_MS) {
    // Renews only while still within the limits at this instant: an Admin may have shortened them since the read.
    const touched = await db
      .prepare(`UPDATE sessions AS s SET last_seen_at = ?1 WHERE s.id_hash = ?2 AND s.revoked_at IS NULL AND ${withinLimits}`)
      .bind(now, hash)
      .run();
    if (!touched.meta.changes) {
      await revokeRefused(db, hash, now);
      return null;
    }
  }
  const user: SessionUser = { id: row.id, email: row.email, name: row.name, role: row.role, roles: effectiveRoles(row.role, row.extra_roles) };
  const mustAddPasskey = row.passkey_count === 0 && passkeyRequiredFor(policy, user.role);
  return { user, hash, createdAt: row.session_created_at, mustAddPasskey };
}

/**
 * A refused session is revoked whatever the reason (past a limit, expired, user deactivated): otherwise an Admin
 * raising a limit later, even a moment after the refusal, would bring it back to life. A refused session never
 * becomes valid again; the person signs in anew.
 */
async function revokeRefused(db: D1Database, hash: string, now: string): Promise<void> {
  await db.prepare("UPDATE sessions SET revoked_at = ?1 WHERE id_hash = ?2 AND revoked_at IS NULL").bind(now, hash).run();
}

export function revokeSessionStatement(db: D1Database, hash: string): D1PreparedStatement {
  return db.prepare("UPDATE sessions SET revoked_at = ? WHERE id_hash = ? AND revoked_at IS NULL").bind(iso(new Date()), hash);
}

export function revokeAllSessionsStatement(db: D1Database, userId: string): D1PreparedStatement {
  return db.prepare("UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL").bind(iso(new Date()), userId);
}

export function setSessionCookie(c: Context<AppEnv>, raw: string): void {
  setCookie(c, SESSION_COOKIE, raw, {
    path: "/",
    httpOnly: true,
    secure: true,
    sameSite: "Lax",
    // The longest any setting allows: the server ends the session sooner when the Admin's limit is shorter.
    maxAge: (LONGEST_MAX_HOURS * HOUR) / 1000,
  });
}

export function readSessionCookie(c: Context<AppEnv>): string | undefined {
  return getCookie(c, SESSION_COOKIE);
}

export function clearSessionCookie(c: Context<AppEnv>): void {
  deleteCookie(c, SESSION_COOKIE, { path: "/", secure: true });
}
