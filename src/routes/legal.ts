import { Hono } from "hono";
import type { Context } from "hono";
import { type LegalPage, renderLegalPage } from "../legal/pages";
import { COMPANY_NAME_KEY, getSetting } from "../settings-repo";
import type { AppEnv } from "../types";

// The pages are static text: no scripts, no forms, no framing.
const CSP = "default-src 'none'; style-src 'unsafe-inline'; font-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

async function serve(c: Context<AppEnv>, page: LegalPage) {
  const html = renderLegalPage(page, await getSetting(c.env.DB, COMPANY_NAME_KEY));
  return c.html(html, 200, {
    "Content-Security-Policy": CSP,
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    // Revalidate each time so a changed company name shows at once.
    "Cache-Control": "no-cache",
  });
}

export const legalRoutes = new Hono<AppEnv>().get("/privacy", (c) => serve(c, "privacy")).get("/terms", (c) => serve(c, "terms"));
