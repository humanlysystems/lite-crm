import { AppError } from "../lib/errors";
import { COMPANY_NAME_KEY, getSetting } from "../settings-repo";
import { type BusinessProfile, DEFAULT_PROFILE_ID_SQL, getBusinessProfile, getInvoiceApproval, getSealMode, getStripeSwitch, needsApproval, sealApplies, sellerName } from "./billing-settings";
import { dataUrl } from "./images";
import type { ApprovedBy, BankAccountBlock, InvoiceView, PartyBlock } from "./render";
import type { SampleIssuer } from "./sample";
import { type TemplateLayout, type TemplateOptions, parseTemplateOptions } from "./templates";
import { type InvoiceTotals, type LineAmounts, type LineDiscount, discountProblem, type TaxAmount, type TaxPart, type TaxRateRef, invoiceTotals, lineAmounts, taxRateLabel } from "./totals";

export type InvoiceStatus = "draft" | "awaiting_approval" | "sent" | "paid" | "void";

export interface InvoiceRow {
  id: string;
  kind: "invoice" | "credit_note";
  number: string | null;
  status: InvoiceStatus;
  template_id: string;
  deal_id: string | null;
  /** Set on the invoice that bills this deal's PoC fee (mock poc-invoice, frame 3). */
  poc_deal_id: string | null;
  poc_credit_invoice_id: string | null;
  company_id: string | null;
  contact_id: string | null;
  credits_invoice_id: string | null;
  currency: string;
  issue_date: string;
  due_date: string;
  bill_to: string;
  payment_methods: string;
  notes: string;
  snapshot: string | null;
  /** The lines' discounts added up; list price = subtotal_minor + discount_minor. */
  discount_minor: number;
  subtotal_minor: number;
  tax_minor: number;
  total_minor: number;
  taxes: string;
  delivery_status: "pending" | "sent" | "failed" | null;
  delivery_error: string;
  view_token_hash: string | null;
  sent_at: string | null;
  paid_at: string | null;
  paid_note: string;
  voided_at: string | null;
  version: number;
  created_at: string;
  updated_at: string;
  created_by: string | null;
  pdf_key: string | null;
  pdf_sha256: string | null;
  apply_seal: number;
  /** The business profile it's issued by. NULL only on rows from before migration 0021: read as the default. */
  business_id: string | null;
  submitted_by: string | null;
  stripe_session_id: string | null;
}

export interface LineRow {
  id: string;
  position: number;
  description: string;
  quantity_milli: number;
  unit_price_minor: number;
  tax_rate_ids: string;
  taxes: string;
  /**
   * JSON {rateId: label}, captured with `taxes` at save (migration 0019). A rate missing from it prints from its
   * parts. NULL on lines saved before labels were recorded; see usedTaxLabels.
   */
  tax_labels: string | null;
  /** On a deal invoice: the sent PoC invoice line this line takes off (migration 0038). */
  poc_credit_line_id: string | null;
  discount_bp: number | null;
  discount_minor: number | null;
  /** What the discount took off at save; subtotal_minor is the line after it. */
  discount_off_minor: number;
  subtotal_minor: number;
  tax_minor: number;
  total_minor: number;
}

export interface BillTo {
  name: string;
  contactName: string;
  email: string;
  address: string;
  taxIds: { label: string; value: string }[];
}

export interface PaymentMethodChoice {
  bankAccountIds: string[];
  paymentLinkIds: string[];
}

/** What Send freezes. A sent invoice is drawn from this alone, never from live settings. */
export interface InvoiceSnapshot {
  seller: InvoiceView["seller"];
  billTo: PartyBlock;
  paymentMethods: InvoiceView["paymentMethods"];
  template: { name: string; layout: TemplateLayout; title: string; options: TemplateOptions };
  creditsNumber: string | null;
  /** Set when an approval route finished; printed beside the seal, or alone when the template shows the approver. */
  approvedBy?: ApprovedBy | null;
  /** Whether the PDF carries the company seal. The seal image itself is never stored here. */
  sealed?: boolean;
  /**
   * The R2 key of the seal in use at Send, so the preview and public page show the same seal as the PDF even
   * after an Admin uploads a new one (old files are kept). Missing on invoices sent before it was recorded.
   */
  sealKey?: string | null;
  /**
   * Each used tax rate's label by rate id, as the Tax column prints it, frozen at Send so renaming a rate later
   * never changes a sent invoice. Missing on invoices sent before it was recorded: those rebuild it from parts.
   */
  taxLabels?: Record<string, string>;
}

export const notFound = () => new AppError(404, "not_found", "Not found.");

