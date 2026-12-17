import type { Context } from "hono";
import { Hono } from "hono";
import { z } from "zod";
import { auditStatement, auditStatementAfterChange } from "../audit";
import { requireRole, requireUser } from "../auth/require-user";
import { firstPageTotal } from "../crm/common";
import { assertEnabledCurrency } from "../crm/currencies";
import { assertLiveProfile } from "../crm/deals";
import { type DealProductRow, loadDealProducts } from "../crm/products";
import { canSeeRecord, ownerScope, visibleFilter } from "../crm/visibility";
import { documentOffersInvoice } from "../documents/repo";
import { emitSafely } from "../events";
import { DEFAULT_PROFILE_ID_SQL, getBusinessProfile, getInvoiceApproval, needsApproval } from "../invoices/billing-settings";
import { formatDate, renderInvoiceHtml } from "../invoices/render";
import { ROLE_LABEL, approveInvoice, approvalRequired, canActOn, loadRoute, namedApproverOf, returnInvoice, submitForApproval, withdrawInvoice } from "../invoices/approvals";
import { storedPdfResponse } from "../invoices/pdf";
import { toCsv } from "../io/csv";
import { MAX_EXPORT_ROWS, majorAmount } from "../io/export";
import {
  type BillTo,
  type InvoiceRow,
  type LineInput,
  type PaymentMethodChoice,
  addDays,
  approvalBasis,
  creditNoteTaxLabels,
  invoiceJson,
  invoiceView,
  isOverdue,
  loadInvoice,
  MAX_INVOICE_LINES,
  draftAmounts,
  pocCreditMismatch,
  loadLines,
  notFound,
  replaceLinesStatements,
  latestTodayIso,
  todayInZone,
  todayIso,
} from "../invoices/repo";
import {
  DELIVERY_NOT_IN_PROGRESS,
  EMAIL_NOT_QUEUED,
  SendCommittedError,
  afterSend,
  claimStaleCutoff,
  deliverCommittedSend,
  deliveryInProgress,
  queueDelivery,
  sendInvoice,
  showSentInvoice,
  viewPath,
} from "../invoices/send";
import { randomToken, sha256Hex } from "../lib/crypto";
import { approvalSendId, giveBackUnlessCommitted, takeSend } from "../email/send-allowance";
import { AppError } from "../lib/errors";
import { newId } from "../lib/ids";
import { nowIso } from "../lib/time";
import { getTimeZone } from "../settings-repo";
import { jsonCapForText, parseJson } from "../lib/validate";
import type { AppEnv, Role } from "../types";

// Invoices (design §7). Admin, Manager, Sales and Accounts create, send, mark paid and credit; Viewer reads.
// With "Sales see only own records" on, a Sales rep sees the invoices of deals they own.
const INVOICE_WRITERS = requireRole("admin", "manager", "sales", "accounts");

const isoDay = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
/** The largest unit price, either way, a line may carry. */
const MAX_LINE_PRICE_MINOR = 1e13;

const LineBody = z.object({
  description: z.string().trim().max(2000),
  quantityMilli: z.number().int().min(0).max(1_000_000_000),
  // Negative takes an amount off, as "Less proof of concept fee" does; the invoice's total stays at zero or more.
  unitPriceMinor: z.number().int().min(-MAX_LINE_PRICE_MINOR).max(MAX_LINE_PRICE_MINOR),
  taxRateIds: z.array(z.string().max(40)).max(4),
  // Sent back as the server set it on a line taking a PoC fee off; checked against that PoC invoice line at save.
  pocCreditLineId: z.string().max(80).nullable().optional(),
  // A percentage (1000 = 10%) or an amount off the line (mock discounts); checked against the line at save.
  discountBp: z.number().int().min(0).max(10_000).nullable().optional(),
  discountMinor: z.number().int().min(0).max(1e13).nullable().optional(),
});
const DraftBody = z.object({
  version: z.number().int(),
  templateId: z.string().max(40),
  dueDate: isoDay,
  billTo: z.object({
    name: z.string().trim().max(200),
    contactName: z.string().trim().max(200),
    email: z.union([z.literal(""), z.email().max(254)]),
    address: z.string().trim().max(1000),
    taxIds: z.array(z.object({ label: z.string().trim().min(1).max(60), value: z.string().trim().min(1).max(80) })).max(10),
  }),
  paymentMethods: z.object({ bankAccountIds: z.array(z.string().max(40)).max(10), paymentLinkIds: z.array(z.string().max(40)).max(10) }),
  notes: z.string().max(4000),
  lines: z.array(LineBody).min(1).max(MAX_INVOICE_LINES),
  // Only read when "Seal on invoices" is set to choose per invoice.
  applySeal: z.boolean().default(false),
  // From and Currency (mock frame 4). Omitted by clients from before business profiles: left as they are.
  businessId: z.string().max(64).optional(),
  currency: z.string().regex(/^[A-Z]{3}$/).optional(),
});
/**
 * A full draft: 100 lines of up to 2,000-character descriptions plus notes, address and ids, about 225k
 * characters at most. Rounded up so a legitimate maximal invoice is never refused.
 */
const DRAFT_JSON_BYTES = jsonCapForText(250_000);
const PaidBody = z.object({ paidOn: isoDay, note: z.string().trim().max(500).default("") });
const STATUS_FILTERS = ["draft", "sent", "overdue", "paid", "void", "all"] as const;
const PAGE = 50;

/** The owner a Sales rep's invoices must belong to (through the deal), or null for everyone else. */
async function assertInvoiceVisible(c: Context<AppEnv>, invoice: InvoiceRow, allowNamedApprover = false): Promise<void> {
  const scope = await ownerScope(c);
  if (!scope) return;
  // An invoice with no deal (or a deal since gone) has no owner a limited rep could match, so it stays hidden.
  const deal = invoice.deal_id ? await c.env.DB.prepare("SELECT id FROM deals WHERE id = ?").bind(invoice.deal_id).first<{ id: string }>() : null;
  if (deal && (await canSeeRecord(c.env.DB, scope, "deals", deal.id))) return;
  // Opening, approving and returning it are open to the approver the step names; nothing else is.
  if (!allowNamedApprover || !(await namedApproverOf(c.env.DB, invoice, c.get("user").id))) throw notFound();
}

async function visibleInvoice(c: Context<AppEnv>, allowNamedApprover = false): Promise<InvoiceRow> {
  const invoice = await loadInvoice(c.env.DB, c.req.param("id")!);
  await assertInvoiceVisible(c, invoice, allowNamedApprover);
  return invoice;
}

/** The approval route by step, with names, for the tracker on the invoice page. Empty when there never was one. */
async function approvalJson(db: D1Database, invoiceId: string) {
  const route = await loadRoute(db, invoiceId);
  if (route.length === 0) return [];
  const ids = [...new Set(route.flatMap((r) => [r.user_id, r.acted_by]).filter((id): id is string => id !== null))];
  const names = new Map<string, string>();
  const roles = new Map<string, string>();
  if (ids.length) {
    const { results } = await db
      .prepare(`SELECT id, name, email, role FROM users WHERE id IN (${ids.map(() => "?").join(", ")})`)
      .bind(...ids)
      .all<{ id: string; name: string; email: string; role: Role }>();
    for (const u of results) {
      names.set(u.id, u.name || u.email);
      roles.set(u.id, ROLE_LABEL[u.role]);
    }
  }
  // A Return restarts the route with new rows; show only the latest round (all its rows share created_at).
  const latest = route.reduce((max, r) => (r.created_at > max ? r.created_at : max), "");
  return route
    .filter((r) => r.created_at === latest && r.status !== "cancelled")
    .map((r) => ({
      step: r.step,
      who: r.user_id ? (names.get(r.user_id) ?? "Someone") : "Any approver",
      /** The named approver's role ("Accounts"), for the route card's second line. Null for "any approver". */
      role: r.user_id ? (roles.get(r.user_id) ?? null) : null,
      status: r.status,
      /** When this round started: "Waiting since 10:02". */
      since: r.created_at,
      actedBy: r.acted_by ? (names.get(r.acted_by) ?? "Someone") : null,
      note: r.note,
      actedAt: r.acted_at,
    }));
}

