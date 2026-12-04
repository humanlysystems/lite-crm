import { Hono } from "hono";
import type { AppEnv } from "../types";

// Signed-out callers read this, so it must never include the company name or anything else that identifies the install.
export const publicConfigRoutes = new Hono<AppEnv>().get("/", (c) => c.json({ turnstileSiteKey: c.env.TURNSTILE_SITE_KEY }));
