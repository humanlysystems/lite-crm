import type { Context } from "hono";
import type { AppEnv } from "../types";
import { AppError } from "./errors";

export function clientIp(c: Context<AppEnv>): string {
  return c.req.header("cf-connecting-ip") ?? "local";
}

export async function enforceLimit(limiter: RateLimit, key: string): Promise<void> {
  const { success } = await limiter.limit({ key });
  if (!success) {
    throw new AppError(429, "rate_limited", "Too many attempts. Wait a minute and try again.");
  }
}