/**
 * Who would approve a draft if it were sent now, step by step, for the side panel's "Approval and delivery"
 * route. Empty when the approval rule doesn't apply to this draft. The server decides again at Send.
 */
async function plannedApproversJson(db: D1Database, invoice: InvoiceRow) {
  if (invoice.status !== "draft") return [];
  const rule = await getInvoiceApproval(db);
  if (!needsApproval(rule, await approvalBasis(db, invoice))) return [];
  const steps = rule.steps.length ? rule.steps : [[]];
  const ids = [...new Set(steps.flat())];
  const people = new Map<string, { who: string; role: string }>();
  if (ids.length) {
    const { results } = await db
      .prepare(`SELECT id, name, email, role FROM users WHERE id IN (${ids.map(() => "?").join(", ")})`)
      .bind(...ids)
      .all<{ id: string; name: string; email: string; role: Role }>();
    for (const u of results) people.set(u.id, { who: u.name || u.email, role: ROLE_LABEL[u.role] });
  }
  return steps.flatMap((ids, i) =>
    ids.length ? ids.map((id) => ({ step: i + 1, who: people.get(id)?.who ?? "Someone", role: people.get(id)?.role ?? null })) : [{ step: i + 1, who: "Any approver", role: null }],
  );
}

/**
 * Audit actions the invoice's History shows, as the mock's History starts at "Sent for approval". Anything else
 * in the audit log (creation, exports, link changes) stays out.
 */
const HISTORY_ACTIONS = [
  "invoice.submitted",
  "invoice.withdrawn",
  "invoice.approved",
  "invoice.returned",
  "invoice.sent",
  "credit_note.sent",
  "invoice.seal_applied",
  "invoice.emailed",
  "invoice.opened",
  "invoice.paid",
] as const;
/** Detail fields the History may show; the rest of an audit row's detail is never sent to the browser. */
const HISTORY_DETAIL_KEYS = ["number", "paidOn", "step", "to", "copyTo"] as const;

/** The invoice's History timeline, newest first, from its own audit rows with the actor's name. */
async function historyJson(db: D1Database, invoiceId: string) {
  const { results } = await db
    .prepare(
      `SELECT a.action, a.at, a.detail, u.name AS actor_name, u.email AS actor_email FROM audit_log a LEFT JOIN users u ON u.id = a.actor_id
        WHERE a.object_type = 'invoice' AND a.object_id = ? AND a.action IN (${HISTORY_ACTIONS.map(() => "?").join(", ")})
        ORDER BY a.at DESC LIMIT 50`,
    )
    .bind(invoiceId, ...HISTORY_ACTIONS)
    .all<{ action: string; at: string; detail: string; actor_name: string | null; actor_email: string | null }>();
  return results.map((row) => {
    const raw = JSON.parse(row.detail) as Record<string, unknown>;
    const detail = Object.fromEntries(HISTORY_DETAIL_KEYS.filter((k) => raw[k] !== undefined && raw[k] !== null).map((k) => [k, String(raw[k])]));
    return { action: row.action, at: row.at, actor: row.actor_name || row.actor_email || null, detail };
  });
}

/** The invoice as the app shows it: lines, related numbers, the approval route with who may act now, and its history. */
async function fullJson(c: Context<AppEnv>, invoice: InvoiceRow) {
  const db = c.env.DB;
  const [lines, deal, team, credits, creditedBy, approval, canApprove, submitter, plannedApprovers, history] = await Promise.all([
    loadLines(db, invoice.id),
    invoice.deal_id
      ? db
          .prepare("SELECT d.name, d.owner_id, u.name AS owner_name, u.email AS owner_email FROM deals d LEFT JOIN users u ON u.id = d.owner_id WHERE d.id = ?")
          .bind(invoice.deal_id)
          .first<{ name: string; owner_id: string | null; owner_name: string | null; owner_email: string | null }>()
      : null,
    invoice.deal_id
      ? db
          .prepare("SELECT u.id, u.name, u.email FROM deal_team t JOIN users u ON u.id = t.user_id WHERE t.deal_id = ? AND u.active = 1 ORDER BY t.added_at")
          .bind(invoice.deal_id)
          .all<{ id: string; name: string; email: string }>()
      : null,
    invoice.credits_invoice_id ? db.prepare("SELECT number FROM invoices WHERE id = ?").bind(invoice.credits_invoice_id).first<{ number: string | null }>() : null,
    db.prepare("SELECT id, number FROM invoices WHERE credits_invoice_id = ? ORDER BY created_at DESC LIMIT 1").bind(invoice.id).first<{ id: string; number: string | null }>(),
    approvalJson(db, invoice.id),
    canActOn(db, invoice, c.get("user").id),
    invoice.submitted_by ? db.prepare("SELECT id, name, email FROM users WHERE id = ?").bind(invoice.submitted_by).first<{ id: string; name: string; email: string }>() : null,
    plannedApproversJson(db, invoice),
    historyJson(db, invoice.id),
  ]);
  return {
    ...invoiceJson(invoice, lines, { dealName: deal?.name ?? null, creditsNumber: credits?.number ?? null, creditedBy }),
    /** The deal owner gets a copy of the sent invoice (the side panel's "Copies" box). */
    dealOwner: deal?.owner_id ? { id: deal.owner_id, name: deal.owner_name || deal.owner_email || "" } : null,
    /** The deal's team, who also get a copy. */
    dealTeam: (team?.results ?? []).map((person) => ({ id: person.id, name: person.name || person.email })),
    submittedBy: submitter ? { id: submitter.id, name: submitter.name || submitter.email } : null,
    approval,
    plannedApprovers,
    history,
    canApprove,
  };
}

/** A profile's default account in one currency that's offered on invoices, if it has one. */
function defaultBankAccount(db: D1Database, businessId: string, currency: string): Promise<{ id: string } | null> {
  return db
    .prepare(`SELECT id FROM bank_accounts WHERE COALESCE(business_id, ${DEFAULT_PROFILE_ID_SQL}) = ? AND currency = ? AND is_default = 1 AND enabled = 1 AND archived_at IS NULL`)
    .bind(businessId, currency)
    .first<{ id: string }>();
}

/** A deal's PoC fee, for its PoC invoice (mock poc-invoice): the fee, the dates the line names, and the choice to take it off. */
interface PocFee {
  feeMinor: number;
  startDate: string;
  endDate: string;
  offDealInvoice: boolean;
}

async function loadPocFee(db: D1Database, dealId: string): Promise<PocFee | null> {
  const poc = await db
    .prepare("SELECT start_date, planned_end, actual_end, fee_minor, fee_off_deal_invoice FROM deal_pocs WHERE deal_id = ? AND fee_minor IS NOT NULL")
    .bind(dealId)
    .first<{ start_date: string; planned_end: string; actual_end: string | null; fee_minor: number; fee_off_deal_invoice: number }>();
  return poc && { feeMinor: poc.fee_minor, startDate: poc.start_date, endDate: poc.actual_end ?? poc.planned_end, offDealInvoice: poc.fee_off_deal_invoice === 1 };
}

