import { describe, expect, it } from "vitest";
import { json, sessionAs } from "./helpers";
import { type Err, type Invoice, draftBody, newInvoice, wonDeal } from "./invoice-fixtures";

// A paid proof of concept and its invoice (mock poc-invoice).

type PocJson = { feeMinor: number | null; feeOffDealInvoice: boolean; invoice: { id: string; number: string | null; status: string } | null };
type PocInvoice = Invoice & { forPoc: boolean };

/** An open deal for Globex: the won fixture, reopened. */
async function openDeal(env: Env, ownerId: string, amount = 48_000_00) {
  const deal = await wonDeal(env, ownerId, amount);
  await env.DB.prepare("UPDATE deals SET outcome = 'open', closed_at = NULL WHERE id = ?").bind(deal.dealId).run();
  return deal;
}

const pocBody = (patch: Record<string, unknown> = {}) => ({ startDate: "2026-12-01", plannedEnd: "2026-12-30", criteria: [], notes: "", ...patch });

async function salesTax(env: Env, cookie: string) {
  const rate = await json<{ id: string }>(env, cookie, "POST", "/api/billing/tax-rates", { name: "Sales tax", ratePercent: 7, isDefault: true });
  expect(rate.status).toBe(201);
  return rate.body.id;
}

async function pocOf(env: Env, cookie: string, dealId: string) {
  return (await json<{ poc: PocJson }>(env, cookie, "GET", `/api/deals/${dealId}`)).body.poc;
}

