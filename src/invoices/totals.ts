// Invoice arithmetic (design §7): integer minor units only. Each line's subtotal and each of its taxes is
// rounded half-up to the minor unit on its own; the invoice totals are plain sums of those rounded figures,
// so what the customer can add up on paper always matches the printed totals.

/** One named part of a tax rate, printed on its own totals line: "CGST 9%". */
export interface TaxPart {
  name: string;
  /** Basis points: 900 = 9%. */
  rateBp: number;
}

export interface TaxRateRef {
  id: string;
  name: string;
  /** Basis points: 500 = 5%. For a rate made of parts, the sum of the parts. */
  rateBp: number;
  /**
   * What the rate prints as. null (every rate made before parts existed): one part, `name` at `rateBp`.
   * An empty array prints no tax line ("No tax"); several parts print one line each (CGST + SGST).
   */
  parts?: TaxPart[] | null;
}

/**
 * What a rate is called where a line picks it, and in the paper's Tax column (mock taxSetup.groups[].label):
 * "VAT 5%" for a rate without parts, its own name for one with parts ("Zero-rated", "GST 18% (CGST + SGST)").
 * Same rule as web/src/lib/invoices.ts rateLabel.
 */
export function taxRateLabel(rate: Pick<TaxRateRef, "name" | "rateBp" | "parts">): string {
  if (rate.parts) return rate.name;
  return `${rate.name} ${(rate.rateBp / 100).toLocaleString("en", { maximumFractionDigits: 2 })}%`;
}

/** The lines a rate prints as. A rate without parts is its own single part, so older rates print as before. */
export function taxPartsOf(rate: Pick<TaxRateRef, "name" | "rateBp" | "parts">): TaxPart[] {
  return rate.parts ?? [{ name: rate.name, rateBp: rate.rateBp }];
}

export interface TaxAmount {
  name: string;
  rateBp: number;
  amountMinor: number;
}

/**
 * A line's discount (mock discounts): a percentage in basis points (1000 = 10%) or an amount off the line, never
 * both. The line keeps its list price; the discount is shown next to it and taken off before tax.
 */
export interface LineDiscount {
  discountBp?: number | null;
  discountMinor?: number | null;
}

/**
 * A percentage of a line, rounded half away from zero. Worked in BigInt: list times basis points can pass 2^53,
 * and the deal amount SQL works it in exact integers, so the deal and its invoice agree to the minor unit.
 */
export function percentOf(listMinor: number, bp: number): number {
  const scaled = BigInt(Math.abs(listMinor)) * BigInt(bp);
  return Math.sign(listMinor) * Number((scaled + 5000n) / 10_000n) || 0;
}

/** What a discount takes off a line whose amount at list price is `listMinor`. */
export const discountOff = (listMinor: number, discount: LineDiscount): number =>
  discount.discountBp ? percentOf(listMinor, discount.discountBp) : (discount.discountMinor ?? 0);

/**
 * Why a line's discount can't be used, or null when it can: only one kind at once, only on a line priced at zero
 * or more (a negative line already takes an amount off), and never more than the line.
 */
export function discountProblem(line: { quantityMilli: number; unitPriceMinor: number } & LineDiscount): string | null {
  if (!line.discountBp && !line.discountMinor) return null;
  if (line.discountBp && line.discountMinor) return "Use a percentage or an amount off, not both.";
  if (line.unitPriceMinor < 0) return "A line that takes an amount off can't have a discount.";
  if (line.discountBp && (line.discountBp < 0 || line.discountBp > 10_000)) return "A discount is between 0% and 100%.";
  const listMinor = roundHalfUp((line.quantityMilli * line.unitPriceMinor) / 1000);
  if (line.discountMinor && (line.discountMinor < 0 || line.discountMinor > listMinor)) return "A discount can't be more than the line.";
  return null;
}

export interface LineAmounts {
  /** The line at list price: quantity times unit price. */
  listMinor: number;
  /** What the discount takes off; 0 without one. */
  discountMinor: number;
  /** What is charged, before tax: list less discount. */
  subtotalMinor: number;
  taxes: TaxAmount[];
  taxMinor: number;
  totalMinor: number;
}

export interface InvoiceTotals {
  listMinor: number;
  discountMinor: number;
  subtotalMinor: number;
  /** One entry per (name, rate), in the order they first appear on the lines. */
  taxes: TaxAmount[];
  taxMinor: number;
  totalMinor: number;
}

/** Half-up, symmetric: 2.5 → 3, −2.5 → −3, so a credit note mirrors its invoice exactly. */
export function roundHalfUp(value: number): number {
  const rounded = Math.sign(value) * Math.floor(Math.abs(value) + 0.5);
  return rounded === 0 ? 0 : rounded; // no −0
}

export function lineAmounts(line: { quantityMilli: number; unitPriceMinor: number; rates: TaxRateRef[] } & LineDiscount): LineAmounts {
  const listMinor = roundHalfUp((line.quantityMilli * line.unitPriceMinor) / 1000);
  const discountMinor = discountOff(listMinor, line);
  const subtotalMinor = listMinor - discountMinor;
  // Each part is rounded on its own, like each separate rate: CGST and SGST each print their own rounded amount.
  const taxes = line.rates.flatMap(taxPartsOf).map((part) => ({ name: part.name, rateBp: part.rateBp, amountMinor: roundHalfUp((subtotalMinor * part.rateBp) / 10_000) }));
  const taxMinor = taxes.reduce((sum, t) => sum + t.amountMinor, 0);
  return { listMinor, discountMinor, subtotalMinor, taxes, taxMinor, totalMinor: subtotalMinor + taxMinor };
}

export function invoiceTotals(lines: LineAmounts[]): InvoiceTotals {
  const byRate = new Map<string, TaxAmount>();
  let subtotalMinor = 0;
  let listMinor = 0;
  let discountMinor = 0;
  for (const line of lines) {
    subtotalMinor += line.subtotalMinor;
    listMinor += line.listMinor;
    discountMinor += line.discountMinor;
    for (const tax of line.taxes) {
      const key = `${tax.name}\u0000${tax.rateBp}`;
      const seen = byRate.get(key);
      if (seen) seen.amountMinor += tax.amountMinor;
      else byRate.set(key, { ...tax });
    }
  }
  const taxes = [...byRate.values()];
  const taxMinor = taxes.reduce((sum, t) => sum + t.amountMinor, 0);
  return { listMinor, discountMinor, subtotalMinor, taxes, taxMinor, totalMinor: subtotalMinor + taxMinor };
}
