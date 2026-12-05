import { getSetting } from "../settings-repo";

// Invoicing settings kept as JSON in `settings` (design §7). Counters live under their own keys so Send can
// compare-and-set them without rewriting the rest.

export const BUSINESS_PROFILE_KEY = "business_profile";
export const INVOICE_SETTINGS_KEY = "invoice_settings";
/** Next number to give, as a decimal string. One counter per kind keeps each series gapless. */
export const COUNTER_KEYS = { invoice: "invoice_counter", credit_note: "credit_note_counter" } as const;
export type InvoiceKind = keyof typeof COUNTER_KEYS;

export interface BusinessProfile {
  legalName: string;
  tradingName: string;
  address: string;
  country: string;
  billingEmail: string;
  phone: string;
  website: string;
  /** R2 keys in FILES. Old files are kept when replaced: sent invoices drew the old ones. */
  logoKey: string | null;
  iconKey: string | null;
  sealKey: string | null;
}

export const EMPTY_PROFILE: BusinessProfile = {
  legalName: "",
  tradingName: "",
  address: "",
  country: "",
  billingEmail: "",
  phone: "",
  website: "",
  logoKey: null,
  iconKey: null,
  sealKey: null,
};

export interface InvoiceSettings {
  prefix: string;
  creditPrefix: string;
  termsDays: number;
}

export const DEFAULT_INVOICE_SETTINGS: InvoiceSettings = { prefix: "INV-", creditPrefix: "CN-", termsDays: 30 };

export async function getBusinessProfile(db: D1Database): Promise<BusinessProfile> {
  const raw = await getSetting(db, BUSINESS_PROFILE_KEY);
  return { ...EMPTY_PROFILE, ...(raw ? (JSON.parse(raw) as Partial<BusinessProfile>) : {}) };
}

export async function getInvoiceSettings(db: D1Database): Promise<InvoiceSettings> {
  const raw = await getSetting(db, INVOICE_SETTINGS_KEY);
  return { ...DEFAULT_INVOICE_SETTINGS, ...(raw ? (JSON.parse(raw) as Partial<InvoiceSettings>) : {}) };
}

export async function getCounter(db: D1Database, kind: InvoiceKind): Promise<number> {
  const raw = await getSetting(db, COUNTER_KEYS[kind]);
  const n = raw ? Number.parseInt(raw, 10) : 1;
  return Number.isSafeInteger(n) && n > 0 ? n : 1;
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
