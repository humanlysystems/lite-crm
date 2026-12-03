import type { MiddlewareHandler } from "hono";
import type { AppEnv } from "../types";

// cf-ray ties our logs to Cloudflare's; locally there is no ray, so fall back to a UUID.
export const requestId: MiddlewareHandler<AppEnv> = async (c, next) => {
  const id = c.req.header("cf-ray") ?? crypto.randomUUID();
  c.set("requestId", id);
  await next();
  c.header("X-Request-Id", id);
};
