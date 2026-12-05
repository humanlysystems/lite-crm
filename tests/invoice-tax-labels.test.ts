import { describe, expect, it } from "vitest";
import { invoiceView, loadInvoice, loadLines } from "../src/invoices/repo";
import { json, sessionAs } from "./helpers";
import { type Err, type Invoice, draftBody, newInvoice, wonDeal } from "./invoice-fixtures";

// The paper's Tax column names the rate each line's tax was worked out at. Amounts are worked out when the draft
// is saved, so the label is captured then too; a rate edited between Save and Send never relabels those amounts.

type Session = Awaited<ReturnType<typeof sessionAs>>;

async function draftAtVat5(session: Session): Promise<{ invoice: Invoice; rateId: string }> {
  const { env, cookie, user } = session;
  const rate = await json<{ id: string }>(env, cookie, "POST", "/api/billing/tax-rates", { name: "VAT", ratePercent: 5 });
  const created = await newInvoice(env, cookie, (await wonDeal(env, user.id)).dealId);
  const saved = await json<{ invoice: Invoice }>(env, cookie, "PUT", `/api/invoices/${created.id}`, draftBody(created, {
    lines: [{ description: "Work", quantityMilli: 1000, unitPriceMinor: 100_00, taxRateIds: [rate.body.id] }],
  }));
  expect(saved.status).toBe(200);
  expect(saved.body.invoice.taxMinor).toBe(5_00);
  return { invoice: saved.body.invoice, rateId: rate.body.id };
}

const setRatePercent = (session: Session, rateId: string, ratePercent: number) =>
  json(session.env, session.cookie, "PATCH", `/api/billing/tax-rates/${rateId}`, { name: "VAT", parts: null, ratePercent });

async function paperTaxLabels(session: Session, invoiceId: string): Promise<(string | undefined)[]> {
  const view = await invoiceView(session.env, await loadInvoice(session.env.DB, invoiceId), await loadLines(session.env.DB, invoiceId));
  return view.lines.map((line) => line.taxLabel);
}

/** As a line saved before labels were stored with it (migration 0019). */
const forgetStoredLabels = (session: Session, invoiceId: string) =>
  session.env.DB.prepare("UPDATE invoice_lines SET tax_labels = NULL WHERE invoice_id = ?").bind(invoiceId).run();

