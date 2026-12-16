import { afterEach, describe, expect, it } from "vitest";
import { json, sessionAs } from "./helpers";
import { type Err, type Invoice, newInvoice, wonDeal } from "./invoice-fixtures";

// A credit note voids the whole invoice it credits, so it is approved by that invoice's amount and only one of them
// can ever go out.

afterEach(async () => {
  const { env } = await sessionAs("viewer");
  await env.DB.prepare("DELETE FROM settings WHERE key = 'invoice_approval'").run();
});

async function sentInvoice() {
  const s = await sessionAs("accounts");
  const owner = await sessionAs("sales");
  const { dealId } = await wonDeal(s.env, owner.user.id);
  const inv = await newInvoice(s.env, s.cookie, dealId);
  const sent = (await json<{ invoice: Invoice }>(s.env, s.cookie, "POST", `/api/invoices/${inv.id}/send`, { version: inv.version })).body.invoice;
  expect(sent.status).toBe("sent");
  return { ...s, invoice: sent };
}

describe("credit notes", () => {
  it("two clicks at once make one draft", async () => {
    const { env, cookie, invoice } = await sentInvoice();
    const made = await Promise.all([1, 2].map(() => json<{ invoice: Invoice }>(env, cookie, "POST", `/api/invoices/${invoice.id}/credit-note`)));
    expect(new Set(made.map((m) => m.body.invoice.id)).size).toBe(1);
    const live = await env.DB.prepare("SELECT COUNT(*) AS n FROM invoices WHERE credits_invoice_id = ? AND status != 'void'").bind(invoice.id).first<{ n: number }>();
    expect(live?.n).toBe(1);
  });

  it("a second credit note for an invoice already voided can't be sent", async () => {
    const { env, cookie, invoice } = await sentInvoice();
    const first = (await json<{ invoice: Invoice }>(env, cookie, "POST", `/api/invoices/${invoice.id}/credit-note`)).body.invoice;
    // A second draft, as two requests racing past the old check could leave: hide the first, make another, unhide it.
    await env.DB.prepare("UPDATE invoices SET credits_invoice_id = NULL WHERE id = ?").bind(first.id).run();
    const secondId = (await json<{ invoice: Invoice }>(env, cookie, "POST", `/api/invoices/${invoice.id}/credit-note`)).body.invoice.id;
    expect(secondId).not.toBe(first.id);
    await env.DB.prepare("UPDATE invoices SET credits_invoice_id = ? WHERE id = ?").bind(invoice.id, first.id).run();
    expect((await json(env, cookie, "POST", `/api/invoices/${first.id}/send`, { version: first.version })).status).toBe(200);
    const second = await env.DB.prepare("SELECT version FROM invoices WHERE id = ?").bind(secondId).first<{ version: number }>();
    const refused = await json<Err>(env, cookie, "POST", `/api/invoices/${secondId}/send`, { version: second!.version });
    expect(refused.body.error.code).toBe("already_credited");
    const after = await env.DB.prepare("SELECT status, number FROM invoices WHERE id = ?").bind(secondId).first<{ status: string; number: string | null }>();
    expect(after).toEqual({ status: "draft", number: null });
  });

  it("needs the approval its credited invoice would, even when edited down to nothing", async () => {
    const { env, cookie, invoice } = await sentInvoice();
    await env.DB.prepare("INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES ('invoice_approval', ?, ?)")
      .bind(JSON.stringify({ mode: "above", thresholds: { [invoice.currency]: invoice.totalMinor - 1 }, steps: [] }), new Date().toISOString())
      .run();
    const credit = (await json<{ invoice: Invoice }>(env, cookie, "POST", `/api/invoices/${invoice.id}/credit-note`)).body.invoice;
    await env.DB.prepare("UPDATE invoices SET total_minor = 0, subtotal_minor = 0, tax_minor = 0 WHERE id = ?").bind(credit.id).run();
    const sent = await json<{ invoice: Invoice }>(env, cookie, "POST", `/api/invoices/${credit.id}/send`, { version: credit.version });
    expect(sent.body.invoice.status).toBe("awaiting_approval");
    expect((await json<{ invoice: Invoice }>(env, cookie, "GET", `/api/invoices/${invoice.id}`)).body.invoice.status).toBe("sent");
  });
});
