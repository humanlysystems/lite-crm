import { getSetting } from "../settings-repo";

/**
 * How long a session lasts, chosen by an Admin in Settings › Security. Defaults: 15 minutes without a request,
 * 24 hours after sign-in in any case. The pane explains where these figures come from (NIST SP 800-63B-4,
 * PCI DSS) and that longer limits are the Admin's own risk.
 */
export const SESSION_IDLE_MINUTES_KEY = "session_idle_minutes";
export const SESSION_MAX_HOURS_KEY = "session_max_hours";

/** Fixed choices rather than free numbers, so a typo can't leave sessions open for a month. */
export const IDLE_MINUTE_CHOICES = [15, 30, 60, 240, 480] as const;
export const MAX_HOUR_CHOICES = [12, 24, 72, 168] as const;

export const DEFAULT_IDLE_MINUTES = 15;
export const DEFAULT_MAX_HOURS = 24;
/** The longest a session can ever last: the session cookie's lifetime (the server decides when it really ends). */
export const LONGEST_MAX_HOURS = Math.max(...MAX_HOUR_CHOICES);

export interface SessionLimits {
  idleMinutes: number;
  maxHours: number;
}

function choice(raw: string | null, allowed: readonly number[], fallback: number): number {
  const n = Number(raw);
  return allowed.includes(n) ? n : fallback;
}

/** From the raw setting values; anything missing or not one of the choices means the default. */
export function sessionLimitsFrom(idleRaw: string | null, maxRaw: string | null): SessionLimits {
  return {
    idleMinutes: choice(idleRaw, IDLE_MINUTE_CHOICES, DEFAULT_IDLE_MINUTES),
    maxHours: choice(maxRaw, MAX_HOUR_CHOICES, DEFAULT_MAX_HOURS),
  };
}

export async function getSessionLimits(db: D1Database): Promise<SessionLimits> {
  const [idle, max] = await Promise.all([getSetting(db, SESSION_IDLE_MINUTES_KEY), getSetting(db, SESSION_MAX_HOURS_KEY)]);
  return sessionLimitsFrom(idle, max);
}

/**
 * The limits as SQL, read from the settings table inside the same statement that uses them, so a limit changed
 * by an Admin can never race a check made with an older value. `nowParam` names the bound ISO timestamp (e.g.
 * "?1"). Values outside the choices fall back to the defaults, as sessionLimitsFrom does.
 */
function settingSql(key: string, choices: readonly number[], fallback: number): string {
  const allowed = choices.map((n) => `'${n}'`).join(", ");
  return `COALESCE((SELECT CAST(value AS INTEGER) FROM settings WHERE key = '${key}' AND value IN (${allowed})), ${fallback})`;
}

/** Sessions last seen at or before this are idle past the limit. Same ISO format as toISOString(). */
export function idleCutoffSql(nowParam: string): string {
  return `strftime('%Y-%m-%dT%H:%M:%fZ', ${nowParam}, '-' || ${settingSql(SESSION_IDLE_MINUTES_KEY, IDLE_MINUTE_CHOICES, DEFAULT_IDLE_MINUTES)} || ' minutes')`;
}

/** Sessions created at or before this are past the overall limit. */
export function maxCutoffSql(nowParam: string): string {
  return `strftime('%Y-%m-%dT%H:%M:%fZ', ${nowParam}, '-' || ${settingSql(SESSION_MAX_HOURS_KEY, MAX_HOUR_CHOICES, DEFAULT_MAX_HOURS)} || ' hours')`;
}
