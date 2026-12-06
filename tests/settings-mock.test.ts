import { describe, expect, it } from "vitest";
import { renderInvoiceHtml } from "../src/invoices/render";
import { invoiceView, loadInvoice, loadLines } from "../src/invoices/repo";
import { invoiceTotals, lineAmounts } from "../src/invoices/totals";
import { json, seedUser, sessionAs } from "./helpers";
import { type Err, type Invoice, draftBody, newInvoice, wonDeal } from "./invoice-fixtures";

// Backend pieces the Settings screens need to follow the approved mock: tax rates made of parts and the
// "Start from" presets, the approver-name switch, the Stripe switch, and "has signed in" for People.

interface TaxRateOut {
  id: string;
  name: string;
  rateBp: number;
  isDefault: boolean;
  parts: { name: string; rateBp: number }[] | null;
}

describe("tax rates made of parts", () => {
  it("prints one tax line per part, each rounded on its own", () => {
    const gst = { id: "g", name: "GST 18%", rateBp: 1800, parts: [{ name: "CGST", rateBp: 900 }, { name: "SGST", rateBp: 900 }] };
    const line = lineAmounts({ quantityMilli: 1000, unitPriceMinor: 1001, rates: [gst] });
    expect(line.taxes).toEqual([
      { name: "CGST", rateBp: 900, amountMinor: 90 },
      { name: "SGST", rateBp: 900, amountMinor: 90 },
    ]);
    expect(line.totalMinor).toBe(1181);
    const noTax = lineAmounts({ quantityMilli: 1000, unitPriceMinor: 500, rates: [{ id: "n", name: "No tax", rateBp: 0, parts: [] }] });
    expect(noTax.taxes).toEqual([]);
    // A rate without parts (every rate made before parts existed) prints exactly as it did.
    const legacy = lineAmounts({ quantityMilli: 1000, unitPriceMinor: 1000, rates: [{ id: "v", name: "VAT", rateBp: 500 }] });
    expect(invoiceTotals([legacy]).taxes).toEqual([{ name: "VAT", rateBp: 500, amountMinor: 50 }]);
  });

  it("stores parts, sums them into rateBp, and drafts print each part", async () => {
    const { env, cookie, user } = await sessionAs("admin");
    const created = await json<{ id: string }>(env, cookie, "POST", "/api/billing/tax-rates", {
      name: "GST 18%",
      parts: [
        { name: "CGST", ratePercent: 9 },
        { name: "SGST", ratePercent: 9 },
      ],
    });
    expect(created.status).toBe(201);
    const rates = await json<{ taxRates: TaxRateOut[] }>(env, cookie, "GET", "/api/billing/tax-rates");
    expect(rates.body.taxRates.find((r) => r.id === created.body.id)).toMatchObject({ name: "GST 18%", rateBp: 1800, parts: [{ name: "CGST", rateBp: 900 }, { name: "SGST", rateBp: 900 }] });

    const inv = await newInvoice(env, cookie, (await wonDeal(env, user.id, 100_00)).dealId);
    const saved = await json<{ invoice: Invoice }>(
      env,
      cookie,
      "PUT",
      `/api/invoices/${inv.id}`,
      draftBody(inv, { lines: [{ description: "Work", quantityMilli: 1000, unitPriceMinor: 100_00, taxRateIds: [created.body.id] }] }),
    );
    expect(saved.status).toBe(200);
    expect(saved.body.invoice.taxes).toEqual([
      { name: "CGST", rateBp: 900, amountMinor: 9_00 },
      { name: "SGST", rateBp: 900, amountMinor: 9_00 },
    ]);
    expect(saved.body.invoice.totalMinor).toBe(118_00);

    // Editing the rate later changes drafts only when they are saved again, never lines already worked out.
    await json(env, cookie, "PATCH", `/api/billing/tax-rates/${created.body.id}`, { parts: null, ratePercent: 18, name: "IGST" });
    const after = await json<{ taxRates: TaxRateOut[] }>(env, cookie, "GET", "/api/billing/tax-rates");
    expect(after.body.taxRates.find((r) => r.id === created.body.id)).toMatchObject({ name: "IGST", rateBp: 1800, parts: null });
    const reread = await json<{ invoice: Invoice }>(env, cookie, "GET", `/api/invoices/${inv.id}`);
    expect(reread.body.invoice.taxes.map((t) => t.name)).toEqual(["CGST", "SGST"]);
  });

  it("prints the picked tax group's label in the paper's Tax column, as the mock does", async () => {
    const { env, cookie, user } = await sessionAs("admin");
    const zero = await json<{ id: string }>(env, cookie, "POST", "/api/billing/tax-rates", { name: "Zero-rated", parts: [{ name: "VAT", ratePercent: 0 }] });
    const gst = await json<{ id: string }>(env, cookie, "POST", "/api/billing/tax-rates", {
      name: "GST 18% (CGST + SGST)",
      parts: [
        { name: "CGST", ratePercent: 9 },
        { name: "SGST", ratePercent: 9 },
      ],
    });
    const vat = await json<{ id: string }>(env, cookie, "POST", "/api/billing/tax-rates", { name: "VAT", ratePercent: 5 });
    const inv = await newInvoice(env, cookie, (await wonDeal(env, user.id, 100_00)).dealId);
    const line = (taxRateIds: string[]) => ({ description: "Work", quantityMilli: 1000, unitPriceMinor: 100_00, taxRateIds });
    const saved = await json(env, cookie, "PUT", `/api/invoices/${inv.id}`, draftBody(inv, { lines: [line([zero.body.id]), line([gst.body.id]), line([vat.body.id]), line([])] }));
    expect(saved.status).toBe(200);
    const view = await invoiceView(env, await loadInvoice(env.DB, inv.id), await loadLines(env.DB, inv.id));
    expect(view.lines.map((l) => l.taxLabel)).toEqual(["Zero-rated", "GST 18% (CGST + SGST)", "VAT 5%", "No tax"]);
    const html = renderInvoiceHtml(view);
    expect(html).toContain(">Zero-rated</td>");
    expect(html).not.toContain("CGST 9% + SGST 9%");
  });

  it("refuses a rate with neither a percent nor parts", async () => {
    const { env, cookie } = await sessionAs("accounts");
    expect((await json<Err>(env, cookie, "POST", "/api/billing/tax-rates", { name: "VAT" })).status).toBe(400);
  });

  it("applies a preset: old rates archived, the first preset rate is the default, Sales can't", async () => {
    const { env, cookie } = await sessionAs("accounts");
    const old = await json<{ id: string }>(env, cookie, "POST", "/api/billing/tax-rates", { name: "Old", ratePercent: 7 });
    const applied = await json(env, cookie, "POST", "/api/billing/tax-rates/preset", { preset: "india" });
    expect(applied.status).toBe(200);
    const rates = await json<{ taxRates: TaxRateOut[]; preset: string | null }>(env, cookie, "GET", "/api/billing/tax-rates");
    expect(rates.body.preset).toBe("india");
    expect(rates.body.taxRates.map((r) => r.id)).not.toContain(old.body.id);
    expect(rates.body.taxRates.map((r) => [r.name, r.rateBp, r.isDefault])).toEqual([
      ["GST 18% (CGST + SGST)", 1800, true],
      ["IGST", 1800, false],
    ]);
    const sales = await sessionAs("sales");
    expect((await json(sales.env, sales.cookie, "POST", "/api/billing/tax-rates/preset", { preset: "uk" })).status).toBe(403);
  });

  it("lists archived rates that drafts still use apart from the ones to pick, so the editor's totals match", async () => {
    const { env, cookie, user } = await sessionAs("admin");
    const kept = await json<{ id: string }>(env, cookie, "POST", "/api/billing/tax-rates", { name: "Kept", ratePercent: 7 });
    const unused = await json<{ id: string }>(env, cookie, "POST", "/api/billing/tax-rates", { name: "Unused", ratePercent: 3 });
    const inv = await newInvoice(env, cookie, (await wonDeal(env, user.id, 100_00)).dealId);
    const line = { description: "Work", quantityMilli: 1000, unitPriceMinor: 100_00, taxRateIds: [kept.body.id] };
    const draft = (await json<{ invoice: Invoice }>(env, cookie, "PUT", `/api/invoices/${inv.id}`, draftBody(inv, { lines: [line] }))).body.invoice;
    await json(env, cookie, "POST", "/api/billing/tax-rates/preset", { preset: "uae" });

    const rates = await json<{ taxRates: TaxRateOut[]; archivedInUse: TaxRateOut[] }>(env, cookie, "GET", "/api/billing/tax-rates");
    expect(rates.body.taxRates.map((r) => r.id)).not.toContain(kept.body.id);
    expect(rates.body.archivedInUse.map((r) => r.id)).toContain(kept.body.id);
    expect(rates.body.archivedInUse.map((r) => r.id)).not.toContain(unused.body.id);
    expect(rates.body.archivedInUse.find((r) => r.id === kept.body.id)).toMatchObject({ name: "Kept", rateBp: 700, isDefault: false });
    // The server still charges it on the next save: the same 7% the editor now counts.
    const saved = await json<{ invoice: Invoice }>(env, cookie, "PUT", `/api/invoices/${inv.id}`, draftBody(draft, { lines: [line] }));
    expect(saved.body.invoice.taxes).toEqual([{ name: "Kept", rateBp: 700, amountMinor: 7_00 }]);
  });
});