/** The live (not voided) invoice billing a deal's PoC fee, if any. */
const livePocInvoice = (db: D1Database, dealId: string) =>
  db.prepare("SELECT id FROM invoices WHERE poc_deal_id = ? AND status != 'void'").bind(dealId).first<{ id: string }>();

/** Lines taking a sent PoC invoice off a deal invoice, and the invoice they take off (stored on the deal invoice). */
interface PocFeeCredit {
  lines: LineInput[];
  pocInvoiceId: string;
}

/**
 * Lines that take a sent PoC invoice off the won deal's invoice (mock poc-invoice, frame 5): each PoC invoice line
 * again with its price negated and the same tax rates, so the tax charged on the fee comes off too. None when the
 * PoC keeps its fee, has no sent invoice in the deal's currency, or another live invoice already took it off.
 */
async function pocFeeCredit(db: D1Database, dealId: string, issuer: { currency: string; businessId: string | null }): Promise<PocFeeCredit | null> {
  const poc = await loadPocFee(db, dealId);
  if (!poc?.offDealInvoice) return null;
  // Only a PoC invoice the same business issued, in the same currency, is taken off.
  const invoice = await db
    .prepare(
      `SELECT id, number FROM invoices i WHERE poc_deal_id = ? AND status IN ('sent', 'paid') AND currency = ? AND business_id IS ?
         AND NOT EXISTS (SELECT 1 FROM invoices o WHERE o.poc_credit_invoice_id = i.id AND o.status != 'void')`,
    )
    .bind(dealId, issuer.currency, issuer.businessId)
    .first<{ id: string; number: string }>();
  if (!invoice) return null;
  // A discounted PoC line comes off as one unit at what it charged: a line taking an amount off can't carry a
  // discount, and copying its list price would take off more than was billed.
  const lines = (await loadLines(db, invoice.id)).map((l) => ({
    description: `Less proof of concept fee, invoice ${invoice.number}`,
    ...(l.discount_off_minor > 0 ? { quantityMilli: 1000, unitPriceMinor: -l.subtotal_minor } : { quantityMilli: l.quantity_milli, unitPriceMinor: -l.unit_price_minor }),
    taxRateIds: JSON.parse(l.tax_rate_ids) as string[],
    pocCreditLineId: l.id,
  }));
  // A one-unit line past the price a saved line may carry would make the deal invoice unsaveable, and a rate
  // changed since the PoC invoice was sent would take off a different tax than was charged: either way the credit is
  // left for a person to add by hand.
  if (lines.some((l) => Math.abs(l.unitPriceMinor) > MAX_LINE_PRICE_MINOR)) return null;
  const { amounts } = await draftAmounts(db, lines);
  return (await pocCreditMismatch(db, lines, amounts, { invoiceId: invoice.id, ...issuer })) ? null : { lines, pocInvoiceId: invoice.id };
}

/**
 * The deal's lines with the PoC fee credit after them, when it fits: the total, tax included and rounded as the
 * draft saves it, stays at zero or more, and the lines stay within one invoice's limit.
 */
async function withPocFeeCredit(
  db: D1Database,
  deal: { id: string; currency: string },
  businessId: string,
  lines: LineInput[],
): Promise<{ lines: LineInput[]; pocCreditInvoiceId: string | null }> {
  const credit = await pocFeeCredit(db, deal.id, { currency: deal.currency, businessId });
  if (!credit || lines.length + credit.lines.length > MAX_INVOICE_LINES) return { lines, pocCreditInvoiceId: null };
  const combined = [...lines, ...credit.lines];
  const { totals } = await draftAmounts(db, combined);
  return totals.totalMinor >= 0 ? { lines: combined, pocCreditInvoiceId: credit.pocInvoiceId } : { lines, pocCreditInvoiceId: null };
}

type DraftPurpose = "deal" | "poc";

/**
 * The draft filled from a deal (design §7 flow step 2): for "deal", from a won deal; for "poc", the PoC fee of an
 * open deal (mock poc-invoice, frame 3), whatever its stage and the PoC's outcome.
 */
/**
 * Refuses lines that no longer add up to the deal's PoC fee before tax, and returns that fee. The fee is locked on
 * the deal card while its invoice lives, so the invoice must keep billing it: the deal invoice later takes off
 * what this one billed, and the card shows the fee.
 */
async function assertBillsPocFee(db: D1Database, dealId: string, lines: LineInput[]): Promise<number> {
  const [poc, { totals }] = await Promise.all([
    db.prepare("SELECT fee_minor FROM deal_pocs WHERE deal_id = ?").bind(dealId).first<{ fee_minor: number | null }>(),
    draftAmounts(db, lines),
  ]);
  if (poc?.fee_minor == null || totals.subtotalMinor !== poc.fee_minor) {
    throw new AppError(409, "poc_fee_changed", "A PoC invoice bills the PoC fee. Keep its lines at the fee before tax, or delete the draft to change the fee.");
  }
  return poc.fee_minor;
}

async function draftFromDeal(c: Context<AppEnv>, dealId: string, purpose: DraftPurpose = "deal") {
  const db = c.env.DB;
  const deal = await db
    .prepare("SELECT id, name, amount, currency, outcome, owner_id, company_id, primary_contact_id, business_id FROM deals WHERE id = ? AND archived_at IS NULL")
    .bind(dealId)
    .first<{
      id: string;
      name: string;
      amount: number;
      currency: string;
      outcome: string;
      owner_id: string | null;
      company_id: string | null;
      primary_contact_id: string | null;
      business_id: string | null;
    }>();
  if (!deal || !(await canSeeRecord(db, await ownerScope(c), "deals", deal.id))) throw notFound();
  const pocFee = purpose === "poc" ? await loadPocFee(db, deal.id) : null;
  if (purpose === "poc") {
    if (deal.outcome !== "open") throw new AppError(409, "deal_closed", "A PoC invoice is made while the deal is open. Use Create invoice on a won deal.");
    if (!pocFee) throw new AppError(409, "poc_not_paid", "This deal's PoC has no fee. Add one in Edit first.");
  } else if (deal.outcome !== "won" && !(await documentOffersInvoice(db, deal.id))) {
    // Plan 10: a completed document whose template offers it (a signed SOW, an order form) also allows an invoice.
    throw new AppError(409, "deal_not_won", "Invoices are created from won deals. Mark the deal won first.");
  }

  // The deal's business profile issues it: its terms, and its default account in the deal's currency.
  const profile = await getBusinessProfile(db, deal.business_id);
  const [company, contact, companyTaxIds, template, defaultRate, bank, links, timeZone, products] = await Promise.all([
    deal.company_id ? db.prepare("SELECT name, address, country FROM companies WHERE id = ?").bind(deal.company_id).first<{ name: string; address: string; country: string }>() : null,
    deal.primary_contact_id ? db.prepare("SELECT first_name, last_name, email FROM contacts WHERE id = ?").bind(deal.primary_contact_id).first<{ first_name: string; last_name: string; email: string | null }>() : null,
    deal.company_id
      ? db.prepare("SELECT label, value FROM tax_ids WHERE owner_type = 'company' AND owner_id = ? AND show_on_invoice = 1 ORDER BY position").bind(deal.company_id).all<{ label: string; value: string }>()
      : null,
    db.prepare("SELECT id FROM invoice_templates WHERE is_default = 1 AND archived_at IS NULL").first<{ id: string }>(),
    db.prepare("SELECT id FROM tax_rates WHERE is_default = 1 AND archived_at IS NULL").first<{ id: string }>(),
    defaultBankAccount(db, profile.id, deal.currency),
    db.prepare("SELECT id FROM payment_links WHERE enabled = 1 AND archived_at IS NULL ORDER BY name").all<{ id: string }>(),
    getTimeZone(db),
    loadDealProducts(db, deal.id),
  ]);
  const billTo: BillTo = {
    name: company?.name ?? [contact?.first_name, contact?.last_name].filter(Boolean).join(" "),
    contactName: [contact?.first_name, contact?.last_name].filter(Boolean).join(" "),
    email: contact?.email ?? "",
    address: [company?.address, company?.country].filter(Boolean).join("\n"),
    taxIds: companyTaxIds?.results ?? [],
  };
  const payment: PaymentMethodChoice = { bankAccountIds: bank ? [bank.id] : [], paymentLinkIds: links.results.map((l) => l.id) };
  // v3 differs: draft dates use the workspace's day, as send does, so a draft sent at once never falls due before its issue date.
  const today = todayInZone(timeZone);
  return {
    deal,
    businessId: profile.id,
    templateId: template?.id ?? "template-standard",
    billTo,
    payment,
    issueDate: today,
    dueDate: addDays(today, profile.termsDays),
    pocFeeMinor: pocFee?.feeMinor ?? null,
    ...(pocFee ? { lines: [pocFeeLine(deal.name, pocFee, defaultRate?.id)], pocCreditInvoiceId: null } : await withPocFeeCredit(db, deal, profile.id, dealLines(deal, products.results, defaultRate?.id))),
  };
}

