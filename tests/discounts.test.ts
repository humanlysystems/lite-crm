import { describe, expect, it } from "vitest";
import { priceTableMarkdown } from "../src/documents/price-table";
import { discountOff, discountProblem, invoiceTotals, lineAmounts } from "../src/invoices/totals";
import { json, sessionAs } from "./helpers";
import { type Err, type Invoice, draftBody, newInvoice, runJobs } from "./invoice-fixtures";

// Discounts (mock discounts): a line keeps its list price and shows what was taken off, so the invoice is a record
// of the original cost as well as of what is charged.

type Session = Awaited<ReturnType<typeof sessionAs>>;
interface DealLine {
  id: string;
  listMinor: number;
  discountBp: number | null;
  discountMinor: number | null;
  discountOffMinor: number;
  amountMinor: number;
}
interface Detail {
  deal: { id: string; amount: number; version: number };
  products: DealLine[];
}
type DiscountedInvoice = Omit<Invoice, "lines"> & { discountMinor: number; subtotalMinor: number; taxMinor: number; lines: (Invoice["lines"][number] & { discountOffMinor: number })[] };

const detail = async (s: Session, dealId: string) => (await json<Detail>(s.env, s.cookie, "GET", `/api/deals/${dealId}`)).body;

/** An open deal with 60 trackers at USD 480.00 less 10% and 4 installation days at USD 1,200.00 less USD 1,200.00. */
async function discountedDeal(s: Session) {
  const rate = (await json<{ id: string }>(s.env, s.cookie, "POST", "/api/billing/tax-rates", { name: "Sales tax", ratePercent: 7 })).body.id;
  const tracker = (await json<{ id: string }>(s.env, s.cookie, "POST", "/api/products", { name: "Fleet tracker", prices: { USD: 480_00 }, taxRateId: rate })).body.id;
  const install = (await json<{ id: string }>(s.env, s.cookie, "POST", "/api/products", { name: "Installation day", prices: { USD: 1_200_00 }, taxRateId: null })).body.id;
  const deal = (await json<{ deal: { id: string } }>(s.env, s.cookie, "POST", "/api/deals", { name: "Riverbend fleet renewal", amount: 0 })).body.deal;
  const add = (body: Record<string, unknown>) => json<Err>(s.env, s.cookie, "POST", `/api/deals/${deal.id}/products`, body);
  expect((await add({ productId: tracker, quantityMilli: 60_000, unitPriceMinor: 480_00, discountBp: 1000 })).status).toBe(201);
  expect((await add({ productId: install, quantityMilli: 4_000, unitPriceMinor: 1_200_00, discountMinor: 1_200_00 })).status).toBe(201);
  return { dealId: deal.id, tracker };
}

describe("a line's discount", () => {
  it("takes a percentage, rounded like tax, or an amount off", () => {
    expect(discountOff(28_800_00, { discountBp: 1000 })).toBe(2_880_00);
    // Past 2^53 the percentage still rounds as the deal amount SQL rounds it: (list * bp + 5000) / 10000.
    expect(discountOff(9_999_999_999_908, { discountBp: 9511 })).toBe(9_510_999_999_912);
    expect(discountOff(1_005, { discountBp: 1000 })).toBe(101);
    expect(discountOff(4_800_00, { discountMinor: 1_200_00 })).toBe(1_200_00);
    expect(discountOff(4_800_00, {})).toBe(0);
  });

  it("works tax out on what is charged, after the discount", () => {
    const line = lineAmounts({ quantityMilli: 60_000, unitPriceMinor: 480_00, discountBp: 1000, rates: [{ id: "r", name: "Sales tax", rateBp: 700 }] });
    expect(line).toMatchObject({ listMinor: 28_800_00, discountMinor: 2_880_00, subtotalMinor: 25_920_00, taxMinor: 1_814_40 });
    const totals = invoiceTotals([line, lineAmounts({ quantityMilli: 1_000, unitPriceMinor: 100_00, rates: [] })]);
    expect(totals).toMatchObject({ listMinor: 28_900_00, discountMinor: 2_880_00, subtotalMinor: 26_020_00 });
  });

  it("is one of a percentage or an amount, within the line, and never on a line that takes an amount off", () => {
    expect(discountProblem({ quantityMilli: 1_000, unitPriceMinor: 100, discountBp: 1000, discountMinor: 5 })).toMatch(/not both/);
    expect(discountProblem({ quantityMilli: 1_000, unitPriceMinor: 100, discountMinor: 101 })).toMatch(/more than the line/);
    expect(discountProblem({ quantityMilli: 1_000, unitPriceMinor: -100, discountBp: 1000 })).toMatch(/takes an amount off/);
    expect(discountProblem({ quantityMilli: 1_000, unitPriceMinor: 100, discountBp: 10_001 })).toMatch(/between 0% and 100%/);
    expect(discountProblem({ quantityMilli: 1_000, unitPriceMinor: 100, discountBp: 1000 })).toBeNull();
  });
});

