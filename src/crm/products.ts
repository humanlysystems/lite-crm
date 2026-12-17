/** Products and the lines they make on deals (mock products). */

import { discountOff } from "../invoices/totals";
import { MAX_MINOR } from "./money";

export interface ProductRow {
  id: string;
  name: string;
  prices: string;
  tax_rate_id: string | null;
  archived_at: string | null;
}

export const productJson = (r: ProductRow) => ({
  id: r.id,
  name: r.name,
  prices: JSON.parse(r.prices) as Record<string, number>,
  taxRateId: r.tax_rate_id,
  archived: r.archived_at !== null,
});

export interface DealProductRow {
  id: string;
  product_id: string;
  name: string;
  quantity_milli: number;
  unit_price_minor: number;
  tax_rate_id: string | null;
  /** The line's discount (mock discounts): a percentage in basis points or an amount off, at most one set. */
  discount_bp: number | null;
  discount_minor: number | null;
}

/** A deal holds at most as many products as an invoice holds lines, so its invoice can take every one. */
export const MAX_DEAL_PRODUCTS = 100;

/** One line's amount before tax, rounded half up like an invoice line (src/invoices/totals.ts lineAmounts). */
export const lineAmountMinor = (quantityMilli: number, unitPriceMinor: number) => Math.round((quantityMilli * unitPriceMinor) / 1000);

/** A line at list price, what its discount takes off, and what is charged before tax. */
export function dealLineAmounts(line: { quantityMilli: number; unitPriceMinor: number; discountBp?: number | null; discountMinor?: number | null }) {
  const listMinor = lineAmountMinor(line.quantityMilli, line.unitPriceMinor);
  const discountOffMinor = discountOff(listMinor, line);
  return { listMinor, discountOffMinor, amountMinor: listMinor - discountOffMinor };
}

export const dealProductJson = (r: DealProductRow) => ({
  id: r.id,
  productId: r.product_id,
  name: r.name,
  quantityMilli: r.quantity_milli,
  unitPriceMinor: r.unit_price_minor,
  taxRateId: r.tax_rate_id,
  discountBp: r.discount_bp,
  discountMinor: r.discount_minor,
  ...dealLineAmounts({ quantityMilli: r.quantity_milli, unitPriceMinor: r.unit_price_minor, discountBp: r.discount_bp, discountMinor: r.discount_minor }),
});

/** A deal's lines, oldest first. A tax rate archived since a line was added reads as none, so the invoice doesn't charge it. */
export const loadDealProducts = (db: D1Database, dealId: string) =>
  db
    .prepare(
      `SELECT dp.id, dp.product_id, dp.name, dp.quantity_milli, dp.unit_price_minor, t.id AS tax_rate_id, dp.discount_bp, dp.discount_minor
         FROM deal_products dp LEFT JOIN tax_rates t ON t.id = dp.tax_rate_id AND t.archived_at IS NULL
        WHERE dp.deal_id = ? ORDER BY dp.created_at, dp.id`,
    )
    .bind(dealId)
    .all<DealProductRow>();

export async function dealHasProducts(db: D1Database, dealId: string): Promise<boolean> {
  return (await db.prepare("SELECT 1 AS yes FROM deal_products WHERE deal_id = ? LIMIT 1").bind(dealId).first()) !== null;
}

/**
 * The largest line amount, in minor units. A deal's 100 lines then total at most MAX_MINOR (src/crm/money.ts), and
 * quantity_milli * unit_price_minor stays an exact integer in SQLite and in JavaScript.
 */
export const MAX_LINE_MINOR = MAX_MINOR / MAX_DEAL_PRODUCTS;

/**
 * Sets the deal's amount to its products' total and counts it as an edit (version, updated_at), so a form opened
 * before the change sees it as stale. Runs in the same batch straight after the write to the lines, and only when
 * that write changed a row (changes() = 1) and the deal is still open and live: a refused write changes nothing.
 * With no lines left the amount stays at the last total. The SQL rounding is lineAmountMinor's and discountOff's:
 * half up (lines here are never negative). The amount is what is charged: each line less its discount.
 */
export function dealAmountStatement(db: D1Database, dealId: string, actorId: string, at: string): D1PreparedStatement {
  return db
    .prepare(
      `UPDATE deals SET amount = COALESCE((SELECT sum(list - CASE WHEN discount_bp > 0 THEN (list * discount_bp + 5000) / 10000 ELSE COALESCE(discount_minor, 0) END)
                                             FROM (SELECT (quantity_milli * unit_price_minor + 500) / 1000 AS list, discount_bp, discount_minor
                                                     FROM deal_products WHERE deal_id = ?1)), amount),
              version = version + 1, updated_at = ?2, updated_by = ?3
        WHERE id = ?1 AND outcome = 'open' AND archived_at IS NULL AND changes() = 1`,
    )
    .bind(dealId, at, actorId);
}
