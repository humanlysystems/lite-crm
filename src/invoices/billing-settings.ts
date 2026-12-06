import { AppError } from "../lib/errors";
import { getSetting } from "../settings-repo";

// Invoicing settings kept as JSON in `settings` (design §7), and the business profiles: one row per legal entity
// we invoice from (migration 0021). Each profile numbers its own invoices; Send compare-and-sets its counter.

export type InvoiceKind = "invoice" | "credit_note";

/** The counter column and prefix of each series on a profile row. Fixed names, safe to put into SQL. */
export const SERIES = {
  invoice: { counter: "next_invoice", prefix: "invoice_prefix" },
  credit_note: { counter: "next_credit", prefix: "credit_prefix" },
} as const;

export interface BusinessProfile {
  id: string;
  legalName: string;
  tradingName: string;
  address: string;
  country: string;
  billingEmail: string;
  phone: string;
  website: string;
  defaultCurrency: string;
  /** R2 keys in FILES. Old files are kept when replaced: sent invoices drew the old ones. */
  logoKey: string | null;
  iconKey: string | null;
  sealKey: string | null;
  invoicePrefix: string;
  creditPrefix: string;
  nextInvoice: number;
  nextCredit: number;
  termsDays: number;
  isDefault: boolean;
  archivedAt: string | null;
}

export interface BusinessProfileRow {
  id: string;
  legal_name: string;
  trading_name: string;
  address: string;
  country: string;
  billing_email: string;
  phone: string;
  website: string;
  default_currency: string;
  logo_key: string | null;
  icon_key: string | null;
  seal_key: string | null;
  invoice_prefix: string;
  credit_prefix: string;
  next_invoice: number;
  next_credit: number;
  terms_days: number;
  is_default: number;
  archived_at: string | null;
}

export const profileFromRow = (r: BusinessProfileRow): BusinessProfile => ({
  id: r.id,
  legalName: r.legal_name,
  tradingName: r.trading_name,
  address: r.address,
  country: r.country,
  billingEmail: r.billing_email,
  phone: r.phone,
  website: r.website,
  defaultCurrency: r.default_currency,
  logoKey: r.logo_key,
  iconKey: r.icon_key,
  sealKey: r.seal_key,
  invoicePrefix: r.invoice_prefix,
  creditPrefix: r.credit_prefix,
  nextInvoice: r.next_invoice,
  nextCredit: r.next_credit,
  termsDays: r.terms_days,
  isDefault: r.is_default === 1,
  archivedAt: r.archived_at,
});

/** SQL for the default profile's id, for use inside other statements (new deals take it). */
export const DEFAULT_PROFILE_ID_SQL = "(SELECT id FROM business_profiles WHERE is_default = 1 AND archived_at IS NULL)";

/**
 * A profile by id, or the default one when `id` is null or names nothing. Archived profiles are still returned
 * by id: an invoice or document drawn from one keeps its details. NULL ids come from rows written before
 * migration 0021 added the column, and read as the default.
 */
export async function getBusinessProfile(db: D1Database, id: string | null = null): Promise<BusinessProfile> {
  const row = await db
    .prepare("SELECT * FROM business_profiles WHERE id = ? OR (is_default = 1 AND archived_at IS NULL) ORDER BY id IS ? DESC LIMIT 1")
    .bind(id, id)
    .first<BusinessProfileRow>();
  // Migration 0021 always creates the default, and the default can't be removed; this only guards a broken database.
  if (!row) throw new AppError(500, "no_business_profile", "No business profile is set up.");
  return profileFromRow(row);
}

/** The profile a deal invoices and writes documents from: its own, or the default when it has none. */
export async function getBusinessProfileForDeal(db: D1Database, dealId: string | null): Promise<BusinessProfile> {
  const deal = dealId ? await db.prepare("SELECT business_id FROM deals WHERE id = ?").bind(dealId).first<{ business_id: string | null }>() : null;
  return getBusinessProfile(db, deal?.business_id ?? null);
}

/** The next number a profile gives for `kind`, and the prefix it prints with. */
export function seriesOf(profile: BusinessProfile, kind: InvoiceKind): { prefix: string; next: number } {
  return kind === "credit_note" ? { prefix: profile.creditPrefix, next: profile.nextCredit } : { prefix: profile.invoicePrefix, next: profile.nextInvoice };
}

/** "INV-" + 42 → "INV-0042". Four digits keep early numbers sortable; longer numbers simply grow. */
export function formatNumber(prefix: string, n: number): string {
  return `${prefix}${String(n).padStart(4, "0")}`;
}

/** The name printed for us: trading name, else legal name, else the company name from General settings. */
export function sellerName(profile: BusinessProfile, companyName: string | null): string {
  return profile.tradingName || profile.legalName || companyName || "";
}

// --- Approval before delivery and the seal (Plan 9b, design §7) ---------------------------------------

export const INVOICE_APPROVAL_KEY = "invoice_approval";
export const INVOICE_SEAL_KEY = "invoice_seal";
/** "Print approver name on invoice" (Settings › Invoices › Approval). "1" or "0"; on until turned off. */
export const PRINT_APPROVER_KEY = "invoice_print_approver";
/** Whether sent invoices offer Stripe card payment, when the deployer set the Stripe secrets. "1" or "0"; off until turned on:
 * invoices go to businesses, which pay by transfer, so a Pay link is an opt-in. */
export const STRIPE_ON_KEY = "stripe_on";

export interface InvoiceApproval {
  /** off: never; all: every invoice and credit note; above: when the total is over the currency's threshold. */
  mode: "off" | "all" | "above";
  /** Minor units per currency for mode "above". A currency with no threshold never needs approval. */
  thresholds: Record<string, number>;
  /** Steps in order; each lists user ids who must all approve. No steps = one step, any one approver. */
  steps: string[][];
}

export const DEFAULT_INVOICE_APPROVAL: InvoiceApproval = { mode: "off", thresholds: {}, steps: [] };

export type SealMode = "never" | "always" | "choose";

export async function getInvoiceApproval(db: D1Database): Promise<InvoiceApproval> {
  const raw = await getSetting(db, INVOICE_APPROVAL_KEY);
  return { ...DEFAULT_INVOICE_APPROVAL, ...(raw ? (JSON.parse(raw) as Partial<InvoiceApproval>) : {}) };
}

export async function getSealMode(db: D1Database): Promise<SealMode> {
  const raw = await getSetting(db, INVOICE_SEAL_KEY);
  return raw === "always" || raw === "choose" ? raw : "never";
}

/** Whether this invoice must be approved before it gets a number and goes out. */
export function needsApproval(rule: InvoiceApproval, invoice: { currency: string; total_minor: number }): boolean {
  if (rule.mode === "all") return true;
  if (rule.mode === "above") {
    const threshold = rule.thresholds[invoice.currency];
    return threshold !== undefined && invoice.total_minor > threshold;
  }
  return false;
}

/** Whether the PDF carries the seal: the workspace setting, and the draft's own choice when it's "choose". */
export const sealApplies = (mode: SealMode, applySeal: number) => mode === "always" || (mode === "choose" && applySeal === 1);

/** Whether a sent invoice prints "Approved by …" (its template must show the approver too). */
export async function getPrintApproverName(db: D1Database): Promise<boolean> {
  return (await getSetting(db, PRINT_APPROVER_KEY)) !== "0";
}

/** The on/off switch for Stripe. Only matters when the Stripe secrets are set (stripeEnabled). */
export async function getStripeSwitch(db: D1Database): Promise<boolean> {
  return (await getSetting(db, STRIPE_ON_KEY)) === "1";
}