describe("business tax IDs", () => {
  it("edits label and value", async () => {
    const { env, cookie } = await sessionAs("admin");
    const added = await json<{ id: string }>(env, cookie, "POST", "/api/billing/tax-ids", { label: "TRN", value: "100" });
    expect((await json(env, cookie, "PATCH", `/api/billing/tax-ids/${added.body.id}`, { label: "TRN (VAT)", value: "100234567800003" })).status).toBe(200);
    const list = await json<{ taxIds: { id: string; label: string; value: string }[] }>(env, cookie, "GET", "/api/billing/tax-ids");
    expect(list.body.taxIds.find((t) => t.id === added.body.id)).toMatchObject({ label: "TRN (VAT)", value: "100234567800003" });
  });
});

describe("approval and Stripe switches", () => {
  it("keeps Print approver name when an older client saves the rule without it", async () => {
    const { env, cookie } = await sessionAs("admin");
    expect((await json<{ printApproverName: boolean }>(env, cookie, "GET", "/api/billing/approval")).body.printApproverName).toBe(true);
    await json(env, cookie, "PUT", "/api/billing/approval", { mode: "off", thresholds: {}, steps: [], printApproverName: false });
    await json(env, cookie, "PUT", "/api/billing/approval", { mode: "all", thresholds: {}, steps: [] });
    const rule = await json<{ mode: string; printApproverName: boolean }>(env, cookie, "GET", "/api/billing/approval");
    expect(rule.body).toMatchObject({ mode: "all", printApproverName: false });
    await json(env, cookie, "PUT", "/api/billing/approval", { mode: "off", thresholds: {}, steps: [], printApproverName: true });
  });

  it("reports whether Stripe is set up and lets Admin and Accounts switch it", async () => {
    const { env, cookie } = await sessionAs("accounts");
    expect((await json(env, cookie, "GET", "/api/billing/stripe")).body).toEqual({ configured: false, enabled: false });
    const on = await json(env, cookie, "PUT", "/api/billing/stripe", { enabled: true });
    expect(on.body).toEqual({ configured: false, enabled: true });
    const sales = await sessionAs("sales");
    expect((await json(sales.env, sales.cookie, "PUT", "/api/billing/stripe", { enabled: true })).status).toBe(403);
    await json(env, cookie, "PUT", "/api/billing/stripe", { enabled: false });
  });
});

describe("people", () => {
  it("says who has signed in", async () => {
    const { env, cookie, user } = await sessionAs("admin");
    const invitee = await seedUser(env, { role: "viewer" });
    const people = await json<{ users: { id: string; hasSignedIn: boolean }[] }>(env, cookie, "GET", "/api/users");
    expect(people.body.users.find((u) => u.id === user.id)?.hasSignedIn).toBe(true);
    expect(people.body.users.find((u) => u.id === invitee.id)?.hasSignedIn).toBe(false);
  });
});
