import type { Context } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { randomToken, sha256Hex } from "../lib/crypto";
import { REQUIRE_PASSKEY_ADMINS_KEY, REQUIRE_PASSKEY_EVERYONE_KEY, passkeyPolicyFrom, passkeyRequiredFor } from "./passkey-policy";
import { DAY, MINUTE, addMs, iso } from "../lib/time";
import type { AppEnv, SessionUser } from "../types";

export const SESSION_COOKIE = "__Host-session";
// The owner chose these: a session ends after 15 minutes without a request, and after 24 hours in any case.
// 15 minutes idle is the NIST SP 800-63B-4 figure for its highest level (AAL3); with passkeys, signing back
// in is one touch, so the strict limit costs little. Every API request counts as activity (the app doesn't poll).
export const IDLE_LIMIT_MS = 15 * MINUTE;
const ABSOLUTE_LIMIT_MS = DAY;

/** Creates a session and returns the raw cookie value. Only its hash is stored. */
export async function createSession(db: D1Database, userId: string): Promise<string> {
  const raw = randomToken(32);
  const now = new Date();
  await db
    .prepare("INSERT INTO sessions (id_hash, user_id, created_at, last_seen_at, expires_at) VALUES (?, ?, ?, ?, ?)")
    .bind(await sha256Hex(raw), userId, iso(now), iso(now), iso(addMs(now, ABSOLUTE_LIMIT_MS)))
    .run();
  return raw;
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
export async function readSession(db: D1Database, raw: string, opts: { touch?: boolean } = {}): Promise<LiveSession | null> {
  const hash = await sha256Hex(raw);
  const now = new Date();
  const row = await db
    .prepare(
      // The passkey policy and count ride along in the same query: every signed-in request needs them.
      `SELECT u.id, u.email, u.name, u.role, s.created_at AS session_created_at,
              (SELECT COUNT(*) FROM passkeys p WHERE p.user_id = u.id) AS passkey_count,
              (SELECT value FROM settings WHERE key = ?) AS require_admins,
              (SELECT value FROM settings WHERE key = ?) AS require_everyone
         FROM sessions s JOIN users u ON u.id = s.user_id
        WHERE s.id_hash = ? AND s.revoked_at IS NULL AND s.expires_at > ? AND s.created_at > ? AND s.last_seen_at > ? AND u.active = 1`,
    )
    // created_at as well as expires_at: sessions made before the limit dropped to 24 hours still carry a 30-day
    // expires_at, and must end on the new limit too.
    .bind(REQUIRE_PASSKEY_ADMINS_KEY, REQUIRE_PASSKEY_EVERYONE_KEY, hash, iso(now), iso(addMs(now, -ABSOLUTE_LIMIT_MS)), iso(addMs(now, -IDLE_LIMIT_MS)))
    .first<SessionUser & { session_created_at: string; passkey_count: number; require_admins: string | null; require_everyone: string | null }>();
  if (!row) return null;
  if (opts.touch !== false) await db.prepare("UPDATE sessions SET last_seen_at = ? WHERE id_hash = ?").bind(iso(now), hash).run();
  const { session_created_at: createdAt, passkey_count, require_admins, require_everyone, ...user } = row;
  const mustAddPasskey = passkey_count === 0 && passkeyRequiredFor(passkeyPolicyFrom(require_admins, require_everyone), user.role);
  return { user, hash, createdAt, mustAddPasskey };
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
    maxAge: ABSOLUTE_LIMIT_MS / 1000,
  });
}

export function readSessionCookie(c: Context<AppEnv>): string | undefined {
  return getCookie(c, SESSION_COOKIE);
}

export function clearSessionCookie(c: Context<AppEnv>): void {
  deleteCookie(c, SESSION_COOKIE, { path: "/", secure: true });
}
