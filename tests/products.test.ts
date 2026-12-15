import { describe, expect, it } from "vitest";
import { json, sessionAs } from "./helpers";
import { type Err, type Invoice } from "./invoice-fixtures";

type Session = Awaited<ReturnType<typeof sessionAs>>;
interface Product {
  id: string;
  name: string;
  prices: Record<string, number>;
  taxRateId: string | null;
  archived: boolean;
}
interface DealLine {
  id: string;
  productId: string;
  name: string;
  quantityMilli: number;
  unitPriceMinor: number;
  taxRateId: string | null;
  amountMinor: number;
}
interface Detail {
  deal: { id: string; amount: number; currency: string; version: number };
  products: DealLine[];
  timeline: { kind: string; action?: string; detail?: Record<string, unknown> }[];
}

const addProduct = (s: Session, body: Record<string, unknown>) => json<{ id: string } & Err>(s.env, s.cookie, "POST", "/api/products", body);
const products = (s: Session, archived = false) => json<{ products: Product[]; archivedCount: number }>(s.env, s.cookie, "GET", `/api/products${archived ? "?archived=1" : ""}`);
const newDeal = async (s: Session) => (await json<{ deal: { id: string; version: number } }>(s.env, s.cookie, "POST", "/api/deals", { name: "Riverbend fleet renewal", amount: 0 })).body.deal;
const detail = async (s: Session, dealId: string) => (await json<Detail>(s.env, s.cookie, "GET", `/api/deals/${dealId}`)).body;

async function priceList(s: Session) {
  const rate = (await json<{ id: string }>(s.env, s.cookie, "POST", "/api/billing/tax-rates", { name: "Sales tax", ratePercent: 7 })).body.id;
  const tracker = (await addProduct(s, { name: "Fleet tracker", prices: { USD: 480_00 }, taxRateId: rate })).body.id;
  const install = (await addProduct(s, { name: "Installation day", prices: { USD: 1_200_00 }, taxRateId: null })).body.id;
  return { rate, tracker, install };
}

describe("price list", () => {
  it("is managed by Admin and Accounts, read by everyone", async () => {
    const accounts = await sessionAs("accounts");
    const created = await addProduct(accounts, { name: "Fleet tracker", prices: { USD: 480_00 }, taxRateId: null });
    expect(created.status).toBe(201);
    const sales = await sessionAs("sales");
    // Every session in a file shares one database, so the Sales rep sees the Accounts user's product.
    expect((await products(sales)).body.products.map((p) => p.name)).toContain("Fleet tracker");
    expect((await addProduct(sales, { name: "Mine", prices: { USD: 1 }, taxRateId: null })).status).toBe(403);
    expect((await json(sales.env, sales.cookie, "PATCH", `/api/products/${created.body.id}`, { name: "X" })).status).toBe(403);
  });

  it("takes prices only in currencies that are turned on, and a live tax rate", async () => {
    const admin = await sessionAs("admin");
    expect((await addProduct(admin, { name: "Abroad", prices: { EUR: 100 }, taxRateId: null })).body.error.code).toBe("currency_not_enabled");
    expect((await addProduct(admin, { name: "Taxed", prices: { USD: 100 }, taxRateId: "no-such-rate" })).body.error.code).toBe("unknown_tax_rate");
  });

  it("archives and restores, keeping archived ones out of the list", async () => {
    const admin = await sessionAs("admin");
    const id = (await addProduct(admin, { name: "Rental van, daily", prices: { USD: 90_00 }, taxRateId: null })).body.id;
    await json(admin.env, admin.cookie, "PATCH", `/api/products/${id}`, { archived: true });
    expect((await products(admin)).body.products.some((p) => p.id === id)).toBe(false);
    expect((await products(admin, true)).body.products.map((p) => p.id)).toContain(id);
    expect((await products(admin)).body.archivedCount).toBeGreaterThan(0);
    await json(admin.env, admin.cookie, "PATCH", `/api/products/${id}`, { archived: false });
    expect((await products(admin)).body.products.some((p) => p.id === id)).toBe(true);
  });
});

