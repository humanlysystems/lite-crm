// Money is stored as integers in the currency's minor unit (cents, fils, yen). Never floats, never
// added across currencies (design §3). These helpers only answer questions about a currency code.

let knownCodes: Set<string> | null = null;

/** ISO 4217 codes the runtime knows. Falls back to "three capital letters" where Intl can't list them. */
export function isCurrencyCode(code: string): boolean {
  if (!/^[A-Z]{3}$/.test(code)) return false;
  if (knownCodes === null) {
    const supported = (Intl as { supportedValuesOf?: (key: string) => string[] }).supportedValuesOf;
    knownCodes = supported ? new Set(supported("currency")) : new Set();
  }
  return knownCodes.size === 0 || knownCodes.has(code);
}

/** Digits after the decimal point: USD 2, JPY 0, KWD 3. */
export function minorDigits(code: string): number {
  return new Intl.NumberFormat("en", { style: "currency", currency: code }).resolvedOptions().maximumFractionDigits ?? 2;
}

/** Largest amount accepted in minor units: well inside the 2^53 a JS number holds exactly. */
export const MAX_MINOR = 1e15;
