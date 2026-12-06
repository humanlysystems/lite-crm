import { Hono } from "hono";
import type { AppEnv } from "../types";

/**
 * The domain this install sends email from (MAIL_FROM), usually the company's own, so each install has its own:
 * nothing here names a particular company. Null while MAIL_FROM is still the example config.
 */
function workspaceDomain(mailFrom: string): string | null {
  const domain = mailFrom.split("@")[1]?.trim().toLowerCase() ?? "";
  return domain && domain !== "example.com" ? domain : null;
}

// Signed-out callers read this, so it must never include the company name. The email domain is already visible
// in the install's own address, so showing it reveals nothing new.
// - emailDomain: the sign-in placeholder's name@<domain>, company.com until MAIL_FROM is set.
// - workspaceDomain: the same domain or null; Invite person warns about an address outside it only when it is set.
export const publicConfigRoutes = new Hono<AppEnv>().get("/", (c) => {
  const domain = workspaceDomain(String(c.env.MAIL_FROM));
  return c.json({ turnstileSiteKey: c.env.TURNSTILE_SITE_KEY, emailDomain: domain ?? "company.com", workspaceDomain: domain });
});