/** One line per product, as priced on the deal (mock products, frame 6); without products, one for the deal. */
function dealLines(deal: { name: string; amount: number }, products: DealProductRow[], defaultRateId: string | undefined): LineInput[] {
  return products.length > 0
    ? products.map((p) => ({
        description: p.name,
        quantityMilli: p.quantity_milli,
        unitPriceMinor: p.unit_price_minor,
        taxRateIds: p.tax_rate_id ? [p.tax_rate_id] : [],
        discountBp: p.discount_bp,
        discountMinor: p.discount_minor,
      }))
    : [{ description: deal.name, quantityMilli: 1000, unitPriceMinor: deal.amount, taxRateIds: defaultRateId ? [defaultRateId] : [] }];
}

/** "Proof of concept: Riverbend fleet renewal, 1 Dec 2026 to 30 Dec 2026", once, at the fee, with the default tax rate. */
const pocFeeLine = (dealName: string, poc: PocFee, defaultRateId: string | undefined): LineInput => ({
  description: `Proof of concept: ${dealName}, ${formatDate(poc.startDate)} to ${formatDate(poc.endDate)}`,
  quantityMilli: 1000,
  unitPriceMinor: poc.feeMinor,
  taxRateIds: defaultRateId ? [defaultRateId] : [],
});

/**
 * From and Currency for a saved draft: what the body asks for, checked, else what the draft has. A credit note
 * mirrors the invoice it credits, so it keeps that invoice's profile and currency whatever the body says.
 */
async function draftIssuer(db: D1Database, invoice: InvoiceRow, body: { businessId?: string; currency?: string }): Promise<{ businessId: string | null; currency: string }> {
  if (invoice.kind === "credit_note") return { businessId: invoice.business_id, currency: invoice.currency };
  let businessId = invoice.business_id;
  if (body.businessId !== undefined && body.businessId !== invoice.business_id) {
    const profile = await db.prepare("SELECT id FROM business_profiles WHERE id = ? AND archived_at IS NULL").bind(body.businessId).first<{ id: string }>();
    if (!profile) throw new AppError(400, "unknown_business", "That business profile no longer exists. Pick another.");
    businessId = profile.id;
  }
  const currency = body.currency ?? invoice.currency;
  if (currency !== invoice.currency) await assertEnabledCurrency(db, currency);
  return { businessId, currency };
}

/** Strict CSP for invoice HTML: no script at all, images only from data: URLs, fonts from our own origin. */
/**
 * Queues the delivery job for a pending delivery whose link was just replaced. A failed queue call is already
 * recorded by queueDelivery as a failed delivery; only a failure to record even that is caught here and logged,
 * since the new link exists and is the reply. That delivery stays pending with no job queued for its link, which
 * the cron's reconciler marks failed once its window passes.
 */
async function queueReplacementDelivery(env: Env, invoiceId: string, viewToken: string): Promise<void> {
  try {
    await queueDelivery(env, invoiceId, viewToken);
  } catch (error) {
    console.error(JSON.stringify({ level: "error", invoiceId, message: error instanceof Error ? error.message : String(error) }));
  }
}

export const INVOICE_HTML_HEADERS = {
  "Content-Type": "text/html; charset=utf-8",
  "Content-Security-Policy": "default-src 'none'; img-src data:; style-src 'unsafe-inline'; font-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "Cache-Control": "no-store",
  "X-Robots-Tag": "noindex",
};

