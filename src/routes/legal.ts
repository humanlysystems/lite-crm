import { Hono } from "hono";
import type { Context } from "hono";
import { LEGAL_TEXT_KEY, type LegalPage, renderLegalPage } from "../legal/pages";
import { renderSecurityPage, securityTxt } from "../legal/security";
import { COMPANY_NAME_KEY, getSetting } from "../settings-repo";
import type { AppEnv } from "../types";

// The pages are static text: no scripts, no forms, no framing.
const CSP = "default-src 'none'; style-src 'unsafe-inline'; font-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

const TEXT_PAGE_HEADERS = {
  "Content-Security-Policy": CSP,
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  // Revalidate each time so a changed company name shows at once.
  "Cache-Control": "no-cache",
};

async function serve(c: Context<AppEnv>, page: LegalPage) {
  const [companyName, custom] = await Promise.all([getSetting(c.env.DB, COMPANY_NAME_KEY), getSetting(c.env.DB, LEGAL_TEXT_KEY[page])]);
  return c.html(renderLegalPage(page, companyName, custom), 200, TEXT_PAGE_HEADERS);
}

async function serveSecurityPage(c: Context<AppEnv>) {
  const companyName = await getSetting(c.env.DB, COMPANY_NAME_KEY);
  return c.html(renderSecurityPage(companyName, c.env.SECURITY_EMAIL), 200, TEXT_PAGE_HEADERS);
}

function serveSecurityTxt(c: Context<AppEnv>) {
  return c.text(securityTxt(c.env.APP_ORIGIN, c.env.SECURITY_EMAIL), 200, { "Cache-Control": "public, max-age=86400", "X-Content-Type-Options": "nosniff" });
}

export const legalRoutes = new Hono<AppEnv>()
  .get("/privacy", (c) => serve(c, "privacy"))
  .get("/terms", (c) => serve(c, "terms"))
  .get("/security", serveSecurityPage)
  .get("/.well-known/security.txt", serveSecurityTxt);
