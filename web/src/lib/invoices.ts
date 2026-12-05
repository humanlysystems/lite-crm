// Shapes the Worker's invoice and billing routes return (src/routes/invoices.ts, billing.ts). Kept by hand.
import { api } from "./api";
import { minorDigits } from "./money";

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
  credits: { id: string; number: string | null } | null;
  creditedBy: { id: string; number: string | null } | null;
  currency: string;
  issueDate: string;
  dueDate: string;
  billTo: BillTo;
  paymentMethods: { bankAccountIds: string[]; paymentLinkIds: string[] };
  notes: string;
  lines?: InvoiceLine[];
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
}

export type SealMode = "never" | "always" | "choose";

/** Mirrors needsApproval in src/invoices/billing-settings.ts, to label the Send button. The server decides. */
export function needsApproval(rule: ApprovalRule, inv: Pick<Invoice, "currency" | "totalMinor">): boolean {
  if (rule.mode === "all") return true;
  const threshold = rule.thresholds[inv.currency];
  return rule.mode === "above" && threshold !== undefined && inv.totalMinor > threshold;
}

export interface TaxRate {
  id: string;
  name: string;
  rateBp: number;
  isDefault: boolean;
  /**
   * A compound rate's named parts ("CGST 9%" + "SGST 9%"), when Settings defines them. Read defensively: a rate
   * without parts is one tax at rateBp.
   */
  parts?: { name: string; rateBp: number }[];
}

export interface BankAccount {
  id: string;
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

export interface InvoiceTemplate {
  id: string;
  name: string;
  layout: "standard" | "modern" | "compact";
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

/** The amount as the paper and the mock print it: "AED 819,000.00", always with the currency's decimals. */
export function invoiceMoney(minor: number, currency: string): string {
  const digits = minorDigits(currency);
  return `${currency} ${(minor / 10 ** digits).toLocaleString("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits })}`;
}

/** Class for the status dot (styles.css .status.inv-*). */
export const statusClass = (inv: Pick<Invoice, "status" | "overdue">) => `status inv-${inv.status === "sent" && inv.overdue ? "overdue" : inv.status}`;

const percent = (bp: number) => `${(bp / 100).toLocaleString("en-US", { maximumFractionDigits: 2 })}%`;

export const rateLabel = (r: Pick<TaxRate, "name" | "rateBp">) => `${r.name} ${percent(r.rateBp)}`;

/** The taxes one rate adds: each named part of a compound rate, else the rate itself. */
export function rateParts(rate: Pick<TaxRate, "name" | "rateBp" | "parts">): { name: string; rateBp: number }[] {
  return rate.parts && rate.parts.length > 0 ? rate.parts : [{ name: rate.name, rateBp: rate.rateBp }];
}

/**
 * The label of a rate in the line's Tax select and the paper's Tax cell (the mock's tax group, "VAT 5%"). A rate
 * with parts is named by its own name, which already says what it is ("GST 18% (CGST + SGST)").
 */
export const taxGroupLabel = (rate: Pick<TaxRate, "name" | "rateBp" | "parts">) => (rate.parts && rate.parts.length > 0 ? rate.name : rateLabel(rate));

/** "1.5" → 1500 thousandths; null when it isn't a number. */
export function parseQuantity(text: string): number | null {
  const n = Number(text.replace(",", "."));
  return Number.isFinite(n) && n >= 0 ? Math.round(n * 1000) : null;
}

/** Half-up like src/invoices/totals.ts, so the editor's running totals match what the server stores. */
const roundHalfUp = (value: number) => Math.sign(value) * Math.floor(Math.abs(value) + 0.5) || 0;

/** The editor's live totals. The server recomputes on save; this is only so the numbers move as you type. */
export function draftTotals(lines: { quantityMilli: number; unitPriceMinor: number; taxRateIds: string[] }[], rates: TaxRate[]) {
  const byId = new Map(rates.map((r) => [r.id, r]));
  let subtotalMinor = 0;
  const taxes = new Map<string, TaxAmount>();
  for (const line of lines) {
    const lineSubtotal = roundHalfUp((line.quantityMilli * line.unitPriceMinor) / 1000);
    subtotalMinor += lineSubtotal;
    for (const id of line.taxRateIds) {
      const rate = byId.get(id);
      if (!rate) continue;
      for (const part of rateParts(rate)) {
        const key = `${part.name}|${part.rateBp}`;
        const entry = taxes.get(key) ?? { name: part.name, rateBp: part.rateBp, amountMinor: 0 };
        entry.amountMinor += roundHalfUp((lineSubtotal * part.rateBp) / 10_000);
        taxes.set(key, entry);
      }
    }
  }
  const taxMinor = [...taxes.values()].reduce((sum, t) => sum + t.amountMinor, 0);
  return { subtotalMinor, taxes: [...taxes.values()], taxMinor, totalMinor: subtotalMinor + taxMinor };
}

export interface BillingLists {
  taxRates: TaxRate[];
  bankAccounts: BankAccount[];
  paymentLinks: PaymentLink[];
  templates: InvoiceTemplate[];
  approval: ApprovalRule;
  seal: { mode: SealMode; hasSeal: boolean };
}

/** Everything the invoice editor offers to pick from, in one go. */
export async function loadBillingLists(): Promise<BillingLists> {
  const [taxRates, bankAccounts, paymentLinks, templates] = await Promise.all([
    api<{ taxRates: TaxRate[] }>("GET", "/api/billing/tax-rates"),
    api<{ bankAccounts: BankAccount[] }>("GET", "/api/billing/bank-accounts"),
    api<{ paymentLinks: PaymentLink[] }>("GET", "/api/billing/payment-links"),
    api<{ templates: InvoiceTemplate[] }>("GET", "/api/billing/templates"),
  ]);
  const [approval, seal] = await Promise.all([api<ApprovalRule>("GET", "/api/billing/approval"), api<BillingLists["seal"]>("GET", "/api/billing/seal")]);
  return { ...taxRates, ...bankAccounts, ...paymentLinks, ...templates, approval, seal };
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
