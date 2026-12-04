import { Hono } from "hono";
import { renderInvoiceHtml } from "../invoices/render";
import { type InvoiceRow, invoiceView, loadLines } from "../invoices/repo";
import { sha256Hex } from "../lib/crypto";
import { clientIp } from "../lib/rate-limit";
import type { AppEnv } from "../types";
import { INVOICE_HTML_HEADERS } from "./invoices";

/**
 * The public view of a sent invoice at /i/:token (design §7). No session: the 32-byte token is the key, and
 * only its hash is stored. A revoked or replaced token answers the same plain 404 as one that never existed.
 * Drafts never have a token.
 */
export const invoiceViewRoutes = new Hono<AppEnv>().get("/:token{[A-Za-z0-9_-]{43}}", async (c) => {
  // Guessing a 256-bit token is hopeless; the limit only keeps a scraper from hammering D1.
  const { success } = await c.env.INTAKE_LIMITER.limit({ key: `invoice-view:${clientIp(c)}` });
  if (!success) return c.text("Too many requests. Try again in a minute.", 429);
  const invoice = await c.env.DB.prepare("SELECT * FROM invoices WHERE view_token_hash = ? AND number IS NOT NULL")
    .bind(await sha256Hex(c.req.param("token")))
    .first<InvoiceRow>();
  if (!invoice) return c.text("This link doesn't work. Ask the sender for a new one.", 404, { "X-Robots-Tag": "noindex" });
  const html = renderInvoiceHtml(await invoiceView(c.env, invoice, await loadLines(c.env.DB, invoice.id)));
  return new Response(html, { headers: INVOICE_HTML_HEADERS });
});
