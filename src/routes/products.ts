import { Hono } from "hono";
import { z } from "zod";
import { auditStatement } from "../audit";
import { requireRole, requireUser } from "../auth/require-user";
import { notFound, text } from "../crm/common";
import { getCurrencies } from "../crm/currencies";
import { MinorAmount } from "../crm/deals";
import { type ProductRow, productJson } from "../crm/products";
import { AppError } from "../lib/errors";
import { newId } from "../lib/ids";
import { nowIso } from "../lib/time";
import { parseJson } from "../lib/validate";
import type { AppEnv } from "../types";

/** The price list is managed by the people who manage tax rates (mock products, frame 1). */
const PRICE_LIST_MANAGERS = requireRole("admin", "accounts");

const Prices = z.record(z.string().regex(/^[A-Z]{3}$/), MinorAmount);
const ProductBody = z.object({ name: text(200).min(1), prices: Prices, taxRateId: z.string().max(64).nullable() });
const ProductPatch = ProductBody.partial().extend({ archived: z.boolean().optional() });

/**
 * Prices for the currencies turned on now, from the form, over the product's stored ones. A price in a currency
 * turned off since stays as it was: the form doesn't show it, so leaving it out isn't a request to remove it.
 */
async function mergedPrices(db: D1Database, stored: Record<string, number>, given: Record<string, number>): Promise<Record<string, number>> {
  const { enabled } = await getCurrencies(db);
  const unknown = Object.keys(given).find((code) => !enabled.includes(code));
  if (unknown) throw new AppError(400, "currency_not_enabled", `${unknown} isn't turned on. An Admin can turn it on in Settings › Currencies.`);
  const kept = Object.fromEntries(Object.entries(stored).filter(([code]) => !enabled.includes(code)));
  return { ...kept, ...given };
}

async function assertLiveTaxRate(db: D1Database, id: string | null): Promise<void> {
  if (id === null) return;
  const rate = await db.prepare("SELECT 1 AS yes FROM tax_rates WHERE id = ? AND archived_at IS NULL").bind(id).first();
  if (!rate) throw new AppError(400, "unknown_tax_rate", "That tax rate no longer exists. Pick another.");
}

export const productRoutes = new Hono<AppEnv>()
  .use("*", requireUser)

  // Everyone who can price a deal or an invoice reads the list; archived ones only when asked for.
  .get("/", async (c) => {
    const archived = c.req.query("archived") === "1";
    const { results } = await c.env.DB.prepare(`SELECT * FROM products WHERE archived_at IS ${archived ? "NOT NULL" : "NULL"} ORDER BY created_at, name`).all<ProductRow>();
    const count = await c.env.DB.prepare("SELECT count(*) AS n FROM products WHERE archived_at IS NOT NULL").first<{ n: number }>();
    return c.json({ products: results.map(productJson), archivedCount: count?.n ?? 0 });
  })

  .post("/", PRICE_LIST_MANAGERS, async (c) => {
    const body = await parseJson(c, ProductBody);
    const db = c.env.DB;
    await assertLiveTaxRate(db, body.taxRateId);
    const prices = await mergedPrices(db, {}, body.prices);
    const id = newId();
    const now = nowIso();
    const actorId = c.get("user").id;
    await db.batch([
      db.prepare("INSERT INTO products (id, name, prices, tax_rate_id, created_at, updated_at, created_by) VALUES (?, ?, ?, ?, ?, ?, ?)").bind(id, body.name, JSON.stringify(prices), body.taxRateId, now, now, actorId),
      auditStatement(db, { actorId, action: "product.added", objectType: "product", objectId: id, detail: { name: body.name, prices, taxRateId: body.taxRateId } }),
    ]);
    return c.json({ id }, 201);
  })

  // Archiving hides a product from the list and from pickers; deal lines that came from it keep their copy.
  .patch("/:id", PRICE_LIST_MANAGERS, async (c) => {
    const body = await parseJson(c, ProductPatch);
    const db = c.env.DB;
    const id = c.req.param("id");
    const row = await db.prepare("SELECT * FROM products WHERE id = ?").bind(id).first<ProductRow>();
    if (!row) throw notFound();
    if (body.taxRateId !== undefined && body.taxRateId !== row.tax_rate_id) await assertLiveTaxRate(db, body.taxRateId);
    const prices = body.prices ? await mergedPrices(db, JSON.parse(row.prices) as Record<string, number>, body.prices) : (JSON.parse(row.prices) as Record<string, number>);
    const archivedAt = body.archived === undefined ? row.archived_at : body.archived ? (row.archived_at ?? nowIso()) : null;
    const action = body.archived === true && !row.archived_at ? "product.archived" : body.archived === false && row.archived_at ? "product.restored" : "product.updated";
    await db.batch([
      db
        .prepare("UPDATE products SET name = ?, prices = ?, tax_rate_id = ?, archived_at = ?, updated_at = ? WHERE id = ?")
        .bind(body.name ?? row.name, JSON.stringify(prices), body.taxRateId === undefined ? row.tax_rate_id : body.taxRateId, archivedAt, nowIso(), id),
      auditStatement(db, { actorId: c.get("user").id, action, objectType: "product", objectId: id, detail: body }),
    ]);
    return c.json({ ok: true });
  });
