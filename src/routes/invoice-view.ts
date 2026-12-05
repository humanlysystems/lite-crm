import { type Context, Hono } from "hono";
import { storedPdfResponse } from "../invoices/pdf";
import { renderInvoiceHtml } from "../invoices/render";
import { type InvoiceRow, invoiceView, loadLines } from "../invoices/repo";
import { getStripeSwitch } from "../invoices/billing-settings";
import { canPayOnline, createCheckoutSession, handleCheckoutCompleted, stripeEnabled, verifyStripeSignature } from "../invoices/stripe";
import { readTextCapped } from "../lib/body";
import { sha256Hex } from "../lib/crypto";
import { clientIp } from "../lib/rate-limit";
import type { AppEnv } from "../types";
import { INVOICE_HTML_HEADERS } from "./invoices";

// The public view of a sent invoice at /i/:token (design §7). No session: the 32-byte token is the key, and
// only its hash is stored. A revoked or replaced token answers the same plain 404 as one that never existed.
// Drafts never have a token.

const TOKEN = "/:token{[A-Za-z0-9_-]{43}}";
const GONE = "This link doesn't work. Ask the sender for a new one.";

/** The invoice behind a token, or null. Rate-limited per IP: guessing is hopeless, this only spares D1. */
async function invoiceForToken(c: Context<AppEnv>): Promise<InvoiceRow | null | "limited"> {
  const { success } = await c.env.INTAKE_LIMITER.limit({ key: `invoice-view:${clientIp(c)}` });
  if (!success) return "limited";
  return c.env.DB.prepare("SELECT * FROM invoices WHERE view_token_hash = ? AND number IS NOT NULL").bind(await sha256Hex(c.req.param("token")!)).first<InvoiceRow>();
}

/** The bar above the document: download and, with Stripe set up, Pay. Built here from fixed text only. */
function actionsBar(token: string, invoice: InvoiceRow, payable: boolean, justPaid: boolean): string {
  const items = [
    invoice.pdf_key ? `<a class="act" href="/i/${token}/pdf">Download PDF</a>` : "",
    payable ? `<form method="post" action="/i/${token}/pay"><button class="act pay" type="submit">Pay by card</button></form>` : "",
    justPaid && invoice.status !== "paid" ? `<span class="note">Thanks. The payment is being confirmed.</span>` : "",
  ].filter(Boolean);
  return items.length ? `<nav class="actions">${items.join("")}</nav>` : "";
}

const ACTIONS_CSS = `.actions{max-width:800px;margin:16px auto 0;padding:0 52px;display:flex;gap:10px;justify-content:flex-end;align-items:center;font:13px "IBM Plex Sans",system-ui,sans-serif}
.actions form{margin:0}.act{display:inline-flex;align-items:center;height:32px;padding:0 14px;border-radius:8px;border:1px solid #d5d9e0;background:#fff;color:#0E1726;text-decoration:none;font:inherit;cursor:pointer}
.act.pay{background:#2F86FF;border-color:#2F86FF;color:#fff}.actions .note{color:#5B6577}@media print{.actions{display:none}}`;

export const invoiceViewRoutes = new Hono<AppEnv>()
  .get(TOKEN, async (c) => {
    const invoice = await invoiceForToken(c);
    if (invoice === "limited") return c.text("Too many requests. Try again in a minute.", 429);
    if (!invoice) return c.text(GONE, 404, { "X-Robots-Tag": "noindex" });
    const token = c.req.param("token");
    const payable = canPayOnline(c.env, invoice, await getStripeSwitch(c.env.DB));
    let html = renderInvoiceHtml(await invoiceView(c.env, invoice, await loadLines(c.env.DB, invoice.id)));
    const bar = actionsBar(token, invoice, payable, c.req.query("paid") === "1");
    if (bar) html = html.replace("</style>", `${ACTIONS_CSS}</style>`).replace("<body>", `<body>${bar}`);
    // The Pay form posts to us and we redirect to Stripe, so form-action must allow both.
    const csp = INVOICE_HTML_HEADERS["Content-Security-Policy"].replace("form-action 'none'", payable ? "form-action 'self' https://checkout.stripe.com" : "form-action 'none'");
    return new Response(html, { headers: { ...INVOICE_HTML_HEADERS, "Content-Security-Policy": csp } });
  })

  .get(`${TOKEN}/pdf`, async (c) => {
    const invoice = await invoiceForToken(c);
    if (invoice === "limited") return c.text("Too many requests. Try again in a minute.", 429);
    const res = invoice ? await storedPdfResponse(c.env, invoice) : null;
    return res ?? c.text(GONE, 404, { "X-Robots-Tag": "noindex" });
  })

  .post(`${TOKEN}/pay`, async (c) => {
    const invoice = await invoiceForToken(c);
    if (invoice === "limited") return c.text("Too many requests. Try again in a minute.", 429);
    if (!invoice) return c.text(GONE, 404);
    const back = `${c.env.APP_ORIGIN}/i/${c.req.param("token")}`;
    if (!canPayOnline(c.env, invoice, await getStripeSwitch(c.env.DB))) return c.redirect(back, 303);
    try {
      return c.redirect(await createCheckoutSession(c.env, invoice, back), 303);
    } catch (error) {
      console.error(JSON.stringify({ level: "error", route: "invoice.pay", message: error instanceof Error ? error.message : String(error) }));
      return c.text("Card payment isn't available right now. Use one of the other ways to pay on the invoice.", 502);
    }
  });

/** Stripe's checkout events are a few KB; 64 KB leaves ample room. */
const STRIPE_WEBHOOK_MAX_BYTES = 64 * 1024;

/** Stripe's webhook (design §7). Signed with STRIPE_WEBHOOK_SECRET; anything unsigned or stale is refused. */
export const stripeWebhookRoutes = new Hono<AppEnv>().post("/stripe", async (c) => {
  if (!stripeEnabled(c.env)) return c.text("Not found.", 404);
  // Read (capped) before the signature check: the HMAC needs the exact bytes, and the cap keeps an
  // unauthenticated caller from making us buffer an unbounded body first.
  const body = await readTextCapped(c.req.raw, STRIPE_WEBHOOK_MAX_BYTES);
  if (!(await verifyStripeSignature(c.env.STRIPE_WEBHOOK_SECRET!, c.req.header("Stripe-Signature"), body))) return c.text("Bad signature.", 400);
  const event = JSON.parse(body) as { type?: string; data?: { object?: unknown } };
  if (event.type === "checkout.session.completed" || event.type === "checkout.session.async_payment_succeeded") {
    await handleCheckoutCompleted(c.env, event.data?.object as Parameters<typeof handleCheckoutCompleted>[1]);
  }
  // Every verified event is acknowledged, handled or not, so Stripe doesn't retry it.
  return c.json({ received: true });
});
