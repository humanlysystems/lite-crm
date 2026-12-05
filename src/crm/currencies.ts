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
  return parsed.enabled?.length ? parsed : FIRST_RUN;
}

export async function assertEnabledCurrency(db: D1Database, code: string): Promise<void> {
  const { enabled } = await getCurrencies(db);
  if (!enabled.includes(code)) {
    throw new AppError(400, "currency_not_enabled", `${code} isn't turned on. An Admin can turn it on in Settings → General → Currencies.`);
  }
}