describe("discounts on a deal", () => {
  it("charge the net amount and keep the list price beside it", async () => {
    const admin = await sessionAs("admin");
    const { dealId } = await discountedDeal(admin);
    const { deal, products } = await detail(admin, dealId);
    expect(products.map((p) => [p.listMinor, p.discountOffMinor, p.amountMinor])).toEqual([
      [28_800_00, 2_880_00, 25_920_00],
      [4_800_00, 1_200_00, 3_600_00],
    ]);
    expect(deal.amount).toBe(29_520_00);
  });

  it("refuses both kinds at once and more than the line", async () => {
    const admin = await sessionAs("admin");
    const { dealId, tracker } = await discountedDeal(admin);
    const add = (body: Record<string, unknown>) => json<Err>(admin.env, admin.cookie, "POST", `/api/deals/${dealId}/products`, { productId: tracker, quantityMilli: 1_000, unitPriceMinor: 480_00, ...body });
    expect((await add({ discountBp: 500, discountMinor: 1 })).body.error.code).toBe("bad_discount");
    expect((await add({ discountMinor: 480_01 })).body.error.code).toBe("bad_discount");
    // A change keeps the line's discount unless it sends another.
    const line = (await detail(admin, dealId)).products[0]!;
    await json(admin.env, admin.cookie, "PATCH", `/api/deals/${dealId}/products/${line.id}`, { quantityMilli: 30_000, unitPriceMinor: 480_00, discountBp: null, discountMinor: 100_00 });
    expect((await detail(admin, dealId)).products[0]).toMatchObject({ discountBp: null, discountMinor: 100_00, amountMinor: 14_300_00 });
    await json(admin.env, admin.cookie, "PATCH", `/api/deals/${dealId}/products/${line.id}`, { quantityMilli: 20_000, unitPriceMinor: 480_00 });
    expect((await detail(admin, dealId)).products[0]).toMatchObject({ discountBp: null, discountMinor: 100_00, amountMinor: 9_500_00 });
  });
});

describe("discounts on an invoice", () => {
  async function invoiced() {
    const admin = await sessionAs("admin");
    const { dealId } = await discountedDeal(admin);
    const { deal } = await detail(admin, dealId);
    expect((await json(admin.env, admin.cookie, "POST", `/api/deals/${dealId}/won`, { version: deal.version, note: "", amount: deal.amount })).status).toBe(200);
    return { admin, invoice: (await newInvoice(admin.env, admin.cookie, dealId)) as DiscountedInvoice };
  }

  it("starts with each product's discount and totals the list price, the discounts and the subtotal", async () => {
    const { invoice } = await invoiced();
    expect(invoice.lines.map((l) => [l.discountBp, l.discountMinor, l.discountOffMinor])).toEqual([
      [1000, null, 2_880_00],
      [null, 1_200_00, 1_200_00],
    ]);
    expect(invoice).toMatchObject({ discountMinor: 4_080_00, subtotalMinor: 29_520_00, taxMinor: 1_814_40 });
  });

  it("keeps a discount through a save and refuses one on a line that takes an amount off", async () => {
    const { admin, invoice } = await invoiced();
    const lines = invoice.lines.map((l) => ({ description: l.description, quantityMilli: l.quantityMilli, unitPriceMinor: l.unitPriceMinor, taxRateIds: l.taxRateIds, discountBp: l.discountBp, discountMinor: l.discountMinor }));
    const saved = await json<{ invoice: DiscountedInvoice }>(admin.env, admin.cookie, "PUT", `/api/invoices/${invoice.id}`, draftBody(invoice, { lines }));
    expect(saved.body.invoice.discountMinor).toBe(4_080_00);
    const credit = { description: "Goodwill", quantityMilli: 1_000, unitPriceMinor: -100_00, taxRateIds: [], discountBp: 1000 };
    const refused = await json<Err>(admin.env, admin.cookie, "PUT", `/api/invoices/${invoice.id}`, draftBody(saved.body.invoice, { lines: [...lines, credit] }));
    expect(refused.body.error.code).toBe("bad_discount");
  });

  it("prints a Discount column and the list price, and a credit note copies them", async () => {
    const { admin, invoice } = await invoiced();
    const billTo = { name: "Riverbend Auto", contactName: "", email: "billing@riverbend.test", address: "", taxIds: [] };
    const ready = (await json<{ invoice: DiscountedInvoice }>(admin.env, admin.cookie, "PUT", `/api/invoices/${invoice.id}`, draftBody(invoice, { billTo }))).body.invoice;
    const sent = await json<{ invoice: DiscountedInvoice }>(admin.env, admin.cookie, "POST", `/api/invoices/${invoice.id}/send`, { version: ready.version });
    expect(sent.status).toBe(200);
    await runJobs(admin.env, admin.jobs);
    const html = admin.pdfs.at(-1)!.html;
    expect(html).toContain('<th class="r">Discount</th>');
    expect(html).toContain("-2,880.00<span class=\"off\">10%</span>");
    expect(html).toContain("List price");
    const note = await json<{ invoice: DiscountedInvoice }>(admin.env, admin.cookie, "POST", `/api/invoices/${invoice.id}/credit-note`, {});
    // A credit note copies the discounts, so it gives back exactly what was charged.
    expect(note.body.invoice).toMatchObject({ discountMinor: 4_080_00, subtotalMinor: 29_520_00 });
  });
});

describe("discounts in a quote's price table", () => {
  it("add a Discount column and the list price, and leave a table without them as it was", () => {
    const table = priceTableMarkdown(
      [
        { name: "Fleet tracker", quantityMilli: 60_000, unitPriceMinor: 480_00, discountBp: 1000, rate: null },
        { name: "Installation day", quantityMilli: 4_000, unitPriceMinor: 1_200_00, rate: null },
      ],
      "USD",
    );
    expect(table.split("\n")).toEqual([
      "| Description | Qty | Unit price | Discount | Tax | Amount (USD) |",
      "| --- | ---: | ---: | ---: | ---: | ---: |",
      "| Fleet tracker | 60 | 480.00 | -2,880.00 (10%) | None | 25,920.00 |",
      "| Installation day | 4 | 1,200.00 |  | None | 4,800.00 |",
      "| --- | ---: |",
      "| List price | USD 33,600.00 |",
      "| Discounts | USD -2,880.00 |",
      "| Subtotal | USD 30,720.00 |",
      "| Total | USD 30,720.00 |",
    ]);
  });
});
