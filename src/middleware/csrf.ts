import type { MiddlewareHandler } from "hono";
import { AppError } from "../lib/errors";
import type { AppEnv } from "../types";

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

// Session cookies are SameSite=Lax, which already stops most cross-site posts. This adds two
// independent checks: a custom header (forces a CORS preflight that we never approve) and an exact Origin match.
export const csrfGuard: MiddlewareHandler<AppEnv> = async (c, next) => {
  if (!SAFE_METHODS.has(c.req.method)) {
    const sameOrigin = c.req.header("Origin") === c.env.APP_ORIGIN;
    const hasHeader = c.req.header("X-Requested-With") === "lite-crm";
    if (!sameOrigin || !hasHeader) {
      throw new AppError(403, "csrf", "Request blocked.");
    }
  }
  await next();
};
