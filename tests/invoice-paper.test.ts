import { describe, expect, it } from "vitest";
import { STRIPE_ON_KEY } from "../src/invoices/billing-settings";
import { type InvoiceView, renderInvoiceHtml } from "../src/invoices/render";
import { invoiceView, loadInvoice, loadLines } from "../src/invoices/repo";
import { TEMPLATE_OPTIONS_DEFAULT } from "../src/invoices/templates";
import { sessionAs } from "./helpers";
import { newInvoice, now, wonDeal } from "./invoice-fixtures";

// What the invoice paper prints: the approver line beside the seal follows the template's "Show approver", and
// "Pay online" follows Settings' Stripe switch as the public page's Pay button does.

function sentView(patch: Partial<InvoiceView> = {}, showApprover = true): InvoiceView {
  return {
    kind: "invoice",
    number: "INV-0001",
    status: "sent",
    issueDate: "2026-12-04",
    dueDate: "2027-01-03",
    currency: "USD",
    seller: { name: "Acme Labs", address: "", taxIds: [], logo: null, icon: null },
    billTo: { name: "Globex", address: "", taxIds: [] },
    lines: [],
    subtotalMinor: 0,
    taxes: [],
    totalMinor: 0,
    notes: "",
    paymentMethods: { bankAccounts: [], paymentLinks: [] },
    template: { layout: "standard", title: "Invoice", options: { ...TEMPLATE_OPTIONS_DEFAULT, showApprover } },
    creditsNumber: null,
    paidAt: null,
    approvedBy: { name: "Nadia Saleh", at: "2026-12-04", role: "Accounts" },
    seal: "data:image/png;base64,AAAA",
    sealPending: false,
    approvalNeeded: false,
    approverNames: null,
    payOnline: false,
    ...patch,
  };
}

describe("the invoice paper", () => {
  it("prints the approver beside the seal only when the template shows the approver", () => {
    const shown = renderInvoiceHtml(sentView({}, true));
    expect(shown).toContain('alt="Company seal"');
    expect(shown).toContain("Approved by <b>Nadia Saleh</b>");
    const hidden = renderInvoiceHtml(sentView({}, false));
    expect(hidden).toContain('alt="Company seal"');
    expect(hidden).not.toContain("Nadia Saleh");
    expect(hidden).toContain("Acme Labs, ");
    // The workspace setting off leaves no approver in the snapshot: nothing prints even if the template allows it.
    expect(renderInvoiceHtml(sentView({ approvedBy: null }, true))).not.toContain("Approved by");
    // Without a seal, the same rule as before.
    expect(renderInvoiceHtml(sentView({ seal: null }, false))).not.toContain("Approved by");
    expect(renderInvoiceHtml(sentView({ seal: null }, true))).toContain("Approved by <b>Nadia Saleh</b>");
  });

  it("keeps the payment section, empty, when no payment method is chosen, as the mock does", () => {
    expect(renderInvoiceHtml(sentView())).toContain('<div class="pay"></div>');
    const withLink = renderInvoiceHtml(sentView({ paymentMethods: { bankAccounts: [], paymentLinks: [{ name: "Pay here", url: "https://pay.example.com/x" }] } }));
    expect(withLink).toContain('<div class="pay"><div><div class="lbl">Pay online</div><a href="https://pay.example.com/x"');
    // Credit notes are not paid: no section at all.
    expect(renderInvoiceHtml(sentView({ kind: "credit_note" }))).not.toContain('class="pay"');
  });

  it("says Pay online only while Stripe is set up and switched on", async () => {
    const base = await sessionAs("admin");
    const env = { ...base.env, STRIPE_SECRET_KEY: "sk_test_only", STRIPE_WEBHOOK_SECRET: "whsec_test_only" };
    const inv = await newInvoice(env, base.cookie, (await wonDeal(env, base.user.id)).dealId);
    await env.DB.prepare("UPDATE invoices SET status = 'sent', number = ? WHERE id = ?").bind(`T-${crypto.randomUUID()}`, inv.id).run();
    const payOnline = async () => {
      const row = await loadInvoice(env.DB, inv.id);
      return (await invoiceView(env, row, await loadLines(env.DB, inv.id))).payOnline;
    };
    // Off until switched on: invoices go to businesses, so the Pay link is opt-in.
    expect(await payOnline()).toBe(false);
    await env.DB.prepare("INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES (?, '1', ?)").bind(STRIPE_ON_KEY, now()).run();
    expect(await payOnline()).toBe(true);
    await env.DB.prepare("INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES (?, '0', ?)").bind(STRIPE_ON_KEY, now()).run();
    expect(await payOnline()).toBe(false);
    // Not set up at all: off whatever the switch says.
    await env.DB.prepare("DELETE FROM settings WHERE key = ?").bind(STRIPE_ON_KEY).run();
    expect((await invoiceView(base.env, await loadInvoice(base.env.DB, inv.id), [])).payOnline).toBe(false);
  });
});
