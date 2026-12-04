// Invoice arithmetic (design §7): integer minor units only. Each line's subtotal and each of its taxes is
// rounded half-up to the minor unit on its own; the invoice totals are plain sums of those rounded figures,
// so what the customer can add up on paper always matches the printed totals.

export interface TaxRateRef {
  id: string;
  name: string;
  /** Basis points: 500 = 5%. */
  rateBp: number;
}

export interface TaxAmount {
  name: string;
  rateBp: number;
  amountMinor: number;
}

export interface LineAmounts {
  subtotalMinor: number;
  taxes: TaxAmount[];
  taxMinor: number;
  totalMinor: number;
}

export interface InvoiceTotals {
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

export function lineAmounts(line: { quantityMilli: number; unitPriceMinor: number; rates: TaxRateRef[] }): LineAmounts {
  const subtotalMinor = roundHalfUp((line.quantityMilli * line.unitPriceMinor) / 1000);
  const taxes = line.rates.map((rate) => ({ name: rate.name, rateBp: rate.rateBp, amountMinor: roundHalfUp((subtotalMinor * rate.rateBp) / 10_000) }));
  const taxMinor = taxes.reduce((sum, t) => sum + t.amountMinor, 0);
  return { subtotalMinor, taxes, taxMinor, totalMinor: subtotalMinor + taxMinor };
}

export function invoiceTotals(lines: LineAmounts[]): InvoiceTotals {
  const byRate = new Map<string, TaxAmount>();
  let subtotalMinor = 0;
  for (const line of lines) {
    subtotalMinor += line.subtotalMinor;
    for (const tax of line.taxes) {
      const key = `${tax.name}\u0000${tax.rateBp}`;
      const seen = byRate.get(key);
      if (seen) seen.amountMinor += tax.amountMinor;
      else byRate.set(key, { ...tax });
    }
  }
  const taxes = [...byRate.values()];
  const taxMinor = taxes.reduce((sum, t) => sum + t.amountMinor, 0);
  return { subtotalMinor, taxes, taxMinor, totalMinor: subtotalMinor + taxMinor };
}
