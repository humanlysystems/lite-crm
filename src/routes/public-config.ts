import { Hono } from "hono";
import type { AppEnv } from "../types";

/**
 * The domain for the sign-in screen's email placeholder (name@<domain>): the domain the CRM sends email from,
 * usually the company's own. Falls back to company.com for the example config.
 */
function emailDomain(mailFrom: string): string {
  const domain = mailFrom.split("@")[1]?.trim().toLowerCase() ?? "";
  return domain && domain !== "example.com" ? domain : "company.com";
}

// Signed-out callers read this, so it must never include the company name. The email domain is already visible
// in the install's own address, so showing it in a placeholder reveals nothing new.
export const publicConfigRoutes = new Hono<AppEnv>().get("/", (c) =>
  c.json({ turnstileSiteKey: c.env.TURNSTILE_SITE_KEY, emailDomain: emailDomain(String(c.env.MAIL_FROM)) }),
);
