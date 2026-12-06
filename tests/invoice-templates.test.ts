import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { paperStyle, scopePaperCss } from "../src/invoices/paper-css";
import { type InvoiceView, renderInvoiceHtml } from "../src/invoices/render";
import { type SampleIssuer, sampleInvoiceView } from "../src/invoices/sample";
import { TEMPLATE_LAYOUTS, TEMPLATE_OPTIONS_DEFAULT, type TemplateLayout } from "../src/invoices/templates";
import { call, json, sessionAs } from "./helpers";

// The ten built-in invoice templates of the approved mock (mocks/settings-regroup.html): the paper each layout
// prints, the migration that adds the seven new ones, and the sample paper the Templates cards show.

const OPTIONS = { ...TEMPLATE_OPTIONS_DEFAULT, accent: "#2F86FF", showApprover: true };

/** A fixed seller for the layout checks; the route draws the workspace's default profile instead. */
const ISSUER: SampleIssuer = {
  seller: {
    name: "Acme Labs",
    legalName: "Acme Labs FZ-LLC",
    email: "billing@acme.example",
    address: "Office 1402\nDubai",
    country: "United Arab Emirates",
    taxIds: [{ label: "TRN", value: "100 2345 6789 0003" }],
    logo: null,
    icon: null,
  },
  currency: "AED",
  bankAccounts: [
    { label: "AED account", holder: "Acme Labs FZ-LLC", bankName: "Emirates NBD", bankAddress: "", iban: "AE07 0331 2345 6789 0123 456", swift: "EBILAEAD", accountNumber: "", routingCode: "" },
  ],
};

function view(layout: TemplateLayout, patch: Partial<InvoiceView> = {}): InvoiceView {
  return { ...sampleInvoiceView({ layout, title: "Invoice", options: OPTIONS }, ISSUER), ...patch };
}

/** The markup between two markers, to check which part of the page a block landed in. */
function between(html: string, from: string, to: string): string {
  const start = html.indexOf(from);
  expect(start).toBeGreaterThanOrEqual(0);
  const end = html.indexOf(to, start + from.length);
  return html.slice(start, end < 0 ? undefined : end);
}

