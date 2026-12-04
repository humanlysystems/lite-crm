import type { MiddlewareHandler } from "hono";
import { AppError } from "../lib/errors";
import { MINUTE } from "../lib/time";
import type { AppEnv } from "../types";

export const RECENT_SIGN_IN_DEFAULT_MINUTES = 15;

export const REAUTH_REQUIRED_CODE = "reauth_required";

/** True when the session was created (the person signed in) no longer than `maxAgeMinutes` ago. */
export function isRecentSignIn(sessionCreatedAt: string, maxAgeMinutes: number, now = new Date()): boolean {
  const signedInAtMs = Date.parse(sessionCreatedAt);
  if (Number.isNaN(signedInAtMs)) return false;
  return now.getTime() - signedInAtMs <= maxAgeMinutes * MINUTE;
}

/**
 * Use after requireUser, on actions that would let a stolen session cookie outlive "Sign out everywhere"
 * or reach outside the app: adding a passkey, creating an API key, creating a webhook. Only a session made
 * by signing in within the last `maxAgeMinutes` may do them. The session's age is measured from its creation,
 * not its last use, so keeping a stolen cookie busy never makes it fresh.
 */
export function requireRecentSignIn(maxAgeMinutes = RECENT_SIGN_IN_DEFAULT_MINUTES): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    if (!isRecentSignIn(c.get("sessionCreatedAt"), maxAgeMinutes)) {
      throw new AppError(403, REAUTH_REQUIRED_CODE, "For security, sign in again to do this.");
    }
    await next();
  };
}
