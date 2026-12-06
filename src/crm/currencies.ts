import { AppError } from "../lib/errors";
import { getSetting } from "../settings-repo";

export const CURRENCIES_KEY = "currencies";

export interface CurrencySettings {
  enabled: string[];
  default: string;
}

// A fresh install sells in US dollars until the Admin chooses otherwise in Settings → Currencies.
const FIRST_RUN: CurrencySettings = { enabled: ["USD"], default: "USD" };

export async function getCurrencies(db: D1Database): Promise<CurrencySettings> {
  const raw = await getSetting(db, CURRENCIES_KEY);
  if (!raw) return FIRST_RUN;
  const parsed = JSON.parse(raw) as CurrencySettings;
  // A to Z by code wherever a list of currencies shows (settings, deal forms, view pickers); older rows were stored
  // in the order they were turned on.
  return parsed.enabled?.length ? { ...parsed, enabled: [...parsed.enabled].sort() } : FIRST_RUN;
}

export async function assertEnabledCurrency(db: D1Database, code: string): Promise<void> {
  const { enabled } = await getCurrencies(db);
  if (!enabled.includes(code)) {
    throw new AppError(400, "currency_not_enabled", `${code} isn't turned on. An Admin can turn it on in Settings → General → Currencies.`);
  }
}

/**
 * The currency a new deal starts in when none is given: the default business profile's own default currency
 * while it's turned on, else the workspace default (Settings › Currencies).
 */
export async function newDealCurrency(db: D1Database): Promise<string> {
  const [currencies, profile] = await Promise.all([
    getCurrencies(db),
    db.prepare("SELECT default_currency FROM business_profiles WHERE is_default = 1 AND archived_at IS NULL").first<{ default_currency: string }>(),
  ]);
  return profile && currencies.enabled.includes(profile.default_currency) ? profile.default_currency : currencies.default;
}
