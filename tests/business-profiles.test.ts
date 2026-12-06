import { applyD1Migrations, env as testEnv } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { profileForDocument } from "../src/documents/repo";
import { json, sessionAs } from "./helpers";
import { type Err, type Invoice, draftBody, newInvoice, wonDeal } from "./invoice-fixtures";

// Business profiles (migration 0021): one per legal entity, each with its own bank accounts, tax IDs and invoice
// numbers. A deal picks one; its invoices and documents follow it.

interface ProfileRow {
  id: string;
  legalName: string;
  defaultCurrency: string;
  isDefault: boolean;
  sentCount: number;
  bankCurrencies: string[];
}

type Env = Awaited<ReturnType<typeof sessionAs>>["env"];

async function enableCurrencies(env: Env, cookie: string, enabled: string[], defaultCode = "USD") {
  const res = await json(env, cookie, "PUT", "/api/settings/currencies", { enabled, default: defaultCode });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
}

async function addProfile(env: Env, cookie: string, legalName: string, defaultCurrency: string): Promise<string> {
  const res = await json<{ id: string }>(env, cookie, "POST", "/api/billing/profiles", { legalName, defaultCurrency });
  expect(res.status).toBe(201);
  return res.body.id;
}

async function addBank(env: Env, cookie: string, businessId: string, currency: string, label: string): Promise<string> {
  const res = await json<{ id: string }>(env, cookie, "POST", "/api/billing/bank-accounts", {
    businessId,
    currency,
    label,
    holder: "",
    bankName: label,
    bankAddress: "",
    iban: "",
    swift: "",
    accountNumber: "123",
    routingCode: "",
  });
  expect(res.status).toBe(201);
  return res.body.id;
}

const profiles = async (env: Env, cookie: string) => (await json<{ profiles: ProfileRow[] }>(env, cookie, "GET", "/api/billing/profiles")).body.profiles;