export const invoiceRoutes = new Hono<AppEnv>()
  .use("*", requireUser)

  .get("/", async (c) => {
    const status = (STATUS_FILTERS as readonly string[]).includes(c.req.query("status") ?? "") ? (c.req.query("status") as (typeof STATUS_FILTERS)[number]) : "all";
    const offset = Math.max(0, Number.parseInt(c.req.query("offset") ?? "0", 10) || 0);
    const dealId = c.req.query("deal");
    const scope = await ownerScope(c);
    const where: string[] = [];
    const binds: (string | number)[] = [];
    const today = todayIso();
    if (status === "overdue") {
      where.push("i.kind = 'invoice' AND i.status = 'sent' AND i.due_date < ?");
      binds.push(today);
    } else if (status !== "all") {
      where.push("i.status = ?");
      binds.push(status);
    }
    if (dealId) {
      where.push("i.deal_id = ?");
      binds.push(dealId);
    }
    if (scope) {
      const visible = visibleFilter(scope, "deals", "d");
      where.push(visible.sql.replace(/^ AND /, ""));
      binds.push(...visible.binds);
    }
    const whereSql = where.length ? where.join(" AND ") : "1 = 1";
    const [{ results }, total] = await Promise.all([
      c.env.DB.prepare(
        `SELECT i.*, d.name AS deal_name FROM invoices i LEFT JOIN deals d ON d.id = i.deal_id
          WHERE ${whereSql}
          ORDER BY CASE WHEN i.number IS NULL THEN 0 ELSE 1 END, i.created_at DESC LIMIT ? OFFSET ?`,
      )
        .bind(...binds, PAGE + 1, offset)
        .all<InvoiceRow & { deal_name: string | null }>(),
      firstPageTotal(c.env.DB, offset === 0, "invoices i LEFT JOIN deals d ON d.id = i.deal_id", whereSql, binds),
    ]);
    return c.json({
      invoices: results.slice(0, PAGE).map((r) => invoiceJson(r, null, { dealName: r.deal_name })),
      nextOffset: results.length > PAGE ? offset + PAGE : null,
      total,
    });
  })

  // Issued invoices and credit notes for the books (design §7): Admin, Manager and Accounts, plus Sales within
  // their own deals when own-records is on. Drafts are left out: they have no number and aren't records yet.
  .get("/export.csv", requireRole("admin", "manager", "sales", "accounts"), async (c) => {
    const visible = visibleFilter(await ownerScope(c), "deals", "d");
    const { results } = await c.env.DB.prepare(
      `SELECT i.*, d.name AS deal_name, cr.number AS credits_number FROM invoices i
         LEFT JOIN deals d ON d.id = i.deal_id
         LEFT JOIN invoices cr ON cr.id = i.credits_invoice_id
        WHERE i.number IS NOT NULL${visible.sql}
        ORDER BY i.kind, i.number LIMIT ${MAX_EXPORT_ROWS}`,
    )
      .bind(...visible.binds)
      .all<InvoiceRow & { deal_name: string | null; credits_number: string | null }>();
    const header = ["Number", "Kind", "Status", "Issue date", "Due date", "Customer", "Customer email", "Deal", "Currency", "Subtotal", "Tax", "Total", "Paid on", "Credits"];
    const rows = results.map((r) => {
      const billTo = JSON.parse(r.bill_to) as BillTo;
      return [
        r.number,
        r.kind === "credit_note" ? "Credit note" : "Invoice",
        r.status === "sent" && isOverdue(r) ? "overdue" : r.status,
        r.issue_date,
        r.due_date,
        billTo.name,
        billTo.email,
        r.deal_name ?? "",
        r.currency,
        majorAmount(r.subtotal_minor, r.currency),
        majorAmount(r.tax_minor, r.currency),
        majorAmount(r.total_minor, r.currency),
        r.paid_at?.slice(0, 10) ?? "",
        r.credits_number ?? "",
      ];
    });
    const actor = c.get("user");
    // Who took the books out and how many rows; never the data itself.
    await auditStatement(c.env.DB, { actorId: actor.id, action: "export.downloaded", objectType: "invoices", detail: { rows: rows.length } }).run();
    return c.body(toCsv(header, rows), 200, {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="invoices-${todayIso()}.csv"`,
      "Cache-Control": "no-store",
    });
  })

  .post("/", INVOICE_WRITERS, async (c) => {
    const { dealId } = await parseJson(c, z.object({ dealId: z.string().max(40) }));
    const draft = await draftFromDeal(c, dealId);
    await assertEnabledCurrency(c.env.DB, draft.deal.currency);
    const actor = c.get("user");
    const id = newId();
    const now = nowIso();
    // Only while the deal's profile is still live: one deleted since the read above has moved the deal, and a
    // draft on an archived profile could never be sent.
    const [created] = await c.env.DB.batch([
      c.env.DB.prepare(
        `INSERT INTO invoices (id, kind, status, business_id, template_id, deal_id, poc_credit_invoice_id, company_id, contact_id, currency, issue_date, due_date, bill_to, payment_methods, created_at, updated_at, created_by, updated_by)
         SELECT ?, 'invoice', 'draft', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
          WHERE EXISTS (SELECT 1 FROM business_profiles WHERE id = ? AND archived_at IS NULL)
            AND NOT EXISTS (SELECT 1 FROM invoices WHERE ? IS NOT NULL AND poc_credit_invoice_id = ? AND status != 'void')`,
      ).bind(id, draft.businessId, draft.templateId, draft.deal.id, draft.pocCreditInvoiceId, draft.deal.company_id, draft.deal.primary_contact_id, draft.deal.currency, draft.issueDate, draft.dueDate, JSON.stringify(draft.billTo), JSON.stringify(draft.payment), now, now, actor.id, actor.id, draft.businessId, draft.pocCreditInvoiceId, draft.pocCreditInvoiceId),
      auditStatementAfterChange(c.env.DB, { actorId: actor.id, action: "invoice.created", objectType: "invoice", objectId: id, detail: { dealId } }),
      ...(await replaceLinesStatements(c.env.DB, id, draft.lines, { sql: "EXISTS (SELECT 1 FROM invoices WHERE id = ?)", binds: [id] }, draft.pocCreditInvoiceId ? { invoiceId: draft.pocCreditInvoiceId, currency: draft.deal.currency, businessId: draft.businessId } : null)),
    ]);
    if (created!.meta.changes === 0) throw new AppError(409, "stale", "This deal's invoices changed. Reload and try again.");
    return c.json({ invoice: await fullJson(c, await loadInvoice(c.env.DB, id)) }, 201);
  })

  // The PoC invoice (mock poc-invoice, frame 2): one per deal while it lives. Asking again returns the one there is.
  .post("/poc", INVOICE_WRITERS, async (c) => {
    const { dealId } = await parseJson(c, z.object({ dealId: z.string().max(40) }));
    const draft = await draftFromDeal(c, dealId, "poc");
    const existing = await livePocInvoice(c.env.DB, draft.deal.id);
    if (existing) return c.json({ invoice: await fullJson(c, await loadInvoice(c.env.DB, existing.id)) });
    await assertEnabledCurrency(c.env.DB, draft.deal.currency);
    const actor = c.get("user");
    const id = newId();
    const now = nowIso();
    // The header goes in only while the deal has no live PoC invoice and its profile is live, so two clicks at once
    // make one draft; the audit row and lines follow only this request's header.
    const [created] = await c.env.DB.batch([
      c.env.DB.prepare(
        `INSERT INTO invoices (id, kind, status, business_id, template_id, deal_id, poc_deal_id, company_id, contact_id, currency, issue_date, due_date, bill_to, payment_methods, created_at, updated_at, created_by, updated_by)
         SELECT ?, 'invoice', 'draft', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
          WHERE EXISTS (SELECT 1 FROM business_profiles WHERE id = ? AND archived_at IS NULL)
            AND NOT EXISTS (SELECT 1 FROM invoices WHERE poc_deal_id = ? AND status != 'void')
            AND EXISTS (SELECT 1 FROM deal_pocs WHERE deal_id = ? AND fee_minor = ?)
            AND EXISTS (SELECT 1 FROM deals WHERE id = ? AND currency = ? AND outcome = 'open' AND archived_at IS NULL)`,
      ).bind(id, draft.businessId, draft.templateId, draft.deal.id, draft.deal.id, draft.deal.company_id, draft.deal.primary_contact_id, draft.deal.currency, draft.issueDate, draft.dueDate, JSON.stringify(draft.billTo), JSON.stringify(draft.payment), now, now, actor.id, actor.id, draft.businessId, draft.deal.id, draft.deal.id, draft.pocFeeMinor, draft.deal.id, draft.deal.currency),
      auditStatementAfterChange(c.env.DB, { actorId: actor.id, action: "invoice.created", objectType: "invoice", objectId: id, detail: { dealId, poc: true } }),
      ...(await replaceLinesStatements(c.env.DB, id, draft.lines, { sql: "EXISTS (SELECT 1 FROM invoices WHERE id = ?)", binds: [id] })),
    ]);
    if (created!.meta.changes === 0) {
      const other = await livePocInvoice(c.env.DB, draft.deal.id);
      if (other) return c.json({ invoice: await fullJson(c, await loadInvoice(c.env.DB, other.id)) });
      // The fee, the deal's currency or state changed while the draft was made, or the profile went.
      throw new AppError(409, "stale", "This deal or its business profile changed. Reload and try again.");
    }
    return c.json({ invoice: await fullJson(c, await loadInvoice(c.env.DB, id)) }, 201);
  })

  .get("/:id", async (c) => c.json({ invoice: await fullJson(c, await visibleInvoice(c, true)) }))

  .get("/:id/preview", async (c) => {
    const invoice = await visibleInvoice(c, true);
    // The app shows this page in a sandboxed iframe, so only our own origin may frame it. The public /i view
    // keeps frame-ancestors 'none'.
    const headers = {
      ...INVOICE_HTML_HEADERS,
      "Content-Security-Policy": INVOICE_HTML_HEADERS["Content-Security-Policy"].replace("frame-ancestors 'none'", "frame-ancestors 'self'"),
      // It may carry the company seal: never kept by a shared cache, only by nobody.
      "Cache-Control": "private, no-store",
    };
    // The seal shows here, as in the mock, to signed-in people who can open this invoice (visibleInvoice above).
    // The app's frame is as wide as the paper, so it says whether the window is a phone (see PhoneRules).
    const phoneRules = c.req.query("phone") === "1" ? "always" : "never";
    return new Response(renderInvoiceHtml(await invoiceView(c.env, invoice, await loadLines(c.env.DB, invoice.id), { withSeal: true }), { phoneRules }), { headers });
  })

  // What the paper prints around the lines, for the in-paper editor of a draft: seller, bill-to, template. The seal
  // is never in this JSON; drafts have none and the editor shows the placeholder.
  .get("/:id/paper", async (c) => {
    const invoice = await visibleInvoice(c);
    // ?business=: a draft being edited shows the From picked in the editor before it's saved. Sent invoices
    // always show their own.
    const business = c.req.query("business");
    const issuer = invoice.status === "draft" && business ? business : invoice.business_id;
    if (issuer !== invoice.business_id && issuer) await assertLiveProfile(c.env.DB, issuer);
    const view = await invoiceView(c.env, { ...invoice, business_id: issuer }, await loadLines(c.env.DB, invoice.id));
    return c.json({ paper: { ...view, seal: null } }, 200, { "Cache-Control": "private, no-store" });
  })

  .put("/:id", INVOICE_WRITERS, async (c) => {
    const body = await parseJson(c, DraftBody, DRAFT_JSON_BYTES);
    const invoice = await visibleInvoice(c);
    if (invoice.status !== "draft") throw new AppError(409, "not_draft", "A sent invoice can't be changed. Issue a credit note and a new invoice instead.");
    if (invoice.version !== body.version) throw new AppError(409, "stale", "This invoice changed since you opened it. Reload and try again.");
    if (body.dueDate < invoice.issue_date) throw new AppError(400, "due_before_issue", "The due date can't be before the issue date.");
    const template = await c.env.DB.prepare("SELECT 1 AS yes FROM invoice_templates WHERE id = ? AND archived_at IS NULL").bind(body.templateId).first();
    if (!template) throw new AppError(400, "unknown_template", "That template no longer exists. Pick another.");
    const issuer = await draftIssuer(c.env.DB, invoice, body);
    const takesPocOff = body.lines.some((l) => l.pocCreditLineId);
    const pocFeeMinor = invoice.poc_deal_id ? await assertBillsPocFee(c.env.DB, invoice.poc_deal_id, body.lines) : null;
    // The PoC fee is in the deal's currency, and a deal invoice takes it off in that same currency.
    if ((invoice.poc_deal_id || takesPocOff) && issuer.currency !== invoice.currency) {
      throw new AppError(409, "poc_currency", "This invoice bills or takes off a PoC fee, so it stays in the deal's currency.");
    }
    const actor = c.get("user");
    const now = nowIso();
    const saveId = newId();
    const [update] = await c.env.DB.batch([
      c.env.DB.prepare(
        `UPDATE invoices SET template_id = ?, business_id = ?, currency = ?, due_date = ?, bill_to = ?, payment_methods = ?, notes = ?, apply_seal = ?,
                version = version + 1, updated_at = ?, updated_by = ?, save_id = ?, poc_credit_invoice_id = CASE WHEN ? THEN poc_credit_invoice_id END
          WHERE id = ? AND status = 'draft' AND version = ? AND EXISTS (SELECT 1 FROM business_profiles WHERE id = ? AND archived_at IS NULL)
            AND (poc_deal_id IS NULL OR EXISTS (SELECT 1 FROM deal_pocs WHERE deal_id = invoices.poc_deal_id AND fee_minor = ?))`,
      ).bind(
        body.templateId,
        issuer.businessId,
        issuer.currency,
        body.dueDate,
        JSON.stringify(body.billTo),
        JSON.stringify(body.paymentMethods),
        body.notes,
        body.applySeal ? 1 : 0,
        now,
        actor.id,
        saveId,
        // With its PoC fee lines removed, the draft no longer takes that PoC invoice off, so another one may.
        takesPocOff ? 1 : 0,
        invoice.id,
        body.version,
        // The From picked must still be live: a profile deleted since draftIssuer checked it is refused.
        issuer.businessId,
        pocFeeMinor,
      ),
      // Applied only if the guarded update above did: it stamped this save's own id.
      ...(await replaceLinesStatements(c.env.DB, invoice.id, body.lines, {
        sql: "EXISTS (SELECT 1 FROM invoices WHERE id = ? AND save_id = ?)",
        binds: [invoice.id, saveId],
      }, invoice.poc_credit_invoice_id ? { invoiceId: invoice.poc_credit_invoice_id, currency: issuer.currency, businessId: issuer.businessId } : null)),
    ]);
    if (update!.meta.changes === 0) throw new AppError(409, "stale", "This invoice changed since you opened it. Reload and try again.");
    return c.json({ invoice: await fullJson(c, await loadInvoice(c.env.DB, invoice.id)) });
  })

  // Drafts have no number, so deleting one leaves no gap.
  .delete("/:id", INVOICE_WRITERS, async (c) => {
    const invoice = await visibleInvoice(c);
    if (invoice.status !== "draft") throw new AppError(409, "not_draft", "Only drafts can be deleted. Issue a credit note instead.");
    const actor = c.get("user");
    // Each statement holds only while it is still a draft: one sent (or submitted) since the read above keeps its lines.
    const [, deleted] = await c.env.DB.batch([
      c.env.DB.prepare("DELETE FROM invoice_lines WHERE invoice_id = ? AND EXISTS (SELECT 1 FROM invoices WHERE id = ? AND status = 'draft')").bind(invoice.id, invoice.id),
      c.env.DB.prepare("DELETE FROM invoices WHERE id = ? AND status = 'draft'").bind(invoice.id),
      auditStatementAfterChange(c.env.DB, { actorId: actor.id, action: "invoice.draft_deleted", objectType: "invoice", objectId: invoice.id }),
    ]);
    if (deleted!.meta.changes !== 1) throw new AppError(409, "not_draft", "Only drafts can be deleted. Issue a credit note instead.");
    return c.json({ ok: true });
  })

  .post("/:id/send", INVOICE_WRITERS, async (c) => {
    const { version } = await parseJson(c, z.object({ version: z.number().int() }));
    const invoice = await visibleInvoice(c);
    // Approval is decided on this read, and sendInvoice sends only the version the client names. The two must be the
    // same draft: otherwise an edit landing in between could send, without approval, a total that needs it.
    if (invoice.version !== version) throw new AppError(409, "stale", "This invoice changed since you opened it. Reload and try again.");
    // When the approval rule applies, the draft waits for approval and gets its number only at the end.
    if (await approvalRequired(c.env.DB, invoice)) {
      // Only a draft is sent for approval. Checked before the hold is touched: a repeated Send on an invoice already
      // waiting must leave its hold alone, or the last approval would email the customer uncounted.
      if (invoice.status !== "draft") throw new AppError(409, "not_draft", "Only a draft can be sent for approval.");
      // The submitter's send, held while it waits: the last approval emails the customer with no one left to refuse.
      // Held under this round's id (the version the submit gives the invoice): two Sends of one draft can't both
      // take it (the second gets 409), and neither one's failure can free the other's.
      const giveBack = await takeSend(c.env.DB, c.get("user").id, "invoice", approvalSendId(invoice.id, version + 1));
      let submitted: InvoiceRow;
      try {
        submitted = await submitForApproval(c.env, invoice.id, version, c.get("user").id);
      } catch (error) {
        // Given back only when this round never started: once it did, its last approval still emails the customer.
        // The submit bumps the version, so a draft still at the version read is one this submit never changed.
        await giveBackUnlessCommitted(error, giveBack, async () => {
          const now = await c.env.DB.prepare("SELECT status, version FROM invoices WHERE id = ?").bind(invoice.id).first<{ status: string; version: number }>();
          return now?.status === "draft" && now.version === version;
        });
        throw error;
      }
      return c.json({ invoice: await fullJson(c, submitted) });
    }
    let delivered: InvoiceRow;
    const giveBack = await takeSend(c.env.DB, c.get("user").id, "invoice");
    try {
      const { invoice: sent, viewToken } = await sendInvoice(c.env, invoice.id, version, c.get("user").id);
      delivered = await afterSend(c.env, sent, viewToken);
    } catch (error) {
      // Numbered and sent, but a step after the commit failed: still queue the email (or record why not).
      if (!(error instanceof SendCommittedError)) {
        await giveBack();
        throw error;
      }
      delivered = await deliverCommittedSend(c.env, error);
    }
    // Numbered and sent by now: a failure building the reply is SENT_NOT_SHOWN, so the app reloads the invoice.
    return c.json({ invoice: await showSentInvoice(delivered.id, () => fullJson(c, delivered)) });
  })

  // Approvers act on their step whatever their role; the permission is checked against the route.
  .post("/:id/approve", async (c) => {
    const { note } = await parseJson(c, z.object({ note: z.string().trim().max(1000).default("") }));
    const invoice = await visibleInvoice(c, true);
    const user = c.get("user");
    const approved = await approveInvoice(c.env, invoice.id, { id: user.id, name: user.name, email: user.email }, note);
    // An approval that completed the route has numbered and sent the invoice: a failure building that reply is
    // SENT_NOT_SHOWN, as on Send. An approval that sent nothing answers as any other request.
    if (approved.number === null) return c.json({ invoice: await fullJson(c, approved) });
    return c.json({ invoice: await showSentInvoice(approved.id, () => fullJson(c, approved)) });
  })
  // The sender takes it back to a draft while it waits (the mock's Withdraw).
  .post("/:id/withdraw", INVOICE_WRITERS, async (c) => {
    const invoice = await visibleInvoice(c);
    return c.json({ invoice: await fullJson(c, await withdrawInvoice(c.env, invoice.id, c.get("user").id)) });
  })
  .post("/:id/return", async (c) => {
    const { note } = await parseJson(c, z.object({ note: z.string().trim().min(1, "Say what needs changing.").max(1000) }));
    const invoice = await visibleInvoice(c, true);
    return c.json({ invoice: await fullJson(c, await returnInvoice(c.env, invoice.id, c.get("user").id, note)) });
  })

  // The stored PDF; never rendered on request (design §9).
  .get("/:id/pdf", async (c) => {
    const invoice = await visibleInvoice(c);
    const res = await storedPdfResponse(c.env, invoice);
    if (!res) throw new AppError(404, "no_pdf", "The PDF isn't ready yet. It's made when the invoice is emailed.");
    return res;
  })

  // Email it again (after "Email not delivered", or on request). The view link is replaced: the old one stops working.
  .post("/:id/resend", INVOICE_WRITERS, async (c) => {
    const invoice = await visibleInvoice(c);
    if (!invoice.number) throw new AppError(409, "not_sent", "Send the invoice first.");
    // Taken for good once the link is replaced: a queue failure after that still leaves Email again to retry.
    const giveBack = await takeSend(c.env.DB, c.get("user").id, "invoice");
    const viewToken = randomToken();
    // Refused while the current email may be on its way (a live claim by its job), as for a new view link: that
    // email's link would die on arrival and the customer would get two. Checked in the same statement that replaces
    // it. A stale claim (its consumer can no longer be running) is cleared here instead.
    const viewTokenHash = await sha256Hex(viewToken);
    const replaced = await c.env.DB.prepare(
      `UPDATE invoices SET view_token_hash = ?, delivery_status = 'pending', delivery_error = '', delivery_pending_since = ?, delivery_pending_for = ?,
              delivery_queued_at = NULL, delivery_claim_id = NULL, delivery_claimed_at = NULL
        WHERE id = ? AND ${DELIVERY_NOT_IN_PROGRESS}`,
    )
      .bind(viewTokenHash, nowIso(), viewTokenHash, invoice.id, claimStaleCutoff())
      .run();
    if (replaced.meta.changes === 0) {
      await giveBack();
      throw deliveryInProgress();
    }
    // A queue failure is recorded as "Email not delivered" (Email again stays available), as on Send. Unlike
    // Send, nothing else happened on this request, so it is answered as an error rather than a success.
    // The old link is already gone, so every failure from here on answers EMAIL_NOT_QUEUED, which makes the page
    // reload the invoice; a database error inside queueDelivery is left for the reconciler to settle.
    let queued = false;
    try {
      queued = await queueDelivery(c.env, invoice.id, viewToken);
    } catch (error) {
      console.error(JSON.stringify({ level: "error", route: "invoices.resend", message: error instanceof Error ? error.message : String(error) }));
    }
    if (!queued) throw new AppError(503, EMAIL_NOT_QUEUED, "The email could not be queued. Try Email again.");
    return c.json({ invoice: await fullJson(c, await loadInvoice(c.env.DB, invoice.id)) });
  })

  // A new public link (shown once, to copy); the previous one stops working. A delivery job still waiting then
  // carries a dead link and does nothing (deliverInvoice), so while the delivery is pending a replacement job
  // carrying the new link is queued here; if that fails, queueDelivery marks the delivery failed (Email again).
  // Once that job has claimed the delivery the email may already be on its way with the current link, so the link
  // is not replaced then (409 delivery_in_progress) until the job records its outcome, moments later, or its claim
  // goes stale (CLAIM_STALE_AFTER_MS), which this clears.
  .post("/:id/view-link", INVOICE_WRITERS, async (c) => {
    const invoice = await visibleInvoice(c);
    if (!invoice.number) throw new AppError(409, "not_sent", "Send the invoice first.");
    const viewToken = randomToken();
    const actor = c.get("user");
    // Claimed or not, and pending or not, are read in the same statement that replaces the link: a job claiming
    // meanwhile makes this match nothing, and a job finishing meanwhile can't leave a pending delivery without a
    // job for the new link. The queued mark belongs to the old link. The audit row is written only on a change.
    // The window (and the link it is for, delivery_pending_for) restarts only while pending.
    const viewTokenHash = await sha256Hex(viewToken);
    const [rotated] = await c.env.DB.batch([
      c.env.DB.prepare(
        `UPDATE invoices SET view_token_hash = ?, delivery_queued_at = NULL, delivery_claim_id = NULL, delivery_claimed_at = NULL,
                delivery_pending_since = CASE WHEN delivery_status = 'pending' THEN ? ELSE delivery_pending_since END,
                delivery_pending_for = CASE WHEN delivery_status = 'pending' THEN ? ELSE delivery_pending_for END
          WHERE id = ? AND ${DELIVERY_NOT_IN_PROGRESS} RETURNING delivery_status`,
      ).bind(viewTokenHash, nowIso(), viewTokenHash, invoice.id, claimStaleCutoff()),
      auditStatementAfterChange(c.env.DB, { actorId: actor.id, action: "invoice.view_link_created", objectType: "invoice", objectId: invoice.id }),
    ]);
    const rotatedRows = rotated!.results as { delivery_status: string | null }[];
    if (rotatedRows.length === 0) throw deliveryInProgress();
    const deliveryPending = rotatedRows[0]!.delivery_status === "pending";
    if (deliveryPending) await queueReplacementDelivery(c.env, invoice.id, viewToken);
    return c.json({ url: `${c.env.APP_ORIGIN}${viewPath(viewToken)}` });
  })
  .delete("/:id/view-link", INVOICE_WRITERS, async (c) => {
    const invoice = await visibleInvoice(c);
    const actor = c.get("user");
    await c.env.DB.batch([
      // A pending delivery's queued job carries the revoked link and will do nothing (deliverInvoice): clearing
      // its queued mark lets the reconciler mark it failed once its window passes, so Email again shows. Revoking is
      // never refused, even while a job is mailing the link (claimed). Its claim is kept, so no new link's job can
      // mail until that job exits: it looks at the link once more right before mailing, stops when it is gone, and
      // never records a revoked link's email as sent (every outcome is guarded on the link too).
      c.env.DB.prepare("UPDATE invoices SET view_token_hash = NULL, delivery_queued_at = NULL WHERE id = ?").bind(invoice.id),
      auditStatement(c.env.DB, { actorId: actor.id, action: "invoice.view_link_revoked", objectType: "invoice", objectId: invoice.id }),
    ]);
    return c.json({ ok: true });
  })

  .post("/:id/paid", INVOICE_WRITERS, async (c) => {
    const body = await parseJson(c, PaidBody);
    const invoice = await visibleInvoice(c);
    if (invoice.kind !== "invoice" || invoice.status !== "sent") throw new AppError(409, "not_payable", "Only a sent invoice can be marked paid.");
    // v3 differs: compared with UTC's date, a payment entered just after midnight ahead of UTC (UTC+4 at 00:30) was
    // refused as "in the future"; only a date later than anywhere on Earth is now.
    if (body.paidOn > latestTodayIso()) throw new AppError(400, "future_date", "The payment date can't be in the future.");
    const actor = c.get("user");
    const now = nowIso();
    const [update] = await c.env.DB.batch([
      c.env.DB.prepare("UPDATE invoices SET status = 'paid', paid_at = ?, paid_note = ?, version = version + 1, updated_at = ?, updated_by = ? WHERE id = ? AND status = 'sent'").bind(
        body.paidOn,
        body.note,
        now,
        actor.id,
        invoice.id,
      ),
      auditStatement(c.env.DB, { actorId: actor.id, action: "invoice.paid", objectType: "invoice", objectId: invoice.id, detail: { paidOn: body.paidOn } }),
    ]);
    if (update!.meta.changes === 0) throw new AppError(409, "not_payable", "Only a sent invoice can be marked paid.");
    const paid = await loadInvoice(c.env.DB, invoice.id);
    await emitSafely(c.env, "invoice.paid", async () => ({ invoice: invoiceJson(paid, await loadLines(c.env.DB, paid.id)) }));
    return c.json({ invoice: await fullJson(c, paid) });
  })

  // A draft credit note for the full amount (design §7). Sending it voids the invoice.
  .post("/:id/credit-note", INVOICE_WRITERS, async (c) => {
    const invoice = await visibleInvoice(c);
    if (invoice.kind !== "invoice" || (invoice.status !== "sent" && invoice.status !== "paid")) {
      throw new AppError(409, "not_creditable", "Only a sent or paid invoice can be credited.");
    }
    const findExisting = () => c.env.DB.prepare("SELECT id FROM invoices WHERE credits_invoice_id = ? AND status != 'void'").bind(invoice.id).first<{ id: string }>();
    const existing = await findExisting();
    if (existing) return c.json({ invoice: await fullJson(c, await loadInvoice(c.env.DB, existing.id)) });
    const lines = await loadLines(c.env.DB, invoice.id);
    const creditedLabels = creditNoteTaxLabels(invoice);
    const actor = c.get("user");
    const id = newId();
    const now = nowIso();
    // The workspace's day, matching the issue date send gives it.
    const today = todayInZone(await getTimeZone(c.env.DB));
    // One batch: the header goes in only while no other live credit note exists, so two clicks at once make one
    // draft; its lines, totals and audit row are written only when this request's header is there.
    const mine = "EXISTS (SELECT 1 FROM invoices WHERE id = ?)";
    const [header] = await c.env.DB.batch([
      c.env.DB.prepare(
        `INSERT INTO invoices (id, kind, status, business_id, template_id, deal_id, company_id, contact_id, credits_invoice_id, currency, issue_date, due_date, bill_to, payment_methods, notes, created_at, updated_at, created_by, updated_by)
         SELECT ?, 'credit_note', 'draft', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '{"bankAccountIds":[],"paymentLinkIds":[]}', ?, ?, ?, ?, ?
          WHERE NOT EXISTS (SELECT 1 FROM invoices WHERE credits_invoice_id = ? AND status != 'void')`,
      ).bind(id, invoice.business_id, invoice.template_id, invoice.deal_id, invoice.company_id, invoice.contact_id, invoice.id, invoice.currency, today, today, invoice.bill_to, `Credit for invoice ${invoice.number}.`, now, now, actor.id, actor.id, invoice.id),
      // Same lines with the tax rates they were sent with: the credit mirrors the invoice exactly.
      ...lines.map((l) =>
        c.env.DB.prepare(
          `INSERT INTO invoice_lines (id, invoice_id, position, description, quantity_milli, unit_price_minor, tax_rate_ids, taxes, tax_labels,
                                      discount_bp, discount_minor, discount_off_minor, subtotal_minor, tax_minor, total_minor)
           SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE ${mine}`,
        ).bind(`${id}-${l.position}`, id, l.position, l.description, l.quantity_milli, l.unit_price_minor, l.tax_rate_ids, l.taxes, JSON.stringify(creditedLabels(l)), l.discount_bp, l.discount_minor, l.discount_off_minor, l.subtotal_minor, l.tax_minor, l.total_minor, id),
      ),
      c.env.DB.prepare("UPDATE invoices SET discount_minor = ?, subtotal_minor = ?, tax_minor = ?, total_minor = ?, taxes = ? WHERE id = ?").bind(invoice.discount_minor, invoice.subtotal_minor, invoice.tax_minor, invoice.total_minor, invoice.taxes, id),
      auditStatementAfterChange(c.env.DB, { actorId: actor.id, action: "credit_note.created", objectType: "invoice", objectId: id, detail: { credits: invoice.number } }),
    ]);
    if (!header!.meta.changes) {
      const other = await findExisting();
      if (!other) throw new AppError(409, "busy", "Another credit note was being made at the same moment. Try again.");
      return c.json({ invoice: await fullJson(c, await loadInvoice(c.env.DB, other.id)) });
    }
    return c.json({ invoice: await fullJson(c, await loadInvoice(c.env.DB, id)) }, 201);
  });
