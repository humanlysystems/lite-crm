// Shapes the Worker's invoice and billing routes return (src/routes/invoices.ts, billing.ts). Kept by hand.
import { api } from "./api";
import { type BusinessProfileSummary, loadProfiles } from "./business-profiles";
import { loadCurrencies } from "./deals";
import { joinNames } from "./format";
import { minorDigits, parseMoney } from "./money";

export type InvoiceStatus = "draft" | "awaiting_approval" | "sent" | "paid" | "void";

export interface TaxAmount {
  name: string;
  rateBp: number;
  amountMinor: number;
}

export interface BillTo {
  name: string;
  contactName: string;
  email: string;
  address: string;
  taxIds: { label: string; value: string }[];
}

export interface InvoiceLine {
  id?: string;
  description: string;
  quantityMilli: number;
  unitPriceMinor: number;
  taxRateIds: string[];
  pocCreditLineId?: string | null;
  /** A percentage (1000 = 10%) or an amount off the line, at most one (mock discounts). */
  discountBp?: number | null;
  discountMinor?: number | null;
  /** What the discount took off at save. */
  discountOffMinor?: number;
  taxes?: TaxAmount[];
  subtotalMinor?: number;
  totalMinor?: number;
}

export interface Invoice {
  id: string;
  kind: "invoice" | "credit_note";
  number: string | null;
  status: InvoiceStatus;
  overdue: boolean;
  templateId: string;
  deal: { id: string; name: string } | null;
  /** Bills the deal's PoC fee (mock poc-invoice, frame 3). */
  forPoc: boolean;
  credits: { id: string; number: string | null } | null;
  creditedBy: { id: string; number: string | null } | null;
  /** The business profile it is issued from (its From); fixed once sent. */
  businessId: string;
  currency: string;
  issueDate: string;
  dueDate: string;
  billTo: BillTo;
  paymentMethods: { bankAccountIds: string[]; paymentLinkIds: string[] };
  notes: string;
  lines?: InvoiceLine[];
  /** The lines' discounts added up; the list price is subtotal plus this. */
  discountMinor: number;
  subtotalMinor: number;
  taxMinor: number;
  totalMinor: number;
  taxes: TaxAmount[];
  deliveryStatus: "pending" | "sent" | "failed" | null;
  deliveryError: string;
  hasViewLink: boolean;
  sentAt: string | null;
  paidAt: string | null;
  paidNote: string;
  version: number;
  createdAt: string;
  applySeal: boolean;
  /** Set once the PDF has been made (on the first email). */
  pdfSha256: string | null;
  /** The latest approval round, step by step. Only on the single-invoice route. */
  approval?: ApprovalEntry[];
  /** Who would approve this draft if it were sent now; empty when the rule doesn't apply. Single-invoice route only. */
  plannedApprovers?: PlannedApprover[];
  /** The deal owner, who gets a copy of the sent invoice. Single-invoice route only. */
  dealOwner?: { id: string; name: string } | null;
  /** The deal's team, who also get a copy of the sent invoice. */
  dealTeam?: { id: string; name: string }[];
  /** Who sent it for approval: the only person who may withdraw it. Single-invoice route only. */
  submittedBy?: { id: string; name: string } | null;
  /** What happened to it, newest first. Single-invoice route only. */
  history?: HistoryEntry[];
  /** Whether the person looking can approve or return it now. */
  canApprove?: boolean;
}

export interface ApprovalEntry {
  step: number;
  who: string;
  /** The named approver's role ("Accounts"); null for "any approver". */
  role: string | null;
  status: "waiting" | "approved" | "returned" | "cancelled";
  actedBy: string | null;
  note: string;
  actedAt: string | null;
  /** When this approval round started. */
  since: string;
}

export interface PlannedApprover {
  step: number;
  who: string;
  role: string | null;
}

export interface HistoryEntry {
  action: string;
  at: string;
  actor: string | null;
  detail: Partial<Record<"number" | "paidOn" | "step" | "to" | "copyTo", string>>;
}