/** "Today" for issue and due dates, in UTC. Plan 9b may use the workspace time zone; UTC is unambiguous. */
export const todayIso = (now = new Date()) => now.toISOString().slice(0, 10);
/** Today's date (YYYY-MM-DD) in an IANA time zone, such as the workspace's. */
export const todayInZone = (timeZone: string, now = new Date()) =>
  new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
/**
 * The latest date it is anywhere on Earth right now (UTC+14). A date after this is in the future for everyone, so
 * a person ahead of UTC can still pick their own today (their browser's) without it reading as a future date.
 */
export const latestTodayIso = (now = new Date()) => todayInZone("Pacific/Kiritimati", now);
export function addDays(isoDay: string, days: number): string {
  const d = new Date(`${isoDay}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

export async function loadInvoice(db: D1Database, id: string): Promise<InvoiceRow> {
  const row = await db.prepare("SELECT * FROM invoices WHERE id = ?").bind(id).first<InvoiceRow>();
  if (!row) throw notFound();
  return row;
}

export async function loadLines(db: D1Database, invoiceId: string): Promise<LineRow[]> {
  const { results } = await db.prepare("SELECT * FROM invoice_lines WHERE invoice_id = ? ORDER BY position").bind(invoiceId).all<LineRow>();
  return results;
}

/** The stored `tax_rates.parts` JSON; null when the rate has no parts of its own (see taxPartsOf). */
export function parseTaxParts(raw: string | null): TaxPart[] | null {
  return raw === null ? null : (JSON.parse(raw) as TaxPart[]);
}

/** Live tax rates by id, archived ones included: a draft may still carry a rate archived since. */
export async function taxRatesById(db: D1Database, ids: string[]): Promise<Map<string, TaxRateRef>> {
  if (ids.length === 0) return new Map();
  // One JSON parameter: an invoice of MAX_INVOICE_LINES lines may name more rates than D1's 100 binds.
  const { results } = await db
    .prepare("SELECT id, name, rate_bp, parts FROM tax_rates WHERE id IN (SELECT value FROM json_each(?))")
    .bind(JSON.stringify([...new Set(ids)]))
    .all<{ id: string; name: string; rate_bp: number; parts: string | null }>();
  return new Map(results.map((r) => [r.id, { id: r.id, name: r.name, rateBp: r.rate_bp, parts: parseTaxParts(r.parts) }]));
}

export interface LineInput extends LineDiscount {
  description: string;
  quantityMilli: number;
  unitPriceMinor: number;
  taxRateIds: string[];
  /** The sent PoC invoice line this line takes off; set by the server and sent back unchanged by the editor. */
  pocCreditLineId?: string | null;
}

/** The sent PoC invoice a deal invoice takes off, and the deal invoice's currency and issuer (they must agree). */
export interface PocCreditSource {
  invoiceId: string;
  currency: string;
  /** Null on rows from before business profiles, compared with IS so null matches null. */
  businessId: string | null;
}

/**
 * Why lines taking a PoC fee off can't be saved as priced, or null when they can. Each must name a line of the sent
 * or paid PoC invoice this invoice takes off (`pocCreditInvoiceId`), at most once, and come to exactly that line's
 * amount and taxes negated: a draft reprices its lines at today's rates, so a rate changed since the PoC invoice
 * was sent would take off a different tax than was charged.
 */
export async function pocCreditMismatch(db: D1Database, input: LineInput[], amounts: LineAmounts[], pocCredit: PocCreditSource | null): Promise<string | null> {
  const ids = input.map((l) => l.pocCreditLineId).filter((id): id is string => Boolean(id));
  if (ids.length === 0) return null;
  const changed = "A tax rate or the PoC invoice changed since its fee was taken off. Remove the PoC fee lines and take the amount off by hand.";
  if (!pocCredit || new Set(ids).size !== ids.length) return changed;
  // The ids go in as one JSON parameter: a PoC invoice may have up to MAX_INVOICE_LINES lines, past D1's 100 binds.
  const { results } = await db
    .prepare(
      `SELECT l.id, l.taxes, l.subtotal_minor FROM invoice_lines l JOIN invoices i ON i.id = l.invoice_id
        WHERE i.id = ? AND i.status IN ('sent', 'paid') AND i.currency = ? AND i.business_id IS ? AND l.id IN (SELECT value FROM json_each(?))`,
    )
    .bind(pocCredit.invoiceId, pocCredit.currency, pocCredit.businessId, JSON.stringify(ids))
    .all<{ id: string; taxes: string; subtotal_minor: number }>();
  const source = new Map(results.map((r) => [r.id, r]));
  const matches = input.every((l, i) => {
    if (!l.pocCreditLineId) return true;
    const from = source.get(l.pocCreditLineId);
    const negatedTaxes = JSON.stringify(amounts[i]!.taxes.map((t) => ({ ...t, amountMinor: -t.amountMinor })));
    return from !== undefined && amounts[i]!.subtotalMinor === -from.subtotal_minor && negatedTaxes === JSON.stringify(JSON.parse(from.taxes));
  });
  return matches ? null : changed;
}

/** A stored line's discount as the line input and JSON carry it: null for none. */
export const storedDiscount = (l: Pick<LineRow, "discount_bp" | "discount_minor">) => ({ discountBp: l.discount_bp, discountMinor: l.discount_minor });

/** The most lines one invoice holds: a deal's products plus the lines taking its PoC fee off. Same as web MAX_LINES. */
export const MAX_INVOICE_LINES = 200;

/** Lines priced at current tax rates, as a draft saves them: each line's amounts and the invoice totals. */
export async function draftAmounts(db: D1Database, input: LineInput[]): Promise<{ rates: Map<string, TaxRateRef>; amounts: LineAmounts[]; totals: InvoiceTotals }> {
  for (const line of input) {
    const problem = discountProblem(line);
    if (problem) throw new AppError(400, "bad_discount", problem);
  }
  const rates = await taxRatesById(db, input.flatMap((l) => l.taxRateIds));
  for (const id of input.flatMap((l) => l.taxRateIds)) {
    if (!rates.has(id)) throw new AppError(400, "unknown_tax_rate", "One of the tax rates no longer exists. Pick another.");
  }
  const amounts = input.map((l) => lineAmounts({ ...l, rates: l.taxRateIds.map((id) => rates.get(id)!) }));
  return { rates, amounts, totals: invoiceTotals(amounts) };
}

/**
 * Statements that replace a draft's lines and its totals with amounts worked out from current tax rates.
 * `onlyIf` (SQL plus binds) makes every statement conditional, so they apply only when the batch's guarded
 * draft update did (D1 has no IF inside a batch).
 */
export async function replaceLinesStatements(
  db: D1Database,
  invoiceId: string,
  input: LineInput[],
  onlyIf: { sql: string; binds: unknown[] } = { sql: "1 = 1", binds: [] },
  pocCredit: PocCreditSource | null = null,
): Promise<D1PreparedStatement[]> {
  const { rates, amounts, totals } = await draftAmounts(db, input);
  const mismatch = await pocCreditMismatch(db, input, amounts, pocCredit);
  if (mismatch) throw new AppError(409, "poc_credit_changed", mismatch);
  // The labels come from the same rate rows as the amounts, so the paper never names a rate the amount wasn't
  // worked out at, whatever happens to the rate before Send.
  const labelsPerLine = input.map((l) => taxLabelsFor(l.taxRateIds, rates));
  if (totals.totalMinor < 0) throw new AppError(400, "negative_total", "The total can't be below zero. Lower the amounts taken off.");
  const statements = [db.prepare(`DELETE FROM invoice_lines WHERE invoice_id = ? AND ${onlyIf.sql}`).bind(invoiceId, ...onlyIf.binds)];
  input.forEach((l, i) => {
    const a = amounts[i]!;
    statements.push(
      db
        .prepare(
          `INSERT INTO invoice_lines (id, invoice_id, position, description, quantity_milli, unit_price_minor, tax_rate_ids, taxes, tax_labels, poc_credit_line_id,
                                      discount_bp, discount_minor, discount_off_minor, subtotal_minor, tax_minor, total_minor)
           SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE ${onlyIf.sql}`,
        )
        .bind(
          `${invoiceId}-${i + 1}`,
          invoiceId,
          i + 1,
          l.description,
          l.quantityMilli,
          l.unitPriceMinor,
          JSON.stringify(l.taxRateIds),
          JSON.stringify(a.taxes),
          JSON.stringify(labelsPerLine[i]),
          l.pocCreditLineId ?? null,
          l.discountBp || null,
          l.discountMinor || null,
          a.discountMinor,
          a.subtotalMinor,
          a.taxMinor,
          a.totalMinor,
          ...onlyIf.binds,
        ),
    );
  });
  statements.push(
    db
      .prepare(`UPDATE invoices SET discount_minor = ?, subtotal_minor = ?, tax_minor = ?, total_minor = ?, taxes = ? WHERE id = ? AND ${onlyIf.sql}`)
      .bind(totals.discountMinor, totals.subtotalMinor, totals.taxMinor, totals.totalMinor, JSON.stringify(totals.taxes), invoiceId, ...onlyIf.binds),
  );
  return statements;
}

/** Each rate's label by id, for the rates found; a missing rate gets no label and prints from its parts. */
export function taxLabelsFor(taxRateIds: string[], rates: Map<string, TaxRateRef>): Record<string, string> {
  const labels: Record<string, string> = {};
  for (const id of taxRateIds) {
    const rate = rates.get(id);
    if (rate) labels[id] = taxRateLabel(rate);
  }
  return labels;
}

async function imageDataUrl(files: R2Bucket, key: string | null): Promise<string | null> {
  if (!key) return null;
  const object = await files.get(key);
  return object ? dataUrl(object.httpMetadata?.contentType ?? "image/png", await object.arrayBuffer()) : null;
}

async function sellerBlock(env: Env, profile: BusinessProfile): Promise<InvoiceSnapshot["seller"]> {
  const [companyName, taxIds, logo, icon] = await Promise.all([
    getSetting(env.DB, COMPANY_NAME_KEY),
    env.DB
      .prepare(`SELECT label, value FROM tax_ids WHERE owner_type = 'business' AND COALESCE(business_id, ${DEFAULT_PROFILE_ID_SQL}) = ? AND show_on_invoice = 1 ORDER BY position`)
      .bind(profile.id)
      .all<{ label: string; value: string }>(),
    imageDataUrl(env.FILES, profile.logoKey),
    imageDataUrl(env.FILES, profile.iconKey),
  ]);
  return {
    name: sellerName(profile, companyName),
    legalName: profile.legalName,
    email: profile.billingEmail,
    phone: profile.phone,
    website: profile.website,
    address: profile.address,
    country: profile.country,
    taxIds: taxIds.results,
    logo,
    icon,
  };
}

/**
 * Who a template's sample card is from (src/invoices/sample.ts): the default profile's details, and its default
 * bank account in its default currency, so the card shows the workspace's own seller block and bank rather than
 * made-up ones. No account in that currency prints none, as a real invoice would.
 */
export async function sampleIssuer(env: Env): Promise<SampleIssuer> {
  const profile = await getBusinessProfile(env.DB);
  const [seller, bank] = await Promise.all([
    sellerBlock(env, profile),
    env.DB
      .prepare(
        `SELECT label, holder, bank_name AS bankName, bank_address AS bankAddress, iban, swift, account_number AS accountNumber, routing_code AS routingCode
           FROM bank_accounts WHERE COALESCE(business_id, ${DEFAULT_PROFILE_ID_SQL}) = ? AND currency = ? AND enabled = 1 AND archived_at IS NULL
          ORDER BY is_default DESC, created_at LIMIT 1`,
      )
      .bind(profile.id, profile.defaultCurrency)
      .first<BankAccountBlock>(),
  ]);
  return { seller, currency: profile.defaultCurrency, bankAccounts: bank ? [bank] : [] };
}

/**
 * The ticked bank accounts and payment links, as printed. Only accounts of the invoice's own profile in its
 * currency print: a draft whose From or Currency changed may still list an account picked before.
 */
async function paymentBlock(db: D1Database, choice: PaymentMethodChoice, owner: { businessId: string; currency: string }): Promise<InvoiceSnapshot["paymentMethods"]> {
  const inList = (ids: string[]) => ids.map(() => "?").join(", ");
  const bankAccounts = choice.bankAccountIds.length
    ? (
        await db
          .prepare(
            `SELECT label, holder, bank_name AS bankName, bank_address AS bankAddress, iban, swift, account_number AS accountNumber, routing_code AS routingCode
               FROM bank_accounts WHERE id IN (${inList(choice.bankAccountIds)}) AND archived_at IS NULL
                AND COALESCE(business_id, ${DEFAULT_PROFILE_ID_SQL}) = ? AND currency = ?`,
          )
          .bind(...choice.bankAccountIds, owner.businessId, owner.currency)
          .all<BankAccountBlock>()
      ).results
    : [];
  const paymentLinks = choice.paymentLinkIds.length
    ? (
        await db
          .prepare(`SELECT name, url FROM payment_links WHERE id IN (${inList(choice.paymentLinkIds)}) AND archived_at IS NULL`)
          .bind(...choice.paymentLinkIds)
          .all<{ name: string; url: string }>()
      ).results
    : [];
  return { bankAccounts, paymentLinks };
}

export async function templateFor(db: D1Database, id: string): Promise<InvoiceSnapshot["template"]> {
  const row = await db.prepare("SELECT name, layout, title, options FROM invoice_templates WHERE id = ?").bind(id).first<{ name: string; layout: TemplateLayout; title: string; options: string }>();
  if (!row) throw new AppError(400, "unknown_template", "That template no longer exists. Pick another.");
  return { name: row.name, layout: row.layout, title: row.title, options: parseTemplateOptions(row.options) };
}

/**
 * Everything Send freezes, built from today's settings. Also what a draft preview shows. `purpose` only changes
 * what happens to an old line whose tax rate changed since it was saved: Send refuses, a preview prints that
 * line's tax from its stored parts (see usedTaxLabels).
 */
export async function buildSnapshot(env: Env, invoice: InvoiceRow, purpose: TaxLabelPurpose = "preview"): Promise<InvoiceSnapshot> {
  const billTo = JSON.parse(invoice.bill_to) as BillTo;
  const profile = await getBusinessProfile(env.DB, invoice.business_id);
  const [seller, paymentMethods, template, credited] = await Promise.all([
    sellerBlock(env, profile),
    paymentBlock(env.DB, JSON.parse(invoice.payment_methods) as PaymentMethodChoice, { businessId: profile.id, currency: invoice.currency }),
    templateFor(env.DB, invoice.template_id),
    invoice.credits_invoice_id
      ? env.DB.prepare("SELECT number, snapshot FROM invoices WHERE id = ?").bind(invoice.credits_invoice_id).first<{ number: string | null; snapshot: string | null }>()
      : null,
  ]);
  // A credit note copies the credited invoice's amounts, so its labels come from that invoice's frozen snapshot,
  // for lines that still mirror the credited ones (see legacyCreditNoteTaxLabels).
  const labelsFromCreditedInvoice =
    invoice.kind === "credit_note" && credited && invoice.credits_invoice_id
      ? legacyCreditNoteTaxLabels(credited, await loadLines(env.DB, invoice.credits_invoice_id))
      : null;
  const taxLabels = await usedTaxLabels(env.DB, invoice.id, purpose, labelsFromCreditedInvoice);
  return {
    seller,
    billTo: { name: billTo.name, contactName: billTo.contactName, email: billTo.email, address: billTo.address, taxIds: billTo.taxIds },
    paymentMethods,
    template,
    creditsNumber: credited?.number ?? null,
    taxLabels,
  };
}

/**
 * Labels for a credit note's lines, which copy the credited invoice's amounts: the labels that invoice was sent
 * with (its snapshot), never today's rates. An invoice sent before labels were frozen gives none ({}), so the
 * credit note prints its parts, as that invoice did, and Send has nothing to check against today's rates.
 */
export function creditNoteTaxLabels(credited: Pick<InvoiceRow, "snapshot">): (line: Pick<LineRow, "tax_rate_ids">) => Record<string, string> {
  const sentLabels = credited.snapshot ? ((JSON.parse(credited.snapshot) as InvoiceSnapshot).taxLabels ?? {}) : {};
  return (line) => {
    const labels: Record<string, string> = {};
    for (const id of JSON.parse(line.tax_rate_ids) as string[]) if (sentLabels[id] !== undefined) labels[id] = sentLabels[id];
    return labels;
  };
}

/**
 * Labels for a credit-note line saved before labels were stored with it (tax_labels NULL). Borrowed from the
 * credited invoice's snapshot only while the line still mirrors the credited line at the same position: same
 * rates and the very same stored taxes. A draft re-saved at a since-edited rate before migration 0019 holds taxes
 * worked out at today's rate, so the credited label would contradict them; such a line gets no label and the
 * paper prints its stored parts. Credit notes are never refused for this: their amounts are what they hold.
 */
export function legacyCreditNoteTaxLabels(
  credited: Pick<InvoiceRow, "snapshot">,
  creditedLines: readonly LineRow[],
): (line: LineRow) => Record<string, string> {
  const labelsAsSent = creditNoteTaxLabels(credited);
  const creditedByPosition = new Map(creditedLines.map((line) => [line.position, line]));
  return (line) => {
    const mirrored = creditedByPosition.get(line.position);
    if (!mirrored || !sameStoredTaxes(line, mirrored)) return {};
    return labelsAsSent(line);
  };
}

function sameStoredTaxes(line: LineRow, creditedLine: LineRow): boolean {
  return (
    sameJson(line.tax_rate_ids, creditedLine.tax_rate_ids) &&
    sameJson(line.taxes, creditedLine.taxes) &&
    line.tax_minor === creditedLine.tax_minor
  );
}

/** Compared parsed, so a difference in JSON spacing between writers never counts as a change. */
const sameJson = (a: string, b: string) => JSON.stringify(JSON.parse(a)) === JSON.stringify(JSON.parse(b));

export type TaxLabelPurpose = "send" | "preview";

export const paymentDetailsChangedSinceSubmit = () =>
  new AppError(409, "payment_details_changed", "A bank account or payment link on this invoice changed after it was sent for approval, so it needs approving again.");

/**
 * For an invoice awaiting approval: refuses when a ticked bank account or payment link was edited or archived after
 * the invoice was sent for approval. Send reads them live, so without this an edit made after the approvers looked
 * would go out on the invoice unapproved.
 */
export async function assertPaymentDetailsUnchangedSinceSubmit(db: D1Database, invoice: InvoiceRow): Promise<void> {
  const choice = JSON.parse(invoice.payment_methods) as PaymentMethodChoice;
  if (!choice.bankAccountIds.length && !choice.paymentLinkIds.length) return;
  // The route of this version was written in the batch that submitted it, so its rows carry the submit time.
  const changedSince = (table: "bank_accounts" | "payment_links") =>
    `SELECT 1 FROM ${table} WHERE id IN (SELECT value FROM json_each(?)) AND (updated_at > s.at OR archived_at > s.at)`;
  const row = await db
    .prepare(
      `WITH s AS (SELECT MIN(created_at) AS at FROM route_recipients WHERE subject_type = 'invoice' AND subject_id = ? AND route_version = ?)
       SELECT s.at, EXISTS (${changedSince("bank_accounts")}) OR EXISTS (${changedSince("payment_links")}) AS changed FROM s`,
    )
    .bind(invoice.id, invoice.version, JSON.stringify(choice.bankAccountIds), JSON.stringify(choice.paymentLinkIds))
    .first<{ at: string | null; changed: number }>();
  // No route for this version means no submit time to compare with: refuse rather than send unchecked details.
  if (!row?.at || row.changed === 1) throw paymentDetailsChangedSinceSubmit();
}

export const taxRatesChangedSinceSave = () =>
  new AppError(409, "tax_rates_changed", "A tax rate on this invoice changed after it was last saved. Open the draft and save it again to update its taxes, then send.");

/**
 * The label of every tax rate the invoice's lines use, by rate id (see InvoiceSnapshot.taxLabels): the labels each
 * line stored with its amounts at save.
 *
 * A line saved before labels were stored (tax_labels NULL) has only today's rate to go by. Today's label is used
 * when today's rate still works out the very amounts the line holds, so the label is true of them. When it doesn't
 * (the rate was edited after the save), Send refuses rather than recompute amounts nobody looked at or print a
 * label that contradicts them; saving the draft again works the taxes out afresh. A preview leaves that rate
 * unlabelled, and the paper prints the line's stored parts instead.
 *
 * A credit note's lines are never checked against today's rates: they copy the amounts the credited invoice was
 * sent with, so `labelsFromCreditedInvoice` (that invoice's snapshot) names the lines that still mirror it, and
 * rate drift never refuses it.
 */
async function usedTaxLabels(
  db: D1Database,
  invoiceId: string,
  purpose: TaxLabelPurpose,
  labelsFromCreditedInvoice: ((line: LineRow) => Record<string, string>) | null = null,
): Promise<Record<string, string>> {
  const lines = await loadLines(db, invoiceId);
  const labels: Record<string, string> = {};
  const linesWithoutLabels = lines.filter((line) => line.tax_labels === null);
  for (const line of lines) if (line.tax_labels !== null) Object.assign(labels, JSON.parse(line.tax_labels) as Record<string, string>);
  if (linesWithoutLabels.length === 0) return labels;
  if (labelsFromCreditedInvoice) {
    // A rate the credited snapshot doesn't name, or a line that no longer mirrors the credited one, stays
    // unlabelled: the paper prints that line's stored parts.
    for (const line of linesWithoutLabels) Object.assign(labels, labelsFromCreditedInvoice(line));
    return labels;
  }

  const currentRates = await taxRatesById(db, linesWithoutLabels.flatMap((line) => JSON.parse(line.tax_rate_ids) as string[]));
  for (const line of linesWithoutLabels) {
    const rateIds = JSON.parse(line.tax_rate_ids) as string[];
    // A rate row that is gone can't be checked or named: the paper prints that line's stored parts.
    if (!rateIds.every((id) => currentRates.has(id))) continue;
    if (currentRatesReproduceLine(line, rateIds, currentRates)) Object.assign(labels, taxLabelsFor(rateIds, currentRates));
    else if (purpose === "send") throw taxRatesChangedSinceSave();
  }
  return labels;
}

function currentRatesReproduceLine(line: LineRow, rateIds: string[], currentRates: Map<string, TaxRateRef>): boolean {
  const recomputed = lineAmounts({ ...storedDiscount(line), quantityMilli: line.quantity_milli, unitPriceMinor: line.unit_price_minor, rates: rateIds.map((id) => currentRates.get(id)!) });
  return JSON.stringify(recomputed.taxes) === JSON.stringify(JSON.parse(line.taxes)) && recomputed.taxMinor === line.tax_minor;
}

/**
 * A line's Tax cell as the mock prints it: the label of the group the line picked (M:1422). Undefined when a
 * label is missing (older snapshots), so the paper falls back to rebuilding it from the parts.
 */
function lineTaxLabelFromSnapshot(taxRateIdsJson: string, taxLabels: Record<string, string> | undefined): string | undefined {
  if (!taxLabels) return undefined;
  const ids = JSON.parse(taxRateIdsJson) as string[];
  if (ids.length === 0) return "No tax";
  const labels = ids.map((id) => taxLabels[id]);
  return labels.every((label): label is string => label !== undefined) ? labels.join(" + ") : undefined;
}

/** Stripe Checkout is on when both secrets are set. Inlined rather than imported: stripe.ts imports this module. */
const stripeConfigured = (env: Env) => Boolean(env.STRIPE_SECRET_KEY && env.STRIPE_WEBHOOK_SECRET);

/**
 * The seal of a sent, sealed invoice as a data URL: the file recorded at Send, else (older invoices) today's.
 * Null for anything not sealed. Callers decide who may see it; see invoiceView's `withSeal`.
 */
export async function sealDataUrlFor(env: Env, invoice: Pick<InvoiceRow, "number" | "snapshot" | "business_id">): Promise<string | null> {
  if (!invoice.number || !invoice.snapshot) return null;
  const snapshot = JSON.parse(invoice.snapshot) as InvoiceSnapshot;
  if (!snapshot.sealed) return null;
  const key = snapshot.sealKey ?? (await getBusinessProfile(env.DB, invoice.business_id)).sealKey;
  const object = key ? await env.FILES.get(key) : null;
  return object ? dataUrl("image/png", await object.arrayBuffer()) : null;
}

/** Whether a draft or waiting invoice will carry the seal once it goes out: the paper shows the placeholder. */
async function sealPendingFor(env: Env, invoice: InvoiceRow): Promise<boolean> {
  if (invoice.number || (invoice.status !== "draft" && invoice.status !== "awaiting_approval")) return false;
  return sealApplies(await getSealMode(env.DB), invoice.apply_seal);
}

/**
 * Who the seal placeholder names as approving: null for the default any-approver route (worded "Accounts"),
 * else the people on the last step, which completes approval and applies the seal. Read from the live rule: a
 * waiting invoice's route was made from it at Send, and this is only the placeholder's wording.
 */
async function finalApproverNames(db: D1Database): Promise<string[] | null> {
  const steps = (await getInvoiceApproval(db)).steps.filter((step) => step.length > 0);
  const lastStep = steps.at(-1);
  if (!lastStep) return null;
  const { results } = await db
    .prepare(`SELECT name, email FROM users WHERE id IN (${lastStep.map(() => "?").join(", ")}) ORDER BY name, email`)
    .bind(...lastStep)
    .all<{ name: string; email: string }>();
  return results.length ? results.map((u) => u.name || u.email) : null;
}

export interface InvoiceViewOptions {
  /**
   * Put the seal image in the view. Only for the signed-in preview (same access as the invoice), the invoice's
   * own public page and the PDF: the customer already receives the sealed PDF, so those show nothing new.
   */
  withSeal?: boolean;
}

/**
 * The amount the approval rule judges. A credit note voids the whole invoice it credits when it is sent, so it is
 * judged by the larger of its own total and that invoice's: editing it down to zero can't slip under the threshold.
 */
export async function approvalBasis(db: D1Database, invoice: Pick<InvoiceRow, "kind" | "credits_invoice_id" | "currency" | "total_minor">): Promise<{ currency: string; total_minor: number }> {
  if (invoice.kind !== "credit_note" || !invoice.credits_invoice_id) return invoice;
  const credited = await db.prepare("SELECT total_minor FROM invoices WHERE id = ?").bind(invoice.credits_invoice_id).first<{ total_minor: number }>();
  return { currency: invoice.currency, total_minor: Math.max(invoice.total_minor, credited?.total_minor ?? 0) };
}

/** The HTML view of an invoice: from its frozen snapshot once sent, from live settings while a draft. */
export async function invoiceView(env: Env, invoice: InvoiceRow, lineRows: LineRow[], options: InvoiceViewOptions = {}): Promise<InvoiceView> {
  const snapshot = invoice.snapshot ? (JSON.parse(invoice.snapshot) as InvoiceSnapshot) : await buildSnapshot(env, invoice);
  const [seal, sealPending, approvalNeeded, stripeOn, approverNames] = await Promise.all([
    options.withSeal ? sealDataUrlFor(env, invoice) : Promise.resolve(null),
    sealPendingFor(env, invoice),
    invoice.number ? Promise.resolve(false) : Promise.all([getInvoiceApproval(env.DB), approvalBasis(env.DB, invoice)]).then(([rule, basis]) => needsApproval(rule, basis)),
    // Settings' Stripe on/off switch, as the public page's Pay button follows it (stripe.ts canPayOnline).
    stripeConfigured(env) ? getStripeSwitch(env.DB) : Promise.resolve(false),
    invoice.number ? Promise.resolve(null) : finalApproverNames(env.DB),
  ]);
  return {
    kind: invoice.kind,
    number: invoice.number,
    status: invoice.status,
    issueDate: invoice.issue_date,
    dueDate: invoice.due_date,
    currency: invoice.currency,
    seller: snapshot.seller,
    billTo: snapshot.billTo,
    lines: lineRows.map((l) => ({
      description: l.description,
      quantityMilli: l.quantity_milli,
      unitPriceMinor: l.unit_price_minor,
      ...storedDiscount(l),
      discountOffMinor: l.discount_off_minor,
      taxes: JSON.parse(l.taxes) as TaxAmount[],
      subtotalMinor: l.subtotal_minor,
      taxLabel: lineTaxLabelFromSnapshot(l.tax_rate_ids, snapshot.taxLabels),
    })),
    discountMinor: invoice.discount_minor,
    subtotalMinor: invoice.subtotal_minor,
    taxes: JSON.parse(invoice.taxes) as TaxAmount[],
    totalMinor: invoice.total_minor,
    notes: invoice.notes,
    paymentMethods: snapshot.paymentMethods,
    template: snapshot.template,
    creditsNumber: snapshot.creditsNumber,
    paidAt: invoice.paid_at,
    approvedBy: snapshot.approvedBy ?? null,
    seal,
    sealPending,
    approvalNeeded: approvalNeeded || invoice.status === "awaiting_approval",
    approverNames,
    payOnline: stripeOn && invoice.kind === "invoice" && invoice.status !== "paid" && invoice.status !== "void",
  };
}

/** Overdue is derived, never stored (design §7). */
export const isOverdue = (row: Pick<InvoiceRow, "kind" | "status" | "due_date">, today = todayIso()) =>
  row.kind === "invoice" && row.status === "sent" && row.due_date < today;

export function invoiceJson(row: InvoiceRow, lineRows: LineRow[] | null, related: { dealName?: string | null; creditsNumber?: string | null; creditedBy?: { id: string; number: string | null } | null } = {}) {
  return {
    id: row.id,
    kind: row.kind,
    number: row.number,
    status: row.status,
    overdue: isOverdue(row),
    templateId: row.template_id,
    businessId: row.business_id,
    deal: row.deal_id ? { id: row.deal_id, name: related.dealName ?? "" } : null,
    forPoc: row.poc_deal_id !== null,
    companyId: row.company_id,
    contactId: row.contact_id,
    credits: row.credits_invoice_id ? { id: row.credits_invoice_id, number: related.creditsNumber ?? null } : null,
    creditedBy: related.creditedBy ?? null,
    currency: row.currency,
    issueDate: row.issue_date,
    dueDate: row.due_date,
    billTo: JSON.parse(row.bill_to) as BillTo,
    paymentMethods: JSON.parse(row.payment_methods) as PaymentMethodChoice,
    notes: row.notes,
    lines:
      lineRows?.map((l) => ({
        id: l.id,
        description: l.description,
        quantityMilli: l.quantity_milli,
        unitPriceMinor: l.unit_price_minor,
        ...storedDiscount(l),
        discountOffMinor: l.discount_off_minor,
        taxRateIds: JSON.parse(l.tax_rate_ids) as string[],
        pocCreditLineId: l.poc_credit_line_id,
        taxes: JSON.parse(l.taxes) as TaxAmount[],
        subtotalMinor: l.subtotal_minor,
        taxMinor: l.tax_minor,
        totalMinor: l.total_minor,
      })) ?? undefined,
    discountMinor: row.discount_minor,
    subtotalMinor: row.subtotal_minor,
    taxMinor: row.tax_minor,
    totalMinor: row.total_minor,
    taxes: JSON.parse(row.taxes) as TaxAmount[],
    deliveryStatus: row.delivery_status,
    deliveryError: row.delivery_error,
    hasViewLink: row.view_token_hash !== null,
    sentAt: row.sent_at,
    paidAt: row.paid_at,
    paidNote: row.paid_note,
    voidedAt: row.voided_at,
    applySeal: row.apply_seal === 1,
    pdfSha256: row.pdf_sha256,
    version: row.version,
    createdAt: row.created_at,
  };
}