describe("tax labels on the paper", () => {
  it("sends the label the amounts were worked out at, even after the rate changed, and the credit note keeps it", async () => {
    const session = await sessionAs("admin");
    const { env, cookie } = session;
    const { invoice, rateId } = await draftAtVat5(session);
    await setRatePercent(session, rateId, 10);

    const sent = await json<{ invoice: Invoice }>(env, cookie, "POST", `/api/invoices/${invoice.id}/send`, { version: invoice.version });
    expect(sent.status).toBe(200);
    expect(sent.body.invoice).toMatchObject({ taxMinor: 5_00, totalMinor: 105_00 });
    expect(await paperTaxLabels(session, invoice.id)).toEqual(["VAT 5%"]);

    const credit = await json<{ invoice: Invoice }>(env, cookie, "POST", `/api/invoices/${invoice.id}/credit-note`);
    expect(credit.status).toBe(201);
    expect(await paperTaxLabels(session, credit.body.invoice.id)).toEqual(["VAT 5%"]);
    const creditSent = await json<{ invoice: Invoice }>(env, cookie, "POST", `/api/invoices/${credit.body.invoice.id}/send`, { version: credit.body.invoice.version });
    expect(creditSent.status).toBe(200);
    expect(creditSent.body.invoice.taxMinor).toBe(5_00);
    expect(await paperTaxLabels(session, credit.body.invoice.id)).toEqual(["VAT 5%"]);
  });

  it("an older credit-note draft takes its labels from the credited invoice and sends despite a rate change", async () => {
    const session = await sessionAs("admin");
    const { env, cookie } = session;
    const { invoice, rateId } = await draftAtVat5(session);
    const sent = await json<{ invoice: Invoice }>(env, cookie, "POST", `/api/invoices/${invoice.id}/send`, { version: invoice.version });
    expect(sent.status).toBe(200);
    const credit = await json<{ invoice: Invoice }>(env, cookie, "POST", `/api/invoices/${invoice.id}/credit-note`);
    // As a credit-note draft made before labels were stored with its lines, then the rate is edited.
    await forgetStoredLabels(session, credit.body.invoice.id);
    await setRatePercent(session, rateId, 10);

    expect(await paperTaxLabels(session, credit.body.invoice.id)).toEqual(["VAT 5%"]);
    const creditSent = await json<{ invoice: Invoice }>(env, cookie, "POST", `/api/invoices/${credit.body.invoice.id}/send`, { version: credit.body.invoice.version });
    expect(creditSent.status).toBe(200);
    // The copied amounts stand; nothing was recomputed at today's 10%.
    expect(creditSent.body.invoice).toMatchObject({ taxMinor: 5_00, totalMinor: 105_00 });
    expect(await paperTaxLabels(session, credit.body.invoice.id)).toEqual(["VAT 5%"]);
  });

  it("a rate-change refusal at the last approval leaves that approval step open", async () => {
    const session = await sessionAs("admin");
    const { env, cookie } = session;
    const approver = await sessionAs("accounts");
    await env.DB.prepare("UPDATE users SET can_approve_invoices = 1 WHERE id = ?").bind(approver.user.id).run();
    await env.DB.prepare("INSERT INTO settings (key, value, updated_at) VALUES ('invoice_approval', ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .bind(JSON.stringify({ mode: "all", thresholds: {}, steps: [] }), new Date().toISOString())
      .run();
    try {
      const { invoice, rateId } = await draftAtVat5(session);
      const waiting = await json<{ invoice: Invoice }>(env, cookie, "POST", `/api/invoices/${invoice.id}/send`, { version: invoice.version });
      expect(waiting.body.invoice.status).toBe("awaiting_approval");
      await forgetStoredLabels(session, invoice.id);
      await setRatePercent(session, rateId, 10);

      const refused = await json<Err>(approver.env, approver.cookie, "POST", `/api/invoices/${invoice.id}/approve`, { note: "" });
      expect(refused.status).toBe(409);
      expect(refused.body.error.code).toBe("tax_rates_changed");
      const route = await env.DB.prepare("SELECT status FROM route_recipients WHERE subject_type = 'invoice' AND subject_id = ?").bind(invoice.id).all<{ status: string }>();
      expect(route.results.map((r) => r.status)).toEqual(["waiting"]);
      expect(await loadInvoice(env.DB, invoice.id)).toMatchObject({ status: "awaiting_approval", number: null });
      // The step is still actionable: the approver can return it so the draft can be saved again.
      const returned = await json<{ invoice: Invoice }>(approver.env, approver.cookie, "POST", `/api/invoices/${invoice.id}/return`, { note: "Rates changed" });
      expect(returned.status).toBe(200);
      expect(returned.body.invoice.status).toBe("draft");
    } finally {
      await env.DB.prepare("DELETE FROM settings WHERE key = 'invoice_approval'").run();
    }
  });

  it("an older line with no stored label sends with today's label while today's rate still gives its amounts", async () => {
    const session = await sessionAs("admin");
    const { invoice } = await draftAtVat5(session);
    await forgetStoredLabels(session, invoice.id);

    const sent = await json<{ invoice: Invoice }>(session.env, session.cookie, "POST", `/api/invoices/${invoice.id}/send`, { version: invoice.version });
    expect(sent.status).toBe(200);
    expect(await paperTaxLabels(session, invoice.id)).toEqual(["VAT 5%"]);
  });

  it("refuses to send an older line whose rate changed since it was saved, until the draft is saved again", async () => {
    const session = await sessionAs("admin");
    const { env, cookie } = session;
    const { invoice, rateId } = await draftAtVat5(session);
    await forgetStoredLabels(session, invoice.id);
    await setRatePercent(session, rateId, 10);

    const refused = await json<Err>(env, cookie, "POST", `/api/invoices/${invoice.id}/send`, { version: invoice.version });
    expect(refused.status).toBe(409);
    expect(refused.body.error.code).toBe("tax_rates_changed");
    expect(refused.body.error.message).toMatch(/save it again/);
    // Nothing was sent or recomputed behind the person's back.
    const unchanged = await loadInvoice(env.DB, invoice.id);
    expect(unchanged).toMatchObject({ status: "draft", number: null, tax_minor: 5_00, version: invoice.version });
    // The draft preview prints that line's stored parts instead of a label that would contradict them.
    expect(await paperTaxLabels(session, invoice.id)).toEqual([undefined]);

    const resaved = await json<{ invoice: Invoice }>(env, cookie, "PUT", `/api/invoices/${invoice.id}`, draftBody(invoice));
    expect(resaved.body.invoice.taxMinor).toBe(10_00);
    const sent = await json<{ invoice: Invoice }>(env, cookie, "POST", `/api/invoices/${invoice.id}/send`, { version: resaved.body.invoice.version });
    expect(sent.status).toBe(200);
    expect(await paperTaxLabels(session, invoice.id)).toEqual(["VAT 10%"]);
  });
});
