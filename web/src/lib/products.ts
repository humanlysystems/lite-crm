import { api } from "./api";
import { type TaxRate, invoiceMoney, percentText, rateLabel } from "./invoices";
import { minorDigits } from "./money";

/** A product on the price list (src/crm/products.ts productJson). */
export interface Product {
  id: string;
  name: string;
  /** Minor units per currency code; a currency missing here isn't sold in. */
  prices: Record<string, number>;
  taxRateId: string | null;
  archived: boolean;
}

/** A product on a deal, with its own copy of the name, price and tax rate. */
export interface DealProduct {
  id: string;
  productId: string;
  name: string;
  quantityMilli: number;
  unitPriceMinor: number;
  taxRateId: string | null;
  /** A percentage (1000 = 10%) or an amount off, at most one (mock discounts). */
  discountBp: number | null;
  discountMinor: number | null;
  /** Quantity times price, before the discount. */
  listMinor: number;
  discountOffMinor: number;
  /** What is charged: the list amount less the discount. */
  amountMinor: number;
}

export interface ProductList {
  products: Product[];
  archivedCount: number;
}

export const fetchProducts = (archived = false) => api<ProductList>("GET", `/api/products${archived ? "?archived=1" : ""}`);
export const fetchTaxRates = async () => (await api<{ taxRates: TaxRate[] }>("GET", "/api/billing/tax-rates")).taxRates;

/** "Sales tax 7%" or "No tax"; a rate no longer listed reads as no tax, as the invoice editor shows it. */
export function taxText(taxRateId: string | null, rates: TaxRate[]): string {
  const rate = rates.find((r) => r.id === taxRateId);
  return rate ? rateLabel(rate) : "No tax";
}

/** A product's row line (mock products, frame 1): "USD 480.00. Sales tax 7%." Prices A to Z by currency. */
export function productLine(product: Product, rates: TaxRate[]): string {
  const prices = Object.entries(product.prices)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([code, minor]) => invoiceMoney(minor, code));
  return `${prices.length ? prices.join(", ") : "No price yet"}. ${taxText(product.taxRateId, rates)}.`;
}

/** The pick row's line in one currency (frame 4): "USD 480.00. Sales tax 7%." or "No USD price." */
export function productLineIn(product: Product, currency: string, rates: TaxRate[]): string {
  const price = product.prices[currency];
  return price === undefined ? `No ${currency} price.` : `${invoiceMoney(price, currency)}. ${taxText(product.taxRateId, rates)}.`;
}

/** "60" or "1.5": a quantity in thousandths as people type it. */
export const quantityText = (quantityMilli: number) => (quantityMilli / 1000).toLocaleString("en-US", { maximumFractionDigits: 3, useGrouping: false });

/** "60 at USD 480.00" (frames 3 and 4). */
export const quantityAtPrice = (quantityMilli: number, unitPriceMinor: number, currency: string) => `${quantityText(quantityMilli)} at ${invoiceMoney(unitPriceMinor, currency)}`;

/**
 * A deal line's subline (mock discounts, frame 2): "60 at USD 480.00, 10% off", "4 at USD 1,200.00, less 1,200.00",
 * or "60 at USD 240.00" without a discount.
 */
export function dealLineText(line: Pick<DealProduct, "quantityMilli" | "unitPriceMinor" | "discountBp" | "discountMinor">, currency: string): string {
  const start = quantityAtPrice(line.quantityMilli, line.unitPriceMinor, currency);
  if (line.discountBp) return `${start}, ${percentText(line.discountBp)} off`;
  return line.discountMinor ? `${start}, less ${invoiceMoney(line.discountMinor, currency).slice(currency.length + 1)}` : start;
}

/** One line's amount before tax, rounded like an invoice line (src/crm/products.ts lineAmountMinor). */
export const lineAmountMinor = (quantityMilli: number, unitPriceMinor: number) => Math.round((quantityMilli * unitPriceMinor) / 1000);

/** "60" or "2.5" to thousandths; null for anything that isn't a quantity above zero with at most 3 decimals. */
export function parseQuantityText(text: string): number | null {
  const cleaned = text.trim().replace(",", ".");
  if (!/^\d+(\.\d{1,3})?$/.test(cleaned)) return null;
  const milli = Math.round(Number(cleaned) * 1000);
  return milli > 0 ? milli : null;
}

/** A price for a price field, with the currency's decimals as the mock shows it: "480.00". */
export const priceInputValue = (minor: number, currency: string) => (minor / 10 ** minorDigits(currency)).toFixed(minorDigits(currency));