export interface ApprovalRule {
  mode: "off" | "all" | "above";
  thresholds: Record<string, number>;
  steps: string[][];
  /** "Print approver name on invoice". Optional: older servers don't send it. */
  printApproverName?: boolean;
}

export type SealMode = "never" | "always" | "choose";

/** Mirrors needsApproval in src/invoices/billing-settings.ts, to label the Send button. The server decides. */
export function needsApproval(rule: ApprovalRule, inv: Pick<Invoice, "currency" | "totalMinor">): boolean {
  if (rule.mode === "all") return true;
  const threshold = rule.thresholds[inv.currency];
  return rule.mode === "above" && threshold !== undefined && inv.totalMinor > threshold;
}

/** One printed part of a tax rate: "CGST 9%". */
export interface TaxPart {
  name: string;
  rateBp: number;
}

export interface TaxRate {
  id: string;
  name: string;
  /** For a rate made of parts, the sum of its parts. */
  rateBp: number;
  isDefault: boolean;
  /** null or absent: prints as "name rate%". [] prints no tax line; several print one line each. */
  parts?: TaxPart[] | null;
}

/** The lines a rate prints as. Mirrors taxPartsOf in src/invoices/totals.ts. */
export const taxPartsOf = (r: Pick<TaxRate, "name" | "rateBp" | "parts">): TaxPart[] => r.parts ?? [{ name: r.name, rateBp: r.rateBp }];

export const percentText = (rateBp: number) => `${(rateBp / 100).toLocaleString("en-US", { maximumFractionDigits: 2 })}%`;

/** "Prints as CGST 9% + SGST 9%", or "No tax line", as the mock words a rate's row. */
export function printsAs(r: Pick<TaxRate, "name" | "rateBp" | "parts">): string {
  const parts = taxPartsOf(r);
  return parts.length ? `Prints as ${parts.map((p) => `${p.name} ${percentText(p.rateBp)}`).join(" + ")}` : "No tax line";
}

export interface BankAccount {
  id: string;
  /** The business profile it belongs to: only that profile's invoices offer it. */
  businessId: string;
  currency: string;
  label: string;
  holder: string;
  bankName: string;
  bankAddress: string;
  iban: string;
  swift: string;
  accountNumber: string;
  routingCode: string;
  isDefault: boolean;
  enabled: boolean;
}

export interface PaymentLink {
  id: string;
  name: string;
  url: string;
  enabled: boolean;
}

/**
 * The ten paper layouts with the approved mock's names and one-line descriptions, word for word, in its order
 * (mocks/settings-regroup.html, TPLS). The server's list is src/invoices/templates.ts TEMPLATE_LAYOUTS.
 */
export const TEMPLATE_LAYOUTS = [
  { layout: "standard", label: "Standard", description: "Full logo, tax details, seal and approver line" },
  { layout: "modern", label: "Modern", description: "Dark header band, logo in white, accent colour on the total" },
  { layout: "compact", label: "Compact", description: "Icon instead of logo, smaller type, fits more lines on a page" },
  { layout: "minimal", label: "Minimal", description: "Generous white space, hairline rules, a large total" },
  { layout: "ledger", label: "Ledger", description: "Shaded rows and fixed-width figures, easy to check line by line" },
  { layout: "executive", label: "Executive", description: "Centred heading and strong rules, for formal clients" },
  { layout: "sidebar", label: "Sidebar", description: "Customer and payment details in a side column" },
  { layout: "accent", label: "Accent", description: "Your accent colour on the top edge, title and table head" },
  { layout: "due", label: "Amount first", description: "Total and due date at the top, for quick payment" },
  { layout: "boxed", label: "Boxed", description: "Bordered table and boxes, like a printed form" },
] as const;
export type TemplateLayout = (typeof TEMPLATE_LAYOUTS)[number]["layout"];

export interface InvoiceTemplate {
  id: string;
  name: string;
  layout: TemplateLayout;
  title: string;
  options: {
    showTaxIds: boolean;
    showPaymentMethods: boolean;
    showNotes: boolean;
    showApprover: boolean;
    showSeal: boolean;
    useIcon: boolean;
    accent: string;
    footer: string;
  };
  isDefault: boolean;
}