describe("products on a deal", () => {
  it("adds up the deal's amount, logs each change, and keeps its own copy of the price", async () => {
    const admin = await sessionAs("admin");
    const { tracker, install } = await priceList(admin);
    const deal = await newDeal(admin);

    const added = await json<Detail>(admin.env, admin.cookie, "POST", `/api/deals/${deal.id}/products`, { productId: tracker, quantityMilli: 60_000, unitPriceMinor: 480_00 });
    expect(added.status).toBe(201);
    await json(admin.env, admin.cookie, "POST", `/api/deals/${deal.id}/products`, { productId: install, quantityMilli: 4_000, unitPriceMinor: 1_200_00 });
    let page = await detail(admin, deal.id);
    expect(page.deal.amount).toBe(28_800_00 + 4_800_00);
    expect(page.products.map((p) => [p.name, p.amountMinor])).toEqual([
      ["Fleet tracker", 28_800_00],
      ["Installation day", 4_800_00],
    ]);
    expect(page.timeline.some((e) => e.action === "deal.product_added" && e.detail?.product === "Installation day")).toBe(true);

    // A discount on this deal only; the price list keeps its price.
    const line = page.products[0]!;
    await json(admin.env, admin.cookie, "PATCH", `/api/deals/${deal.id}/products/${line.id}`, { quantityMilli: 60_000, unitPriceMinor: 450_00 });
    await json(admin.env, admin.cookie, "PATCH", `/api/products/${tracker}`, { prices: { USD: 500_00 } });
    page = await detail(admin, deal.id);
    expect(page.deal.amount).toBe(27_000_00 + 4_800_00);
    expect(page.products[0]!.unitPriceMinor).toBe(450_00);

    await json(admin.env, admin.cookie, "DELETE", `/api/deals/${deal.id}/products/${page.products[1]!.id}`);
    expect((await detail(admin, deal.id)).deal.amount).toBe(27_000_00);
  });

  it("locks the amount and currency while the deal has products", async () => {
    const admin = await sessionAs("admin");
    const { tracker } = await priceList(admin);
    const deal = await newDeal(admin);
    await json(admin.env, admin.cookie, "POST", `/api/deals/${deal.id}/products`, { productId: tracker, quantityMilli: 1_000, unitPriceMinor: 480_00 });
    const { deal: now } = await detail(admin, deal.id);

    const amount = await json<Err>(admin.env, admin.cookie, "PATCH", `/api/deals/${deal.id}`, { version: now.version, amount: 1 });
    expect(amount.body.error.code).toBe("amount_from_products");
    const currency = await json<Err>(admin.env, admin.cookie, "PATCH", `/api/deals/${deal.id}`, { version: now.version, currency: "EUR" });
    expect(currency.status).toBeGreaterThanOrEqual(400);
    // The form sends the amount back unchanged with every save; that passes.
    expect((await json(admin.env, admin.cookie, "PATCH", `/api/deals/${deal.id}`, { version: now.version, amount: now.amount, name: "Renamed" })).status).toBe(200);
    // Mark won with another amount is refused too; with the same one it closes.
    const after = (await detail(admin, deal.id)).deal;
    expect((await json<Err>(admin.env, admin.cookie, "POST", `/api/deals/${deal.id}/won`, { version: after.version, note: "", amount: 5 })).body.error.code).toBe("amount_from_products");
    expect((await json(admin.env, admin.cookie, "POST", `/api/deals/${deal.id}/won`, { version: after.version, note: "", amount: after.amount })).status).toBe(200);
    // A closed deal's products don't change.
    const closed = await json<Err>(admin.env, admin.cookie, "POST", `/api/deals/${deal.id}/products`, { productId: tracker, quantityMilli: 1_000, unitPriceMinor: 1 });
    expect(closed.status).toBe(409);
  });

  it("refuses an archived product, or one with no price in the deal's currency", async () => {
    const admin = await sessionAs("admin");
    await json(admin.env, admin.cookie, "PUT", "/api/settings/currencies", { enabled: ["USD", "EUR"], default: "USD" });
    const euroOnly = (await addProduct(admin, { name: "Euro service", prices: { EUR: 100_00 }, taxRateId: null })).body.id;
    const gone = (await addProduct(admin, { name: "Old kit", prices: { USD: 100_00 }, taxRateId: null })).body.id;
    await json(admin.env, admin.cookie, "PATCH", `/api/products/${gone}`, { archived: true });
    const deal = await newDeal(admin);
    expect((await json<Err>(admin.env, admin.cookie, "POST", `/api/deals/${deal.id}/products`, { productId: euroOnly, quantityMilli: 1_000, unitPriceMinor: 1 })).body.error.code).toBe("no_price");
    expect((await json<Err>(admin.env, admin.cookie, "POST", `/api/deals/${deal.id}/products`, { productId: gone, quantityMilli: 1_000, unitPriceMinor: 1 })).body.error.code).toBe("unknown_product");
  });

  it("leaves the deal and its timeline alone when an add is refused", async () => {
    const admin = await sessionAs("admin");
    const { tracker } = await priceList(admin);
    const deal = await newDeal(admin);
    const add = (quantityMilli = 1_000) => json<Err>(admin.env, admin.cookie, "POST", `/api/deals/${deal.id}/products`, { productId: tracker, quantityMilli, unitPriceMinor: 480_00 });
    expect((await add()).status).toBe(201);
    // Fill the deal to the limit directly; 99 more requests would only slow the test.
    const fill = Array.from({ length: 99 }, (_, i) =>
      admin.env.DB.prepare("INSERT INTO deal_products (id, deal_id, product_id, name, quantity_milli, unit_price_minor, created_at, created_by) VALUES (?, ?, ?, 'Fleet tracker', 1000, 48000, ?, NULL)").bind(`fill-${i}`, deal.id, tracker, `2026-12-15T00:00:${String(i % 60).padStart(2, "0")}.000Z`),
    );
    await admin.env.DB.batch(fill);
    const before = await detail(admin, deal.id);

    const full = await add();
    expect([full.status, full.body.error.code]).toEqual([409, "products_full"]);
    const after = await detail(admin, deal.id);
    expect(after.deal.version).toBe(before.deal.version);
    expect(after.timeline.filter((t) => t.action === "deal.product_added")).toHaveLength(1);

    // A closed deal says so, rather than calling itself full.
    expect((await json(admin.env, admin.cookie, "POST", `/api/deals/${deal.id}/won`, { version: after.deal.version, note: "" })).status).toBe(200);
    const closed = await add();
    expect(closed.body.error.code).toBe("locked");
    const line = after.products[0]!;
    expect((await json<Err>(admin.env, admin.cookie, "PATCH", `/api/deals/${deal.id}/products/${line.id}`, { quantityMilli: 2_000, unitPriceMinor: 1 })).body.error.code).toBe("locked");
    expect((await json<Err>(admin.env, admin.cookie, "DELETE", `/api/deals/${deal.id}/products/${line.id}`)).body.error.code).toBe("locked");
  });

  it("refuses a line too large to add up exactly", async () => {
    const admin = await sessionAs("admin");
    const { tracker } = await priceList(admin);
    const deal = await newDeal(admin);
    const huge = await json<Err>(admin.env, admin.cookie, "POST", `/api/deals/${deal.id}/products`, { productId: tracker, quantityMilli: 1_000_000_000, unitPriceMinor: 1_000_000_000_000 });
    expect([huge.status, huge.body.error.code]).toEqual([400, "invalid_input"]);
  });

  it("doesn't carry a tax rate archived since onto the invoice", async () => {
    const admin = await sessionAs("admin");
    const { rate, tracker } = await priceList(admin);
    const deal = await newDeal(admin);
    await json(admin.env, admin.cookie, "POST", `/api/deals/${deal.id}/products`, { productId: tracker, quantityMilli: 1_000, unitPriceMinor: 480_00 });
    await admin.env.DB.prepare("UPDATE tax_rates SET archived_at = '2026-12-15T00:00:00.000Z', is_default = 0 WHERE id = ?").bind(rate).run();
    const open = (await detail(admin, deal.id)).deal;
    await json(admin.env, admin.cookie, "POST", `/api/deals/${deal.id}/won`, { version: open.version, note: "" });
    const created = await json<{ invoice: Invoice }>(admin.env, admin.cookie, "POST", "/api/invoices", { dealId: deal.id });
    expect(created.body.invoice.lines.map((l) => l.taxRateIds)).toEqual([[]]);
    expect(created.body.invoice.taxMinor).toBe(0);
  });

  it("starts the deal's invoice with one line per product", async () => {
    const admin = await sessionAs("admin");
    const { rate, tracker, install } = await priceList(admin);
    const deal = await newDeal(admin);
    await json(admin.env, admin.cookie, "POST", `/api/deals/${deal.id}/products`, { productId: tracker, quantityMilli: 60_000, unitPriceMinor: 480_00 });
    await json(admin.env, admin.cookie, "POST", `/api/deals/${deal.id}/products`, { productId: install, quantityMilli: 4_000, unitPriceMinor: 1_200_00 });
    const open = (await detail(admin, deal.id)).deal;
    await json(admin.env, admin.cookie, "POST", `/api/deals/${deal.id}/won`, { version: open.version, note: "", amount: open.amount });

    const created = await json<{ invoice: Invoice }>(admin.env, admin.cookie, "POST", "/api/invoices", { dealId: deal.id });
    expect(created.status).toBe(201);
    expect(created.body.invoice.lines).toEqual([
      { description: "Fleet tracker", quantityMilli: 60_000, unitPriceMinor: 480_00, taxRateIds: [rate] },
      { description: "Installation day", quantityMilli: 4_000, unitPriceMinor: 1_200_00, taxRateIds: [] },
    ].map((l) => expect.objectContaining(l)));
    expect(created.body.invoice.subtotalMinor).toBe(33_600_00);
    expect(created.body.invoice.taxMinor).toBe(2_016_00);
  });
});