describe("business profiles", () => {
  // Tests in this file share one database: each starts from the single default profile and USD only.
  beforeEach(async () => {
    const db = testEnv.DB;
    await db.batch([
      db.prepare("UPDATE deals SET business_id = 'business-main', currency = 'USD'"),
      db.prepare("UPDATE invoices SET business_id = 'business-main'"),
      db.prepare("UPDATE bank_accounts SET business_id = 'business-main', archived_at = COALESCE(archived_at, '2026-01-01'), is_default = 0"),
      db.prepare("UPDATE tax_ids SET business_id = 'business-main' WHERE owner_type = 'business'"),
      db.prepare("UPDATE business_profiles SET is_default = 0, archived_at = COALESCE(archived_at, '2026-01-01') WHERE id != 'business-main'"),
      db.prepare("UPDATE business_profiles SET is_default = 1, archived_at = NULL WHERE id = 'business-main'"),
      db.prepare("DELETE FROM settings WHERE key = 'currencies'"),
    ]);
  });

  it("starts with today's profile as the default, and only Admins add, rename or pick the default", async () => {
    const { env, cookie } = await sessionAs("admin");
    const [main] = await profiles(env, cookie);
    expect(main).toMatchObject({ id: "business-main", isDefault: true });

    await enableCurrencies(env, cookie, ["USD", "SGD"]);
    const sg = await addProfile(env, cookie, "Acme Pte. Ltd.", "SGD");
    expect((await profiles(env, cookie)).map((p) => p.legalName)).toContain("Acme Pte. Ltd.");
    // A default currency that isn't turned on is refused.
    expect((await json<Err>(env, cookie, "POST", "/api/billing/profiles", { legalName: "Acme GmbH", defaultCurrency: "EUR" })).body.error.code).toBe("currency_not_enabled");
    // So is a profile without a legal name.
    expect((await json(env, cookie, "POST", "/api/billing/profiles", { legalName: "" })).status).toBe(400);

    expect((await json(env, cookie, "PUT", `/api/billing/profiles/${sg}/default`)).status).toBe(200);
    expect((await profiles(env, cookie)).filter((p) => p.isDefault).map((p) => p.id)).toEqual([sg]);

    const accounts = await sessionAs("accounts");
    expect((await json(accounts.env, accounts.cookie, "POST", "/api/billing/profiles", { legalName: "Nope" })).status).toBe(403);
    expect((await json(accounts.env, accounts.cookie, "PUT", `/api/billing/profiles/${sg}/default`)).status).toBe(403);
  });

  it("keeps one default bank account per currency in each profile", async () => {
    const { env, cookie } = await sessionAs("admin");
    await enableCurrencies(env, cookie, ["USD", "AED"]);
    const us = await addProfile(env, cookie, "Acme Inc.", "USD");
    const mainUsd = await addBank(env, cookie, "business-main", "USD", "Main USD");
    const usUsd = await addBank(env, cookie, us, "USD", "US USD");
    const usSecond = await addBank(env, cookie, us, "USD", "US second");
    type Bank = { id: string; businessId: string; isDefault: boolean };
    const banks = async () => (await json<{ bankAccounts: Bank[] }>(env, cookie, "GET", "/api/billing/bank-accounts")).body.bankAccounts;
    // The first account in a currency is its profile's default, whatever other profiles have.
    expect((await banks()).filter((b) => b.isDefault).map((b) => b.id).sort()).toEqual([mainUsd, usUsd].sort());
    await json(env, cookie, "PATCH", `/api/billing/bank-accounts/${usSecond}`, { isDefault: true });
    expect((await banks()).filter((b) => b.isDefault).map((b) => b.id).sort()).toEqual([mainUsd, usSecond].sort());
    // Filtered by profile, for its Bank accounts tab.
    const usOnly = await json<{ bankAccounts: Bank[] }>(env, cookie, "GET", `/api/billing/bank-accounts?business=${us}`);
    expect(usOnly.body.bankAccounts.map((b) => b.businessId)).toEqual([us, us]);
    // Only turned-on currencies can be added.
    const eur = await json<Err>(env, cookie, "POST", "/api/billing/bank-accounts", { businessId: us, currency: "EUR", label: "EUR", holder: "", bankName: "", bankAddress: "", iban: "", swift: "", accountNumber: "", routingCode: "" });
    expect(eur.body.error.code).toBe("currency_not_enabled");
  });

  it("gives each profile its own tax IDs", async () => {
    const { env, cookie } = await sessionAs("admin");
    const other = await addProfile(env, cookie, "Acme Inc.", "USD");
    await json(env, cookie, "POST", `/api/billing/tax-ids?business=${other}`, { label: "EIN", value: "12-3456789" });
    await json(env, cookie, "POST", "/api/billing/tax-ids", { label: "TRN", value: "100200300" });
    const of = async (query: string) => (await json<{ taxIds: { label: string }[] }>(env, cookie, "GET", `/api/billing/tax-ids${query}`)).body.taxIds.map((t) => t.label);
    expect(await of(`?business=${other}`)).toEqual(["EIN"]);
    expect(await of("")).toEqual(["TRN"]);
  });

  it("invoices from the deal's profile: its numbers, its terms and its default account in the deal's currency", async () => {
    const { env, cookie, user } = await sessionAs("admin");
    const us = await addProfile(env, cookie, "Acme Inc.", "USD");
    await json(env, cookie, "PUT", `/api/billing/profiles/${us}/numbering`, { prefix: "US-", creditPrefix: "USC-", termsDays: 14, nextNumber: 7, nextCreditNumber: 1 });
    await addBank(env, cookie, "business-main", "USD", "Main USD");
    const usBank = await addBank(env, cookie, us, "USD", "US USD");
    const { dealId } = await wonDeal(env, user.id);
    await env.DB.prepare("UPDATE deals SET business_id = ? WHERE id = ?").bind(us, dealId).run();

    const draft = await newInvoice(env, cookie, dealId);
    expect(draft.paymentMethods.bankAccountIds).toEqual([usBank]);
    const days = (Date.parse(draft.dueDate) - Date.parse(draft.issueDate)) / 86_400_000;
    expect(days).toBe(14);

    const sent = await json<{ invoice: Invoice }>(env, cookie, "POST", `/api/invoices/${draft.id}/send`, { version: draft.version });
    expect(sent.body.invoice.number).toBe("US-0007");
    const counters = await env.DB.prepare("SELECT id, next_invoice FROM business_profiles ORDER BY id").all<{ id: string; next_invoice: number }>();
    // Only the US entity's counter moved.
    expect(counters.results.find((r) => r.id === us)?.next_invoice).toBe(8);
    expect(counters.results.find((r) => r.id === "business-main")?.next_invoice).toBe(1);
    // The seller printed is the US entity.
    const paper = await json<{ paper: { seller: { legalName: string } } }>(env, cookie, "GET", `/api/invoices/${draft.id}/paper`);
    expect(paper.body.paper.seller.legalName).toBe("Acme Inc.");
  });

  it("lets a draft change From and Currency, and prints only that profile's accounts in that currency", async () => {
    const { env, cookie, user } = await sessionAs("admin");
    await enableCurrencies(env, cookie, ["USD", "AED"]);
    const ae = await addProfile(env, cookie, "Acme FZ-LLC", "AED");
    const mainUsd = await addBank(env, cookie, "business-main", "USD", "Main USD");
    const aeAed = await addBank(env, cookie, ae, "AED", "AE AED");
    const { dealId } = await wonDeal(env, user.id);
    const draft = await newInvoice(env, cookie, dealId);
    expect(draft.paymentMethods.bankAccountIds).toEqual([mainUsd]);

    // Switch to the AE entity in AED; the account from before stays ticked by mistake.
    const moved = await json<{ invoice: Invoice & { businessId: string; currency: string } }>(
      env,
      cookie,
      "PUT",
      `/api/invoices/${draft.id}`,
      draftBody(draft, { businessId: ae, currency: "AED", paymentMethods: { bankAccountIds: [mainUsd, aeAed], paymentLinkIds: [] } }),
    );
    expect(moved.status).toBe(200);
    expect(moved.body.invoice).toMatchObject({ businessId: ae, currency: "AED" });
    const paper = await json<{ paper: { seller: { legalName: string }; paymentMethods: { bankAccounts: { label: string }[] } } }>(env, cookie, "GET", `/api/invoices/${draft.id}/paper`);
    expect(paper.body.paper.seller.legalName).toBe("Acme FZ-LLC");
    expect(paper.body.paper.paymentMethods.bankAccounts.map((b) => b.label)).toEqual(["AE AED"]);

    // A currency that's off, or a profile that doesn't exist, is refused.
    const off = await json<Err>(env, cookie, "PUT", `/api/invoices/${draft.id}`, draftBody(moved.body.invoice, { currency: "EUR" }));
    expect(off.body.error.code).toBe("currency_not_enabled");
    const nowhere = await json<Err>(env, cookie, "PUT", `/api/invoices/${draft.id}`, draftBody(moved.body.invoice, { businessId: "nope" }));
    expect(nowhere.body.error.code).toBe("unknown_business");
  });

  it("refuses to delete the default or a profile with sent invoices; deleting moves its deals to the default", async () => {
    const { env, cookie, user } = await sessionAs("admin");
    expect((await json<Err>(env, cookie, "DELETE", "/api/billing/profiles/business-main")).body.error.code).toBe("default_profile");

    const sent = await addProfile(env, cookie, "Acme Inc.", "USD");
    const { dealId } = await wonDeal(env, user.id);
    await env.DB.prepare("UPDATE deals SET business_id = ? WHERE id = ?").bind(sent, dealId).run();
    const draft = await newInvoice(env, cookie, dealId);
    await json(env, cookie, "POST", `/api/invoices/${draft.id}/send`, { version: draft.version });
    expect((await json<Err>(env, cookie, "DELETE", `/api/billing/profiles/${sent}`)).body.error.code).toBe("profile_has_invoices");

    const spare = await addProfile(env, cookie, "Acme Spare Ltd", "USD");
    const other = await wonDeal(env, user.id);
    await env.DB.prepare("UPDATE deals SET business_id = ? WHERE id = ?").bind(spare, other.dealId).run();
    expect((await json(env, cookie, "DELETE", `/api/billing/profiles/${spare}`)).status).toBe(200);
    expect((await profiles(env, cookie)).map((p) => p.id)).not.toContain(spare);
    const deal = await env.DB.prepare("SELECT business_id FROM deals WHERE id = ?").bind(other.dealId).first<{ business_id: string }>();
    expect(deal?.business_id).toBe("business-main");
  });

  it("won't delete a profile with invoices awaiting approval; its drafts move with a new version", async () => {
    const { env, cookie, user } = await sessionAs("admin");
    const spare = await addProfile(env, cookie, "Acme Waiting Ltd", "USD");
    const { dealId } = await wonDeal(env, user.id);
    await env.DB.prepare("UPDATE deals SET business_id = ? WHERE id = ?").bind(spare, dealId).run();
    const draft = await newInvoice(env, cookie, dealId);
    expect(draft.businessId).toBe(spare);

    // An approver may have approved it as this entity's: it isn't moved to another.
    await env.DB.prepare("UPDATE invoices SET status = 'awaiting_approval' WHERE id = ?").bind(draft.id).run();
    expect((await json<Err>(env, cookie, "DELETE", `/api/billing/profiles/${spare}`)).body.error.code).toBe("profile_has_approvals");

    // Back to a draft: deleting moves it, and an edit (or Send) made from the old version is refused.
    await env.DB.prepare("UPDATE invoices SET status = 'draft' WHERE id = ?").bind(draft.id).run();
    expect((await json(env, cookie, "DELETE", `/api/billing/profiles/${spare}`)).status).toBe(200);
    const moved = await env.DB.prepare("SELECT business_id, version FROM invoices WHERE id = ?").bind(draft.id).first<{ business_id: string; version: number }>();
    expect(moved).toEqual({ business_id: "business-main", version: draft.version + 1 });
    const stale = await json<Err>(env, cookie, "POST", `/api/invoices/${draft.id}/send`, { version: draft.version });
    expect(stale.status).toBe(409);
  });

  it("keeps a sent document on the profile it was sent from when its deal moves", async () => {
    const { env, cookie, user } = await sessionAs("admin");
    const other = await addProfile(env, cookie, "Acme Docs Inc.", "USD");
    const { dealId } = await wonDeal(env, user.id);
    const sent = { subject_type: "deal" as const, subject_id: dealId, status: "sent" as const, business_id: "business-main" };
    await env.DB.prepare("UPDATE deals SET business_id = ? WHERE id = ?").bind(other, dealId).run();
    expect((await profileForDocument(env.DB, sent)).id).toBe("business-main");
    // A draft follows its deal.
    expect((await profileForDocument(env.DB, { ...sent, status: "draft", business_id: null })).id).toBe(other);
  });

  it("starts new deals with the default profile and its default currency; deals can pick another live profile", async () => {
    const { env, cookie } = await sessionAs("admin");
    await enableCurrencies(env, cookie, ["USD", "AED"]);
    const ae = await addProfile(env, cookie, "Acme FZ-LLC", "AED");
    await json(env, cookie, "PUT", `/api/billing/profiles/${ae}/default`);
    type Deal = { id: string; version: number; currency: string; businessId: string };
    const created = await json<{ deal: Deal }>(env, cookie, "POST", "/api/deals", { name: "Rollout" });
    expect(created.body.deal).toMatchObject({ currency: "AED", businessId: ae });

    const moved = await json<{ deal: Deal }>(env, cookie, "PATCH", `/api/deals/${created.body.deal.id}`, { version: created.body.deal.version, businessId: "business-main" });
    expect(moved.body.deal.businessId).toBe("business-main");
    const bad = await json<Err>(env, cookie, "PATCH", `/api/deals/${created.body.deal.id}`, { version: moved.body.deal.version, businessId: "nope" });
    expect(bad.body.error.code).toBe("unknown_business");
  });

  it("won't turn off a currency a profile starts its deals in", async () => {
    const { env, cookie } = await sessionAs("admin");
    await enableCurrencies(env, cookie, ["USD", "SGD"]);
    await addProfile(env, cookie, "Acme Pte. Ltd.", "SGD");
    const res = await json<Err>(env, cookie, "PUT", "/api/settings/currencies", { enabled: ["USD"], default: "USD" });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe("currency_profile_default");
  });

  it("numbers only move forward, per profile", async () => {
    const { env, cookie } = await sessionAs("accounts");
    const body = { prefix: "AE-", creditPrefix: "AEC-", termsDays: 30, nextNumber: 5, nextCreditNumber: 2 };
    expect((await json(env, cookie, "PUT", "/api/billing/profiles/business-main/numbering", body)).status).toBe(200);
    const back = await json<Err>(env, cookie, "PUT", "/api/billing/profiles/business-main/numbering", { ...body, nextNumber: 4 });
    expect(back.body.error.code).toBe("number_backwards");
    const read = await json<{ prefix: string; nextNumber: number }>(env, cookie, "GET", "/api/billing/profiles/business-main/numbering");
    expect(read.body).toMatchObject({ prefix: "AE-", nextNumber: 5 });
  });
});