export interface TaxId {
  id: string;
  label: string;
  value: string;
  showOnInvoice: boolean;
}

/** What the list and page call each status. Overdue is derived and shown in place of Sent. */
export function statusLabel(inv: Pick<Invoice, "status" | "overdue" | "kind" | "deliveryStatus">): string {
  if (inv.status === "sent" && inv.overdue) return "Overdue";
  return { draft: "Draft", awaiting_approval: "Waiting for approval", sent: inv.kind === "credit_note" ? "Issued" : "Sent", paid: "Paid", void: "Void" }[inv.status];
}

/** The amount as the paper and the mock print it: "USD 819,000.00", always with the currency's decimals. */
export function invoiceMoney(minor: number, currency: string): string {
  const digits = minorDigits(currency);
  return `${currency} ${(minor / 10 ** digits).toLocaleString("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits })}`;
}

/** An amount as an editor field shows it (mock discounts, frame 3): "1,200.00" or "-5,000.00", without the code. */
export const amountInputText = (minor: number, currency: string) => invoiceMoney(minor, currency).slice(currency.length + 1);

/** A threshold as the mock's rule note prints it (M:1467): "USD 50,000" when whole, decimals only when it has them. */
export function thresholdMoney(minor: number, currency: string): string {
  const digits = minorDigits(currency);
  const hasFraction = minor % 10 ** digits !== 0;
  const shownDigits = hasFraction ? digits : 0;
  return `${currency} ${(minor / 10 ** digits).toLocaleString("en-US", { minimumFractionDigits: shownDigits, maximumFractionDigits: shownDigits })}`;
}

/** Class for the status dot (styles.css .status.inv-*). */
export const statusClass = (inv: Pick<Invoice, "status" | "overdue">) => `status inv-${inv.status === "sent" && inv.overdue ? "overdue" : inv.status}`;

/** What a rate is called in pickers: "VAT 5%" for a single-part rate, its own name ("GST 18%") when it has parts. */
/** Alias kept for the invoice editor: the parts a rate prints, with [] meaning no tax line. */
export const rateParts = (rate: Pick<TaxRate, "name" | "rateBp" | "parts">): TaxPart[] => taxPartsOf(rate);

/** The label of a rate in a line's Tax select and the paper's Tax cell ("VAT 5%", or a compound rate's own name). */
export const taxGroupLabel = (rate: Pick<TaxRate, "name" | "rateBp" | "parts">) => rateLabel(rate);

export const rateLabel = (r: Pick<TaxRate, "name" | "rateBp" | "parts">) => (r.parts ? r.name : `${r.name} ${percentText(r.rateBp)}`);

/** "1.5" → 1500 thousandths; null when it isn't a number. */
export function parseQuantity(text: string): number | null {
  const n = Number(text.replace(",", "."));
  return Number.isFinite(n) && n >= 0 ? Math.round(n * 1000) : null;
}

/** Half-up, symmetric, as the server rounds (src/invoices/totals.ts): −0.5 → −1, so negative lines mirror positive ones. */
export const roundHalfUp = (value: number) => Math.sign(value) * Math.floor(Math.abs(value) + 0.5) || 0;

/** A line's discount (mock discounts): a percentage in basis points or an amount off; both null for none. */
export interface Discount {
  discountBp: number | null;
  discountMinor: number | null;
}

export const NO_DISCOUNT: Discount = { discountBp: null, discountMinor: null };

/** What a discount takes off a line of `listMinor`, as the server works it out (src/invoices/totals.ts discountOff). */
/** A percentage of a line in BigInt, as the server and the deal amount SQL work it (src/invoices/totals.ts percentOf). */
export function percentOf(listMinor: number, bp: number): number {
  const scaled = BigInt(Math.abs(listMinor)) * BigInt(bp);
  return Math.sign(listMinor) * Number((scaled + 5000n) / 10_000n) || 0;
}