describe("paid proof of concept", () => {
  it("keeps the fee and its choice when a client leaves them out", async () => {
    const { env, cookie, user } = await sessionAs("admin");
    const { dealId } = await openDeal(env, user.id);
    expect((await json(env, cookie, "PUT", `/api/deals/${dealId}/poc`, pocBody({ feeMinor: 5_000_00, feeOffDealInvoice: false }))).status).toBe(200);
    expect((await json(env, cookie, "PUT", `/api/deals/${dealId}/poc`, pocBody({ outcome: "passed", actualEnd: "2026-12-20" }))).status).toBe(200);
    expect(await pocOf(env, cookie, dealId)).toMatchObject({ feeMinor: 5_000_00, feeOffDealInvoice: false, invoice: null });
    expect((await json(env, cookie, "PUT", `/api/deals/${dealId}/poc`, pocBody({ feeMinor: 0 }))).status).toBe(400);
  });

  it("makes one PoC invoice for the fee, while the deal is open", async () => {
    const { env, cookie, user } = await sessionAs("admin");
    const rateId = await salesTax(env, cookie);
    const { dealId, tag } = await openDeal(env, user.id);

    await json(env, cookie, "PUT", `/api/deals/${dealId}/poc`, pocBody());
    expect((await json<Err>(env, cookie, "POST", "/api/invoices/poc", { dealId })).body.error.code).toBe("poc_not_paid");

    await json(env, cookie, "PUT", `/api/deals/${dealId}/poc`, pocBody({ feeMinor: 5_000_00, actualEnd: null }));
    // Two clicks at once make one draft.
    const [a, b] = await Promise.all([
      json<{ invoice: PocInvoice }>(env, cookie, "POST", "/api/invoices/poc", { dealId }),
      json<{ invoice: PocInvoice }>(env, cookie, "POST", "/api/invoices/poc", { dealId }),
    ]);
    expect([a.status, b.status].sort()).toEqual([200, 201]);
    expect(a.body.invoice.id).toBe(b.body.invoice.id);
    const invoice = a.body.invoice;
    expect(invoice.forPoc).toBe(true);
    expect(invoice.lines).toMatchObject([{ description: `Proof of concept: Rollout ${tag}, 1 Dec 2026 to 30 Dec 2026`, quantityMilli: 1000, unitPriceMinor: 5_000_00, taxRateIds: [rateId] }]);
    expect(invoice.totalMinor).toBe(5_350_00);
    expect((await pocOf(env, cookie, dealId)).invoice).toMatchObject({ id: invoice.id, status: "draft" });

    // A voided PoC invoice (one credited after it was sent) frees the deal for a new one.
    await env.DB.prepare("UPDATE invoices SET status = 'void', number = ? WHERE id = ?").bind(`VOID-${tag}`, invoice.id).run();
    const again = await json<{ invoice: PocInvoice }>(env, cookie, "POST", "/api/invoices/poc", { dealId });
    expect(again.status).toBe(201);
    expect(again.body.invoice.id).not.toBe(invoice.id);

    await env.DB.prepare("UPDATE deals SET outcome = 'won', closed_at = updated_at WHERE id = ?").bind(dealId).run();
    expect((await json<Err>(env, cookie, "POST", "/api/invoices/poc", { dealId })).body.error.code).toBe("deal_closed");
  });

  it("is made only by people who may write invoices", async () => {
    const admin = await sessionAs("admin");
    const { dealId } = await openDeal(admin.env, admin.user.id);
    await json(admin.env, admin.cookie, "PUT", `/api/deals/${dealId}/poc`, pocBody({ feeMinor: 1_000_00 }));
    const viewer = await sessionAs("viewer");
    expect((await json(viewer.env, viewer.cookie, "POST", "/api/invoices/poc", { dealId })).status).toBe(403);
  });

  it("fixes the fee once its invoice is sent, and takes it off the won deal's invoice", async () => {
    const { env, cookie, user } = await sessionAs("admin");
    const rateId = await salesTax(env, cookie);
    const { dealId } = await openDeal(env, user.id);
    await json(env, cookie, "PUT", `/api/deals/${dealId}/poc`, pocBody({ feeMinor: 5_000_00 }));
    const first = (await json<{ invoice: PocInvoice }>(env, cookie, "POST", "/api/invoices/poc", { dealId })).body.invoice;

    // A draft PoC invoice already fixes the fee; deleting the draft frees it.
    expect((await json<Err>(env, cookie, "PUT", `/api/deals/${dealId}/poc`, pocBody({ feeMinor: 4_000_00 }))).body.error.code).toBe("poc_invoiced");
    expect((await json(env, cookie, "PUT", `/api/deals/${dealId}/poc`, pocBody({ feeMinor: 5_000_00 }))).status).toBe(200);
    expect((await json(env, cookie, "DELETE", `/api/invoices/${first.id}`)).status).toBe(200);
    expect((await json(env, cookie, "PUT", `/api/deals/${dealId}/poc`, pocBody({ feeMinor: 4_000_00 }))).status).toBe(200);
    expect((await pocOf(env, cookie, dealId)).invoice).toBeNull();
    await json(env, cookie, "PUT", `/api/deals/${dealId}/poc`, pocBody({ feeMinor: 5_000_00 }));
    const draft = (await json<{ invoice: PocInvoice }>(env, cookie, "POST", "/api/invoices/poc", { dealId })).body.invoice;

    const sent = await json<{ invoice: Invoice }>(env, cookie, "POST", `/api/invoices/${draft.id}/send`, { version: draft.version });
    expect(sent.status).toBe(200);
    expect((await json<Err>(env, cookie, "PUT", `/api/deals/${dealId}/poc`, pocBody({ feeMinor: 4_000_00 }))).body.error.code).toBe("poc_invoiced");
    expect((await json<Err>(env, cookie, "PUT", `/api/deals/${dealId}/poc`, pocBody({ feeMinor: null }))).body.error.code).toBe("poc_invoiced");
    // Everything else still saves: the outcome, and whether the fee comes off.
    expect((await json(env, cookie, "PUT", `/api/deals/${dealId}/poc`, pocBody({ outcome: "passed", actualEnd: "2026-12-30" }))).status).toBe(200);

    await env.DB.prepare("UPDATE deals SET outcome = 'won', closed_at = updated_at WHERE id = ?").bind(dealId).run();
    const dealInvoice = await newInvoice(env, cookie, dealId);
    expect(dealInvoice.lines.at(-1)).toMatchObject({ description: `Less proof of concept fee, invoice ${sent.body.invoice.number}`, quantityMilli: 1000, unitPriceMinor: -5_000_00, taxRateIds: [rateId] });
    // USD 48,000 on the deal's own line less USD 5,000, with tax on both.
    expect(dealInvoice.subtotalMinor).toBe(43_000_00);
    expect(dealInvoice.totalMinor).toBe(43_000_00 + 3_010_00);
    // A second invoice for the deal doesn't take the fee off again while the first one lives.
    expect((await newInvoice(env, cookie, dealId)).lines.some((l) => l.unitPriceMinor < 0)).toBe(false);
    expect((await json(env, cookie, "DELETE", `/api/invoices/${dealInvoice.id}`)).status).toBe(200);

    // The deal is won, so its PoC can't be edited from the card any more; set the choice as it was before winning.
    await env.DB.prepare("UPDATE deal_pocs SET fee_off_deal_invoice = 0 WHERE deal_id = ?").bind(dealId).run();
    const kept = await newInvoice(env, cookie, dealId);
    expect(kept.lines.some((l) => l.unitPriceMinor < 0)).toBe(false);
  });

  it("takes nothing off when the fee is more than the deal bills", async () => {
    const { env, cookie, user } = await sessionAs("admin");
    await salesTax(env, cookie);
    const { dealId } = await openDeal(env, user.id, 1_000_00);
    await json(env, cookie, "PUT", `/api/deals/${dealId}/poc`, pocBody({ feeMinor: 5_000_00 }));
    const draft = (await json<{ invoice: PocInvoice }>(env, cookie, "POST", "/api/invoices/poc", { dealId })).body.invoice;
    expect((await json(env, cookie, "POST", `/api/invoices/${draft.id}/send`, { version: draft.version })).status).toBe(200);
    await env.DB.prepare("UPDATE deals SET outcome = 'won', closed_at = updated_at WHERE id = ?").bind(dealId).run();
    expect((await newInvoice(env, cookie, dealId)).lines).toHaveLength(1);
  });

  it("takes nothing off when the total with tax would go below zero", async () => {
    const { env, cookie, user } = await sessionAs("admin");
    await salesTax(env, cookie);
    const { dealId } = await openDeal(env, user.id, 5_000_00);
    await json(env, cookie, "PUT", `/api/deals/${dealId}/poc`, pocBody({ feeMinor: 5_000_00 }));
    const draft = (await json<{ invoice: PocInvoice }>(env, cookie, "POST", "/api/invoices/poc", { dealId })).body.invoice;
    expect((await json(env, cookie, "POST", `/api/invoices/${draft.id}/send`, { version: draft.version })).status).toBe(200);
    // The deal bills the same USD 5,000 before tax, but untaxed: taking off the taxed fee would leave USD -350.
    await env.DB.prepare("UPDATE deals SET outcome = 'won', closed_at = updated_at WHERE id = ?").bind(dealId).run();
    await env.DB.prepare("UPDATE tax_rates SET is_default = 0").run();
    const invoice = await newInvoice(env, cookie, dealId);
    expect(invoice.lines).toHaveLength(1);
    expect(invoice.totalMinor).toBe(5_000_00);
  });

  it("takes nothing off when a tax rate changed since the PoC invoice was sent", async () => {
    const { env, cookie, user } = await sessionAs("admin");
    const rateId = await salesTax(env, cookie);
    const { dealId } = await openDeal(env, user.id);
    await json(env, cookie, "PUT", `/api/deals/${dealId}/poc`, pocBody({ feeMinor: 5_000_00 }));
    const draft = (await json<{ invoice: PocInvoice }>(env, cookie, "POST", "/api/invoices/poc", { dealId })).body.invoice;
    expect((await json(env, cookie, "POST", `/api/invoices/${draft.id}/send`, { version: draft.version })).status).toBe(200);
    await env.DB.prepare("UPDATE tax_rates SET rate_bp = 800 WHERE id = ?").bind(rateId).run();
    await env.DB.prepare("UPDATE deals SET outcome = 'won', closed_at = updated_at WHERE id = ?").bind(dealId).run();
    expect((await newInvoice(env, cookie, dealId)).lines.some((l) => l.unitPriceMinor < 0)).toBe(false);
  });
});

