import { describe, expect, it } from "vitest";
import { fillMergeFields, remainingPlaceholders } from "../src/documents/merge";
import { priceTableMarkdown } from "../src/documents/price-table";
import { paperBodyHtml, renderDocumentHtml } from "../src/documents/render";
import { renderMarkdown } from "../src/legal/markdown";
import { app } from "../src/app";
import { json, sessionAs } from "./helpers";
import { type Err, wonDeal } from "./invoice-fixtures";

// Quotes (mock quotes): {{deal.products}} is the deal's price table, {{valid_until}} the day the link expires.

const SALES_TAX = { id: "tax-sales", name: "Sales tax", rateBp: 700 };
const LINES = [
  { name: "Fleet tracker", quantityMilli: 60_000, unitPriceMinor: 480_00, rate: SALES_TAX },
  { name: "Driver app, yearly", quantityMilli: 60_000, unitPriceMinor: 240_00, rate: SALES_TAX },
  { name: "Installation day", quantityMilli: 4_000, unitPriceMinor: 1_200_00, rate: null },
];
const DOC = { eachLineAParagraph: true, tables: true };

describe("the price table", () => {
  it("lists each line with its tax and adds up like an invoice", () => {
    const table = priceTableMarkdown(LINES, "USD");
    expect(table.split("\n")).toEqual([
      "| Description | Qty | Unit price | Tax | Amount (USD) |",
      "| --- | ---: | ---: | ---: | ---: |",
      "| Fleet tracker | 60 | 480.00 | 7% | 28,800.00 |",
      "| Driver app, yearly | 60 | 240.00 | 7% | 14,400.00 |",
      "| Installation day | 4 | 1,200.00 | None | 4,800.00 |",
      "| --- | ---: |",
      "| Subtotal | USD 48,000.00 |",
      "| Sales tax 7% | USD 3,024.00 |",
      "| Total | USD 51,024.00 |",
    ]);
  });

  it("a rate that prints no tax line reads None, like a line without a rate", () => {
    const table = priceTableMarkdown([{ ...LINES[0]!, rate: { id: "t0", name: "No tax", rateBp: 0, parts: [] } }], "USD");
    expect(table).toContain("| Fleet tracker | 60 | 480.00 | None | 28,800.00 |");
  });

  it("is empty without lines, so the field stays for Send to refuse", () => {
    expect(priceTableMarkdown([], "USD")).toBe("");
  });

  it("renders as the invoice paper's table and sums", () => {
    const html = renderMarkdown(priceTableMarkdown(LINES, "USD"), DOC);
    expect(html).toContain('<div class="price-table" role="group" aria-label="Price table"><table><thead><tr><th>Description</th><th class="r">Qty</th>');
    expect(html).toContain('<tr><td>Installation day</td><td class="r">4</td><td class="r">1,200.00</td><td class="r">None</td><td class="r">4,800.00</td></tr>');
    expect(html).toContain('<div class="sums" aria-label="Totals"><span class="muted">Subtotal</span><span class="r">USD 48,000.00</span>');
    expect(html).toContain('<span class="tot">Total</span><span class="tot r">USD 51,024.00</span></div></div>');
  });

  it("a product name can't break out of its cell or become markup", () => {
    const html = renderMarkdown(priceTableMarkdown([{ ...LINES[0]!, name: "A | B **x** <b>" }], "USD"), DOC);
    expect(html).toContain("<td>A | B **x** &lt;b&gt;</td>");
    expect(html).not.toContain("<strong>");
  });

  it("legal pages and lines that aren't a table stay text; a pipe outside a cell needs no escape", () => {
    expect(renderMarkdown("| a | b |")).toBe("<p>| a | b |</p>");
    expect(renderMarkdown(fillMergeFields("{{deal.name}}", { "deal.name": "A | B" }))).toBe("<p>A | B</p>");
    expect(renderMarkdown("| just a line", DOC)).toBe("<p>| just a line</p>");
  });
});

describe("filling {{deal.products}}", () => {
  const table = priceTableMarkdown(LINES, "USD");

  it("fills only on a line of its own; inside a sentence it stays and blocks Send", () => {
    const filled = fillMergeFields("## Offer\n{{deal.products}}\nPrice: {{deal.products}}.", { "deal.products": table });
    expect(filled).toBe(`## Offer\n${table}\nPrice: {{deal.products}}.`);
    expect(remainingPlaceholders(filled)).toEqual(["deal.products"]);
    // Text pasted with Windows line endings fills the same way.
    expect(remainingPlaceholders(fillMergeFields("## Offer\r\n{{deal.products}}\r\nDone.", { "deal.products": table }))).toEqual([]);
  });

  it("the preview tints the whole table and shows a misplaced or empty one in red", () => {
    const html = paperBodyHtml("Quote", "{{deal.products}}\nPrice: {{deal.products}}.", { "deal.products": table });
    expect(html).toContain('<div class="price-table f-block" role="group"');
    expect(html).toContain('<p>Price: <mark class="f missing">{{deal.products}}</mark>.</p>');
    expect(paperBodyHtml("Quote", "{{deal.products}}", { "deal.products": "" })).toContain('<p><mark class="f missing">{{deal.products}}</mark></p>');
  });

  it("the sent copy and the PDF draw the frozen table without the tint", () => {
    const body = fillMergeFields("{{deal.products}}", { "deal.products": table });
    expect(paperBodyHtml("Quote", body, null)).toContain('<div class="price-table" role="group"');
    const pdf = renderDocumentHtml({ title: "Quote", typeLabel: "Quote", companyName: "Acme", bodyMarkdown: body });
    expect(pdf).toContain('<span class="tot r">USD 51,024.00</span>');
    expect(pdf).toContain(".price-table thead{display:table-header-group}");
  });
});