export const discountOff = (listMinor: number, d: Partial<Discount>) => (d.discountBp ? percentOf(listMinor, d.discountBp) : (d.discountMinor ?? 0));

/** "10%" or "12.5%" is a percentage, "500" or "1,200.00" an amount off, empty is none; null when it's neither. */
export function parseDiscount(text: string, currency: string): Discount | null {
  const trimmed = text.trim();
  if (trimmed === "") return NO_DISCOUNT;
  const percent = /^(\d+(?:[.,]\d{1,2})?)\s*%$/.exec(trimmed);
  if (percent) {
    const bp = Math.round(Number(percent[1]!.replace(",", ".")) * 100);
    return bp > 0 && bp <= 10_000 ? { discountBp: bp, discountMinor: null } : null;
  }
  const minor = parseMoney(trimmed, currency);
  return minor === null ? null : minor === 0 ? NO_DISCOUNT : { discountBp: null, discountMinor: minor };
}

/** The discount as its field shows it (mock discounts, frame 1b): "10%", "1,200.00", or "" for none. */
export const discountInputText = (d: Partial<Discount>, currency: string) =>
  d.discountBp ? percentText(d.discountBp) : d.discountMinor ? amountInputText(d.discountMinor, currency) : "";

/** The editor's live totals. The server recomputes on save; this is only so the numbers move as you type. */
export function draftTotals(lines: ({ quantityMilli: number; unitPriceMinor: number; taxRateIds: string[] } & Partial<Discount>)[], rates: TaxRate[]) {
  const byId = new Map(rates.map((r) => [r.id, r]));
  let subtotalMinor = 0;
  let listMinor = 0;
  let discountMinor = 0;
  const taxes = new Map<string, TaxAmount>();
  for (const line of lines) {
    const lineList = roundHalfUp((line.quantityMilli * line.unitPriceMinor) / 1000);
    const lineOff = discountOff(lineList, line);
    const lineSubtotal = lineList - lineOff;
    listMinor += lineList;
    discountMinor += lineOff;
    subtotalMinor += lineSubtotal;
    for (const id of line.taxRateIds) {
      const rate = byId.get(id);
      if (!rate) continue;
      // One totals line per part, each rounded on its own, as the server does.
      for (const part of taxPartsOf(rate)) {
        const key = `${part.name}|${part.rateBp}`;
        const entry = taxes.get(key) ?? { name: part.name, rateBp: part.rateBp, amountMinor: 0 };
        entry.amountMinor += roundHalfUp((lineSubtotal * part.rateBp) / 10_000);
        taxes.set(key, entry);
      }
    }
  }
  const taxMinor = [...taxes.values()].reduce((sum, t) => sum + t.amountMinor, 0);
  return { listMinor, discountMinor, subtotalMinor, taxes: [...taxes.values()], taxMinor, totalMinor: subtotalMinor + taxMinor };
}

export interface BillingLists {
  /** The rates a line can pick. */
  taxRates: TaxRate[];
  /**
   * Archived rates that drafts' lines still carry. The server still charges them, so the editor's totals count
   * them too; they are never offered for a line.
   */
  archivedTaxRates: TaxRate[];
  bankAccounts: BankAccount[];
  paymentLinks: PaymentLink[];
  templates: InvoiceTemplate[];
  approval: ApprovalRule;
  seal: { mode: SealMode; hasSeal: boolean };
  /** Stripe Checkout is set up and switched on in Settings: invoices offer "Pay online with Stripe". */
  stripeOn: boolean;
  /** What a draft's From can pick. */
  profiles: BusinessProfileSummary[];
  /** What a draft's Currency can pick: the currencies turned on in Settings › Currencies. */
  currencies: string[];
}

