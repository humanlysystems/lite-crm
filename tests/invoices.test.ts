import { describe, expect, it } from "vitest";
import { app } from "../src/app";
import { readImageInfo, imageProblem } from "../src/invoices/images";
import { handleJobs, type Job } from "../src/jobs/queue";
import { json, sessionAs } from "./helpers";

type Err = { error: { code: string; message: string } };
interface Invoice {
  id: string;
  kind: string;
  number: string | null;
  status: string;
  version: number;
  totalMinor: number;
  subtotalMinor: number;
  taxMinor: number;
  taxes: { name: string; rateBp: number; amountMinor: number }[];
  billTo: { name: string; contactName: string; email: string; address: string; taxIds: { label: string; value: string }[] };
  paymentMethods: { bankAccountIds: string[]; paymentLinkIds: string[] };
  lines: { description: string; quantityMilli: number; unitPriceMinor: number; taxRateIds: string[] }[];
  templateId: string;
  dueDate: string;
  issueDate: string;
  notes: string;
  deliveryStatus: string | null;
  credits: { id: string; number: string | null } | null;
  overdue: boolean;
}

const now = () => new Date().toISOString();

/** A won deal for Globex with a primary contact, owned by the given user. */
async function wonDeal(env: Env, ownerId: string, amount = 1_000_00) {
  const tag = crypto.randomUUID().slice(0, 8);
  const companyId = `co-${tag}`;
  const contactId = `ct-${tag}`;
  const dealId = `deal-${tag}`;
  const at = now();
  await env.DB.batch([
    env.DB.prepare("INSERT INTO companies (id, name, address, country, owner_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)").bind(
      companyId,
      `Globex ${tag}`,
      "1 Main St\nSpringfield",
      "US",
      ownerId,
      at,
      at,
    ),
    env.DB.prepare("INSERT INTO contacts (id, first_name, last_name, email, company_id, owner_id, created_at, updated_at) VALUES (?, 'Hank', 'Scorpio', ?, ?, ?, ?, ?)").bind(
      contactId,
      `hank-${tag}@globex.example`,
      companyId,
      ownerId,
      at,
      at,
    ),
    env.DB.prepare(
      `INSERT INTO deals (id, name, company_id, primary_contact_id, owner_id, stage_id, stage_entered_at, amount, currency, outcome, closed_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'stage-proposal', ?, ?, 'USD', 'won', ?, ?, ?)`,
    ).bind(dealId, `Rollout ${tag}`, companyId, contactId, ownerId, at, amount, at, at, at),
    env.DB.prepare("INSERT INTO tax_ids (id, owner_type, owner_id, label, value, show_on_invoice, position, created_at, updated_at) VALUES (?, 'company', ?, 'VAT', 'GB123', 1, 1, ?, ?)").bind(
      `tid-${tag}`,
      companyId,
      at,
      at,
    ),
  ]);
  return { dealId, companyId, tag };
}

async function newInvoice(env: Env, cookie: string, dealId: string) {
  const res = await json<{ invoice: Invoice }>(env, cookie, "POST", "/api/invoices", { dealId });
  expect(res.status).toBe(201);
  return res.body.invoice;
}

function draftBody(inv: Invoice, patch: Partial<Record<string, unknown>> = {}) {
  return {
    version: inv.version,
    templateId: inv.templateId,
    dueDate: inv.dueDate,
    billTo: inv.billTo,
    paymentMethods: inv.paymentMethods,
    notes: inv.notes,
    lines: inv.lines.map((l) => ({ description: l.description, quantityMilli: l.quantityMilli, unitPriceMinor: l.unitPriceMinor, taxRateIds: l.taxRateIds })),
    ...patch,
  };
}

async function runJobs(env: Env, jobs: Job[]) {
  const pending = jobs.splice(0);
  const messages = pending.map((body, i) => ({ id: `m${i}`, timestamp: new Date(), body, attempts: 1, ack() {}, retry() {} }));
  await handleJobs({ queue: "lite-crm-jobs", messages, ackAll() {}, retryAll() {} } as unknown as MessageBatch<Job>, env);
}

