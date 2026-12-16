import type { Context, MiddlewareHandler } from "hono";

// web/public/_headers only reaches static assets. Everything the Worker renders itself (API JSON, legal
// pages, signer and invoice pages, intake forms) gets its baseline here. Headers are only added when the
// route did not set its own: e.g. the signer pages send Referrer-Policy: same-origin on purpose, and the
// image and PDF routes pick their own Cache-Control.

const ONE_YEAR_SECONDS = 31_536_000;

function setHeaderWhenAbsent(c: Context, name: string, value: string): void {
  if (!c.res.headers.has(name)) c.header(name, value);
}

/** HSTS is only honoured over https; sending it on plain http (local dev, tests) would be noise. */
function isHttpsRequest(c: Context): boolean {
  return new URL(c.req.url).protocol === "https:";
}

/** API answers carry per-user data: never let a browser or proxy cache them (back button after logout). */
function isApiPath(c: Context): boolean {
  return c.req.path.startsWith("/api/");
}

export const securityHeaders: MiddlewareHandler = async (c, next) => {
  await next();
  setHeaderWhenAbsent(c, "X-Content-Type-Options", "nosniff");
  setHeaderWhenAbsent(c, "Referrer-Policy", "no-referrer");
  // A CRM is private: its signing, invoice and form links reach customers, but none belong in a search index.
  setHeaderWhenAbsent(c, "X-Robots-Tag", "noindex, nofollow");
  if (isHttpsRequest(c)) setHeaderWhenAbsent(c, "Strict-Transport-Security", `max-age=${ONE_YEAR_SECONDS}`);
  if (isApiPath(c)) setHeaderWhenAbsent(c, "Cache-Control", "no-store");
};