/** Everything the invoice editor offers to pick from, in one go. */
export async function loadBillingLists(): Promise<BillingLists> {
  const [taxRates, bankAccounts, paymentLinks, templates] = await Promise.all([
    api<{ taxRates: TaxRate[]; archivedInUse?: TaxRate[] }>("GET", "/api/billing/tax-rates"),
    api<{ bankAccounts: BankAccount[] }>("GET", "/api/billing/bank-accounts"),
    api<{ paymentLinks: PaymentLink[] }>("GET", "/api/billing/payment-links"),
    api<{ templates: InvoiceTemplate[] }>("GET", "/api/billing/templates"),
  ]);
  const [approval, seal, stripe, profiles, currencies] = await Promise.all([
    api<ApprovalRule>("GET", "/api/billing/approval"),
    api<BillingLists["seal"]>("GET", "/api/billing/seal"),
    api<{ configured: boolean; enabled: boolean }>("GET", "/api/billing/stripe"),
    loadProfiles(),
    loadCurrencies(),
  ]);
  const stripeOn = stripe.configured && stripe.enabled;
  return { taxRates: taxRates.taxRates, archivedTaxRates: taxRates.archivedInUse ?? [], ...bankAccounts, ...paymentLinks, ...templates, approval, seal, stripeOn, profiles, currencies: currencies.enabled };
}

/** "INV-0007", or "Draft" / "Draft credit note" before Send gives it a number. */
export const invoiceTitle = (inv: Pick<Invoice, "number" | "kind">) => inv.number ?? (inv.kind === "credit_note" ? "Draft credit note" : "Draft invoice");

/** The toolbar heading, as the mock writes it: the number once given, else "New invoice". */
export const invoiceHeading = (inv: Pick<Invoice, "number" | "kind">) => inv.number ?? (inv.kind === "credit_note" ? "New credit note" : "New invoice");

/** What GET /api/invoices/:id/paper returns: the paper's printed parts around the lines (src/invoices/render.ts InvoiceView). */
export interface PaperParty {
  name: string;
  legalName?: string;
  contactName?: string;
  email?: string;
  address: string;
  country?: string;
  taxIds: { label: string; value: string }[];
}

export interface PaperView {
  kind: "invoice" | "credit_note";
  number: string | null;
  status: InvoiceStatus;
  issueDate: string;
  dueDate: string;
  currency: string;
  seller: PaperParty & { logo: string | null; icon: string | null };
  billTo: PaperParty;
  template: { layout: InvoiceTemplate["layout"]; title: string; options: InvoiceTemplate["options"] };
  creditsNumber: string | null;
  sealPending: boolean;
  approvalNeeded: boolean;
  /** Who approves, for the seal placeholder: null is the default route, worded "Accounts" (see approverWords). */
  approverNames: string[] | null;
  payOnline: boolean;
}

/** Whole days between two ISO days, for the paper's "(30 days)". */
export function daysBetween(fromIsoDay: string, toIsoDay: string): number {
  return Math.round((Date.parse(`${toIsoDay.slice(0, 10)}T00:00:00Z`) - Date.parse(`${fromIsoDay.slice(0, 10)}T00:00:00Z`)) / 86_400_000);
}

/** "2026-12-04" → "4 Dec 2026", as the paper prints dates (same as src/invoices/render.ts formatDate). */
export function paperDate(isoDay: string): string {
  const [y, m, d] = isoDay.slice(0, 10).split("-").map(Number);
  const month = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][(m ?? 1) - 1];
  return `${d} ${month} ${y}`;
}

/**
 * Who approves, in the mock's words (M:1449, 1467, 1482). The default route (any approver) reads "Accounts", the
 * role that approves by default; named approvers read as their names. `plural` picks "approve" or "approves".
 * Mirrors approverWords in src/invoices/render.ts.
 */
export function approverWords(names: string[] | null): { who: string; plural: boolean; possessive: string } {
  if (!names || names.length === 0) return { who: "Accounts", plural: false, possessive: "Accounts" };
  const who = joinNames(names);
  return { who, plural: names.length > 1, possessive: `${who}'s` };
}

/** Named approvers from route cards; null when any card is the default "any approver" step. */
export function namedApprovers(entries: { who: string }[]): string[] | null {
  if (entries.length === 0 || entries.some((entry) => entry.who === "Any approver")) return null;
  return [...new Set(entries.map((entry) => entry.who))];
}
