// {{deal.products}}: the deal's products as the price table of a quote (mock quotes, frame 2). The same lines as
// the deal's Products box, each line's tax worked out the way an invoice works it out (src/invoices/totals.ts), so
// the quote's total matches the invoice made from the same lines. The table is Markdown that the
// document renderer draws (src/legal/markdown.ts priceTableHtml); Send freezes it into the signed text.

import { type DealProductRow, loadDealProducts } from "../crm/products";
import { formatAmount } from "../invoices/render";
import { taxRatesById } from "../invoices/repo";
import { type TaxRateRef, invoiceTotals, lineAmounts, taxPartsOf } from "../invoices/totals";
import { escapeMarkdownValue } from "./merge";

const formatQuantity = (milli: number) => (milli / 1000).toLocaleString("en", { maximumFractionDigits: 3 });
const formatRate = (bp: number) => `${(bp / 100).toLocaleString("en", { maximumFractionDigits: 2 })}%`;
const row = (cells: string[]) => `| ${cells.join(" | ")} |`;
/** A value in a cell: Markdown-escaped like any merge value, and its pipes escaped so it stays one cell. */
const cell = (value: string) => escapeMarkdownValue(value).replace(/\|/g, "\\|");
/** A rate that prints no tax line (parts: []) is no tax on the paper either. */
const taxCell = (rate: TaxRateRef | null) => (rate && taxPartsOf(rate).length > 0 ? formatRate(rate.rateBp) : "None");

export interface PriceLine {
  name: string;
  quantityMilli: number;
  unitPriceMinor: number;
  /** The line's discount, as on the deal (mock discounts): a percentage or an amount off, at most one. */
  discountBp?: number | null;
  discountMinor?: number | null;
  /** Null for a line without tax. */
  rate: TaxRateRef | null;
}

/** The table's Markdown; empty when there are no lines, so the field stays unfilled and Send waits. */
export function priceTableMarkdown(lines: PriceLine[], currency: string): string {
  if (lines.length === 0) return "";
  const money = (minor: number) => formatAmount(minor, currency);
  const withCode = (minor: number) => `${currency} ${money(minor)}`;
  const amounts = lines.map((l) => lineAmounts({ ...l, rates: l.rate ? [l.rate] : [] }));
  const totals = invoiceTotals(amounts);
  // As on the invoice paper: a Discount column and the list price and discounts above the subtotal, only when
  // a line has a discount, so the quote shows the original price next to what is charged.
  const discounted = totals.discountMinor !== 0;
  const discountCell = (l: PriceLine, off: number) => (off ? `${money(-off)}${l.discountBp ? ` (${formatRate(l.discountBp)})` : ""}` : "");
  const body = lines.map((l, i) =>
    row([
      cell(l.name),
      formatQuantity(l.quantityMilli),
      money(l.unitPriceMinor),
      ...(discounted ? [discountCell(l, amounts[i]!.discountMinor)] : []),
      taxCell(l.rate),
      money(amounts[i]!.subtotalMinor),
    ]),
  );
  // Tax names come from the Admin's tax rates, so they're escaped like any other value.
  const taxRows = totals.taxes.map((t) => row([cell(`${t.name} ${formatRate(t.rateBp)}`), withCode(t.amountMinor)]));
  return [
    row(["Description", "Qty", "Unit price", ...(discounted ? ["Discount"] : []), "Tax", `Amount (${currency})`]),
    row(["---", "---:", "---:", ...(discounted ? ["---:"] : []), "---:", "---:"]),
    ...body,
    row(["---", "---:"]),
    ...(discounted ? [row(["List price", withCode(totals.listMinor)]), row(["Discounts", withCode(-totals.discountMinor)])] : []),
    row(["Subtotal", withCode(totals.subtotalMinor)]),
    ...taxRows,
    row(["Total", withCode(totals.totalMinor)]),
  ].join("\n");
}

/** The price table for a deal's products now, in the deal's currency; empty for no deal or no products. */
export async function dealPriceTable(db: D1Database, dealId: string | null): Promise<string> {
  if (!dealId) return "";
  const [deal, { results }] = await Promise.all([
    db.prepare("SELECT currency FROM deals WHERE id = ?").bind(dealId).first<{ currency: string }>(),
    loadDealProducts(db, dealId),
  ]);
  if (!deal || results.length === 0) return "";
  const rates = await taxRatesById(db, results.map((r) => r.tax_rate_id).filter((id): id is string => id !== null));
  const lines = results.map((r: DealProductRow) => ({ name: r.name, quantityMilli: r.quantity_milli, unitPriceMinor: r.unit_price_minor, discountBp: r.discount_bp, discountMinor: r.discount_minor, rate: r.tax_rate_id ? (rates.get(r.tax_rate_id) ?? null) : null }));
  return priceTableMarkdown(lines, deal.currency);
}