describe("a quote on a deal", () => {
  it("previews the deal's products, waits for them, and freezes the table and validity at Send", async () => {
    const s = await sessionAs("manager");
    const { dealId } = await wonDeal(s.env, s.user.id);
    await s.env.DB.prepare("UPDATE deals SET outcome = 'open', closed_at = NULL, stage_id = 'stage-proposal', currency = 'USD' WHERE id = ?").bind(dealId).run();
    const t = await json<{ template: { id: string } }>(s.env, s.cookie, "POST", "/api/doc-templates", {
      name: "Quote",
      typeLabel: "Quote",
      body: "## What we offer\n{{deal.products}}\n\nThis quote can be signed until {{valid_until}}.",
    });
    const created = await json<{ document: { id: string; version: number; body: string; missing: string[]; route: unknown[] }; bodyHtml: string }>(s.env, s.cookie, "POST", "/api/documents", {
      templateId: t.body.template.id,
      subjectType: "deal",
      subjectId: dealId,
    });
    expect(created.body.document.missing).toEqual(["deal.products"]);
    expect((created.body as unknown as { dealHasProducts: boolean }).dealHasProducts).toBe(false);
    expect(created.body.bodyHtml).toContain('<mark class="f missing">{{deal.products}}</mark>');

    const at = new Date().toISOString();
    await s.env.DB.batch([
      s.env.DB.prepare("INSERT INTO tax_rates (id, name, rate_bp, created_at, updated_at) VALUES ('tax-q', 'Sales tax', 700, ?, ?)").bind(at, at),
      s.env.DB.prepare("INSERT INTO products (id, name, prices, tax_rate_id, created_at, updated_at) VALUES ('prod-q', 'Fleet tracker', '{\"USD\":48000}', 'tax-q', ?, ?)").bind(at, at),
      s.env.DB.prepare("INSERT INTO deal_products (id, deal_id, product_id, name, quantity_milli, unit_price_minor, tax_rate_id, created_at) VALUES ('dp-q', ?, 'prod-q', 'Fleet tracker', 60000, 48000, 'tax-q', ?)").bind(dealId, at),
    ]);
    const detail = await json<{ document: { version: number; missing: string[]; route: unknown[]; body: string }; bodyHtml: string }>(s.env, s.cookie, "GET", `/api/documents/${created.body.document.id}`);
    expect(detail.body.document.missing).toEqual([]);
    expect((detail.body as unknown as { dealHasProducts: boolean }).dealHasProducts).toBe(true);
    expect(detail.body.bodyHtml).toContain('<div class="price-table f-block"');
    expect(detail.body.bodyHtml).toContain('<span class="tot r">USD 30,816.00</span>');

    const saved = await json<{ document: { version: number } }>(s.env, s.cookie, "PUT", `/api/documents/${created.body.document.id}`, {
      version: detail.body.document.version,
      title: "Quote",
      body: detail.body.document.body,
      route: [{ role: "sign", step: 1, userId: null, email: "dana@riverbend.example", name: "Dana Brooks" }],
    });
    const sent = await json<{ document: { body: string; expiresAt: string } } & Err>(s.env, s.cookie, "POST", `/api/documents/${created.body.document.id}/send`, { version: saved.body.document.version });
    expect(sent.status).toBe(200);
    expect(sent.body.document.body).toContain("| Fleet tracker | 60 | 480.00 | 7% | 28,800.00 |");
    const expiry = new Intl.DateTimeFormat("en-GB", { timeZone: "UTC", day: "numeric", month: "long", year: "numeric" }).format(new Date(sent.body.document.expiresAt));
    expect(sent.body.document.body).toContain(`This quote can be signed until ${expiry}.`);

    // A price changed after Send leaves the sent quote as it was.
    await s.env.DB.prepare("UPDATE deal_products SET unit_price_minor = 1 WHERE id = 'dp-q'").run();
    const after = await json<{ document: { body: string } }>(s.env, s.cookie, "GET", `/api/documents/${created.body.document.id}`);
    expect(after.body.document.body).toContain("| Fleet tracker | 60 | 480.00 | 7% | 28,800.00 |");
    const preview = await (await app.request(`/api/documents/${created.body.document.id}/preview`, { headers: { Cookie: s.cookie } }, s.env)).text();
    expect(preview).toContain("USD 30,816.00");
  });

  it("offers a quote skeleton", async () => {
    const s = await sessionAs("sales");
    const res = await json<{ skeletons: { name: string; body: string }[] }>(s.env, s.cookie, "GET", "/api/doc-templates/skeletons");
    const quote = res.body.skeletons.find((k) => k.name === "Quote (example)");
    expect(quote?.body).toContain("## What we offer\n{{deal.products}}\n");
    expect(quote?.body).toContain("{{valid_until}}");
  });
});
