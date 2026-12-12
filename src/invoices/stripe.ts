import { emitSafely } from "../events";
import { hmacSha256Hex } from "../lib/crypto";
import { newId } from "../lib/ids";
import { minorDigits } from "../crm/money";
import { nowIso } from "../lib/time";
import { type InvoiceRow, invoiceJson, loadInvoice, loadLines, todayIso } from "./repo";

// Optional card payments through Stripe Checkout (design §7). Only on when the deployer set both secrets;
// the app never shows or stores them. Paid is marked by the signed webhook, never by the browser coming back.

const STRIPE_API = "https://api.stripe.com/v1";
/** Stripe's own recommendation for how old a signed event may be. */
const SIGNATURE_TOLERANCE_SECONDS = 300;

export const stripeEnabled = (env: Env) => Boolean(env.STRIPE_SECRET_KEY && env.STRIPE_WEBHOOK_SECRET);

/**
 * Whether the public view offers Pay for this invoice: the secrets are set, the switch in Settings › Payment
 * methods is on, and the invoice is a sent (unpaid) invoice.
 */
export const canPayOnline = (env: Env, invoice: Pick<InvoiceRow, "kind" | "status">, stripeSwitchOn: boolean) =>
  stripeEnabled(env) && stripeSwitchOn && invoice.kind === "invoice" && invoice.status === "sent";

/**
 * Currencies the app keeps with no decimals that Stripe still takes as two-decimal amounts ending in 00, for
 * backward compatibility (docs.stripe.com/currencies, "Special cases"): 5 ISK is sent as 500. For every other
 * currency the app's minor units (Intl's digits, minorDigits) are Stripe's.
 */
const STRIPE_TWO_DECIMAL_FOR_WHOLE_UNITS: ReadonlySet<string> = new Set(["ISK", "UGX"]);

/** The invoice total in the unit Stripe's `amount` fields use for this currency. */
export function stripeAmount(totalMinor: number, currency: string): number {
  return STRIPE_TWO_DECIMAL_FOR_WHOLE_UNITS.has(currency.toUpperCase()) && minorDigits(currency) === 0 ? totalMinor * 100 : totalMinor;
}

/**
 * A Checkout Session for the invoice's full total. The invoice id travels in metadata so the webhook can
 * find it; amount and currency are checked again when the webhook arrives.
 */
export async function createCheckoutSession(env: Env, invoice: InvoiceRow, returnUrl: string): Promise<string> {
  const form = new URLSearchParams({
    mode: "payment",
    "line_items[0][quantity]": "1",
    "line_items[0][price_data][currency]": invoice.currency.toLowerCase(),
    "line_items[0][price_data][unit_amount]": String(stripeAmount(invoice.total_minor, invoice.currency)),
    "line_items[0][price_data][product_data][name]": `Invoice ${invoice.number}`,
    "metadata[invoice_id]": invoice.id,
    client_reference_id: invoice.id,
    success_url: `${returnUrl}?paid=1`,
    cancel_url: returnUrl,
  });
  const res = await fetch(`${STRIPE_API}/checkout/sessions`, {
    method: "POST",
    headers: { Authorization: `Bearer ${env.STRIPE_SECRET_KEY}`, "Content-Type": "application/x-www-form-urlencoded" },
    body: form,
  });
  const data = (await res.json().catch(() => null)) as { url?: string; error?: { message?: string } } | null;
  if (!res.ok || !data?.url) throw new Error(`Stripe: ${data?.error?.message ?? res.status}`);
  return data.url;
}

const encoder = new TextEncoder();

/** Constant-time comparison of two hex strings. */
function sameHex(a: string, b: string): boolean {
  const x = encoder.encode(a);
  const y = encoder.encode(b);
  return x.byteLength === y.byteLength && crypto.subtle.timingSafeEqual(x, y);
}

/**
 * Checks a `Stripe-Signature` header: `t=<unix seconds>,v1=<hex HMAC-SHA256 of "t.body">` (there may be several
 * v1 values while a secret is being rolled). Rejects events older or newer than the tolerance.
 */
export async function verifyStripeSignature(secret: string, header: string | undefined, body: string, nowSeconds = Math.floor(Date.now() / 1000)): Promise<boolean> {
  if (!header) return false;
  const parts = header.split(",").map((p) => p.trim().split("=", 2) as [string, string]);
  const timestamp = Number(parts.find(([k]) => k === "t")?.[1]);
  const signatures = parts.filter(([k]) => k === "v1").map(([, v]) => v);
  if (!Number.isInteger(timestamp) || signatures.length === 0) return false;
  if (Math.abs(nowSeconds - timestamp) > SIGNATURE_TOLERANCE_SECONDS) return false;
  const expected = await hmacSha256Hex(secret, `${timestamp}.${body}`);
  return signatures.some((s) => sameHex(s, expected));
}

interface CheckoutSession {
  id: string;
  payment_status: string;
  amount_total: number | null;
  currency: string | null;
  metadata?: { invoice_id?: string };
}

/**
 * Marks the invoice paid for a completed, paid Checkout Session. Idempotent: a repeated event, or one for an
 * invoice already paid by hand, changes nothing. A session whose amount or currency doesn't match is ignored.
 */
export async function handleCheckoutCompleted(env: Env, session: CheckoutSession): Promise<"paid" | "ignored"> {
  const invoiceId = session.metadata?.invoice_id;
  if (!invoiceId || session.payment_status !== "paid") return "ignored";
  const invoice = await env.DB.prepare("SELECT * FROM invoices WHERE id = ?").bind(invoiceId).first<InvoiceRow>();
  if (!invoice || session.amount_total !== stripeAmount(invoice.total_minor, invoice.currency) || session.currency?.toUpperCase() !== invoice.currency) return "ignored";
  const now = nowIso();
  const [update] = await env.DB.batch([
    env.DB.prepare(
      `UPDATE invoices SET status = 'paid', paid_at = ?, paid_note = 'Paid by card through Stripe', stripe_session_id = ?, version = version + 1, updated_at = ?
        WHERE id = ? AND kind = 'invoice' AND status = 'sent' AND stripe_session_id IS NULL`,
    ).bind(todayIso(), session.id, now, invoiceId),
    env.DB
      .prepare(
        "INSERT INTO audit_log (id, at, actor_id, action, object_type, object_id, detail) SELECT ?, ?, NULL, 'invoice.paid', 'invoice', ?, ? WHERE changes() = 1",
      )
      .bind(newId(), now, invoiceId, JSON.stringify({ via: "stripe", session: session.id })),
  ]);
  if (update!.meta.changes !== 1) return "ignored";
  const paid = await loadInvoice(env.DB, invoiceId);
  await emitSafely(env, "invoice.paid", async () => ({ invoice: invoiceJson(paid, await loadLines(env.DB, paid.id)) }));
  return "paid";
}
