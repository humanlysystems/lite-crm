import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sendInvoiceApproval } from "../src/notify";
import { takeSend } from "../src/email/send-allowance";
import { app } from "../src/app";
import { hmacSha256Hex, sha256Hex } from "../src/lib/crypto";
import { SendCommittedError, deliverCommittedSend } from "../src/invoices/send";
import { stripeAmount, verifyStripeSignature } from "../src/invoices/stripe";
import { FAKE_PDF, ORIGIN, json, sessionAs } from "./helpers";
import { type Err, type Invoice, draftBody, newInvoice, runJobs, wonDeal } from "./invoice-fixtures";

type Full = Invoice & {
  approval: { step: number; who: string; status: string; actedBy: string | null; note: string }[];
  canApprove: boolean;
  applySeal: boolean;
  pdfSha256: string | null;
};

const png = (w: number, h: number) => {
  const b = new Uint8Array(33);
  b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  new DataView(b.buffer).setUint32(16, w);
  new DataView(b.buffer).setUint32(20, h);
  return b;
};

async function setting(env: Env, key: string, value: string | null) {
  if (value === null) await env.DB.prepare("DELETE FROM settings WHERE key = ?").bind(key).run();
  else
    await env.DB.prepare("INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .bind(key, value, new Date().toISOString())
      .run();
}

async function grant(env: Env, userId: string, column: "can_approve_invoices" | "can_apply_seal") {
  await env.DB.prepare(`UPDATE users SET ${column} = 1 WHERE id = ?`).bind(userId).run();
}

const send = (env: Env, cookie: string, inv: { id: string; version: number }) => json<{ invoice: Full } & Err>(env, cookie, "POST", `/api/invoices/${inv.id}/send`, { version: inv.version });

// Approval and seal settings are workspace-wide; each test starts from both off.
beforeEach(async () => {
  const { env } = await sessionAs("viewer");
  await setting(env, "invoice_approval", null);
  await setting(env, "invoice_seal", null);
});

describe("PDF", () => {
  it("renders once in the delivery job, stores it with its hash, attaches it, and serves it to the app and the link", async () => {
    const { env, cookie, user, jobs, sent, pdfs } = await sessionAs("admin");
    const { dealId } = await wonDeal(env, user.id);
    const inv = await newInvoice(env, cookie, dealId);
    const out = (await send(env, cookie, inv)).body.invoice;
    expect((await json(env, cookie, "GET", `/api/invoices/${inv.id}/pdf`)).status).toBe(404);
    const viewToken = (jobs.find((j) => j.type === "invoice.deliver") as { viewToken: string }).viewToken;

    await runJobs(env, jobs);
    expect(pdfs).toHaveLength(1);
    expect(pdfs[0]!.html).toContain(out.number!);
    // Fonts are inlined or left to the system font; the PDF page never loads anything from a URL.
    expect(pdfs[0]!.html).not.toContain('url("/fonts/');
    const mail = sent.find((m) => m.subject?.includes(out.number!));
    const attachment = mail?.attachments?.[0];
    expect(attachment).toMatchObject({ disposition: "attachment", filename: `${out.number}.pdf`, type: "application/pdf" });

    const after = (await json<{ invoice: Full }>(env, cookie, "GET", `/api/invoices/${inv.id}`)).body.invoice;
    expect(after.pdfSha256).toBe(await sha256Hex(new TextEncoder().encode(FAKE_PDF).buffer as ArrayBuffer));
    const download = await app.request(`/api/invoices/${inv.id}/pdf`, { headers: { Cookie: cookie } }, env);
    expect(download.headers.get("Content-Type")).toBe("application/pdf");
    expect(await download.text()).toBe(FAKE_PDF);
    expect((await app.request(`/i/${viewToken}/pdf`, {}, env)).status).toBe(200);
    expect(await (await app.request(`/i/${viewToken}`, {}, env)).text()).toContain("Download PDF");

    // Email again reuses the stored PDF: rendered once, ever.
    await json(env, cookie, "POST", `/api/invoices/${inv.id}/resend`);
    await runJobs(env, jobs);
    expect(pdfs).toHaveLength(1);
  });

  it("records a render failure and sends no email without the PDF", async () => {
    const { env, cookie, user, jobs, sent } = await sessionAs("admin");
    const { dealId } = await wonDeal(env, user.id);
    const inv = await newInvoice(env, cookie, dealId);
    await send(env, cookie, inv);
    const broken = { ...env, BROWSER: { quickAction: async () => new Response('{"error":"timeout"}', { status: 422 }) } as unknown as BrowserRun };
    const before = sent.length;
    await runJobs(broken, jobs);
    expect(sent.length).toBe(before);
    const after = (await json<{ invoice: Full & { deliveryError: string } }>(env, cookie, "GET", `/api/invoices/${inv.id}`)).body.invoice;
    expect(after.deliveryStatus).toBe("failed");
    expect(after.deliveryError).toMatch(/PDF couldn't be made \(Browser Run 422/);
  });
});

describe("seal", () => {
  it("needs the permission and a seal, is audited, and shows in the PDF, the signed-in preview and the customer's page", async () => {
    const admin = await sessionAs("admin");
    const { env, cookie, user, jobs, pdfs } = await sessionAs("sales");
    const { dealId } = await wonDeal(env, user.id);
    await setting(env, "invoice_seal", "choose");
    const inv = await newInvoice(env, cookie, dealId);
    const edited = (
      await json<{ invoice: Invoice }>(env, cookie, "PUT", `/api/invoices/${inv.id}`, {
        version: inv.version,
        templateId: inv.templateId,
        dueDate: inv.dueDate,
        billTo: inv.billTo,
        paymentMethods: inv.paymentMethods,
        notes: "",
        lines: inv.lines.map((l) => ({ description: l.description, quantityMilli: l.quantityMilli, unitPriceMinor: l.unitPriceMinor, taxRateIds: l.taxRateIds })),
        applySeal: true,
      })
    ).body.invoice;

    expect((await send(env, cookie, edited)).body.error.code).toBe("seal_not_allowed");
    await grant(env, user.id, "can_apply_seal");
    // Remove any seal an earlier run uploaded, then check the missing-seal message.
    await json(admin.env, admin.cookie, "DELETE", "/api/billing/profiles/business-main/seal");
    expect((await send(env, cookie, edited)).body.error.code).toBe("no_seal");
    const upload = await app.request(
      "/api/billing/profiles/business-main/seal",
      { method: "PUT", headers: { Origin: ORIGIN, "X-Requested-With": "lite-crm", Cookie: admin.cookie, "Content-Type": "image/png" }, body: png(300, 300) },
      admin.env,
    );
    expect(upload.status).toBe(200);

    const sentInv = (await send(env, cookie, edited)).body.invoice;
    expect(sentInv.status).toBe("sent");
    const audit = await env.DB.prepare("SELECT actor_id FROM audit_log WHERE action = 'invoice.seal_applied' AND object_id = ?").bind(inv.id).first<{ actor_id: string }>();
    expect(audit?.actor_id).toBe(user.id);

    // Signed-in people who can open the invoice see the seal in the preview, as the PDF carries it; never cached
    // by a shared cache, and never without a session.
    const preview = await app.request(`/api/invoices/${inv.id}/preview`, { headers: { Cookie: cookie } }, env);
    expect(await preview.text()).toContain('class="seal"');
    expect(preview.headers.get("Cache-Control")).toBe("private, no-store");
    const viewer = await sessionAs("viewer");
    expect(await (await app.request(`/api/invoices/${inv.id}/preview`, { headers: { Cookie: viewer.cookie } }, viewer.env)).text()).toContain('class="seal"');
    expect((await app.request(`/api/invoices/${inv.id}/preview`, {}, env)).status).toBe(401);
    // The editor's JSON never carries it.
    expect(JSON.stringify((await json(env, cookie, "GET", `/api/invoices/${inv.id}/paper`)).body)).not.toContain("data:image");
    const token = (jobs.find((j) => j.type === "invoice.deliver" && j.invoiceId === inv.id) as { viewToken: string }).viewToken;
    await runJobs(env, jobs);
    expect(pdfs.at(-1)!.html).toContain('class="seal"');
    // The customer's page shows the same seal their PDF carries.
    expect(await (await app.request(`/i/${token}`, {}, env)).text()).toContain('class="seal"');
  });

  it("shows the dashed seal slot on a draft that will carry the seal, never the seal itself", async () => {
    const { env, cookie, user } = await sessionAs("admin");
    await setting(env, "invoice_seal", "always");
    const inv = await newInvoice(env, cookie, (await wonDeal(env, user.id)).dealId);
    const html = await (await app.request(`/api/invoices/${inv.id}/preview`, { headers: { Cookie: cookie } }, env)).text();
    expect(html).toContain('class="seal-slot"');
    expect(html).toContain("The company seal is added when it is sent.");
    expect(html).not.toContain('class="seal"');
  });
});

describe("approval before delivery", () => {
  it("asks only approvers who can see the invoice's deal when Sales see only their own records", async () => {
    const { env, cookie, user, jobs } = await sessionAs("sales");
    const otherRep = await sessionAs("sales");
    const accounts = await sessionAs("accounts");
    await grant(env, otherRep.user.id, "can_approve_invoices");
    await grant(env, accounts.user.id, "can_approve_invoices");
    await setting(env, "invoice_approval", JSON.stringify({ mode: "all", thresholds: {}, steps: [] }));
    await setting(env, "own_records_only", "1");
    try {
      const { dealId } = await wonDeal(env, user.id);
      const inv = await newInvoice(env, cookie, dealId);
      expect((await send(env, cookie, inv)).status).toBe(200);
      const notice = jobs.find((j) => j.type === "notify.invoice_approval") as { userIds: string[] };
      expect(notice.userIds).toContain(accounts.user.id);
      expect(notice.userIds).not.toContain(otherRep.user.id);
      // A queued request naming someone who can't see the deal (queued before they lost sight of it) skips them.
      const sent: string[] = [];
      const mailEnv = { ...env, EMAIL: { send: async (m: { to: string }) => void sent.push(m.to) } } as unknown as typeof env;
      await sendInvoiceApproval(mailEnv, { type: "notify.invoice_approval", invoiceId: inv.id, event: "requested", userIds: [accounts.user.id, otherRep.user.id] });
      expect(sent).toEqual([accounts.user.email]);
      // A returned notice carries the comment: it goes only to people who can still see the deal.
      sent.length = 0;
      await sendInvoiceApproval(mailEnv, { type: "notify.invoice_approval", invoiceId: inv.id, event: "returned", userIds: [user.id, otherRep.user.id], note: "Fix the total" });
      expect(sent).toEqual([user.email]);
    } finally {
      await env.DB.prepare("DELETE FROM settings WHERE key IN ('own_records_only', 'invoice_approval')").run();
    }
  });

  it("holds an invoice for any approver, refuses self-approval, and numbers it only on approval", async () => {
    const { env, cookie, user, jobs } = await sessionAs("sales", { name: "Sam Sales" });
    const approver = await sessionAs("accounts", { name: "Nadia Saleh" });
    await grant(env, approver.user.id, "can_approve_invoices");
    await grant(env, user.id, "can_approve_invoices");
    await setting(env, "invoice_approval", JSON.stringify({ mode: "all", thresholds: {}, steps: [] }));
    const { dealId } = await wonDeal(env, user.id);
    const inv = await newInvoice(env, cookie, dealId);

    const waiting = (await send(env, cookie, inv)).body.invoice;
    expect(waiting).toMatchObject({ status: "awaiting_approval", number: null, canApprove: false });
    expect(waiting.approval).toEqual([expect.objectContaining({ step: 1, who: "Any approver", status: "waiting" })]);
    const notice = jobs.find((j) => j.type === "notify.invoice_approval") as { userIds: string[] };
    expect(notice.userIds).toContain(approver.user.id);
    expect(notice.userIds).not.toContain(user.id);
    expect(jobs.some((j) => j.type === "invoice.deliver")).toBe(false);

    // Can approve, but not their own.
    expect((await json<Err>(env, cookie, "POST", `/api/invoices/${inv.id}/approve`, {})).body.error.code).toBe("not_your_step");
    const list = await json<{ mine: { id: string }[] }>(approver.env, approver.cookie, "GET", "/api/approvals");
    expect(list.body.mine.map((i) => i.id)).toContain(inv.id);

    // The hold dates from the submit; the email it pays for goes out at the approval, so it counts from then.
    await env.DB.prepare("UPDATE mail_sends SET at = ? WHERE id LIKE ?").bind(new Date(Date.now() - 2 * 86_400_000).toISOString(), `approval:${inv.id}:%`).run();
    // While the invoice waits, its hold still counts however old it is: 99 other sends fill the allowance.
    const fill = Array.from({ length: 99 }, (_, i) => env.DB.prepare("INSERT INTO mail_sends (id, user_id, kind, at) VALUES (?, ?, 'record_email', ?)").bind(`fill:${i}`, user.id, new Date().toISOString()));
    await env.DB.batch(fill);
    await expect(takeSend(env.DB, user.id, "record_email")).rejects.toMatchObject({ code: "daily_limit" });
    await env.DB.prepare("DELETE FROM mail_sends WHERE id LIKE 'fill:%'").run();
    // A hold kept under the old per-invoice id is re-dated the same way.
    await env.DB.prepare("UPDATE mail_sends SET id = ? WHERE id LIKE ?").bind(`approval:${inv.id}`, `approval:${inv.id}:%`).run();
    const approved = await json<{ invoice: Full }>(approver.env, approver.cookie, "POST", `/api/invoices/${inv.id}/approve`, { note: "Checked" });
    const hold = await env.DB.prepare("SELECT at FROM mail_sends WHERE id = ?").bind(`approval:${inv.id}`).first<{ at: string }>();
    expect(Date.now() - Date.parse(hold!.at)).toBeLessThan(60_000);
    expect(approved.body.invoice.status).toBe("sent");
    expect(approved.body.invoice.number).toMatch(/^INV-\d{4}$/);
    expect(approver.jobs.some((j) => j.type === "invoice.deliver")).toBe(true);
    const row = await env.DB.prepare("SELECT snapshot FROM invoices WHERE id = ?").bind(inv.id).first<{ snapshot: string }>();
    expect(JSON.parse(row!.snapshot).approvedBy).toMatchObject({ name: "Nadia Saleh" });
    expect((await json<{ mine: { id: string }[] }>(approver.env, approver.cookie, "GET", "/api/approvals")).body.mine.map((i) => i.id)).not.toContain(inv.id);
  });

  it("keeps an approved invoice sent and marks its email not delivered when the delivery job can't be queued", async () => {
    const { env, cookie, user } = await sessionAs("sales", { name: "Sam Sales" });
    const approver = await sessionAs("accounts", { name: "Nadia Saleh" });
    await grant(env, approver.user.id, "can_approve_invoices");
    await setting(env, "invoice_approval", JSON.stringify({ mode: "all", thresholds: {}, steps: [] }));
    const { dealId } = await wonDeal(env, user.id);
    const inv = await newInvoice(env, cookie, dealId);
    expect((await send(env, cookie, inv)).body.invoice.status).toBe("awaiting_approval");

    // Only the delivery job fails to queue; numbering has already succeeded by then.
    const failingJobs = {
      send: async (job: { type: string }) => {
        if (job.type === "invoice.deliver") throw new Error("queue unavailable");
      },
      sendBatch: async () => undefined,
    } as unknown as Queue;
    const failingEnv: Env = { ...approver.env, JOBS: failingJobs };
    const approved = await json<{ invoice: Full }>(failingEnv, approver.cookie, "POST", `/api/invoices/${inv.id}/approve`, {});
    expect(approved.status).toBe(200);
    expect(approved.body.invoice).toMatchObject({ status: "sent", deliveryStatus: "failed", deliveryError: "The email could not be queued" });
    expect(approved.body.invoice.number).toMatch(/^INV-\d{4}$/);
    const refused = await env.DB.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'invoice.send_refused' AND object_id = ?").bind(inv.id).first<{ n: number }>();
    expect(refused!.n).toBe(0);

    // Email again queues it afresh.
    const again = await json<{ invoice: Full }>(env, cookie, "POST", `/api/invoices/${inv.id}/resend`);
    expect(again.body.invoice.deliveryStatus).toBe("pending");
  });

  it("still queues the email when the last approval sent the invoice but a step after numbering failed", async () => {
    const { env, cookie, user } = await sessionAs("sales", { name: "Sam Sales" });
    const approver = await sessionAs("accounts", { name: "Nadia Saleh" });
    await grant(env, approver.user.id, "can_approve_invoices");
    await setting(env, "invoice_approval", JSON.stringify({ mode: "all", thresholds: {}, steps: [] }));
    const inv = await newInvoice(env, cookie, (await wonDeal(env, user.id)).dealId);
    expect((await send(env, cookie, inv)).body.invoice.status).toBe("awaiting_approval");

    // The numbering batch commits; the separate audit batch after it fails.
    await env.DB.prepare("CREATE TRIGGER fail_sent_audit BEFORE INSERT ON audit_log WHEN NEW.action = 'invoice.sent' BEGIN SELECT RAISE(ABORT, 'audit unavailable'); END").run();
    try {
      const approved = await json<{ invoice: Full }>(approver.env, approver.cookie, "POST", `/api/invoices/${inv.id}/approve`, {});
      expect(approved.status).toBe(200);
      expect(approved.body.invoice).toMatchObject({ status: "sent", deliveryStatus: "pending" });
      expect(approver.jobs.some((j) => j.type === "invoice.deliver" && (j as { invoiceId: string }).invoiceId === inv.id)).toBe(true);

      // The ordinary Send path finishes the same way.
      const direct = await sessionAs("admin");
      await setting(env, "invoice_approval", null);
      const other = await newInvoice(direct.env, direct.cookie, (await wonDeal(env, direct.user.id)).dealId);
      const sent = await send(direct.env, direct.cookie, other);
      expect(sent.status).toBe(200);
      expect(sent.body.invoice).toMatchObject({ status: "sent", deliveryStatus: "pending" });
      expect(direct.jobs.some((j) => j.type === "invoice.deliver" && (j as { invoiceId: string }).invoiceId === other.id)).toBe(true);
    } finally {
      await env.DB.prepare("DROP TRIGGER fail_sent_audit").run();
    }
  });

  it("queues a committed send's email before reading the invoice back, so a failing reload can't skip delivery", async () => {
    const { env, cookie, user, jobs } = await sessionAs("sales", { name: "Sam Sales" });
    const inv = await newInvoice(env, cookie, (await wonDeal(env, user.id)).dealId);
    expect((await send(env, cookie, inv)).body.invoice.status).toBe("sent");
    jobs.length = 0;
    const quiet = vi.spyOn(console, "error").mockImplementation(() => undefined);

    // Every read of the invoice row fails, as when both the post-commit reload and the recovery reload do.
    const unreadable = (failingJobs?: Queue): Env => ({
      ...env,
      ...(failingJobs ? { JOBS: failingJobs } : {}),
      DB: new Proxy(env.DB, {
        get(target, key) {
          if (key !== "prepare") return Reflect.get(target, key);
          return (sql: string) => {
            if (sql === "SELECT * FROM invoices WHERE id = ?") throw new Error("reload unavailable");
            return target.prepare(sql);
          };
        },
      }),
    });

    // The commit stored this token's hash as the invoice's view link, as sendInvoice does.
    await env.DB.prepare("UPDATE invoices SET view_token_hash = ? WHERE id = ?").bind(await sha256Hex("token-from-the-commit"), inv.id).run();
    const committed = new SendCommittedError(inv.id, "token-from-the-commit", new Error("audit unavailable"));
    await expect(deliverCommittedSend(unreadable(), committed)).rejects.toMatchObject({ status: 503, code: "sent_not_shown" });
    expect(jobs).toEqual([{ type: "invoice.deliver", invoiceId: inv.id, viewToken: "token-from-the-commit" }]);

    // With the queue down as well, the delivery is marked failed, so the reloaded page offers Email again.
    const downQueue = { send: async () => Promise.reject(new Error("queue unavailable")), sendBatch: async () => undefined } as unknown as Queue;
    await expect(deliverCommittedSend(unreadable(downQueue), committed)).rejects.toMatchObject({ status: 503 });
    const stored = await env.DB.prepare("SELECT delivery_status, delivery_error FROM invoices WHERE id = ?").bind(inv.id).first();
    expect(stored).toEqual({ delivery_status: "failed", delivery_error: "The email could not be queued" });
    quiet.mockRestore();
  });

  it("marks Email again not delivered, with Email again still offered, when its job can't be queued", async () => {
    const { env, cookie, user } = await sessionAs("sales", { name: "Sam Sales" });
    const inv = await newInvoice(env, cookie, (await wonDeal(env, user.id)).dealId);
    expect((await send(env, cookie, inv)).body.invoice.status).toBe("sent");

    const failingEnv: Env = { ...env, JOBS: { send: async () => Promise.reject(new Error("queue unavailable")), sendBatch: async () => undefined } as unknown as Queue };
    const quiet = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const again = await json<Err>(failingEnv, cookie, "POST", `/api/invoices/${inv.id}/resend`);
    quiet.mockRestore();
    // An error, not a success the app would announce as "Sent again".
    expect(again.status).toBe(503);
    expect(again.body.error).toMatchObject({ code: "email_not_queued", message: "The email could not be queued. Try Email again." });
    // The reloaded invoice shows the failed delivery, with Email again still offered.
    const reloaded = await json<{ invoice: Full }>(env, cookie, "GET", `/api/invoices/${inv.id}`);
    expect(reloaded.body.invoice).toMatchObject({ status: "sent", deliveryStatus: "failed", deliveryError: "The email could not be queued" });
  });

  it("lets only the sender withdraw a waiting invoice back to a draft", async () => {
    const { env, cookie, user } = await sessionAs("sales", { name: "Sam Sales" });
    const other = await sessionAs("sales");
    const approver = await sessionAs("accounts", { name: "Nadia Saleh" });
    await grant(env, approver.user.id, "can_approve_invoices");
    await setting(env, "invoice_approval", JSON.stringify({ mode: "all", thresholds: {}, steps: [] }));
    const inv = await newInvoice(env, cookie, (await wonDeal(env, user.id)).dealId);

    // Nothing to withdraw while it's a draft.
    expect((await json<Err>(env, cookie, "POST", `/api/invoices/${inv.id}/withdraw`)).body.error.code).toBe("not_waiting");
    const waiting = (await send(env, cookie, inv)).body.invoice;
    expect(waiting.status).toBe("awaiting_approval");
    // Not someone else's, and not the approver's (they Return instead).
    expect((await json<Err>(other.env, other.cookie, "POST", `/api/invoices/${inv.id}/withdraw`)).body.error.code).toBe("not_sender");
    expect((await json(approver.env, approver.cookie, "POST", `/api/invoices/${inv.id}/withdraw`)).status).toBe(403);

    const back = await json<{ invoice: Full & { history: { action: string; actor: string | null }[] } }>(env, cookie, "POST", `/api/invoices/${inv.id}/withdraw`);
    expect(back.status).toBe(200);
    expect(back.body.invoice).toMatchObject({ status: "draft", number: null, approval: [] });
    expect(back.body.invoice.history[0]).toMatchObject({ action: "invoice.withdrawn", actor: "Sam Sales" });
    const route = await env.DB.prepare("SELECT status FROM route_recipients WHERE subject_type = 'invoice' AND subject_id = ?").bind(inv.id).all<{ status: string }>();
    expect(route.results.map((r) => r.status)).toEqual(["cancelled"]);
    // The approver no longer sees it, and can't approve it.
    expect((await json<{ mine: { id: string }[] }>(approver.env, approver.cookie, "GET", "/api/approvals")).body.mine.map((i) => i.id)).not.toContain(inv.id);
    expect((await json<Err>(approver.env, approver.cookie, "POST", `/api/invoices/${inv.id}/approve`, {})).body.error.code).toBe("not_waiting");
    // Sending again starts a fresh route.
    expect((await send(env, cookie, back.body.invoice)).body.invoice.approval.map((a) => a.status)).toEqual(["waiting"]);
  });

  it("lists step labels for me and the team, and approved or returned items under Done", async () => {
    const { env, cookie, user } = await sessionAs("sales", { name: "Sam Sales" });
    const approver = await sessionAs("accounts", { name: "Nadia Saleh" });
    const colleague = await sessionAs("manager", { name: "Marco Neri" });
    await grant(env, approver.user.id, "can_approve_invoices");
    await grant(env, colleague.user.id, "can_approve_invoices");
    await setting(env, "invoice_approval", JSON.stringify({ mode: "all", thresholds: {}, steps: [[approver.user.id]] }));
    const inv = await newInvoice(env, cookie, (await wonDeal(env, user.id)).dealId);
    await send(env, cookie, inv);

    type List = { mine: { id: string; stepLabel: string }[]; others: { id: string; stepLabel: string }[]; done: { id: string; outcome: string; actedBy: string; amountMinor: number }[] };
    const mine = (await json<List>(approver.env, approver.cookie, "GET", "/api/approvals")).body;
    expect(mine.mine.find((i) => i.id === inv.id)?.stepLabel).toBe("Accounts approval");
    const team = (await json<List>(colleague.env, colleague.cookie, "GET", "/api/approvals")).body;
    expect(team.others.find((i) => i.id === inv.id)?.stepLabel).toBe("Waiting for Nadia Saleh");

    await json(approver.env, approver.cookie, "POST", `/api/invoices/${inv.id}/return`, { note: "Wrong PO" });
    const done = (await json<List>(colleague.env, colleague.cookie, "GET", "/api/approvals")).body.done;
    expect(done.find((d) => d.id === inv.id)).toMatchObject({ outcome: "returned", actedBy: "Nadia Saleh", amountMinor: inv.totalMinor });
    // People who can't approve invoices get no Done list of them.
    expect((await json<List>(env, cookie, "GET", "/api/approvals")).body.done.map((d) => d.id)).not.toContain(inv.id);
  });

  it("records the approver's role for the paper, and tells the History in order", async () => {
    const { env, cookie, user, jobs, sent } = await sessionAs("sales", { name: "Sam Sales" });
    const approver = await sessionAs("accounts", { name: "Nadia Saleh" });
    await grant(env, approver.user.id, "can_approve_invoices");
    await setting(env, "invoice_approval", JSON.stringify({ mode: "all", thresholds: {}, steps: [] }));
    const inv = await newInvoice(env, cookie, (await wonDeal(env, user.id)).dealId);
    await send(env, cookie, inv);
    await json(approver.env, approver.cookie, "POST", `/api/invoices/${inv.id}/approve`, {});
    const row = await env.DB.prepare("SELECT snapshot FROM invoices WHERE id = ?").bind(inv.id).first<{ snapshot: string }>();
    expect(JSON.parse(row!.snapshot).approvedBy).toMatchObject({ name: "Nadia Saleh", role: "Accounts" });

    await runJobs(env, [...jobs, ...approver.jobs]);
    // The deal owner gets a copy, kept off the customer's copy.
    const mail = sent.findLast((m) => m.subject?.includes("Invoice "));
    expect(mail?.bcc).toEqual([user.email]);
    const token = (approver.jobs.find((j) => j.type === "invoice.deliver" && j.invoiceId === inv.id) as { viewToken: string }).viewToken;
    // Fetching the page (as a mail scanner does) records nothing; its beacon does, once, however many fire.
    const pageRes = await app.request(`/i/${token}`, {}, env);
    const nonce = (await pageRes.text()).match(/<script nonce="([^"]+)">/)?.[1];
    expect(pageRes.headers.get("Content-Security-Policy")).toContain(`script-src 'nonce-${nonce}'; connect-src 'self'`);
    expect(pageRes.headers.get("Content-Security-Policy")).not.toMatch(/script-src[^;]*unsafe-inline/);
    const opens = async () => (await env.DB.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE object_type = 'invoice' AND object_id = ? AND action = 'invoice.opened'").bind(inv.id).first<{ n: number }>())!.n;
    expect(await opens()).toBe(0);
    const beacon = (origin: string) => app.request(`/i/${token}/opened`, { method: "POST", headers: { Origin: origin } }, env);
    expect((await beacon("https://elsewhere.example")).status).toBe(403);
    expect(await opens()).toBe(0);
    const fired = await Promise.all([beacon(ORIGIN), beacon(ORIGIN), beacon(ORIGIN)]);
    expect(fired.map((r) => r.status)).toEqual([204, 204, 204]);
    expect(await opens()).toBe(1);
    expect((await app.request(`/i/${"x".repeat(43)}/opened`, { method: "POST", headers: { Origin: ORIGIN } }, env)).status).toBe(404);

    const history = (await json<{ invoice: { history: { action: string; actor: string | null; detail: Record<string, string> }[] } }>(env, cookie, "GET", `/api/invoices/${inv.id}`)).body.invoice.history;
    // Newest first; approval and numbering happen in the same moment, so only the outer order is fixed.
    expect(history[0]!.action).toBe("invoice.opened");
    expect(history.at(-1)!.action).toBe("invoice.submitted");
    expect(history.map((h) => h.action).sort()).toEqual(["invoice.approved", "invoice.emailed", "invoice.opened", "invoice.sent", "invoice.submitted"]);
    expect(history.find((h) => h.action === "invoice.emailed")?.detail).toMatchObject({ to: "Hank Scorpio", copyTo: "Sam Sales" });
    // Audit details outside the History's fields never reach the browser.
    expect(JSON.stringify(history)).not.toContain("total");
  });

  it("keeps a person named twice in one step once, so they can't clear it alone", async () => {
    const approver = await sessionAs("manager");
    await grant(approver.env, approver.user.id, "can_approve_invoices");
    const admin = await sessionAs("admin");
    const saved = await json<{ steps: string[][] }>(admin.env, admin.cookie, "PUT", "/api/billing/approval", { mode: "off", thresholds: {}, steps: [[approver.user.id, approver.user.id]] });
    expect(saved.body.steps).toEqual([[approver.user.id]]);
    await json(admin.env, admin.cookie, "PUT", "/api/billing/approval", { mode: "off", thresholds: {}, steps: [] });
  });

  it("runs named steps in order and returns to draft with a comment", async () => {
    const { env, cookie, user, jobs } = await sessionAs("sales");
    const first = await sessionAs("manager", { name: "First Approver" });
    const second = await sessionAs("accounts", { name: "Second Approver" });
    await grant(env, first.user.id, "can_approve_invoices");
    await grant(env, second.user.id, "can_approve_invoices");
    const admin = await sessionAs("admin");
    const saved = await json(admin.env, admin.cookie, "PUT", "/api/billing/approval", { mode: "all", thresholds: {}, steps: [[first.user.id], [second.user.id]] });
    expect(saved.status).toBe(200);
    expect((await json<Err>(admin.env, admin.cookie, "PUT", "/api/billing/approval", { mode: "all", steps: [[user.id]] })).body.error.code).toBe("not_an_approver");
    // Accounts and Managers write invoices, so they can't switch off the approval that checks them.
    expect((await json(second.env, second.cookie, "PUT", "/api/billing/approval", { mode: "off", thresholds: {}, steps: [] })).status).toBe(403);
    expect((await json(first.env, first.cookie, "PUT", "/api/billing/approval", { mode: "off", thresholds: {}, steps: [] })).status).toBe(403);

    const { dealId } = await wonDeal(env, user.id);
    const inv = await newInvoice(env, cookie, dealId);
    await send(env, cookie, inv);
    expect((await json<Err>(second.env, second.cookie, "POST", `/api/invoices/${inv.id}/approve`, {})).body.error.code).toBe("not_your_step");
    const afterFirst = await json<{ invoice: Full }>(first.env, first.cookie, "POST", `/api/invoices/${inv.id}/approve`, {});
    expect(afterFirst.body.invoice.status).toBe("awaiting_approval");
    expect(first.jobs.find((j) => j.type === "notify.invoice_approval")).toMatchObject({ userIds: [second.user.id] });

    expect((await json<Err>(second.env, second.cookie, "POST", `/api/invoices/${inv.id}/return`, { note: "" })).status).toBe(400);
    const back = await json<{ invoice: Full }>(second.env, second.cookie, "POST", `/api/invoices/${inv.id}/return`, { note: "Wrong PO number" });
    expect(back.body.invoice.status).toBe("draft");
    expect(back.body.invoice.approval).toEqual(expect.arrayContaining([expect.objectContaining({ status: "returned", note: "Wrong PO number", actedBy: "Second Approver" })]));
    expect(second.jobs.find((j) => j.type === "notify.invoice_approval")).toMatchObject({ event: "returned", userIds: [user.id] });

    // Sending again restarts from step 1 with a fresh round.
    const again = (await send(env, cookie, back.body.invoice)).body.invoice;
    expect(again.approval.map((a) => a.status)).toEqual(["waiting", "waiting"]);
    expect(jobs.length).toBeGreaterThan(0);
  });

  it("needs a different person for each step that is open to any approver", async () => {
    const { env, cookie, user } = await sessionAs("sales");
    const ana = await sessionAs("accounts", { name: "Ana Approver" });
    const ben = await sessionAs("manager", { name: "Ben Approver" });
    await grant(env, ana.user.id, "can_approve_invoices");
    await grant(env, ben.user.id, "can_approve_invoices");
    await setting(env, "invoice_approval", JSON.stringify({ mode: "all", thresholds: {}, steps: [[], []] }));
    const inv = await newInvoice(env, cookie, (await wonDeal(env, user.id)).dealId);
    await send(env, cookie, inv);
    expect((await json(ana.env, ana.cookie, "POST", `/api/invoices/${inv.id}/approve`, {})).body).toMatchObject({ invoice: { status: "awaiting_approval" } });
    expect((await json<Err>(ana.env, ana.cookie, "POST", `/api/invoices/${inv.id}/approve`, {})).body.error.code).toBe("not_your_step");
    expect((await json<{ invoice: Full }>(ben.env, ben.cookie, "POST", `/api/invoices/${inv.id}/approve`, {})).body.invoice.status).toBe("sent");
  });

  it("opens a step to any approver when the person it names lost the right to approve, or is the one sending", async () => {
    const { env, cookie, user } = await sessionAs("sales");
    const ana = await sessionAs("accounts", { name: "Ana Approver" });
    const ben = await sessionAs("manager", { name: "Ben Approver" });
    await grant(env, ana.user.id, "can_approve_invoices");
    await grant(env, ben.user.id, "can_approve_invoices");
    await grant(env, user.id, "can_approve_invoices");
    await setting(env, "invoice_approval", JSON.stringify({ mode: "all", thresholds: {}, steps: [[ana.user.id], [user.id]] }));
    await env.DB.prepare("UPDATE users SET can_approve_invoices = 0 WHERE id = ?").bind(ana.user.id).run();
    const inv = await newInvoice(env, cookie, (await wonDeal(env, user.id)).dealId);
    await send(env, cookie, inv);
    const { results } = await env.DB.prepare("SELECT user_id FROM route_recipients WHERE subject_id = ? AND status = 'waiting' ORDER BY step").bind(inv.id).all<{ user_id: string | null }>();
    expect(results.map((r) => r.user_id)).toEqual([null, null]);
    expect((await json(ben.env, ben.cookie, "POST", `/api/invoices/${inv.id}/approve`, {})).status).toBe(200);
    expect((await json<{ invoice: Full }>(ana.env, ana.cookie, "POST", `/api/invoices/${inv.id}/approve`, {})).status).toBe(403);
  });

  it("opens a waiting step to any approver when the person it names loses the right to approve", async () => {
    const { env, cookie, user } = await sessionAs("sales");
    const ana = await sessionAs("accounts", { name: "Ana Approver" });
    const ben = await sessionAs("manager", { name: "Ben Approver" });
    const admin = await sessionAs("admin");
    await grant(env, ana.user.id, "can_approve_invoices");
    await grant(env, ben.user.id, "can_approve_invoices");
    await setting(env, "invoice_approval", JSON.stringify({ mode: "all", thresholds: {}, steps: [[ana.user.id]] }));
    const inv = await newInvoice(env, cookie, (await wonDeal(env, user.id)).dealId);
    await send(env, cookie, inv);
    expect((await json(admin.env, admin.cookie, "PATCH", `/api/users/${ana.user.id}`, { canApproveInvoices: false })).status).toBe(200);
    expect((await json<{ invoice: Full }>(ben.env, ben.cookie, "POST", `/api/invoices/${inv.id}/approve`, {})).body.invoice.status).toBe("sent");
  });

  it("someone named on a later step can't take the earlier \"any approver\" step", async () => {
    const { env, cookie, user } = await sessionAs("sales");
    const ana = await sessionAs("accounts", { name: "Ana Approver" });
    const ben = await sessionAs("manager", { name: "Ben Approver" });
    await grant(env, ana.user.id, "can_approve_invoices");
    await grant(env, ben.user.id, "can_approve_invoices");
    await setting(env, "invoice_approval", JSON.stringify({ mode: "all", thresholds: {}, steps: [[], [ana.user.id]] }));
    const inv = await newInvoice(env, cookie, (await wonDeal(env, user.id)).dealId);
    await send(env, cookie, inv);
    expect((await json<Err>(ana.env, ana.cookie, "POST", `/api/invoices/${inv.id}/approve`, {})).body.error.code).toBe("not_your_step");
    expect((await json(ben.env, ben.cookie, "POST", `/api/invoices/${inv.id}/approve`, {})).status).toBe(200);
    expect((await json<{ invoice: Full }>(ana.env, ana.cookie, "POST", `/api/invoices/${inv.id}/approve`, {})).body.invoice.status).toBe("sent");
  });

  it("decides approval on the version the client names: an older page's Send is refused, not sent", async () => {
    const { env, cookie, user } = await sessionAs("sales");
    await setting(env, "invoice_approval", JSON.stringify({ mode: "all", thresholds: {}, steps: [] }));
    const inv = await newInvoice(env, cookie, (await wonDeal(env, user.id)).dealId);
    expect((await send(env, cookie, { id: inv.id, version: inv.version + 1 })).body.error.code).toBe("stale");
    const row = await env.DB.prepare("SELECT status, (SELECT COUNT(*) FROM route_recipients WHERE subject_id = invoices.id) AS rows FROM invoices WHERE id = ?").bind(inv.id).first();
    expect(row).toEqual({ status: "draft", rows: 0 });
  });

  it("asks for approval again when a ticked bank account changed after the invoice was sent for approval", async () => {
    const { env, cookie, user } = await sessionAs("sales");
    const admin = await sessionAs("admin");
    const approver = await sessionAs("accounts");
    await grant(env, approver.user.id, "can_approve_invoices");
    await setting(env, "invoice_approval", JSON.stringify({ mode: "all", thresholds: {}, steps: [] }));
    let inv = await newInvoice(env, cookie, (await wonDeal(env, user.id)).dealId);
    const bank = await json<{ id: string }>(admin.env, admin.cookie, "POST", "/api/billing/bank-accounts", {
      businessId: inv.businessId,
      currency: inv.currency,
      label: "Operating",
      holder: "Acme LLC",
      bankName: "First Bank",
      bankAddress: "",
      iban: "",
      swift: "",
      accountNumber: "123456",
      routingCode: "021000021",
    });
    expect(bank.status).toBe(201);
    inv = (await json<{ invoice: Invoice }>(env, cookie, "PUT", `/api/invoices/${inv.id}`, draftBody(inv, { paymentMethods: { bankAccountIds: [bank.body.id], paymentLinkIds: [] } }))).body.invoice;
    expect((await send(env, cookie, inv)).body.invoice.status).toBe("awaiting_approval");
    // Making it the default changes nothing the invoice prints, so it doesn't count as a change.
    const stamp = () => env.DB.prepare("SELECT updated_at FROM bank_accounts WHERE id = ?").bind(bank.body.id).first<{ updated_at: string }>();
    const before = await stamp();
    expect((await json(admin.env, admin.cookie, "PATCH", `/api/billing/bank-accounts/${bank.body.id}`, { isDefault: true })).status).toBe(200);
    expect(await stamp()).toEqual(before);
    await env.DB.prepare("UPDATE bank_accounts SET account_number = '999', updated_at = ? WHERE id = ?").bind(new Date(Date.now() + 1000).toISOString(), bank.body.id).run();
    const refused = await json<Err>(approver.env, approver.cookie, "POST", `/api/invoices/${inv.id}/approve`, {});
    expect(refused.body.error.code).toBe("payment_details_changed");
    // Still waiting, as for a changed tax rate: the approver returns it, and the submitter sends it again.
    expect((await env.DB.prepare("SELECT status FROM invoices WHERE id = ?").bind(inv.id).first())?.status).toBe("awaiting_approval");
  });

  it("applies the threshold per currency", async () => {
    const { env, cookie, user } = await sessionAs("admin");
    const approver = await sessionAs("accounts");
    await grant(env, approver.user.id, "can_approve_invoices");
    await setting(env, "invoice_approval", JSON.stringify({ mode: "above", thresholds: { USD: 500_00 }, steps: [] }));
    const small = await newInvoice(env, cookie, (await wonDeal(env, user.id, 400_00)).dealId);
    const large = await newInvoice(env, cookie, (await wonDeal(env, user.id, 900_00)).dealId);
    // The fixtures may carry a default tax rate; the check is on the total either way.
    expect((await send(env, cookie, small)).body.invoice.status).toBe(small.totalMinor > 500_00 ? "awaiting_approval" : "sent");
    expect((await send(env, cookie, large)).body.invoice.status).toBe("awaiting_approval");
  });
});

describe("Stripe", () => {
  const SECRET = "whsec_test_only";
  const stripeEnv = (env: Env) => ({ ...env, STRIPE_SECRET_KEY: "sk_test_only", STRIPE_WEBHOOK_SECRET: SECRET });
  const signed = async (body: string, at = Math.floor(Date.now() / 1000)) => `t=${at},v1=${await hmacSha256Hex(SECRET, `${at}.${body}`)}`;

  afterEach(() => vi.restoreAllMocks());

  it("verifies signatures and refuses bad or stale ones", async () => {
    const body = '{"id":"evt_1"}';
    expect(await verifyStripeSignature(SECRET, await signed(body), body)).toBe(true);
    expect(await verifyStripeSignature(SECRET, await signed(body), `${body} `)).toBe(false);
    expect(await verifyStripeSignature(SECRET, await signed(body, Math.floor(Date.now() / 1000) - 3600), body)).toBe(false);
    expect(await verifyStripeSignature(SECRET, undefined, body)).toBe(false);
  });

  it("offers Pay, redirects to Checkout, and marks paid once from the signed webhook", async () => {
    const base = await sessionAs("admin");
    const env = stripeEnv(base.env);
    const { cookie, user, jobs } = base;
    await env.DB.prepare("INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES ('stripe_on', '1', ?)").bind(new Date().toISOString()).run();
    const inv = await newInvoice(env, cookie, (await wonDeal(env, user.id)).dealId);
    const sentInv = (await send(env, cookie, inv)).body.invoice;
    const token = (jobs.find((j) => j.type === "invoice.deliver" && j.invoiceId === inv.id) as { viewToken: string }).viewToken;

    const page = await app.request(`/i/${token}`, {}, env);
    expect(await page.text()).toContain("Pay online");
    expect(page.headers.get("Content-Security-Policy")).toContain("form-action 'self' https://checkout.stripe.com");

    const stripeCall = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ id: "cs_test_1", url: "https://checkout.stripe.com/c/pay/cs_test_1" }));
    const pay = await app.request(`/i/${token}/pay`, { method: "POST" }, env);
    expect(pay.status).toBe(303);
    expect(pay.headers.get("Location")).toBe("https://checkout.stripe.com/c/pay/cs_test_1");
    const checkout = stripeCall.mock.calls.find((c) => String(c[0]).startsWith("https://api.stripe.com/"))!;
    const form = new URLSearchParams(String(checkout[1]!.body));
    expect(form.get("line_items[0][price_data][unit_amount]")).toBe(String(sentInv.totalMinor));
    expect(form.get("metadata[invoice_id]")).toBe(inv.id);

    const event = (amount: number) =>
      JSON.stringify({ type: "checkout.session.completed", data: { object: { id: `cs_${amount}`, payment_status: "paid", amount_total: amount, currency: "usd", metadata: { invoice_id: inv.id } } } });
    const hook = async (body: string, signature?: string) =>
      app.request("/hooks/stripe", { method: "POST", headers: { "Stripe-Signature": signature ?? (await signed(body)) }, body }, env);

    expect((await hook(event(sentInv.totalMinor), "t=1,v1=00")).status).toBe(400);
    expect((await hook(event(sentInv.totalMinor + 1))).status).toBe(200);
    expect((await json<{ invoice: Full }>(env, cookie, "GET", `/api/invoices/${inv.id}`)).body.invoice.status).toBe("sent");
    expect((await hook(event(sentInv.totalMinor))).status).toBe(200);
    expect((await hook(event(sentInv.totalMinor))).status).toBe(200);
    expect((await json<{ invoice: Full }>(env, cookie, "GET", `/api/invoices/${inv.id}`)).body.invoice.status).toBe("paid");
    const audits = await env.DB.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'invoice.paid' AND object_id = ?").bind(inv.id).first<{ n: number }>();
    expect(audits?.n).toBe(1);
  });

  it("is off without the secrets", async () => {
    const { env } = await sessionAs("admin");
    expect((await app.request("/hooks/stripe", { method: "POST", body: "{}" }, env)).status).toBe(404);
  });
});

describe("Stripe amounts", () => {
  it("sends ISK and UGX as two-decimal amounts and every other currency as stored", () => {
    expect(stripeAmount(5, "ISK")).toBe(500);
    expect(stripeAmount(5, "UGX")).toBe(500);
    expect(stripeAmount(5, "JPY")).toBe(5);
    expect(stripeAmount(1000, "USD")).toBe(1000);
    expect(stripeAmount(1000, "KWD")).toBe(1000);
  });
});