describe("0021 on a populated database", () => {
  it("turns the single profile, its numbering and counters into the default profile, and gives it every existing record", async () => {
    const db = testEnv.MIGRATION_PROOF_DB;
    await applyD1Migrations(db, testEnv.TEST_MIGRATIONS.filter((m) => m.name < "0021_"));
    const at = "2026-11-01T09:00:00.000Z";
    const put = (key: string, value: string) => db.prepare("INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES (?, ?, ?)").bind(key, value, at);
    await db.batch([
      put("business_profile", JSON.stringify({ legalName: "Crius Logic FZ-LLC", country: "United Arab Emirates", sealKey: "business/seal-1" })),
      put("invoice_settings", JSON.stringify({ prefix: "AE-", creditPrefix: "AEC-", termsDays: 15 })),
      put("invoice_counter", "4"),
      put("credit_note_counter", "2"),
      put("currencies", JSON.stringify({ enabled: ["AED", "USD"], default: "AED" })),
      db
        .prepare("INSERT INTO bank_accounts (id, currency, label, is_default, created_at, updated_at) VALUES ('bank-1', 'AED', 'Operating', 1, ?, ?)")
        .bind(at, at),
      db.prepare("INSERT INTO tax_ids (id, owner_type, label, value, created_at, updated_at) VALUES ('tid-1', 'business', 'TRN', '1001', ?, ?)").bind(at, at),
    ]);
    await applyD1Migrations(db, testEnv.TEST_MIGRATIONS.filter((m) => m.name < "0022_"));

    const profile = await db.prepare("SELECT * FROM business_profiles").all<Record<string, unknown>>();
    expect(profile.results).toHaveLength(1);
    expect(profile.results[0]).toMatchObject({
      id: "business-main",
      legal_name: "Crius Logic FZ-LLC",
      country: "United Arab Emirates",
      default_currency: "AED",
      seal_key: "business/seal-1",
      invoice_prefix: "AE-",
      credit_prefix: "AEC-",
      next_invoice: 4,
      next_credit: 2,
      terms_days: 15,
      is_default: 1,
    });
    expect((await db.prepare("SELECT business_id FROM bank_accounts WHERE id = 'bank-1'").first())?.business_id).toBe("business-main");
    expect((await db.prepare("SELECT business_id FROM tax_ids WHERE id = 'tid-1'").first())?.business_id).toBe("business-main");
  });
});
