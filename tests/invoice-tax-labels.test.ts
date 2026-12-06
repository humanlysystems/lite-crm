import { describe, expect, it, vi } from "vitest";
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

const routeStatuses = async (env: Env, invoiceId: string) =>
  (
    await env.DB.prepare("SELECT status FROM route_recipients WHERE subject_type = 'invoice' AND subject_id = ? AND status != 'cancelled' ORDER BY step, created_at")
      .bind(invoiceId)
      .all<{ status: string }>()
  ).results.map((r) => r.status);

/** One approval step with two named approvers acting in parallel, for the length of `body`. */
async function withTwoParallelApprovers(env: Env, firstId: string, secondId: string, body: () => Promise<void>): Promise<void> {
  await env.DB.prepare("UPDATE users SET can_approve_invoices = 1 WHERE id IN (?, ?)").bind(firstId, secondId).run();
  await env.DB.prepare("INSERT INTO settings (key, value, updated_at) VALUES ('invoice_approval', ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
    .bind(JSON.stringify({ mode: "all", thresholds: {}, steps: [[firstId, secondId]] }), new Date().toISOString())
    .run();
  try {
    await body();
  } finally {
    await env.DB.prepare("DELETE FROM settings WHERE key = 'invoice_approval'").run();
  }
}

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

  it("an older credit-note draft re-saved at a new rate prints its stored parts, not the credited invoice's label", async () => {
    const session = await sessionAs("admin");
    const { env, cookie } = session;
    const { invoice, rateId } = await draftAtVat5(session);
    await json(env, cookie, "POST", `/api/invoices/${invoice.id}/send`, { version: invoice.version });
    const credit = await json<{ invoice: Invoice }>(env, cookie, "POST", `/api/invoices/${invoice.id}/credit-note`);
    // Before labels were stored with lines: the rate is edited, the credit draft saved again (its taxes now
    // worked out at 10%), and the line keeps no label of its own.
    await setRatePercent(session, rateId, 10);
    const resaved = await json<{ invoice: Invoice }>(env, cookie, "PUT", `/api/invoices/${credit.body.invoice.id}`, draftBody(credit.body.invoice));
    expect(resaved.status).toBe(200);
    expect(resaved.body.invoice.taxMinor).toBe(10_00);
    await forgetStoredLabels(session, credit.body.invoice.id);

    expect(await paperTaxLabels(session, credit.body.invoice.id)).toEqual([undefined]);
    const creditSent = await json<{ invoice: Invoice }>(env, cookie, "POST", `/api/invoices/${credit.body.invoice.id}/send`, { version: resaved.body.invoice.version });
    expect(creditSent.status).toBe(200);
    expect(creditSent.body.invoice.taxMinor).toBe(10_00);
    expect(await paperTaxLabels(session, credit.body.invoice.id)).toEqual([undefined]);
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

  it("checks readiness for every approver of the last step, so parallel last approvers never record past a refusal", async () => {
    const session = await sessionAs("admin");
    const { env, cookie } = session;
    const first = await sessionAs("accounts");
    const second = await sessionAs("accounts");
    await withTwoParallelApprovers(env, first.user.id, second.user.id, async () => {
      const { invoice, rateId } = await draftAtVat5(session);
      const waiting = await json<{ invoice: Invoice }>(env, cookie, "POST", `/api/invoices/${invoice.id}/send`, { version: invoice.version });
      expect(waiting.body.invoice.status).toBe("awaiting_approval");
      await forgetStoredLabels(session, invoice.id);
      await setRatePercent(session, rateId, 10);

      // The first approver would not complete the route (the second still waits), yet is refused before recording.
      const refused = await json<Err>(first.env, first.cookie, "POST", `/api/invoices/${invoice.id}/approve`, { note: "" });
      expect(refused.status).toBe(409);
      expect(refused.body.error.code).toBe("tax_rates_changed");
      expect(await routeStatuses(env, invoice.id)).toEqual(["waiting", "waiting"]);
    });
  });

  it("puts a fully approved invoice back in draft when Send refuses it, instead of leaving it stuck", async () => {
    const session = await sessionAs("admin");
    const { env, cookie } = session;
    const first = await sessionAs("accounts");
    const second = await sessionAs("accounts");
    await withTwoParallelApprovers(env, first.user.id, second.user.id, async () => {
      const { invoice } = await draftAtVat5(session);
      await json(env, cookie, "POST", `/api/invoices/${invoice.id}/send`, { version: invoice.version });
      const approvedFirst = await json(first.env, first.cookie, "POST", `/api/invoices/${invoice.id}/approve`, { note: "" });
      expect(approvedFirst.status).toBe(200);
      // A refusal only Send itself makes (the pre-approval readiness check does not look at the recipient).
      await env.DB.prepare("UPDATE invoices SET bill_to = json_set(bill_to, '$.email', '') WHERE id = ?").bind(invoice.id).run();

      const refused = await json<Err>(second.env, second.cookie, "POST", `/api/invoices/${invoice.id}/approve`, { note: "" });
      expect(refused.status).toBe(409);
      expect(refused.body.error.code).toBe("returned_to_draft");
      expect(refused.body.error.message).toMatch(/back in draft/);
      expect(await routeStatuses(env, invoice.id)).toEqual(["approved", "approved"]);
      const recovered = await loadInvoice(env.DB, invoice.id);
      expect(recovered).toMatchObject({ status: "draft", number: null });
      const audit = await env.DB.prepare("SELECT detail FROM audit_log WHERE action = 'invoice.send_refused' AND object_id = ?").bind(invoice.id).first<{ detail: string }>();
      expect(JSON.parse(audit!.detail)).toEqual({ code: "no_email" });

      // Fixed and sent again: a fresh route starts, and the invoice goes out once it is approved.
      await env.DB.prepare("UPDATE invoices SET bill_to = json_set(bill_to, '$.email', 'billing@example.com') WHERE id = ?").bind(invoice.id).run();
      const again = await json<{ invoice: Invoice }>(env, cookie, "POST", `/api/invoices/${invoice.id}/send`, { version: recovered.version });
      expect(again.body.invoice.status).toBe("awaiting_approval");
      expect((await json(first.env, first.cookie, "POST", `/api/invoices/${invoice.id}/approve`, { note: "" })).status).toBe(200);
      const sent = await json<{ invoice: Invoice }>(second.env, second.cookie, "POST", `/api/invoices/${invoice.id}/approve`, { note: "" });
      expect(sent.status).toBe(200);
      expect(sent.body.invoice.status).toBe("sent");
    });
  });

  it("returns a refused approval to draft and audits it in one write, so a failing audit row leaves neither", async () => {
    const session = await sessionAs("admin");
    const { env, cookie } = session;
    const first = await sessionAs("accounts");
    const second = await sessionAs("accounts");
    await withTwoParallelApprovers(env, first.user.id, second.user.id, async () => {
      const { invoice } = await draftAtVat5(session);
      await json(env, cookie, "POST", `/api/invoices/${invoice.id}/send`, { version: invoice.version });
      expect((await json(first.env, first.cookie, "POST", `/api/invoices/${invoice.id}/approve`, { note: "" })).status).toBe(200);
      await env.DB.prepare("UPDATE invoices SET bill_to = json_set(bill_to, '$.email', '') WHERE id = ?").bind(invoice.id).run();
      const waitingVersion = (await loadInvoice(env.DB, invoice.id)).version;

      await env.DB.prepare("CREATE TRIGGER fail_refused_audit BEFORE INSERT ON audit_log WHEN NEW.action = 'invoice.send_refused' BEGIN SELECT RAISE(ABORT, 'audit unavailable'); END").run();
      const quiet = vi.spyOn(console, "error").mockImplementation(() => undefined);
      try {
        const failed = await json<Err>(second.env, second.cookie, "POST", `/api/invoices/${invoice.id}/approve`, { note: "" });
        expect(failed.status).toBe(500);
      } finally {
        quiet.mockRestore();
        await env.DB.prepare("DROP TRIGGER fail_refused_audit").run();
      }
      // Neither write stood: the invoice still waits, unchanged, with no refusal recorded.
      expect(await loadInvoice(env.DB, invoice.id)).toMatchObject({ status: "awaiting_approval", version: waitingVersion });
      const audits = await env.DB.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'invoice.send_refused' AND object_id = ?").bind(invoice.id).first<{ n: number }>();
      expect(audits!.n).toBe(0);
    });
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
