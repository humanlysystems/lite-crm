// Money arrives from the API as integers in the currency's minor unit (cents, fils, yen) and is shown
// per currency, never converted or added across currencies (design §3).

const digitsCache = new Map<string, number>();

/** Digits after the decimal point for a currency: USD 2, JPY 0, KWD 3. Matches the Worker's minorDigits. */
export function minorDigits(currency: string): number {
  let digits = digitsCache.get(currency);
  if (digits === undefined) {
    digits = new Intl.NumberFormat("en", { style: "currency", currency }).resolvedOptions().maximumFractionDigits ?? 2;
    digitsCache.set(currency, digits);
  }
  return digits;
}

/**
 * "USD 780,000" / "USD 1,250.50". The code goes first, as in the mock, because a symbol alone ($) is ambiguous
 * across the currencies a team may enable. Whole amounts drop the decimals to keep the board quiet.
 */
export function formatMoney(minor: number, currency: string): string {
  const digits = minorDigits(currency);
  const major = minor / 10 ** digits;
  const whole = Number.isInteger(major);
  const number = major.toLocaleString("en-US", { minimumFractionDigits: whole ? 0 : digits, maximumFractionDigits: digits });
  return `${currency} ${number}`;
}

/** The number part only, for an amount input: "780000" or "1250.5". */
export function toInputValue(minor: number, currency: string): string {
  return String(minor / 10 ** minorDigits(currency));
}

/**
 * What a person typed ("780,000", "1 250.50", "12.5") → minor units, or null when it isn't an amount.
 * Rounds to the currency's minor unit with integer maths so 0.1 + 0.2 style float errors can't creep in.
 */
export function parseMoney(text: string, currency: string): number | null {
  const cleaned = text.replace(/[\s,]/g, "").replace(new RegExp(`^${currency}`, "i"), "");
  if (cleaned === "") return 0;
  if (!/^\d+(\.\d*)?$/.test(cleaned)) return null;
  const digits = minorDigits(currency);
  const [whole, fraction = ""] = cleaned.split(".");
  if (fraction.length > digits) return null;
  return Number(whole) * 10 ** digits + Number(fraction.padEnd(digits, "0") || "0");
}

/** As parseMoney, also taking a leading minus ("-5,000.00"): an invoice line that takes an amount off. */
export function parseSignedMoney(text: string, currency: string): number | null {
  const trimmed = text.trim();
  const negative = /^[-\u2212]/.test(trimmed);
  const minor = parseMoney(negative ? trimmed.slice(1) : trimmed, currency);
  return minor === null || !negative ? minor : -minor;
}

/** "$412.8K": a dashboard amount, short, in the currency's own sign. */
export const compactMoney = (minor: number, currency: string) =>
  new Intl.NumberFormat("en-US", { style: "currency", currency, notation: "compact", maximumFractionDigits: 1 }).format(minor / 10 ** minorDigits(currency));

/** "$78,000": a dashboard amount in whole units, in the currency's own sign. */
export const wholeMoney = (minor: number, currency: string) =>
  new Intl.NumberFormat("en-US", { style: "currency", currency, maximumFractionDigits: 0 }).format(Math.round(minor / 10 ** minorDigits(currency)));