describe("the ten paper layouts", () => {
  it("prints the same invoice in every layout: parties, lines, totals, pay, seal, approver and footer", () => {
    for (const layout of TEMPLATE_LAYOUTS) {
      const html = renderInvoiceHtml(view(layout, { template: { layout, title: "Invoice", options: { ...OPTIONS, footer: "Thanks <3" } } }));
      expect(html, layout).toContain(`<main class="page tpl-${layout}">`);
      expect(html, layout).toContain("Meridian Insurance");
      expect(html, layout).toContain("Tax ID 98 765 432 100");
      expect(html, layout).toContain("Platform licence<br>12 months, 50 seats");
      expect(html, layout).toContain("AED 27,300.00");
      expect(html, layout).toContain("IBAN AE07 0331 2345 6789 0123 456");
      expect(html, layout).toContain('alt="Company seal"');
      expect(html, layout).toContain("Approved by <b>Nadia Saleh</b>");
      expect(html, layout).toContain("Thanks &lt;3");
      expect(html, layout).toContain("--accent:#2F86FF");
    }
  });

  it("keeps Standard as it was: no band, side column or centred head", () => {
    const html = renderInvoiceHtml(view("standard"));
    expect(html).not.toContain('class="due-band"');
    expect(html).not.toContain('class="side"');
    expect(html).not.toContain('class="seller-line"');
    expect(html).toContain('<div class="ph"><div><div class="mark">A</div><div class="brand-text"><b>Acme Labs FZ-LLC</b>');
  });

  it("Modern fills the total with the accent", () => {
    expect(renderInvoiceHtml(view("modern"))).toContain(".sums .tot{border-top:0;margin-top:4px;padding:10px 12px;background:var(--accent);color:#fff}");
  });

  it("Minimal has wide margins, hairlines and a large total", () => {
    const html = renderInvoiceHtml(view("minimal"));
    expect(html).toContain(".page{padding:72px 76px 56px}");
    expect(html).toContain("font-size:1.875rem");
    expect(html).toContain(".mark{border-radius:50%}");
    // R:635: the head row's hairline is the mock's own #EDF0F4.
    expect(html).toContain("th{border-bottom-color:#EDF0F4}");
  });

  it("Ledger shades its rows and sets figures in the self-hosted IBM Plex Mono", () => {
    const html = renderInvoiceHtml(view("ledger"));
    expect(html).toContain("tbody tr:nth-child(even) td{background:#F8F9FB}");
    // R:640 changes only the family: the figures keep the paper's size.
    expect(html).toContain('td.r,.sums .r,.meta b{font-family:"IBM Plex Mono",ui-monospace,monospace}');
    expect(html).toContain('src:url("/fonts/ibm-plex-mono-latin-400-normal.woff2")');
    // 400 only, as the mock loads it: no heavier Mono face for the metadata to resolve to.
    expect(html).not.toContain("ibm-plex-mono-latin-500");
    // No font host but our own.
    expect(html).not.toMatch(/url\("https?:/);
  });

  it("Executive centres the mark, title and dates over a rule, with the seller's details under it", () => {
    const html = renderInvoiceHtml(view("executive"));
    const head = between(html, '<div class="ph">', '<div class="seller-line">');
    expect(head).toContain('<div class="mark">A</div>');
    expect(head).not.toContain("Acme Labs FZ-LLC");
    expect(between(html, '<div class="seller-line">', '<div class="parties">')).toContain("<b>Acme Labs FZ-LLC</b>");
    expect(html).toContain("border-bottom:2px solid var(--ink)");
  });

  it("Sidebar puts the seller, customer and payment in the side column and the lines beside it", () => {
    const html = renderInvoiceHtml(view("sidebar", { status: "draft", number: null, seal: null, sealPending: true }));
    const side = between(html, '<aside class="sidecol">', "</aside>");
    expect(side).toContain("Acme Labs FZ-LLC");
    expect(side).toContain("Bill to");
    expect(side).toContain("Pay by bank transfer");
    expect(side).not.toContain("<table>");
    const main = between(html, '<div class="maincol">', "</main>");
    expect(main).toContain('<div class="watermark">Draft. Not sent yet.</div>');
    expect(main).toContain("<table>");
    expect(main).toContain('<span class="seal-slot">Seal</span>');
    // R:779: the dates sit under the title in the main column, not beside it.
    expect(main).toMatch(/<div class="ph"><h1>Invoice<\/h1><div class="meta">/);
    expect(html).toContain(".ph{flex-direction:column;align-items:stretch;gap:8px}");
    // The customer's own page stacks the column on a phone; the PDF never does.
    expect(html).toMatch(/@media \(max-width:760px\)\{[^}]*\.page\{padding:28px 20px\}[\s\S]*\.page\{flex-direction:column;padding:0;min-height:0\}/);
    expect(renderInvoiceHtml(view("sidebar"), { phoneRules: "never" })).not.toContain("flex-direction:column;padding:0");
  });

  it("Accent puts the template's accent on the top edge, title and table head", () => {
    const html = renderInvoiceHtml(view("accent", { template: { layout: "accent", title: "Tax invoice", options: { ...OPTIONS, accent: "#AA3300" } } }));
    expect(html).toContain("--accent:#AA3300");
    expect(html).toContain(".page{border-top:8px solid var(--accent)}");
    expect(html).toContain("th{color:var(--accent);border-bottom:2px solid var(--accent)}");
    expect(html).toContain("<h1>Tax invoice</h1>");
  });

  it("Amount first shows the total and due date in a band under the head; a credit note says what it is", () => {
    const html = renderInvoiceHtml(view("due"));
    const band = between(html, '<div class="due-band">', '<div class="parties">');
    expect(band).toContain("Amount due by 4 Jan 2027");
    expect(band).toContain("<strong>AED 27,300.00</strong>");
    expect(band).toContain("Invoice 2026-0042");
    const credit = renderInvoiceHtml(view("due", { kind: "credit_note", number: "CN-0001", creditsNumber: "2026-0042" }));
    expect(between(credit, '<div class="due-band">', '<div class="parties">')).toContain("Total credit");
    expect(credit).toContain("Credit note CN-0001");
    expect(credit).not.toContain("Amount due by");
    expect(credit).not.toContain("Pay by bank transfer");
  });

  it("Boxed borders the parties, every cell and the totals", () => {
    const html = renderInvoiceHtml(view("boxed"));
    expect(html).toContain(".parties>div{border:1px solid #D5DAE3");
    expect(html).toContain("th,td{border:1px solid #D5DAE3;padding:9px 10px}");
    expect(html).toContain(".sums{border:1px solid #D5DAE3;border-top:0");
  });

  it("escapes what people typed, in every layout", () => {
    for (const layout of TEMPLATE_LAYOUTS) {
      const html = renderInvoiceHtml(view(layout, { template: { layout, title: "<img src=x>", options: OPTIONS }, billTo: { name: "<b>x</b>", address: "", taxIds: [] } }));
      expect(html, layout).not.toContain("<img src=x>");
      expect(html, layout).not.toContain("<b>x</b>");
    }
  });
});

describe("the paper rules the draft editor uses", () => {
  // web/src/screens/invoices/InvoicePaper.tsx draws a draft with these, scoped to its .invoice-sheet element.
  const scoped = (layout: TemplateLayout) => scopePaperCss(paperStyle(layout, "#2F86FF", "", "viewport"), ".invoice-sheet");

  it("are the server's own rules for the picked layout, every one under the editor's element", () => {
    const ledger = scoped("ledger");
    expect(ledger).toContain(".invoice-sheet tbody tr:nth-child(even) td{background:#F8F9FB}");
    expect(ledger).toContain('.invoice-sheet td.r,.invoice-sheet .sums .r,.invoice-sheet .meta b{font-family:"IBM Plex Mono"');
    expect(ledger).toContain(".invoice-sheet{color-scheme:light only;--accent:#2F86FF");
    expect(scoped("standard")).not.toContain("#F3F5F8");
    for (const layout of TEMPLATE_LAYOUTS) {
      const css = scoped(layout);
      // Nothing reaches the app around the editor: no font faces, no html/body or print rules, no bare selector.
      expect(css, layout).not.toContain("@font-face");
      expect(css, layout).not.toContain("html,body");
      expect(css, layout).not.toContain("@media print");
      const preludes = [...css.matchAll(/(?:^|\n)([^{}\n@][^{}]*)\{/g)].map((m) => m[1]!.trim());
      expect(preludes.length, layout).toBeGreaterThan(20);
      for (const prelude of preludes) for (const selector of prelude.split(",")) expect(selector.trim(), `${layout}: ${prelude}`).toMatch(/^\.invoice-sheet\b/);
    }
  });

  it("keep the phone rules at the 760px window width", () => {
    expect(scoped("sidebar")).toMatch(/@media \(max-width:760px\)\{\n[\s\S]*\.invoice-sheet \.page\{flex-direction:column;padding:0;min-height:0\}/);
  });
});

describe("light title and full-height side column", () => {
  it("Executive's title renders at 400, as the mock does (it loads no 300 face)", () => {
    const html = renderInvoiceHtml(view("executive"));
    expect(html).toContain("h1{font-weight:400;font-size:2.125rem;");
    expect(html).not.toContain("font-weight:300");
    expect(html).not.toContain("ibm-plex-sans-latin-300-normal.woff2");
  });

  it("Sidebar's column runs the sheet's full height on screen and every printed page", () => {
    const html = renderInvoiceHtml(view("sidebar"), { phoneRules: "never" });
    expect(html).toContain(".page{padding:0;display:flex;align-items:stretch;min-height:1018px}");
    expect(html).toContain('@media print{.page{min-height:0}.sidecol{background:none;position:relative}.page::before{content:"";position:fixed;top:0;bottom:0;left:0;width:220px;background:#F3F5F8}}');
  });
});

describe("migration 0018", () => {
  const NEW_LAYOUTS = ["minimal", "ledger", "executive", "sidebar", "accent", "due", "boxed"];
  const insertQueries = () => {
    const migration = env.TEST_MIGRATIONS.find((m) => m.name.startsWith("0018_"));
    if (!migration) throw new Error("no migration 0018");
    // The seven guarded inserts, not the rebuild's copy of the kept rows back into the table.
    return migration.queries.filter((q) => q.trimStart().startsWith("INSERT INTO invoice_templates (") && !q.includes("invoice_templates_keep"));
  };

  it("adds the seven templates with the mock's names, none of them the default", async () => {
    const { results } = await env.DB.prepare("SELECT id, name, layout, is_default, options FROM invoice_templates WHERE archived_at IS NULL ORDER BY id").all<{
      id: string;
      name: string;
      layout: string;
      is_default: number;
      options: string;
    }>();
    const byLayout = new Map(results.map((r) => [r.layout, r]));
    expect([...byLayout.keys()].sort()).toEqual([...TEMPLATE_LAYOUTS].sort());
    for (const layout of NEW_LAYOUTS) {
      expect(byLayout.get(layout)?.id).toBe(`template-${layout}`);
      expect(byLayout.get(layout)?.is_default).toBe(0);
      expect(JSON.parse(byLayout.get(layout)!.options)).toMatchObject({ accent: "#2F86FF", showApprover: true });
    }
    expect(byLayout.get("due")?.name).toBe("Amount first");
    expect(byLayout.get("standard")?.is_default).toBe(1);
  });

  it("allows the ten layouts and nothing else", async () => {
    await expect(
      env.DB.prepare("INSERT INTO invoice_templates (id, name, layout, title, options, is_default, created_at, updated_at) VALUES ('t-bad', 'Bad', 'fancy', 'Invoice', '{}', 0, 'x', 'x')").run(),
    ).rejects.toThrow();
  });

  it("runs its inserts again without a second template or a clash with an archived one", async () => {
    await env.DB.prepare("UPDATE invoice_templates SET archived_at = '2026-12-06T00:00:00.000Z' WHERE id = 'template-ledger'").run();
    // Someone already has a Boxed template of their own: the built-in is not added beside it.
    await env.DB.prepare("DELETE FROM invoice_templates WHERE id = 'template-boxed'").run();
    await env.DB.prepare("INSERT INTO invoice_templates (id, name, layout, title, options, is_default, created_at, updated_at) VALUES ('ours-boxed', 'Our form', 'boxed', 'Invoice', '{}', 0, 'x', 'x')").run();

    for (const query of insertQueries()) await env.DB.prepare(query).run();

    const rows = async (layout: string) =>
      (await env.DB.prepare("SELECT id, archived_at FROM invoice_templates WHERE layout = ? ORDER BY id").bind(layout).all<{ id: string; archived_at: string | null }>()).results;
    expect(await rows("ledger")).toEqual([{ id: "template-ledger", archived_at: "2026-12-06T00:00:00.000Z" }]);
    expect(await rows("boxed")).toEqual([{ id: "ours-boxed", archived_at: null }]);
    expect((await rows("minimal")).length).toBe(1);
  });
});

describe("template sample paper", () => {
  it("is the template's paper with the sample invoice, for Admin and Accounts only, framable by the app, never stored", async () => {
    const admin = await sessionAs("admin");
    const res = await call(admin.env, "GET", "/api/billing/templates/template-sidebar/sample", { cookie: admin.cookie });
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toContain("text/html");
    expect(res.headers.get("Cache-Control")).toBe("private, no-store");
    const csp = res.headers.get("Content-Security-Policy") ?? "";
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("frame-ancestors 'self'");
    expect(csp).not.toContain("script-src");
    const html = await res.text();
    expect(html).toContain('<main class="page tpl-sidebar">');
    expect(html).toContain("Meridian Insurance");
    expect(html).not.toContain("<script");

    const accounts = await sessionAs("accounts");
    expect((await call(accounts.env, "GET", "/api/billing/templates/template-due/sample", { cookie: accounts.cookie })).status).toBe(200);
    for (const role of ["manager", "sales", "viewer"] as const) {
      const other = await sessionAs(role);
      expect((await call(other.env, "GET", "/api/billing/templates/template-due/sample", { cookie: other.cookie })).status, role).toBe(403);
    }
    expect((await call(admin.env, "GET", "/api/billing/templates/template-due/sample")).status).toBe(401);
  });

  it("is from the default profile: its name, currency and default bank account, never a made-up seller", async () => {
    const { env: e, cookie } = await sessionAs("admin");
    expect((await json(e, cookie, "PUT", "/api/settings/currencies", { enabled: ["USD", "EUR"], default: "USD" })).status).toBe(200);
    await e.DB.prepare("UPDATE business_profiles SET legal_name = 'Harbour & Co Ltd', default_currency = 'EUR' WHERE is_default = 1").run();
    const sample = async () => (await call(e, "GET", "/api/billing/templates/template-standard/sample", { cookie })).text();

    let html = await sample();
    expect(html).toContain("Harbour &amp; Co Ltd");
    expect(html).toContain("EUR 27,300.00");
    expect(html).not.toContain("Acme");
    expect(html).not.toContain("Emirates NBD");
    expect(html).not.toContain("IBAN");

    const bank = await json(e, cookie, "POST", "/api/billing/bank-accounts", {
      businessId: "business-main",
      currency: "EUR",
      label: "Operating",
      bankName: "Harbour Bank",
      holder: "Harbour & Co Ltd",
      iban: "DE89 3704 0044 0532 0130 00",
      swift: "COBADEFF",
      accountNumber: "",
      bankAddress: "",
      routingCode: "",
    });
    expect(bank.status, JSON.stringify(bank.body)).toBe(201);
    html = await sample();
    expect(html).toContain("Harbour Bank");
    expect(html).toContain("DE89 3704 0044 0532 0130 00");
  });

  it("draws an edited template as it now is, and not an unknown or removed one", async () => {
    const { env: e, cookie } = await sessionAs("admin");
    const created = await json<{ id: string }>(e, cookie, "POST", "/api/billing/templates", { name: "Ours", layout: "executive", title: "Statement <1>", options: OPTIONS });
    expect(created.status).toBe(201);
    const html = await (await call(e, "GET", `/api/billing/templates/${created.body.id}/sample`, { cookie })).text();
    expect(html).toContain('<div class="seller-line">');
    expect(html).toContain("<h1>Statement &lt;1&gt;</h1>");

    expect((await call(e, "GET", "/api/billing/templates/nope/sample", { cookie })).status).toBe(404);
    expect((await json(e, cookie, "DELETE", `/api/billing/templates/${created.body.id}`)).status).toBe(200);
    expect((await call(e, "GET", `/api/billing/templates/${created.body.id}/sample`, { cookie })).status).toBe(404);
  });

  it("accepts the ten layouts in the template editor and refuses others", async () => {
    const { env: e, cookie } = await sessionAs("accounts");
    for (const layout of TEMPLATE_LAYOUTS) {
      expect((await json(e, cookie, "POST", "/api/billing/templates", { name: `T ${layout}`, layout, title: "Invoice", options: OPTIONS })).status, layout).toBe(201);
    }
    expect((await json(e, cookie, "POST", "/api/billing/templates", { name: "T", layout: "fancy", title: "Invoice", options: OPTIONS })).status).toBe(400);
  });
});