describe("PoC fee lines kept in step", () => {
  /** A won deal whose USD 5,000 PoC invoice (7% tax) is sent, and the deal invoice drafted with the fee taken off. */
  async function takenOff() {
    const { env, cookie, user } = await sessionAs("admin");
    const rateId = await salesTax(env, cookie);
    const { dealId } = await openDeal(env, user.id);
    await json(env, cookie, "PUT", `/api/deals/${dealId}/poc`, pocBody({ feeMinor: 5_000_00 }));
    const draft = (await json<{ invoice: PocInvoice }>(env, cookie, "POST", "/api/invoices/poc", { dealId })).body.invoice;
    const poc = (await json<{ invoice: Invoice }>(env, cookie, "POST", `/api/invoices/${draft.id}/send`, { version: draft.version })).body.invoice;
    await env.DB.prepare("UPDATE deals SET outcome = 'won', closed_at = updated_at WHERE id = ?").bind(dealId).run();
    const dealInvoice = await newInvoice(env, cookie, dealId);
    expect(dealInvoice.lines.at(-1)!.pocCreditLineId).toBeTruthy();
    return { env, cookie, rateId, dealId, poc, dealInvoice };
  }

  it("refuses a save that would take off a different tax than was charged", async () => {
    const { env, cookie, rateId, dealInvoice } = await takenOff();
    await env.DB.prepare("UPDATE tax_rates SET rate_bp = 800 WHERE id = ?").bind(rateId).run();
    const refused = await json<Err>(env, cookie, "PUT", `/api/invoices/${dealInvoice.id}`, draftBody(dealInvoice, { notes: "Thanks" }));
    expect(refused.body.error.code).toBe("poc_credit_changed");
    // Without the PoC fee lines it saves, and no longer holds that PoC invoice.
    const without = await json<{ invoice: Invoice }>(env, cookie, "PUT", `/api/invoices/${dealInvoice.id}`, draftBody(dealInvoice, { lines: draftBody(dealInvoice).lines.slice(0, -1) }));
    expect(without.status).toBe(200);
    expect((await env.DB.prepare("SELECT poc_credit_invoice_id AS id FROM invoices WHERE id = ?").bind(dealInvoice.id).first<{ id: string | null }>())!.id).toBeNull();
  });

  it("refuses a credit line naming a line it doesn't take off", async () => {
    const { env, cookie, dealInvoice } = await takenOff();
    const lines = draftBody(dealInvoice).lines;
    const forged = lines.map((l, i) => (i === 0 ? { ...l, pocCreditLineId: lines.at(-1)!.pocCreditLineId } : l));
    expect((await json<Err>(env, cookie, "PUT", `/api/invoices/${dealInvoice.id}`, draftBody(dealInvoice, { lines: forged }))).body.error.code).toBe("poc_credit_changed");
  });

  it("won't credit the PoC invoice while a live invoice takes its fee off", async () => {
    const { env, cookie, poc, dealInvoice } = await takenOff();
    const note = await json<{ invoice: Invoice }>(env, cookie, "POST", `/api/invoices/${poc.id}/credit-note`, {});
    expect(note.status).toBe(201);
    const refused = await json<Err>(env, cookie, "POST", `/api/invoices/${note.body.invoice.id}/send`, { version: note.body.invoice.version });
    expect(refused.body.error.code).toBe("poc_fee_taken_off");
    expect((await json(env, cookie, "DELETE", `/api/invoices/${dealInvoice.id}`)).status).toBe(200);
    expect((await json(env, cookie, "POST", `/api/invoices/${note.body.invoice.id}/send`, { version: note.body.invoice.version })).status).toBe(200);
  });

  it("keeps a PoC invoice billing the fee", async () => {
    const { env, cookie, user } = await sessionAs("admin");
    await salesTax(env, cookie);
    const { dealId } = await openDeal(env, user.id);
    await json(env, cookie, "PUT", `/api/deals/${dealId}/poc`, pocBody({ feeMinor: 5_000_00 }));
    const draft = (await json<{ invoice: Invoice }>(env, cookie, "POST", "/api/invoices/poc", { dealId })).body.invoice;
    const lower = draftBody(draft, { lines: draftBody(draft).lines.map((l) => ({ ...l, unitPriceMinor: 1_000_00 })) });
    expect((await json<Err>(env, cookie, "PUT", `/api/invoices/${draft.id}`, lower)).body.error.code).toBe("poc_fee_changed");
    // Split into two lines that still come to the fee, it saves.
    const [line] = draftBody(draft).lines;
    const split = draftBody(draft, { lines: [{ ...line!, unitPriceMinor: 3_000_00 }, { ...line!, unitPriceMinor: 2_000_00 }] });
    expect((await json(env, cookie, "PUT", `/api/invoices/${draft.id}`, split)).status).toBe(200);
  });

  it("keeps a deal invoice taking the fee off in the PoC invoice's currency", async () => {
    const { env, cookie, dealInvoice } = await takenOff();
    await json(env, cookie, "PUT", "/api/settings/currencies", { enabled: ["USD", "EUR"], default: "USD" });
    const res = await json<Err>(env, cookie, "PUT", `/api/invoices/${dealInvoice.id}`, draftBody(dealInvoice, { currency: "EUR" }));
    expect(res.body.error.code).toBe("poc_currency");
  });

  it("takes off a PoC invoice of 100 lines", async () => {
    const { env, cookie, user } = await sessionAs("admin");
    await salesTax(env, cookie);
    const { dealId } = await openDeal(env, user.id);
    await json(env, cookie, "PUT", `/api/deals/${dealId}/poc`, pocBody({ feeMinor: 5_000_00 }));
    const draft = (await json<{ invoice: Invoice }>(env, cookie, "POST", "/api/invoices/poc", { dealId })).body.invoice;
    const [line] = draftBody(draft).lines;
    const lines = Array.from({ length: 100 }, () => ({ ...line!, unitPriceMinor: 50_00 }));
    const saved = (await json<{ invoice: Invoice }>(env, cookie, "PUT", `/api/invoices/${draft.id}`, draftBody(draft, { lines }))).body.invoice;
    expect((await json(env, cookie, "POST", `/api/invoices/${saved.id}/send`, { version: saved.version })).status).toBe(200);
    await env.DB.prepare("UPDATE deals SET outcome = 'won', closed_at = updated_at WHERE id = ?").bind(dealId).run();
    const dealInvoice = await newInvoice(env, cookie, dealId);
    expect(dealInvoice.lines.filter((l) => l.pocCreditLineId)).toHaveLength(100);
  });

  it("takes off what a discounted PoC invoice charged, not its list price", async () => {
    const { env, cookie, user } = await sessionAs("admin");
    await salesTax(env, cookie);
    const { dealId } = await openDeal(env, user.id);
    await json(env, cookie, "PUT", `/api/deals/${dealId}/poc`, pocBody({ feeMinor: 5_000_00 }));
    const draft = (await json<{ invoice: Invoice }>(env, cookie, "POST", "/api/invoices/poc", { dealId })).body.invoice;
    // USD 10,000.00 less 50% bills the USD 5,000.00 fee.
    const [line] = draftBody(draft).lines;
    const lines = [{ ...line!, unitPriceMinor: 10_000_00, discountBp: 5000 }];
    const saved = (await json<{ invoice: Invoice }>(env, cookie, "PUT", `/api/invoices/${draft.id}`, draftBody(draft, { lines }))).body.invoice;
    expect((await json(env, cookie, "POST", `/api/invoices/${saved.id}/send`, { version: saved.version })).status).toBe(200);
    await env.DB.prepare("UPDATE deals SET outcome = 'won', closed_at = updated_at WHERE id = ?").bind(dealId).run();
    const dealInvoice = await newInvoice(env, cookie, dealId);
    expect(dealInvoice.lines.at(-1)).toMatchObject({ quantityMilli: 1000, unitPriceMinor: -5_000_00, pocCreditLineId: expect.any(String) });
    expect(dealInvoice.subtotalMinor).toBe(43_000_00);
  });

  it("leaves the approval open when the PoC credit note can't go out yet", async () => {
    const { env, cookie, poc } = await takenOff();
    const approver = await sessionAs("accounts");
    await env.DB.prepare("UPDATE users SET can_approve_invoices = 1 WHERE id = ?").bind(approver.user.id).run();
    const approval = env.DB.prepare("INSERT INTO settings (key, value, updated_at) VALUES ('invoice_approval', ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value");
    await approval.bind(JSON.stringify({ mode: "all", thresholds: {}, steps: [] }), new Date().toISOString()).run();
    try {
      const note = (await json<{ invoice: Invoice }>(env, cookie, "POST", `/api/invoices/${poc.id}/credit-note`, {})).body.invoice;
      // Submitting holds it for approval; the approver's check refuses before their approval is recorded.
      const submit = await json<{ invoice: Invoice }>(env, cookie, "POST", `/api/invoices/${note.id}/send`, { version: note.version });
      expect(submit.body.invoice.status).toBe("awaiting_approval");
      const refused = await json<Err>(approver.env, approver.cookie, "POST", `/api/invoices/${note.id}/approve`, {});
      expect(refused.body.error.code).toBe("poc_fee_taken_off");
      const route = await env.DB.prepare("SELECT status FROM route_recipients WHERE subject_id = ? AND role IS NOT 'copy'").bind(note.id).all<{ status: string }>();
      expect(route.results.map((r) => r.status)).toEqual(["waiting"]);
    } finally {
      await env.DB.prepare("DELETE FROM settings WHERE key = 'invoice_approval'").run();
    }
  });

  it("takes off only a PoC invoice the same business issued", async () => {
    const { env, cookie, user } = await sessionAs("admin");
    await salesTax(env, cookie);
    const { dealId } = await openDeal(env, user.id);
    await json(env, cookie, "PUT", `/api/deals/${dealId}/poc`, pocBody({ feeMinor: 5_000_00 }));
    const draft = (await json<{ invoice: Invoice }>(env, cookie, "POST", "/api/invoices/poc", { dealId })).body.invoice;
    await json(env, cookie, "POST", `/api/invoices/${draft.id}/send`, { version: draft.version });
    const other = (await json<{ id: string }>(env, cookie, "POST", "/api/billing/profiles", { legalName: "Acme Fleet Services", defaultCurrency: "USD" })).body.id;
    await env.DB.prepare("UPDATE deals SET business_id = ?, outcome = 'won', closed_at = updated_at WHERE id = ?").bind(other, dealId).run();
    const dealInvoice = await newInvoice(env, cookie, dealId);
    expect(dealInvoice.lines.some((l) => l.pocCreditLineId)).toBe(false);
  });

  it("won't send PoC fee lines that lost their PoC invoice", async () => {
    const { env, cookie, dealInvoice } = await takenOff();
    await env.DB.prepare("UPDATE invoices SET poc_credit_invoice_id = NULL WHERE id = ?").bind(dealInvoice.id).run();
    const billTo = { name: "Riverbend Auto", contactName: "", email: "billing@riverbend.test", address: "", taxIds: [] };
    await env.DB.prepare("UPDATE invoices SET bill_to = ? WHERE id = ?").bind(JSON.stringify(billTo), dealInvoice.id).run();
    const refused = await json<Err>(env, cookie, "POST", `/api/invoices/${dealInvoice.id}/send`, { version: dealInvoice.version });
    expect(refused.body.error.code).toBe("poc_credit_changed");
  });

  it("saves a draft naming more tax rates than one query can bind", async () => {
    const { env, cookie, user } = await sessionAs("admin");
    const { dealId } = await openDeal(env, user.id);
    await env.DB.prepare("UPDATE deals SET outcome = 'won', closed_at = updated_at WHERE id = ?").bind(dealId).run();
    const invoice = await newInvoice(env, cookie, dealId);
    const at = new Date().toISOString();
    const ids = Array.from({ length: 101 }, (_, i) => `rate-many-${i}`);
    await env.DB.batch(ids.map((id, i) => env.DB.prepare("INSERT INTO tax_rates (id, name, rate_bp, is_default, created_at, updated_at) VALUES (?, ?, 100, 0, ?, ?)").bind(id, `Levy ${i}`, at, at)));
    const lines = ids.map((id) => ({ description: "Service", quantityMilli: 1_000, unitPriceMinor: 10_00, taxRateIds: [id] }));
    expect((await json(env, cookie, "PUT", `/api/invoices/${invoice.id}`, draftBody(invoice, { lines }))).status).toBe(200);
  });

  it("keeps the deal's currency while a PoC invoice lives", async () => {
    const { env, cookie, user } = await sessionAs("admin");
    await json(env, cookie, "PUT", "/api/settings/currencies", { enabled: ["USD", "EUR"], default: "USD" });
    const { dealId } = await openDeal(env, user.id);
    await json(env, cookie, "PUT", `/api/deals/${dealId}/poc`, pocBody({ feeMinor: 5_000_00 }));
    await json(env, cookie, "POST", "/api/invoices/poc", { dealId });
    await env.DB.prepare("DELETE FROM deal_products WHERE deal_id = ?").bind(dealId).run();
    const deal = (await json<{ deal: { version: number } }>(env, cookie, "GET", `/api/deals/${dealId}`)).body.deal;
    const res = await json<Err>(env, cookie, "PATCH", `/api/deals/${dealId}`, { version: deal.version, currency: "EUR" });
    expect(res.body.error.code).toBe("poc_invoiced");
  });
});

describe("negative invoice lines", () => {
  it("are allowed while the invoice's total stays at zero or more", async () => {
    const { env, cookie, user } = await sessionAs("admin");
    const { dealId } = await wonDeal(env, user.id, 1_000_00);
    const invoice = await newInvoice(env, cookie, dealId);
    const line = (unitPriceMinor: number) => ({ description: "Discount", quantityMilli: 1000, unitPriceMinor, taxRateIds: [] });
    const base = draftBody(invoice).lines;

    const ok = await json<{ invoice: Invoice }>(env, cookie, "PUT", `/api/invoices/${invoice.id}`, draftBody(invoice, { lines: [...base.map((l) => ({ ...l, taxRateIds: [] })), line(-200_00)] }));
    expect(ok.status).toBe(200);
    expect(ok.body.invoice.totalMinor).toBe(800_00);

    const below = await json<Err>(env, cookie, "PUT", `/api/invoices/${invoice.id}`, draftBody(ok.body.invoice, { lines: [...base.map((l) => ({ ...l, taxRateIds: [] })), line(-2_000_00)] }));
    expect(below.status).toBe(400);
    expect(below.body.error.code).toBe("negative_total");
  });
});