describe("billing settings", () => {
  it("lets Admin and Accounts manage tax rates and banks; one default each; Sales can't", async () => {
    const accounts = await sessionAs("accounts");
    const { env, cookie } = accounts;
    const vat = await json<{ id: string }>(env, cookie, "POST", "/api/billing/tax-rates", { name: "VAT", ratePercent: 5, isDefault: true });
    expect(vat.status).toBe(201);
    const other = await json<{ id: string }>(env, cookie, "POST", "/api/billing/tax-rates", { name: "VAT", ratePercent: 0, isDefault: true });
    const rates = await json<{ taxRates: { id: string; rateBp: number; isDefault: boolean }[] }>(env, cookie, "GET", "/api/billing/tax-rates");
    expect(rates.body.taxRates.filter((r) => r.isDefault).map((r) => r.id)).toEqual([other.body.id]);
    await json(env, cookie, "PATCH", `/api/billing/tax-rates/${vat.body.id}`, { isDefault: true });

    const bank = await json(env, cookie, "POST", "/api/billing/bank-accounts", { currency: "USD", label: "Main USD", holder: "Acme Labs", bankName: "First Bank", bankAddress: "", iban: "", swift: "FBNKUS33", accountNumber: "0012345", routingCode: "021000021" });
    expect(bank.status).toBe(201);
    const banks = await json<{ bankAccounts: { isDefault: boolean }[] }>(env, cookie, "GET", "/api/billing/bank-accounts");
    expect(banks.body.bankAccounts.some((b) => b.isDefault)).toBe(true);

    const sales = await sessionAs("sales");
    expect((await json(sales.env, sales.cookie, "POST", "/api/billing/tax-rates", { name: "GST", ratePercent: 18 })).status).toBe(403);
    // Business identity is Admin only, even for Accounts.
    expect((await json(env, cookie, "PUT", "/api/billing/profile", { legalName: "X", tradingName: "", address: "", country: "", billingEmail: "", phone: "", website: "" })).status).toBe(403);
  });

  it("numbering only moves forward", async () => {
    const { env, cookie } = await sessionAs("admin");
    const ok = await json(env, cookie, "PUT", "/api/billing/numbering", { prefix: "INV-", creditPrefix: "CN-", termsDays: 14, nextNumber: 1, nextCreditNumber: 1 });
    expect(ok.status).toBe(200);
    await json(env, cookie, "PUT", "/api/billing/numbering", { prefix: "INV-", creditPrefix: "CN-", termsDays: 14, nextNumber: 5, nextCreditNumber: 1 });
    const back = await json<Err>(env, cookie, "PUT", "/api/billing/numbering", { prefix: "INV-", creditPrefix: "CN-", termsDays: 14, nextNumber: 4, nextCreditNumber: 1 });
    expect(back.body.error.code).toBe("number_backwards");
  });

  it("reads image types from bytes and refuses SVG, oversize, and a non-square icon", async () => {
    const png = (w: number, h: number) => {
      const b = new Uint8Array(33);
      b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
      new DataView(b.buffer).setUint32(16, w);
      new DataView(b.buffer).setUint32(20, h);
      return b;
    };
    expect(readImageInfo(png(300, 300))).toEqual({ type: "image/png", width: 300, height: 300 });
    expect(imageProblem("icon", png(300, 200))).toMatch(/square/);
    expect(imageProblem("icon", png(300, 300))).toBeNull();
    expect(imageProblem("logo", new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'))).toMatch(/SVG/);
    expect(imageProblem("logo", new Uint8Array(600 * 1024))).toMatch(/512 KB/);

    const { env, cookie } = await sessionAs("admin");
    const upload = await app.request(
      "/api/billing/profile/logo",
      { method: "PUT", headers: { Origin: "http://localhost:8787", "X-Requested-With": "lite-crm", Cookie: cookie, "Content-Type": "image/png" }, body: png(400, 100) },
      env,
    );
    expect(upload.status).toBe(200);
    const profile = await json<{ hasLogo: boolean }>(env, cookie, "GET", "/api/billing/profile");
    expect(profile.body.hasLogo).toBe(true);
    const lie = await app.request(
      "/api/billing/profile/logo",
      { method: "PUT", headers: { Origin: "http://localhost:8787", "X-Requested-With": "lite-crm", Cookie: cookie, "Content-Type": "image/png" }, body: "<svg/>" },
      env,
    );
    expect(lie.status).toBe(400);
  });
});

describe("invoices", () => {
  it("drafts from a won deal with bill-to, default tax, terms and the default bank", async () => {
    const { env, cookie, user } = await sessionAs("sales");
    const { dealId, tag } = await wonDeal(env, user.id);
    const inv = await newInvoice(env, cookie, dealId);
    expect(inv).toMatchObject({ kind: "invoice", status: "draft", number: null, templateId: "template-standard" });
    expect(inv.billTo).toEqual({ name: `Globex ${tag}`, contactName: "Hank Scorpio", email: `hank-${tag}@globex.example`, address: "1 Main St\nSpringfield\nUS", taxIds: [{ label: "VAT", value: "GB123" }] });
    expect(inv.lines).toHaveLength(1);
    expect(inv.lines[0]).toMatchObject({ description: `Rollout ${tag}`, quantityMilli: 1000, unitPriceMinor: 1_000_00 });
    expect(inv.taxes).toEqual([{ name: "VAT", rateBp: 500, amountMinor: 50_00 }]);
    expect(inv.totalMinor).toBe(1_050_00);
    expect(inv.paymentMethods.bankAccountIds).toHaveLength(1);
  });

  it("refuses open deals, Viewers, and other reps' deals when own records is on", async () => {
    const { env, cookie, user } = await sessionAs("sales");
    const { dealId } = await wonDeal(env, user.id);
    await env.DB.prepare("UPDATE deals SET outcome = 'open', closed_at = NULL WHERE id = ?").bind(dealId).run();
    expect((await json<Err>(env, cookie, "POST", "/api/invoices", { dealId })).body.error.code).toBe("deal_not_won");
    const viewer = await sessionAs("viewer");
    expect((await json(viewer.env, viewer.cookie, "POST", "/api/invoices", { dealId })).status).toBe(403);

    const admin = await sessionAs("admin");
    const theirs = await wonDeal(env, admin.user.id);
    const theirInvoice = await newInvoice(admin.env, admin.cookie, theirs.dealId);
    await env.DB.prepare("INSERT INTO settings (key, value, updated_at) VALUES ('own_records_only', '1', ?) ON CONFLICT(key) DO UPDATE SET value = '1'").bind(now()).run();
    try {
      expect((await json(env, cookie, "GET", `/api/invoices/${theirInvoice.id}`)).status).toBe(404);
      const list = await json<{ invoices: Invoice[] }>(env, cookie, "GET", "/api/invoices");
      expect(list.body.invoices.find((i) => i.id === theirInvoice.id)).toBeUndefined();
      // Accounts always sees every invoice.
      const accounts = await sessionAs("accounts");
      expect((await json(accounts.env, accounts.cookie, "GET", `/api/invoices/${theirInvoice.id}`)).status).toBe(200);
    } finally {
      await env.DB.prepare("DELETE FROM settings WHERE key = 'own_records_only'").run();
    }
  });

  it("edits a draft, recomputing lines; stale versions and sent invoices are refused", async () => {
    const { env, cookie, user } = await sessionAs("accounts");
    const owner = await sessionAs("sales");
    const { dealId } = await wonDeal(env, owner.user.id);
    const inv = await newInvoice(env, cookie, dealId);
    const saved = await json<{ invoice: Invoice }>(
      env,
      cookie,
      "PUT",
      `/api/invoices/${inv.id}`,
      draftBody(inv, {
        lines: [
          // 2.5 × 40.00 = 100.00, VAT 5% = 5.00; 3.33 untaxed.
          { description: "Licences", quantityMilli: 2500, unitPriceMinor: 4000, taxRateIds: inv.lines[0]!.taxRateIds },
          { description: "Setup", quantityMilli: 1000, unitPriceMinor: 333, taxRateIds: [] },
        ],
        notes: "Thanks!",
      }),
    );
    expect(saved.status).toBe(200);
    expect(saved.body.invoice).toMatchObject({ subtotalMinor: 10_333, taxMinor: 500, totalMinor: 10_833, notes: "Thanks!", version: inv.version + 1 });
    const stale = await json<Err>(env, cookie, "PUT", `/api/invoices/${inv.id}`, draftBody(inv));
    expect(stale.body.error.code).toBe("stale");
    const after = await json<{ invoice: Invoice }>(env, cookie, "GET", `/api/invoices/${inv.id}`);
    expect(after.body.invoice.lines).toHaveLength(2);
    expect(user.id).toBeTruthy();
  });

  it("sends with gapless numbers under concurrent sends, freezes the seller, emails a working view link", async () => {
    const { env, cookie, jobs, sent, user } = await sessionAs("admin");
    await json(env, cookie, "PUT", "/api/billing/profile", { legalName: "Acme Labs Ltd", tradingName: "Acme Labs", address: "2 Side St", country: "GB", billingEmail: "billing@acme.example", phone: "", website: "" });
    const first = await wonDeal(env, user.id);
    const second = await wonDeal(env, user.id);
    const a = await newInvoice(env, cookie, first.dealId);
    const b = await newInvoice(env, cookie, second.dealId);
    const before = Number((await env.DB.prepare("SELECT value FROM settings WHERE key = 'invoice_counter'").first<{ value: string }>())?.value ?? "1");

    const [sa, sb] = await Promise.all([
      json<{ invoice: Invoice }>(env, cookie, "POST", `/api/invoices/${a.id}/send`, { version: a.version }),
      json<{ invoice: Invoice }>(env, cookie, "POST", `/api/invoices/${b.id}/send`, { version: b.version }),
    ]);
    expect([sa.status, sb.status]).toEqual([200, 200]);
    const numbers = [sa.body.invoice.number, sb.body.invoice.number].sort();
    const fmt = (n: number) => `INV-${String(n).padStart(4, "0")}`;
    expect(numbers).toEqual([fmt(before), fmt(before + 1)]);
    expect((await env.DB.prepare("SELECT value FROM settings WHERE key = 'invoice_counter'").first<{ value: string }>())?.value).toBe(String(before + 2));

    // Sending twice is refused; a sent invoice can't be edited or deleted.
    expect((await json<Err>(env, cookie, "POST", `/api/invoices/${a.id}/send`, { version: sa.body.invoice.version })).body.error.code).toBe("not_draft");
    expect((await json<Err>(env, cookie, "PUT", `/api/invoices/${a.id}`, draftBody(sa.body.invoice))).body.error.code).toBe("not_draft");
    expect((await json<Err>(env, cookie, "DELETE", `/api/invoices/${a.id}`)).body.error.code).toBe("not_draft");

    // The profile changes after Send; the sent invoice keeps the old name.
    await json(env, cookie, "PUT", "/api/billing/profile", { legalName: "Renamed Ltd", tradingName: "Renamed", address: "", country: "", billingEmail: "", phone: "", website: "" });
    const delivery = jobs.find((j) => j.type === "invoice.deliver" && j.invoiceId === a.id) as Extract<Job, { type: "invoice.deliver" }>;
    await runJobs(env, jobs);
    const mail = sent.find((m) => String(m.subject).includes(sa.body.invoice.number!));
    expect(mail?.subject).toBe(`Invoice ${sa.body.invoice.number} from Acme Labs`);
    expect(mail?.text).toContain(`/i/${delivery.viewToken}`);

    const view = await app.request(`/i/${delivery.viewToken}`, {}, env);
    expect(view.status).toBe(200);
    expect(view.headers.get("Content-Security-Policy")).toContain("default-src 'none'");
    // The public page can't be framed; only the in-app preview may be, by our own origin.
    expect(view.headers.get("Content-Security-Policy")).toContain("frame-ancestors 'none'");
    const html = await view.text();
    expect(html).toContain("Acme Labs");
    expect(html).not.toContain("Renamed");
    expect(html).toContain(sa.body.invoice.number!);
    expect(html).toContain("GB123");

    // A new link replaces the old one; revoking ends both.
    const fresh = await json<{ url: string }>(env, cookie, "POST", `/api/invoices/${a.id}/view-link`);
    expect((await app.request(`/i/${delivery.viewToken}`, {}, env)).status).toBe(404);
    const freshPath = new URL(fresh.body.url).pathname;
    expect((await app.request(freshPath, {}, env)).status).toBe(200);
    await json(env, cookie, "DELETE", `/api/invoices/${a.id}/view-link`);
    expect((await app.request(freshPath, {}, env)).status).toBe(404);
  });

  it("escapes everything in the invoice HTML", async () => {
    const { env, cookie, user } = await sessionAs("admin");
    const { dealId } = await wonDeal(env, user.id);
    const inv = await newInvoice(env, cookie, dealId);
    const evil = '<img src=x onerror="alert(1)">';
    await json(env, cookie, "PUT", `/api/invoices/${inv.id}`, draftBody(inv, { notes: evil, billTo: { ...inv.billTo, name: evil } }));
    const preview = await app.request(`/api/invoices/${inv.id}/preview`, { headers: { Cookie: cookie } }, env);
    expect(preview.headers.get("Content-Security-Policy")).toContain("frame-ancestors 'self'");
    const html = await preview.text();
    expect(html).not.toContain("<img src=x");
    expect(html).toContain("&lt;img src=x onerror=&quot;alert(1)&quot;&gt;");
    expect(html).toContain("Draft, not sent");
  });

  it("marks paid, then a credit note with its own series voids the invoice", async () => {
    const { env, cookie, jobs, user } = await sessionAs("accounts");
    const owner = await sessionAs("sales");
    const { dealId } = await wonDeal(env, owner.user.id);
    const inv = await newInvoice(env, cookie, dealId);
    const sentInv = (await json<{ invoice: Invoice }>(env, cookie, "POST", `/api/invoices/${inv.id}/send`, { version: inv.version })).body.invoice;
    expect((await json<Err>(env, cookie, "POST", `/api/invoices/${inv.id}/paid`, { paidOn: "2999-01-01" })).body.error.code).toBe("future_date");
    const paid = await json<{ invoice: Invoice }>(env, cookie, "POST", `/api/invoices/${inv.id}/paid`, { paidOn: new Date().toISOString().slice(0, 10), note: "Wire received" });
    expect(paid.body.invoice.status).toBe("paid");

    const credit = await json<{ invoice: Invoice }>(env, cookie, "POST", `/api/invoices/${inv.id}/credit-note`);
    expect(credit.status).toBe(201);
    expect(credit.body.invoice).toMatchObject({ kind: "credit_note", status: "draft", totalMinor: sentInv.totalMinor, credits: { id: inv.id, number: sentInv.number } });
    // Asking again returns the same draft rather than a second one.
    expect((await json<{ invoice: Invoice }>(env, cookie, "POST", `/api/invoices/${inv.id}/credit-note`)).body.invoice.id).toBe(credit.body.invoice.id);

    const sentCredit = await json<{ invoice: Invoice }>(env, cookie, "POST", `/api/invoices/${credit.body.invoice.id}/send`, { version: credit.body.invoice.version });
    expect(sentCredit.body.invoice.number).toMatch(/^CN-\d{4}$/);
    expect((await json<{ invoice: Invoice }>(env, cookie, "GET", `/api/invoices/${inv.id}`)).body.invoice.status).toBe("void");
    expect(jobs.filter((j) => j.type === "invoice.deliver")).toHaveLength(2);
    expect(user.id).toBeTruthy();
  });

  it("deletes drafts, records a failed email for retry, and lists overdue invoices", async () => {
    const { env, cookie, user, jobs } = await sessionAs("admin");
    const one = await wonDeal(env, user.id);
    const draft = await newInvoice(env, cookie, one.dealId);
    expect((await json(env, cookie, "DELETE", `/api/invoices/${draft.id}`)).status).toBe(200);
    expect((await json(env, cookie, "GET", `/api/invoices/${draft.id}`)).status).toBe(404);

    const two = await wonDeal(env, user.id);
    const inv = await newInvoice(env, cookie, two.dealId);
    await json(env, cookie, "POST", `/api/invoices/${inv.id}/send`, { version: inv.version });
    const failing = { ...env, EMAIL: { send: async () => Promise.reject(new Error("mailbox unavailable")) } as unknown as SendEmail };
    await runJobs(failing, jobs);
    const failed = await json<{ invoice: Invoice & { deliveryError: string } }>(env, cookie, "GET", `/api/invoices/${inv.id}`);
    expect(failed.body.invoice).toMatchObject({ deliveryStatus: "failed", deliveryError: "mailbox unavailable" });
    await json(env, cookie, "POST", `/api/invoices/${inv.id}/resend`);
    await runJobs(env, jobs);
    expect((await json<{ invoice: Invoice }>(env, cookie, "GET", `/api/invoices/${inv.id}`)).body.invoice.deliveryStatus).toBe("sent");

    await env.DB.prepare("UPDATE invoices SET due_date = '2020-01-01' WHERE id = ?").bind(inv.id).run();
    const overdue = await json<{ invoices: Invoice[] }>(env, cookie, "GET", "/api/invoices?status=overdue");
    expect(overdue.body.invoices.find((i) => i.id === inv.id)?.overdue).toBe(true);
  });

  it("exports issued invoices as CSV for Accounts, safe against spreadsheet formulas; Viewers can't", async () => {
    const { env, cookie, user } = await sessionAs("accounts");
    const owner = await sessionAs("sales");
    const { dealId } = await wonDeal(env, owner.user.id, 1234_56);
    const inv = await newInvoice(env, cookie, dealId);
    await json(env, cookie, "PUT", `/api/invoices/${inv.id}`, draftBody(inv, { billTo: { ...inv.billTo, name: "=HYPERLINK(1)" } }));
    const draft = await newInvoice(env, cookie, (await wonDeal(env, owner.user.id)).dealId);
    const fresh = (await json<{ invoice: Invoice }>(env, cookie, "GET", `/api/invoices/${inv.id}`)).body.invoice;
    const sent = (await json<{ invoice: Invoice }>(env, cookie, "POST", `/api/invoices/${inv.id}/send`, { version: fresh.version })).body.invoice;

    const res = await app.request("/api/invoices/export.csv", { headers: { Cookie: cookie } }, env);
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toContain("text/csv");
    const csv = await res.text();
    expect(csv.split("\r\n")[0]).toContain("Number,Kind,Status");
    const row = csv.split("\r\n").find((l) => l.startsWith(sent.number!))!;
    expect(row).toContain("'=HYPERLINK(1)");
    expect(row).toContain("1234.56");
    // Drafts have no number and aren't accounting records yet.
    expect(csv).not.toContain(draft.id);
    const audit = await env.DB.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'export.downloaded' AND object_type = 'invoices' AND actor_id = ?").bind(user.id).first<{ n: number }>();
    expect(audit?.n).toBe(1);

    const viewer = await sessionAs("viewer");
    expect((await app.request("/api/invoices/export.csv", { headers: { Cookie: viewer.cookie } }, viewer.env)).status).toBe(403);
  });
});

describe("accounts role and permissions", () => {
  it("reads CRM records but can't change them; Admin grants permissions", async () => {
    const accounts = await sessionAs("accounts");
    expect((await json(accounts.env, accounts.cookie, "GET", "/api/leads")).status).toBe(200);
    expect((await json(accounts.env, accounts.cookie, "POST", "/api/leads", { name: "Nope", email: "nope@x.example" })).status).toBe(403);
    const admin = await sessionAs("admin");
    const granted = await json<{ user: { canApproveInvoices: number; canApplySeal: number } }>(admin.env, admin.cookie, "PATCH", `/api/users/${accounts.user.id}`, {
      canApproveInvoices: true,
    });
    expect(granted.body.user).toMatchObject({ canApproveInvoices: 1, canApplySeal: 0 });
    const me = await json<{ permissions: { approveInvoices: boolean } }>(accounts.env, accounts.cookie, "GET", "/api/me");
    expect(me.body.permissions.approveInvoices).toBe(true);
  });
});
