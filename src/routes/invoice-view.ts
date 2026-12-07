import { type Context, Hono } from "hono";
import { storedPdfResponse } from "../invoices/pdf";
import { renderInvoiceHtml } from "../invoices/render";
import { type InvoiceRow, invoiceView, loadLines } from "../invoices/repo";
import { getStripeSwitch } from "../invoices/billing-settings";
import { canPayOnline, createCheckoutSession, handleCheckoutCompleted, stripeEnabled, verifyStripeSignature } from "../invoices/stripe";
import { readTextCapped } from "../lib/body";
import { randomToken, sha256Hex } from "../lib/crypto";
import { newId } from "../lib/ids";
import { nowIso } from "../lib/time";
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

/** The bar above the document: download and, with Stripe set up, Pay online. Built here from fixed text only. */
function actionsBar(token: string, invoice: InvoiceRow, payable: boolean, justPaid: boolean): string {
  const items = [
    justPaid && invoice.status !== "paid" ? `<span class="note">Thanks. The payment is being confirmed.</span>` : "",
    invoice.pdf_key ? `<a class="btn" href="/i/${token}/pdf">Download PDF</a>` : "",
    payable ? `<form method="post" action="/i/${token}/pay"><button class="btn primary" type="submit">Pay online</button></form>` : "",
  ].filter(Boolean);
  return items.length ? `<nav class="actions">${items.join("")}</nav>` : "";
}

/**
 * The public page lays the paper on the mock's desk (canvas background, paper shadow) and styles its buttons as
 * the mock's `.btn` and `.btn.primary`. Print drops both, so a printed page matches the PDF.
 */
const PUBLIC_PAGE_CSS = `body{background:#F4F6F9}
.page{margin:16px auto 48px;border-radius:4px;box-shadow:0 1px 2px rgba(14,23,38,.06),0 8px 28px rgba(14,23,38,.08)}
.actions{max-width:720px;margin:28px auto 0;display:flex;gap:8px;justify-content:flex-end;align-items:center;font:14px/1.45 "IBM Plex Sans",system-ui,sans-serif}
.actions form{margin:0}
.btn{display:inline-flex;align-items:center;gap:6px;height:30px;padding:0 12px;border:1px solid rgba(14,23,38,.14);background:#fff;border-radius:6px;font:inherit;font-weight:500;color:#0E1726;text-decoration:none;cursor:pointer;transition:transform 100ms ease-out,background 120ms}
.btn:hover{background:#F8F9FB}.btn:active{transform:scale(.97)}
.btn.primary{background:#096BE2;border-color:transparent;color:#fff}.btn.primary:hover{filter:brightness(1.06)}
.actions .note{color:#5B6577;margin-right:auto}
@media (max-width:760px){.actions{padding:0 10px}.page{margin:12px 10px 32px;width:auto}}
@media print{body{background:#fff}.actions{display:none}.page{box-shadow:none;margin:0 auto}}`;

/**
 * The first time the customer opens the page, for the invoice's History and the route's "opened 10:31".
 * Recorded from the page's beacon (OPENED_BEACON_SCRIPT), not the GET: mail scanners fetch links ahead of the
 * customer. One statement, so two opens at once can't both write it: the NOT EXISTS reads the audit log's
 * object index.
 */
async function recordFirstOpen(db: D1Database, invoiceId: string): Promise<void> {
  await db
    .prepare(
      `INSERT INTO audit_log (id, at, actor_id, action, object_type, object_id, detail)
       SELECT ?, ?, NULL, 'invoice.opened', 'invoice', ?, '{}'
        WHERE NOT EXISTS (SELECT 1 FROM audit_log WHERE object_type = 'invoice' AND object_id = ? AND action = 'invoice.opened')`,
    )
    .bind(newId(), nowIso(), invoiceId, invoiceId)
    .run();
}

/** How long the page must have been on screen before it counts as opened by a person. */
const OPENED_AFTER_VISIBLE_MS = 2000;

/**
 * Posts to /i/:token/opened once the page has been visible for two seconds in a row. Scanners that only fetch
 * the link run no script; ones that render it in a hidden or short-lived browser don't stay visible that long.
 * referrerPolicy "same-origin" so the browser sends our real Origin (this page's own policy is no-referrer, under
 * which a POST carries "Origin: null").
 */
const OPENED_BEACON_SCRIPT = `(()=>{let timer=0,sent=false;const send=()=>{if(sent)return;sent=true;
fetch(location.pathname+"/opened",{method:"POST",keepalive:true,credentials:"omit",referrerPolicy:"same-origin"}).catch(()=>{})};
const watch=()=>{clearTimeout(timer);if(document.visibilityState==="visible")timer=setTimeout(send,${OPENED_AFTER_VISIBLE_MS})};
document.addEventListener("visibilitychange",watch);watch()})();`;

/** The beacon's post must come from our own page. */
function sameOrigin(c: Context<AppEnv>): boolean {
  const origin = c.req.header("Origin");
  return origin === new URL(c.env.APP_ORIGIN).origin || origin === new URL(c.req.url).origin;
}

export const invoiceViewRoutes = new Hono<AppEnv>()
  .get(TOKEN, async (c) => {
    const invoice = await invoiceForToken(c);
    if (invoice === "limited") return c.text("Too many requests. Try again in a minute.", 429);
    if (!invoice) return c.text(GONE, 404, { "X-Robots-Tag": "noindex" });
    const token = c.req.param("token");
    const payable = canPayOnline(c.env, invoice, await getStripeSwitch(c.env.DB));
    // The customer's PDF carries the seal when the invoice is sealed, so their page shows the same seal.
    const view = await invoiceView(c.env, invoice, await loadLines(c.env.DB, invoice.id), { withSeal: true });
    const bar = actionsBar(token, invoice, payable, c.req.query("paid") === "1");
    // The only script is the "opened" beacon, allowed by a per-response nonce; it may only talk to us.
    const nonce = randomToken(16);
    const html = renderInvoiceHtml(view)
      .replace("</style>", `${PUBLIC_PAGE_CSS}</style>`)
      .replace("<body>", `<body>${bar}`)
      .replace("</body>", `<script nonce="${nonce}">${OPENED_BEACON_SCRIPT}</script></body>`);
    // The Pay form posts to us and we redirect to Stripe, so form-action must allow both.
    const csp = `${INVOICE_HTML_HEADERS["Content-Security-Policy"].replace("form-action 'none'", payable ? "form-action 'self' https://checkout.stripe.com" : "form-action 'none'")}; script-src 'nonce-${nonce}'; connect-src 'self'`;
    return new Response(html, { headers: { ...INVOICE_HTML_HEADERS, "Content-Security-Policy": csp } });
  })

  // The page's beacon: the customer has had the invoice on screen. Rate-limited like the page (invoiceForToken).
  .post(`${TOKEN}/opened`, async (c) => {
    if (!sameOrigin(c)) return c.text("Forbidden.", 403);
    const invoice = await invoiceForToken(c);
    if (invoice === "limited") return c.text("Too many requests. Try again in a minute.", 429);
    if (!invoice) return c.text(GONE, 404, { "X-Robots-Tag": "noindex" });
    // A failure never shows: the customer is reading their invoice, and this is only for our History.
    await recordFirstOpen(c.env.DB, invoice.id).catch(() => undefined);
    return c.body(null, 204);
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
