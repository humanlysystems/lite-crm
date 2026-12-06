import { useEffect, useState } from "react";
import { api } from "./api";
import type { CurrencySettings } from "./deals";

// Business profiles: one per legal entity the workspace invoices from (Settings › Business profiles). A deal
// picks one; its invoices and documents follow it.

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
  invoicePrefix: string;
  creditPrefix: string;
  nextInvoice: number;
  nextCredit: number;
  termsDays: number;
  isDefault: boolean;
  hasLogo: boolean;
  hasIcon: boolean;
  hasSeal: boolean;
}

/** A row of the list: the profile plus what the list prints about it. */
export interface BusinessProfileSummary extends BusinessProfile {
  sentCount: number;
  bankCount: number;
  bankCurrencies: string[];
}

export const loadProfiles = async () => (await api<{ profiles: BusinessProfileSummary[] }>("GET", "/api/billing/profiles")).profiles;

/** The profiles for a picker (deal Business, invoice From). Read on mount; a failed read gives none, so the picker is left out. */
export function useProfiles(): BusinessProfileSummary[] | null {
  const [profiles, setProfiles] = useState<BusinessProfileSummary[] | null>(null);
  useEffect(() => {
    let live = true;
    loadProfiles().then(
      (p) => live && setProfiles(p),
      () => live && setProfiles([]),
    );
    return () => {
      live = false;
    };
  }, []);
  return profiles;
}

/**
 * The currency a new deal starts in, as the server picks it (newDealCurrency in src/crm/currencies.ts): the default
 * profile's default currency when it's turned on, else the workspace default. null until both have loaded.
 */
export function newDealCurrency(profiles: BusinessProfileSummary[] | null, currencies: CurrencySettings | null): string | null {
  if (!profiles || !currencies) return null;
  const preferred = profiles.find((p) => p.isDefault)?.defaultCurrency;
  return preferred && currencies.enabled.includes(preferred) ? preferred : currencies.default;
}

/** How a profile is named in pickers and lists: its legal name, else its trading name. */
export const profileName = (p: Pick<BusinessProfile, "legalName" | "tradingName">) => p.legalName || p.tradingName || "Unnamed business";

/** "INV-" and 7 → "INV-0007", the same padding the Worker uses (formatNumber in src/invoices/billing-settings.ts). */
export const formatNumber = (prefix: string, n: number) => `${prefix}${String(n).padStart(4, "0")}`;

const regionNames = typeof Intl.DisplayNames === "function" ? new Intl.DisplayNames("en", { type: "region" }) : null;
let regionCodes: Map<string, string> | null = null;

/** Every two-letter region code by its English name in lower case: "united arab emirates" → "AE". */
function codesByName(): Map<string, string> {
  if (regionCodes) return regionCodes;
  regionCodes = new Map();
  const letters = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
  for (const a of letters) {
    for (const b of letters) {
      const code = a + b;
      try {
        const name = regionNames?.of(code);
        if (name && name !== code) regionCodes.set(name.toLowerCase(), code);
      } catch {
        // Not a region code the browser knows.
      }
    }
  }
  return regionCodes;
}

/**
 * The short code a list row shows (mock: AE, US, SG). Country is free text, so it's matched against the browser's
 * region names; a two-letter country is taken as typed; anything else falls back to the name's first letters.
 */
export function profileCode(p: Pick<BusinessProfile, "country" | "legalName" | "tradingName">): string {
  const country = p.country.trim();
  if (/^[A-Za-z]{2}$/.test(country)) return country.toUpperCase();
  const known = country ? codesByName().get(country.toLowerCase()) : undefined;
  if (known) return known;
  return (
    profileName(p)
      .replace(/[^A-Za-z]/g, "")
      .slice(0, 2)
      .toUpperCase() || "··"
  );
}
