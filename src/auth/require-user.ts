import type { MiddlewareHandler } from "hono";
import { currentApiCall } from "../api/call-context";
import { AppError } from "../lib/errors";
import type { AppEnv, Role } from "../types";
import { PASSKEY_REQUIRED_CODE, allowedWhileEnrolling } from "./passkey-policy";
import { hasAnyRole } from "./roles";
import { readSession, readSessionCookie } from "./sessions";

export const requireUser: MiddlewareHandler<AppEnv> = async (c, next) => {
  // A records API call acts as its key's person. There is no session, so sessionCreatedAt stays unset and every
  // route behind requireRecentSignIn refuses it.
  const apiCall = currentApiCall();
  if (apiCall) {
    c.set("user", apiCall.user);
    c.set("mustAddPasskey", false);
    return next();
  }
  const raw = readSessionCookie(c);
  const session = raw ? await readSession(c.env.DB, raw) : null;
  if (!session) throw new AppError(401, "signed_out", "Sign in to continue.");
  c.set("user", session.user);
  c.set("sessionHash", session.hash);
  c.set("sessionCreatedAt", session.createdAt);
  c.set("mustAddPasskey", session.mustAddPasskey);
  if (session.mustAddPasskey && !allowedWhileEnrolling(c.req.method, c.req.path)) {
    throw new AppError(403, PASSKEY_REQUIRED_CODE, "Add a passkey to continue.");
  }
  await next();
};

/** Use after requireUser. Passes when any of the person's roles is allowed. */
export function requireRole(...allowed: Role[]): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    if (!hasAnyRole(c.get("user"), ...allowed)) {
      throw new AppError(403, "forbidden", "You don't have access to this.");
    }
    await next();
  };
}
