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
