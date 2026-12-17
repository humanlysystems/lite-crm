import { describe, expect, it } from "vitest";
import { invoiceTotals, lineAmounts, roundHalfUp } from "../src/invoices/totals";

const VAT5 = { id: "r1", name: "VAT", rateBp: 500 };
const CGST9 = { id: "r2", name: "CGST", rateBp: 900 };
const SGST9 = { id: "r3", name: "SGST", rateBp: 900 };

describe("invoice totals", () => {
  it("rounds half up, away from zero for negatives (credit notes)", () => {
    expect(roundHalfUp(2.5)).toBe(3);
    expect(roundHalfUp(2.4999)).toBe(2);
    expect(roundHalfUp(-2.5)).toBe(-3);
    expect(roundHalfUp(0)).toBe(0);
  });

  it("works out a line from quantity in thousandths and a unit price in minor units", () => {
    // 1.5 × 10.01 = 15.015 → 15.02; VAT 5% of 15.02 = 0.751 → 0.75
    expect(lineAmounts({ quantityMilli: 1500, unitPriceMinor: 1001, rates: [VAT5] })).toEqual({
      listMinor: 1502,
      discountMinor: 0,
      subtotalMinor: 1502,
      taxes: [{ name: "VAT", rateBp: 500, amountMinor: 75 }],
      taxMinor: 75,
      totalMinor: 1577,
    });
  });

  it("taxes each rate of a split tax separately", () => {
    const line = lineAmounts({ quantityMilli: 1000, unitPriceMinor: 10_000, rates: [CGST9, SGST9] });
    expect(line.taxes).toEqual([
      { name: "CGST", rateBp: 900, amountMinor: 900 },
      { name: "SGST", rateBp: 900, amountMinor: 900 },
    ]);
    expect(line.totalMinor).toBe(11_800);
  });

  it("totals by tax name and rate, one line each, in first-seen order", () => {
    const totals = invoiceTotals([
      lineAmounts({ quantityMilli: 2000, unitPriceMinor: 5000, rates: [VAT5] }),
      lineAmounts({ quantityMilli: 1000, unitPriceMinor: 333, rates: [] }),
      lineAmounts({ quantityMilli: 1000, unitPriceMinor: 1000, rates: [VAT5] }),
      lineAmounts({ quantityMilli: 1000, unitPriceMinor: 1000, rates: [{ id: "r9", name: "VAT", rateBp: 0 }] }),
    ]);
    expect(totals).toEqual({
      listMinor: 12_333,
      discountMinor: 0,
      subtotalMinor: 12_333,
      taxes: [
        { name: "VAT", rateBp: 500, amountMinor: 550 },
        { name: "VAT", rateBp: 0, amountMinor: 0 },
      ],
      taxMinor: 550,
      totalMinor: 12_883,
    });
  });

  it("handles fractional quantities and zero", () => {
    expect(lineAmounts({ quantityMilli: 333, unitPriceMinor: 100, rates: [] }).subtotalMinor).toBe(33);
    expect(lineAmounts({ quantityMilli: 0, unitPriceMinor: 999, rates: [VAT5] }).totalMinor).toBe(0);
  });
});
