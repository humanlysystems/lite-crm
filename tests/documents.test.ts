import { describe, expect, it } from "vitest";
import { remindAndExpireDocuments, remindDocument } from "../src/documents/flow";
import { loadDocument } from "../src/documents/repo";
import { handleSchedule } from "../src/jobs/queue";
import { sha256Hex } from "../src/lib/crypto";
import { ORIGIN, type SentEmail, json, seedUser, sessionAs, signIn } from "./helpers";
import { type Err, now, runJobs, wonDeal } from "./invoice-fixtures";
import { app } from "../src/app";

// Plan 10: templates, documents, the route, the signer's pages, completion, /verify, reminders and expiry.

interface Template {
  id: string;
  version: number;
  body: string;
}
interface Doc {
  id: string;
  status: string;
  version: number;
  body: string;
  missing: string[];
  originalSha256: string | null;
  finalSha256: string | null;
  route: unknown[];
}
interface DocResponse {
  document: Doc;
  tracker: { id: string; role: string; status: string; email: string; notifiedAt: string | null; viewedAt: string | null }[];
  canApprove: boolean;
}

type Session = Awaited<ReturnType<typeof sessionAs>>;

/** Browser Run stand-in whose bytes depend on the HTML, so the original and final PDFs hash differently. */
function htmlDependentBrowser(s: Session) {
  s.env.BROWSER = {
    quickAction: async (_: string, options: { html?: string }) => {
      s.pdfs.push({ html: options.html ?? "" });
      return new Response(`%PDF-1.7\n${await sha256Hex(options.html ?? "")}\n%%EOF\n`, { headers: { "Content-Type": "application/pdf" } });
    },
  } as unknown as BrowserRun;
}

/** An open deal (documents usually go out before a deal is won). */
async function openDeal(env: Env, ownerId: string) {
  const deal = await wonDeal(env, ownerId);
  await env.DB.prepare("UPDATE deals SET outcome = 'open', closed_at = NULL, stage_id = 'stage-proposal' WHERE id = ?").bind(deal.dealId).run();
  return deal;
}

async function person(s: Session, role: "admin" | "sales" | "accounts" | "viewer" | "manager", grants: { approve?: boolean; seal?: boolean } = {}, name = "") {
  const user = await seedUser(s.env, { role, name: name || `${role} person` });
  await s.env.DB.prepare("UPDATE users SET can_approve_documents = ?, can_apply_seal = ? WHERE id = ?").bind(grants.approve ? 1 : 0, grants.seal ? 1 : 0, user.id).run();
  return { ...user, cookie: await signIn(s.env, s.sent, user.email) };
}

/** Made by a Manager: Sales, who make most documents, don't edit templates (they carry the approval route). */
async function template(s: Session, body: string, extra: Record<string, unknown> = {}) {
  const manager = await person(s, "manager");
  const res = await json<{ template: Template }>(s.env, manager.cookie, "POST", "/api/doc-templates", { name: `NDA ${crypto.randomUUID().slice(0, 6)}`, typeLabel: "NDA", body, ...extra });
  expect(res.status).toBe(201);
  return res.body.template;
}

async function newDoc(s: Session, cookie: string, templateId: string, dealId: string) {
  const res = await json<DocResponse>(s.env, cookie, "POST", "/api/documents", { templateId, subjectType: "deal", subjectId: dealId });
  expect(res.status).toBe(201);
  return res.body.document;
}

async function saveDraft(s: Session, cookie: string, doc: Doc, patch: Partial<{ title: string; body: string; route: unknown[] }>) {
  const res = await json<DocResponse>(s.env, cookie, "PUT", `/api/documents/${doc.id}`, { version: doc.version, title: "Mutual NDA", body: doc.body, route: doc.route, ...patch });
  expect(res.status).toBe(200);
  return res.body.document;
}

const linkIn = (mail: SentEmail | undefined) => {
  const match = (mail?.text ?? "").match(/\/s\/([a-f0-9]{64})/);
  if (!match) throw new Error("no signer link in email");
  return match[1]!;
};
const codeIn = (mail: SentEmail | undefined) => (mail?.text ?? "").match(/Your code is (\d{6})/)?.[1] ?? "";
const mailTo = (s: Session, to: string) => s.sent.filter((m) => m.to === to);

/** A signer's form post, as their browser makes it: form-encoded, same origin, their cookie if any. */
async function form(env: Env, path: string, fields: Record<string, string>, cookie = "") {
  const res = await app.request(
    path,
    { method: "POST", headers: { Origin: ORIGIN, "Content-Type": "application/x-www-form-urlencoded", ...(cookie ? { Cookie: cookie } : {}) }, body: new URLSearchParams(fields).toString() },
    env,
  );
  const setCookie = res.headers.get("Set-Cookie") ?? "";
  return { status: res.status, location: res.headers.get("Location") ?? "", cookie: setCookie.match(/sign_session=([^;]+)/)?.[0] ?? cookie };
}
const page = async (env: Env, path: string, cookie = "") => (await app.request(path, { headers: cookie ? { Cookie: cookie } : {} }, env)).text();

/** Code, session and signature for one signer. Returns the session cookie. */
async function signAs(s: Session, token: string, email: string, typedName: string) {
  expect((await form(s.env, `/s/${token}/code`, {})).location).toBe(`/s/${token}?m=sent`);
  const verified = await form(s.env, `/s/${token}/verify`, { code: codeIn(mailTo(s, email).at(-1)) });
  expect(verified.location).toBe(`/s/${token}`);
  const signed = await form(s.env, `/s/${token}/sign`, { typedName, consent: "1", signatureImage: "" }, verified.cookie);
  // Signing answers with the paper beside the Signed panel, not a redirect (the session ends with the act).
  expect(signed.status).toBe(200);
  return verified.cookie;
}

const NDA = "Between {{company.legal_name}} and {{client.company}} ({{client.address}}). Contact: {{client.contact_name}}. Dated {{today}}.";

describe("document templates", () => {
  it("versions the text: a document keeps the version it was made from", async () => {
    const s = await sessionAs("manager");
    const { dealId } = await openDeal(s.env, s.user.id);
    const t = await template(s, "Version one for {{client.company}}.");
    const first = await newDoc(s, s.cookie, t.id, dealId);
    const updated = await json<{ template: Template }>(s.env, s.cookie, "PUT", `/api/doc-templates/${t.id}`, { version: 1, name: "NDA", body: "Version two." });
    expect(updated.body.template.version).toBe(2);
    // Saving again without a text change keeps the version.
    expect((await json<{ template: Template }>(s.env, s.cookie, "PUT", `/api/doc-templates/${t.id}`, { version: 2, name: "NDA renamed", body: "Version two." })).body.template.version).toBe(2);
    // An editor working from version 1 is stopped.
    expect((await json<Err>(s.env, s.cookie, "PUT", `/api/doc-templates/${t.id}`, { version: 1, name: "NDA", body: "Stale." })).status).toBe(409);
    const second = await newDoc(s, s.cookie, t.id, dealId);
    // A draft keeps the template's fields as written; Send fills them.
    expect(first.body).toBe("Version one for {{client.company}}.");
    expect(second.body).toBe("Version two.");
    const rows = await s.env.DB.prepare("SELECT v.version FROM documents d JOIN doc_template_versions v ON v.id = d.template_version_id WHERE d.id IN (?, ?) ORDER BY d.created_at").bind(first.id, second.id).all<{ version: number }>();
    expect(rows.results.map((r) => r.version)).toEqual([1, 2]);
  });

  it("role matrix: Sales, Accounts and Viewer don't edit templates; Viewer can't make documents but reads them", async () => {
    const s = await sessionAs("sales");
    const { dealId } = await openDeal(s.env, s.user.id);
    const t = await template(s, "Hello.");
    expect((await json(s.env, s.cookie, "POST", "/api/doc-templates", { name: "X", body: "x" })).status).toBe(403);
    expect((await json(s.env, s.cookie, "PUT", `/api/doc-templates/${t.id}`, { version: 1, name: "X", body: "x" })).status).toBe(403);
    const accounts = await person(s, "accounts");
    const viewer = await person(s, "viewer");
    expect((await json(s.env, accounts.cookie, "POST", "/api/doc-templates", { name: "X", body: "x" })).status).toBe(403);
    expect((await json(s.env, viewer.cookie, "POST", "/api/doc-templates", { name: "X", body: "x" })).status).toBe(403);
    const doc = await newDoc(s, accounts.cookie, t.id, dealId);
    expect((await json(s.env, viewer.cookie, "POST", "/api/documents", { templateId: t.id, subjectType: "deal", subjectId: dealId })).status).toBe(403);
    expect((await json(s.env, viewer.cookie, "GET", `/api/documents/${doc.id}`)).status).toBe(200);
    expect((await json(s.env, viewer.cookie, "GET", "/api/doc-templates")).status).toBe(200);
  });

  it("offers blank skeletons marked as examples", async () => {
    const s = await sessionAs("sales");
    const res = await json<{ skeletons: { body: string }[] }>(s.env, s.cookie, "GET", "/api/doc-templates/skeletons");
    expect(res.body.skeletons.length).toBeGreaterThan(0);
    for (const k of res.body.skeletons) expect(k.body).toContain("not legal advice");
  });
});

describe("drafts and merge fields", () => {
  it("previews fields filled from the record, lists what's left, blocks Send until it's filled, and fills at Send", async () => {
    const s = await sessionAs("sales");
    const { dealId, tag } = await openDeal(s.env, s.user.id);
    const t = await template(s, `${NDA} Pilot {{poc.start}}.`);
    const created = await json<DocResponse & { bodyHtml: string }>(s.env, s.cookie, "POST", "/api/documents", { templateId: t.id, subjectType: "deal", subjectId: dealId });
    let doc = created.body.document;
    // The draft keeps the fields; the preview shows each value highlighted, and the unfillable ones in red.
    expect(doc.body).toContain("{{client.company}}");
    expect(created.body.bodyHtml).toContain(`<mark class="f">Globex ${tag}</mark>`);
    expect(created.body.bodyHtml).toContain('<mark class="f">Hank Scorpio</mark>');
    // The company address has a newline: merged values are flattened to one line.
    expect(created.body.bodyHtml).toContain('<mark class="f">1 Main St Springfield</mark>');
    expect(created.body.bodyHtml).toContain('<mark class="f missing">{{poc.start}}</mark>');
    expect(doc.missing).toEqual(["company.legal_name", "poc.start"]);
    const preview = await (await app.request(`/api/documents/${doc.id}/preview`, { headers: { Cookie: s.cookie } }, s.env)).text();
    expect(preview).toContain("<mark>{{poc.start}}</mark>");
    expect(preview).toContain(`Globex ${tag}`);

    doc = await saveDraft(s, s.cookie, doc, { route: [{ role: "sign", step: 1, userId: null, email: "hank@globex.example", name: "Hank" }] });
    const blocked = await json<Err>(s.env, s.cookie, "POST", `/api/documents/${doc.id}/send`, { version: doc.version });
    expect(blocked.status).toBe(400);
    expect(blocked.body.error.code).toBe("missing_fields");
    doc = await saveDraft(s, s.cookie, doc, { body: doc.body.replace("{{company.legal_name}}", "Acme Labs Ltd").replace("{{poc.start}}", "1 March") });
    expect(doc.missing).toEqual([]);
    const sent = await json<DocResponse>(s.env, s.cookie, "POST", `/api/documents/${doc.id}/send`, { version: doc.version });
    expect(sent.status).toBe(200);
    // Send froze the filled text: no fields left, the record's values in place.
    expect(sent.body.document.body).toContain(`Globex ${tag} (1 Main St Springfield). Contact: Hank Scorpio.`);
    expect(sent.body.document.body).not.toContain("{{");
  });

  it("a value can't inject markup into the preview", async () => {
    const s = await sessionAs("sales");
    const { dealId } = await openDeal(s.env, s.user.id);
    await s.env.DB.prepare("UPDATE deals SET name = ? WHERE id = ?").bind("<img src=x onerror=alert(1)> **bold**", dealId).run();
    const t = await template(s, "## Deal\n\n{{deal.name}} 0");
    const created = await json<{ bodyHtml: string }>(s.env, s.cookie, "POST", "/api/documents", { templateId: t.id, subjectType: "deal", subjectId: dealId });
    expect(created.body.bodyHtml).toContain('<mark class="f">&lt;img src=x onerror=alert(1)&gt; **bold**</mark>');
    expect(created.body.bodyHtml).not.toContain("<img");
    // The body's own headings step down under the paper's title.
    expect(created.body.bodyHtml).toMatch(/^<h2>.+<\/h2><h3>Deal<\/h3>/);
  });

  it("a draft keeps its own seal, reminder and completion choices, and can start again from another template", async () => {
    const s = await sessionAs("sales");
    const { dealId } = await openDeal(s.env, s.user.id);
    const first = await template(s, "First.", { options: { remindEveryDays: 3, needsSeal: true, onComplete: {} } });
    const second = await template(s, "Second {{deal.name}}.", { defaultRoute: [{ role: "sign", step: 1, who: "primary_contact" }] });
    let doc = await newDoc(s, s.cookie, first.id, dealId);
    const options = { remindEveryDays: 0, needsSeal: false, onComplete: { stageId: "stage-negotiation", createTask: true, offerInvoice: true } };
    const saved = await json<DocResponse & { document: { options: unknown } }>(s.env, s.cookie, "PUT", `/api/documents/${doc.id}`, { version: doc.version, title: "SOW", body: doc.body, route: doc.route, options });
    expect(saved.status).toBe(200);
    // Sales sets reminders and completion, but the seal is the template's rule: only Admins and Managers change it.
    expect(saved.body.document.options).toEqual({ ...options, needsSeal: true });
    doc = saved.body.document;
    const manager = await person(s, "manager");
    const byManager = await json<DocResponse & { document: { options: unknown } }>(s.env, manager.cookie, "PUT", `/api/documents/${doc.id}`, { version: doc.version, title: "SOW", body: doc.body, route: doc.route, options });
    expect(byManager.body.document.options).toEqual(options);
    doc = byManager.body.document;
    // ...and Sales saving again keeps the Manager's choice rather than putting it back.
    const again = await json<DocResponse & { document: { options: unknown } }>(s.env, s.cookie, "PUT", `/api/documents/${doc.id}`, { version: doc.version, title: "SOW", body: doc.body, route: doc.route, options: { ...options, needsSeal: true } });
    expect(again.body.document.options).toEqual(options);
    doc = again.body.document;
    // A stage that doesn't exist is refused.
    const badStage = await json<Err>(s.env, s.cookie, "PUT", `/api/documents/${doc.id}`, { version: doc.version, title: "SOW", body: doc.body, route: doc.route, options: { ...options, onComplete: { stageId: "nope" } } });
    expect(badStage.body.error.code).toBe("bad_stage");

    // Switching template replaces the text, route and options, keeps the id, and is guarded by version.
    expect((await json<Err>(s.env, s.cookie, "POST", `/api/documents/${doc.id}/template`, { version: doc.version - 1, templateId: second.id })).status).toBe(409);
    const switched = await json<DocResponse & { templateId: string; document: { options: { needsSeal: boolean } } }>(s.env, s.cookie, "POST", `/api/documents/${doc.id}/template`, {
      version: doc.version,
      templateId: second.id,
    });
    expect(switched.status).toBe(200);
    expect(switched.body.document.id).toBe(doc.id);
    expect(switched.body.templateId).toBe(second.id);
    expect(switched.body.document.body).toBe("Second {{deal.name}}.");
    expect(switched.body.document.route).toMatchObject([{ role: "sign", step: 1, userId: null, name: "Hank Scorpio" }]);
    const audit = await s.env.DB.prepare("SELECT 1 FROM audit_log WHERE action = 'document.template_changed' AND object_id = ?").bind(doc.id).first();
    expect(audit).not.toBeNull();
    // Sales switching template keeps the seal choice the Manager made on this copy, not the template's...
    expect(switched.body.document.options.needsSeal).toBe(false);
    const back = await json<DocResponse & { document: { options: { needsSeal: boolean; remindEveryDays: number } } }>(s.env, s.cookie, "POST", `/api/documents/${doc.id}/template`, {
      version: switched.body.document.version,
      templateId: first.id,
    });
    expect(back.body.document.options).toMatchObject({ needsSeal: false, remindEveryDays: 3 });
    // ...while a Manager switching takes the template's seal rule.
    const byManagerSwitch = await json<DocResponse & { document: { options: { needsSeal: boolean } } }>(s.env, manager.cookie, "POST", `/api/documents/${doc.id}/template`, {
      version: back.body.document.version,
      templateId: first.id,
    });
    expect(byManagerSwitch.body.document.options.needsSeal).toBe(true);
  });

  it("needs a signer with an email, and named approvers must be able to approve", async () => {
    const s = await sessionAs("sales");
    const { dealId } = await openDeal(s.env, s.user.id);
    const t = await template(s, "Plain text.");
    const notApprover = await person(s, "sales");
    let doc = await newDoc(s, s.cookie, t.id, dealId);
    doc = await saveDraft(s, s.cookie, doc, { route: [{ role: "copy", step: 1, userId: null, email: "a@b.example", name: "A" }] });
    expect((await json<Err>(s.env, s.cookie, "POST", `/api/documents/${doc.id}/send`, { version: doc.version })).body.error.code).toBe("no_signer");
    doc = await saveDraft(s, s.cookie, doc, {
      route: [
        { role: "approve", step: 1, userId: notApprover.id, email: "", name: "" },
        { role: "sign", step: 2, userId: null, email: "x@y.example", name: "X" },
      ],
    });
    expect((await json<Err>(s.env, s.cookie, "POST", `/api/documents/${doc.id}/send`, { version: doc.version })).body.error.code).toBe("not_an_approver");
    doc = await saveDraft(s, s.cookie, doc, { route: [{ role: "sign", step: 1, userId: null, email: "not an email", name: "X" }] });
    expect((await json<Err>(s.env, s.cookie, "POST", `/api/documents/${doc.id}/send`, { version: doc.version })).body.error.code).toBe("bad_email");
  });
});

/** A sent NDA: our approver (step 1), the client signs (step 2), our director countersigns (step 3), a Copy. */
async function sentNda(s: Session, options: Record<string, unknown> = {}) {
  htmlDependentBrowser(s);
  const { dealId } = await openDeal(s.env, s.user.id);
  const approver = await person(s, "accounts", { approve: true }, "Lee Legal");
  const director = await person(s, "admin", { seal: true }, "Dana Director");
  const t = await template(s, "Mutual NDA for {{client.company}}.", { options: { remindEveryDays: 3, needsSeal: true, onComplete: {}, ...options } });
  let doc = await newDoc(s, s.cookie, t.id, dealId);
  doc = await saveDraft(s, s.cookie, doc, {
    route: [
      { role: "approve", step: 1, userId: approver.id, email: "", name: "" },
      { role: "sign", step: 2, userId: null, email: "hank@globex.example", name: "Hank Scorpio" },
      { role: "sign", step: 3, userId: director.id, email: "", name: "" },
      { role: "copy", step: 3, userId: null, email: "files@acme.example", name: "Files" },
    ],
  });
  const sent = await json<DocResponse>(s.env, s.cookie, "POST", `/api/documents/${doc.id}/send`, { version: doc.version });
  expect(sent.status).toBe(200);
  expect(sent.body.document.status).toBe("sent");
  await runJobs(s.env, s.jobs);
  return { dealId, approver, director, docId: doc.id };
}

describe("the route and the signer", () => {
  it("opens a waiting approval step to any approver when the person it names loses the right to approve", async () => {
    const s = await sessionAs("sales");
    const { approver, docId } = await sentNda(s);
    const other = await person(s, "manager", { approve: true }, "Ola Other");
    const admin = await person(s, "admin");
    expect((await json(s.env, other.cookie, "POST", `/api/documents/${docId}/approve`, {})).status).toBe(403);
    expect((await json(s.env, admin.cookie, "PATCH", `/api/users/${approver.id}`, { canApproveDocuments: false })).status).toBe(200);
    expect((await json(s.env, other.cookie, "POST", `/api/documents/${docId}/approve`, {})).status).toBe(200);
  });

  it("runs in order: approve, client signs with a code, we countersign with the seal, then the final PDF goes to everyone", async () => {
    const s = await sessionAs("sales");
    // A seal image in R2, so the countersigner's signature carries it.
    await s.env.FILES.put("business/seal-test.png", new Uint8Array([0x89, 0x50, 0x4e, 0x47]));
    await s.env.DB.prepare("UPDATE business_profiles SET legal_name = 'Acme Labs Ltd', seal_key = 'business/seal-test.png' WHERE is_default = 1").run();
    const { approver, director, docId, dealId } = await sentNda(s);
    // The deal page's one-line summary: who it waits for, and which step of how many.
    const progressOnDeal = async () =>
      (await json<{ documents: { id: string; progress: unknown }[] }>(s.env, s.cookie, "GET", `/api/documents?subjectType=deal&subjectId=${dealId}`)).body.documents.find(
        (d) => d.id === docId,
      )?.progress;
    expect(await progressOnDeal()).toEqual({ waitingFor: ["Lee Legal"], step: 1, steps: 3 });

    let doc = (await json<DocResponse>(s.env, s.cookie, "GET", `/api/documents/${docId}`)).body;
    expect(doc.document.originalSha256).toMatch(/^[a-f0-9]{64}$/);
    // An approve step is open: "Waiting for approval", here and in the record's list.
    expect((doc.document as Doc & { phase: string }).phase).toBe("approval");
    const list = await json<{ documents: { id: string; phase: string | null }[] }>(s.env, s.cookie, "GET", `/api/documents?subjectType=deal&subjectId=${(await loadDocument(s.env.DB, docId)).subject_id}`);
    expect(list.body.documents.find((d) => d.id === docId)?.phase).toBe("approval");
    // Step 1 only: the approver is told; the client isn't yet.
    expect(mailTo(s, approver.email).some((m) => m.subject?.startsWith("Approve:"))).toBe(true);
    expect(mailTo(s, "hank@globex.example")).toHaveLength(0);
    // The sender can't approve their own document.
    expect((await json(s.env, s.cookie, "POST", `/api/documents/${docId}/approve`, {})).status).toBe(403);
    expect((await json<DocResponse>(s.env, approver.cookie, "GET", `/api/documents/${docId}`)).body.canApprove).toBe(true);
    expect((await json(s.env, approver.cookie, "POST", `/api/documents/${docId}/approve`, { note: "Fine" })).status).toBe(200);

    // Step 2: the client gets their link. Opening it shows no document until the code is entered.
    const token = linkIn(mailTo(s, "hank@globex.example")[0]);
    const before = await page(s.env, `/s/${token}`);
    // The code gate, with the address masked, and a form that asks for the first code on its own.
    expect(before).toContain("asked you to review and sign this. We sent a 6-digit code to");
    expect(before).toContain("h***@globex.example");
    expect(before).toContain('id="auto-code"');
    expect(before).toContain("Step 2 of 3");
    expect(before).not.toContain("Mutual NDA for");
    // A forwarded link with no code can't sign.
    const forwarded = await form(s.env, `/s/${token}/sign`, { typedName: "Mallory", consent: "1" });
    expect(forwarded.location).toBe(`/s/${token}?m=code_needed`);
    // The countersigner's link exists but it isn't their turn.
    await signAs(s, token, "hank@globex.example", "Hank Scorpio");
    doc = (await json<DocResponse>(s.env, s.cookie, "GET", `/api/documents/${docId}`)).body;
    expect(doc.document.status).toBe("partially_signed");
    expect(await progressOnDeal()).toEqual({ waitingFor: ["Dana Director"], step: 3, steps: 3 });
    expect((doc.document as Doc & { phase: string }).phase).toBe("signing");
    const afterSigning = await page(s.env, `/s/${token}`);
    expect(afterSigning).toContain("<h1>Signed</h1>");
    expect(afterSigning).toMatch(/Thank you, Hank Scorpio\. Next, Dana Director at .+ countersigns\./);

    // Step 3: our director signs through the same kind of link; the Copy recipient never acts.
    const directorToken = linkIn(mailTo(s, director.email).find((m) => m.subject?.startsWith("Please sign")));
    await signAs(s, directorToken, director.email, "Dana Director");
    doc = (await json<DocResponse>(s.env, s.cookie, "GET", `/api/documents/${docId}`)).body;
    expect(doc.document.status).toBe("completed");
    expect(await progressOnDeal()).toBeNull();
    expect(s.jobs.map((j) => j.type)).toContain("document.complete");

    await runJobs(s.env, s.jobs);
    doc = (await json<DocResponse>(s.env, s.cookie, "GET", `/api/documents/${docId}`)).body;
    expect(doc.document.finalSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(doc.document.finalSha256).not.toBe(doc.document.originalSha256);
    const finalHtml = s.pdfs.at(-1)!.html;
    expect(finalHtml).toContain("Certificate of completion");
    expect(finalHtml).toContain("Hank Scorpio");
    expect(finalHtml).toContain('alt="Company seal"');
    expect(finalHtml).toContain(doc.document.originalSha256!);
    for (const to of ["hank@globex.example", director.email, "files@acme.example"]) {
      const finalMail = mailTo(s, to).find((m) => m.subject?.startsWith("Signed:"));
      expect(finalMail?.attachments?.[0]).toMatchObject({ type: "application/pdf" });
    }
    const audit = await s.env.DB.prepare("SELECT detail FROM audit_log WHERE object_type = 'document' AND action = 'document.seal_applied' AND object_id = ?").bind(docId).first<{ detail: string }>();
    expect(JSON.parse(audit!.detail)).toEqual({ sealKey: "business/seal-test.png" });
    // The paper in the app shows the applied seal, and the signers' typed names for the signature block.
    const completed = await json<{ sealImage: string | null; tracker: { typedName: string; role: string }[] }>(s.env, s.cookie, "GET", `/api/documents/${docId}`);
    expect(completed.body.sealImage).toMatch(/^data:image\/png;base64,/);
    expect(completed.body.tracker.filter((r) => r.role === "sign").map((r) => r.typedName)).toEqual(["Hank Scorpio", "Dana Director"]);
    // A new seal uploaded later doesn't change the paper of a copy already sealed.
    await s.env.FILES.put("business/seal-new.png", new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    await s.env.DB.prepare("UPDATE business_profiles SET seal_key = 'business/seal-new.png' WHERE is_default = 1").run();
    const sealNow = async () => (await json<{ sealImage: string | null }>(s.env, s.cookie, "GET", `/api/documents/${docId}`)).body.sealImage;
    expect(await sealNow()).toBe(completed.body.sealImage);
    // A copy sealed before the key was recorded: the seal uploaded last before it was applied, from the audit
    // trail, never today's.
    await s.env.DB.prepare("UPDATE audit_log SET detail = '{}' WHERE object_type = 'document' AND action = 'document.seal_applied' AND object_id = ?").bind(docId).run();
    // No upload on record by then (the test put the seal in settings directly): no seal on the paper.
    expect(await sealNow()).toBeNull();
    const appliedAt = (await s.env.DB.prepare("SELECT at FROM audit_log WHERE object_type = 'document' AND action = 'document.seal_applied' AND object_id = ?").bind(docId).first<{ at: string }>())!.at;
    const sealAudit = (action: string, at: string, detail: object) =>
      s.env.DB.prepare("INSERT INTO audit_log (id, at, actor_id, action, object_type, object_id, detail) VALUES (?, ?, NULL, ?, 'settings', NULL, ?)")
        .bind(crypto.randomUUID(), at, action, JSON.stringify(detail))
        .run();
    await sealAudit("billing.seal_uploaded", "2000-01-01T00:00:00.000Z", { key: "business/seal-test.png", type: "image/png" });
    await sealAudit("billing.seal_uploaded", "9999-01-01T00:00:00.000Z", { key: "business/seal-new.png", type: "image/png" });
    expect(await sealNow()).toBe(completed.body.sealImage);
    // Removed before it was applied: no seal on the paper.
    await sealAudit("billing.seal_removed", appliedAt, {});
    expect(await sealNow()).toBeNull();

    // Both hashes verify; anything else doesn't.
    const verify = async (hash: string) => (await app.request("/verify", { method: "POST", headers: { Origin: ORIGIN, "Content-Type": "application/x-www-form-urlencoded" }, body: `hash=${hash}` }, s.env)).text();
    expect(await verify(doc.document.finalSha256!)).toContain("signed final PDF");
    expect(await verify(doc.document.originalSha256!)).toContain("Matched");
    expect(await verify("0".repeat(64))).toContain("Not matched");
  });

  it("keeps a complete trail: every event with email, IP, browser and the document hash", async () => {
    const s = await sessionAs("sales");
    const { approver, director, docId } = await sentNda(s);
    await json(s.env, approver.cookie, "POST", `/api/documents/${docId}/approve`, {});
    await signAs(s, linkIn(mailTo(s, "hank@globex.example")[0]), "hank@globex.example", "Hank Scorpio");
    await signAs(s, linkIn(mailTo(s, director.email).find((m) => m.subject?.startsWith("Please sign"))), director.email, "Dana Director");
    const { results } = await s.env.DB.prepare("SELECT kind, email, ip, typed_name, document_sha256 FROM doc_events WHERE document_id = ? ORDER BY at, id").bind(docId).all<{
      kind: string;
      email: string;
      ip: string;
      typed_name: string;
      document_sha256: string;
    }>();
    const kinds = results.map((r) => r.kind);
    for (const k of ["sent", "approved", "viewed", "code_sent", "code_verified", "signed", "completed"]) expect(kinds).toContain(k);
    const hank = results.filter((r) => r.email === "hank@globex.example" && r.kind !== "sent");
    // "viewed" comes with the first right code, not the code request a script-running scanner could make.
    expect(hank.map((r) => r.kind)).toEqual(["code_sent", "viewed", "code_verified", "signed"]);
    expect(hank.every((r) => r.ip === "local" && r.document_sha256.length === 64)).toBe(true);
    expect(hank.at(-1)!.typed_name).toBe("Hank Scorpio");
  });

  it("opening the link asks for a code once: not again while it's live, after a redirect, or once locked out", async () => {
    const s = await sessionAs("sales");
    htmlDependentBrowser(s);
    const { dealId } = await openDeal(s.env, s.user.id);
    const t = await template(s, "## Terms\n\nOne signer.");
    let doc = await newDoc(s, s.cookie, t.id, dealId);
    doc = await saveDraft(s, s.cookie, doc, { route: [{ role: "sign", step: 1, userId: null, email: "e@globex.example", name: "Eve Example" }] });
    await json(s.env, s.cookie, "POST", `/api/documents/${doc.id}/send`, { version: doc.version });
    await runJobs(s.env, s.jobs);
    const link = linkIn(mailTo(s, "e@globex.example")[0]);
    const recipient = (await s.env.DB.prepare("SELECT id FROM route_recipients WHERE email = 'e@globex.example' AND subject_id = ?").bind(doc.id).first<{ id: string }>())!;

    // Opening the page only renders; no code is mailed until the page's form posts (scanners send nothing).
    expect(await page(s.env, `/s/${link}`)).toContain('id="auto-code"');
    expect(mailTo(s, "e@globex.example").filter((m) => m.subject?.startsWith("Your code"))).toHaveLength(0);
    expect((await form(s.env, `/s/${link}/code`, {})).location).toBe(`/s/${link}?m=sent`);
    // A scanner that runs the page's script gets this far too, so nothing counts as opened yet.
    const kinds = async () =>
      (await s.env.DB.prepare("SELECT kind FROM doc_events WHERE recipient_id = ? ORDER BY at, id").bind(recipient.id).all<{ kind: string }>()).results.map((r) => r.kind);
    expect(await kinds()).toEqual(["sent", "code_sent"]);
    expect((await json<DocResponse>(s.env, s.cookie, "GET", `/api/documents/${doc.id}`)).body.tracker[0]!.viewedAt).toBeNull();
    // Live code: a reload doesn't send another, and neither does any page reached by a redirect.
    expect(await page(s.env, `/s/${link}`)).not.toContain('id="auto-code"');
    expect(await page(s.env, `/s/${link}?m=sent`)).not.toContain('id="auto-code"');
    await s.env.DB.prepare("UPDATE signer_codes SET expires_at = '2000-01-01T00:00:00.000Z', created_at = '2000-01-01T00:00:00.000Z' WHERE recipient_id = ?").bind(recipient.id).run();
    expect(await page(s.env, `/s/${link}`)).toContain('id="auto-code"');
    expect(await page(s.env, `/s/${link}?m=code_expired`)).not.toContain('id="auto-code"');
    // "Send a new code" says so; the resend gap still applies to it.
    expect((await form(s.env, `/s/${link}/code`, { resend: "1" })).location).toBe(`/s/${link}?m=resent`);
    expect((await form(s.env, `/s/${link}/code`, { resend: "1" })).location).toBe(`/s/${link}?m=code_recently_sent`);
    // The first right code is what counts as opened, and only once.
    const verifyLatest = async () => (await form(s.env, `/s/${link}/verify`, { code: codeIn(mailTo(s, "e@globex.example").at(-1)) })).location;
    expect(await verifyLatest()).toBe(`/s/${link}`);
    expect(await kinds()).toEqual(["sent", "code_sent", "code_sent", "viewed", "code_verified"]);
    await s.env.DB.prepare("UPDATE signer_codes SET created_at = '2000-01-01T00:00:00.000Z' WHERE recipient_id = ?").bind(recipient.id).run();
    expect((await form(s.env, `/s/${link}/code`, { resend: "1" })).location).toBe(`/s/${link}?m=resent`);
    expect(await verifyLatest()).toBe(`/s/${link}`);
    expect((await kinds()).filter((k) => k === "viewed")).toHaveLength(1);
    await s.env.DB.prepare("UPDATE signer_codes SET failed_total = 15, expires_at = '2000-01-01T00:00:00.000Z' WHERE recipient_id = ?").bind(recipient.id).run();
    expect(await page(s.env, `/s/${link}`)).not.toContain('id="auto-code"');
  });

  it("the six digit boxes open the document beside the signing panel", async () => {
    const s = await sessionAs("sales");
    htmlDependentBrowser(s);
    const { dealId } = await openDeal(s.env, s.user.id);
    const t = await template(s, "## Terms\n\nOne signer.");
    let doc = await newDoc(s, s.cookie, t.id, dealId);
    doc = await saveDraft(s, s.cookie, doc, { route: [{ role: "sign", step: 1, userId: null, email: "f@globex.example", name: "Fay Example" }] });
    await json(s.env, s.cookie, "POST", `/api/documents/${doc.id}/send`, { version: doc.version });
    await runJobs(s.env, s.jobs);
    const link = linkIn(mailTo(s, "f@globex.example")[0]);
    await form(s.env, `/s/${link}/code`, {});
    const digits = Object.fromEntries([...codeIn(mailTo(s, "f@globex.example").at(-1))].map((d, i) => [`d${i}`, d]));
    const verified = await form(s.env, `/s/${link}/verify`, digits);
    expect(verified.location).toBe(`/s/${link}`);
    const html = await page(s.env, `/s/${link}`, verified.cookie);
    expect(html).toContain("<h3>Sign as Fay Example</h3>");
    expect(html).toContain("Read the whole document before you sign.");
    expect(html).toContain("<h2>Mutual NDA</h2><h3>Terms</h3>");
    expect(html).toContain('<div class="lbl">For the Customer</div>');
    expect(html).toContain("Not signed yet");
    expect(html).toContain("I agree to sign electronically and that my typed name is my signature.");
    expect(html).toMatch(/this document's fingerprint: [a-f0-9]{8}…[a-f0-9]{4}/);
    expect(html).toContain("ibm-plex-sans-latin-400-normal.woff2");
  });

  it("a signer's link from an earlier round shows only that they signed, nothing of the new round", async () => {
    const s = await sessionAs("sales");
    const { dealId } = await openDeal(s.env, s.user.id);
    const t = await template(s, "## Terms\n\nOne signer.");
    let doc = await newDoc(s, s.cookie, t.id, dealId);
    doc = await saveDraft(s, s.cookie, doc, { route: [{ role: "sign", step: 1, userId: null, email: "g@globex.example", name: "Gil Example" }] });
    await json(s.env, s.cookie, "POST", `/api/documents/${doc.id}/send`, { version: doc.version });
    await runJobs(s.env, s.jobs);
    const link = linkIn(mailTo(s, "g@globex.example")[0]);
    // Gil signed; then the document went out again in a new round, with a new signer and a new fingerprint.
    const later = new Date(Date.now() + 1000).toISOString();
    await s.env.DB.batch([
      s.env.DB.prepare("UPDATE route_recipients SET status = 'signed' WHERE subject_id = ?").bind(doc.id),
      s.env.DB.prepare("UPDATE documents SET sent_at = ?, original_sha256 = 'abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789' WHERE id = ?").bind(later, doc.id),
      s.env.DB.prepare("INSERT INTO route_recipients (id, subject_type, subject_id, step, role, email, name, created_at) VALUES (?, 'document', ?, 1, 'sign', 'new.signer@globex.example', 'Nia New', ?)").bind(`rr-${crypto.randomUUID().slice(0, 8)}`, doc.id, later),
    ]);
    const html = await page(s.env, `/s/${link}`);
    expect(html).toContain("You signed an earlier version of this document.");
    expect(html).not.toContain("Nia New");
    expect(html).not.toContain("abcdef01");
    // Nothing on the old link acts: no code goes out, and nothing is signed or declined.
    const mails = mailTo(s, "g@globex.example").length;
    await form(s.env, `/s/${link}/code`, {});
    await form(s.env, `/s/${link}/decline`, { reason: "No" });
    expect(mailTo(s, "g@globex.example").length).toBe(mails);
    const events = await s.env.DB.prepare("SELECT kind FROM doc_events WHERE document_id = ? AND kind IN ('code_sent', 'declined')").bind(doc.id).all();
    expect(events.results).toEqual([]);
  });

  it("asking for a code twice at once mails one code", async () => {
    const s = await sessionAs("sales");
    const { dealId } = await openDeal(s.env, s.user.id);
    const t = await template(s, "One signer.");
    let doc = await newDoc(s, s.cookie, t.id, dealId);
    doc = await saveDraft(s, s.cookie, doc, { route: [{ role: "sign", step: 1, userId: null, email: "h@globex.example", name: "Hal Example" }] });
    await json(s.env, s.cookie, "POST", `/api/documents/${doc.id}/send`, { version: doc.version });
    await runJobs(s.env, s.jobs);
    const link = linkIn(mailTo(s, "h@globex.example")[0]);
    const before = mailTo(s, "h@globex.example").length;
    await Promise.all([form(s.env, `/s/${link}/code`, {}), form(s.env, `/s/${link}/code`, {})]);
    expect(mailTo(s, "h@globex.example").length - before).toBe(1);
  });

  it("only someone who works deals changes the stage a document moves its deal to", async () => {
    const s = await sessionAs("sales");
    const { dealId } = await openDeal(s.env, s.user.id);
    const accounts = await person(s, "accounts");
    const t = await template(s, "One signer.");
    const doc = await newDoc(s, accounts.cookie, t.id, dealId);
    const options = { remindEveryDays: 0, needsSeal: false, onComplete: { stageId: "stage-negotiation", createTask: false, offerInvoice: false } };
    const save = (cookie: string) => json<Err>(s.env, cookie, "PUT", `/api/documents/${doc.id}`, { version: doc.version, title: "SOW", body: doc.body, route: doc.route, options });
    expect((await save(accounts.cookie)).body.error.code).toBe("forbidden");
    expect((await save(s.cookie)).status).toBe(200);
  });

  it("codes expire, allow five tries, and only work on their own link", async () => {
    const s = await sessionAs("sales");
    htmlDependentBrowser(s);
    const { dealId } = await openDeal(s.env, s.user.id);
    const t = await template(s, "Two signers at once.");
    let doc = await newDoc(s, s.cookie, t.id, dealId);
    doc = await saveDraft(s, s.cookie, doc, {
      route: [
        { role: "sign", step: 1, userId: null, email: "a@globex.example", name: "A" },
        { role: "sign", step: 1, userId: null, email: "b@globex.example", name: "B" },
      ],
    });
    await json(s.env, s.cookie, "POST", `/api/documents/${doc.id}/send`, { version: doc.version });
    await runJobs(s.env, s.jobs);
    const a = linkIn(mailTo(s, "a@globex.example")[0]);
    const b = linkIn(mailTo(s, "b@globex.example")[0]);

    // A's code on B's link is just a wrong code.
    await form(s.env, `/s/${a}/code`, {});
    await form(s.env, `/s/${b}/code`, {});
    const codeA = codeIn(mailTo(s, "a@globex.example").at(-1));
    expect((await form(s.env, `/s/${b}/verify`, { code: codeA })).location).toBe(`/s/${b}?m=wrong_code`);
    // Asking again within a minute is refused.
    expect((await form(s.env, `/s/${a}/code`, {})).location).toBe(`/s/${a}?m=code_recently_sent`);

    // Five wrong tries use the code up: the right one no longer works.
    for (let i = 0; i < 5; i++) await form(s.env, `/s/${a}/verify`, { code: codeA === "000000" ? "111111" : "000000" });
    expect((await form(s.env, `/s/${a}/verify`, { code: codeA })).location).toBe(`/s/${a}?m=code_expired`);

    // An expired code doesn't work either.
    const codeB = codeIn(mailTo(s, "b@globex.example").at(-1));
    const recipientB = (await s.env.DB.prepare("SELECT id FROM route_recipients WHERE email = 'b@globex.example' AND subject_id = ?").bind(doc.id).first<{ id: string }>())!;
    await s.env.DB.prepare("UPDATE signer_codes SET expires_at = '2000-01-01T00:00:00.000Z' WHERE recipient_id = ?").bind(recipientB.id).run();
    expect((await form(s.env, `/s/${b}/verify`, { code: codeB })).location).toBe(`/s/${b}?m=code_expired`);
    // Unknown links are a plain 404.
    expect((await app.request(`/s/${"f".repeat(64)}`, {}, s.env)).status).toBe(404);
  });

  it("15 wrong codes across resends lock the link until the sender sends it again", async () => {
    const s = await sessionAs("sales");
    htmlDependentBrowser(s);
    const { dealId } = await openDeal(s.env, s.user.id);
    const t = await template(s, "One signer.");
    let doc = await newDoc(s, s.cookie, t.id, dealId);
    doc = await saveDraft(s, s.cookie, doc, { route: [{ role: "sign", step: 1, userId: null, email: "c@globex.example", name: "C" }] });
    await json(s.env, s.cookie, "POST", `/api/documents/${doc.id}/send`, { version: doc.version });
    await runJobs(s.env, s.jobs);
    const link = linkIn(mailTo(s, "c@globex.example")[0]);
    const recipient = (await s.env.DB.prepare("SELECT id FROM route_recipients WHERE email = 'c@globex.example' AND subject_id = ?").bind(doc.id).first<{ id: string }>())!;
    // Each new code needs the one-minute resend gap to have passed; move the last code back instead of waiting.
    const allowResend = () => s.env.DB.prepare("UPDATE signer_codes SET created_at = '2000-01-01T00:00:00.000Z' WHERE recipient_id = ?").bind(recipient.id).run();
    const wrongFor = (code: string) => (code === "000000" ? "111111" : "000000");

    // Three codes, five wrong tries each: the per-code cap never trips the lock alone, the running total does.
    for (let round = 0; round < 3; round++) {
      if (round > 0) await allowResend();
      expect((await form(s.env, `/s/${link}/code`, {})).location).toBe(`/s/${link}?m=sent`);
      const code = codeIn(mailTo(s, "c@globex.example").at(-1));
      for (let i = 0; i < 5; i++) expect((await form(s.env, `/s/${link}/verify`, { code: wrongFor(code) })).location).toBe(`/s/${link}?m=wrong_code`);
    }

    // Locked: no new code, and the code endpoint refuses even a fresh one.
    await allowResend();
    expect((await form(s.env, `/s/${link}/code`, {})).location).toBe(`/s/${link}?m=too_many_codes`);
    expect((await form(s.env, `/s/${link}/verify`, { code: "123456" })).location).toBe(`/s/${link}?m=too_many_codes`);
    expect(await page(s.env, `/s/${link}?m=too_many_codes`)).toContain("Too many wrong codes. Ask the sender to send the document again.");

    // The sender sends it again (Remind): the same link works once more.
    expect((await json(s.env, s.cookie, "POST", `/api/documents/${doc.id}/remind`)).status).toBe(200);
    // Another reminder within the hour would email every open signer again; it waits.
    expect((await json<Err>(s.env, s.cookie, "POST", `/api/documents/${doc.id}/remind`)).body.error.code).toBe("reminded_recently");
    expect((await form(s.env, `/s/${link}/code`, {})).location).toBe(`/s/${link}?m=sent`);
    const fresh = codeIn(mailTo(s, "c@globex.example").at(-1));
    expect((await form(s.env, `/s/${link}/verify`, { code: fresh })).location).toBe(`/s/${link}`);
  });

  it("counts two sends per signer and one per copy, and charges reminders, scheduled ones included, to the sender", async () => {
    const s = await sessionAs("sales");
    htmlDependentBrowser(s);
    const { dealId } = await openDeal(s.env, s.user.id);
    const t = await template(s, "Two signers and a copy.", { options: { remindEveryDays: 1, needsSeal: false, onComplete: {} } });
    let doc = await newDoc(s, s.cookie, t.id, dealId);
    doc = await saveDraft(s, s.cookie, doc, {
      route: [
        { role: "sign", step: 1, userId: null, email: "p@globex.example", name: "P" },
        { role: "sign", step: 1, userId: null, email: "q@globex.example", name: "Q" },
        { role: "copy", step: 1, userId: null, email: "r@globex.example", name: "R" },
      ],
    });
    const sends = async () => (await s.env.DB.prepare("SELECT COUNT(*) AS n FROM mail_sends WHERE user_id = ?").bind(s.user.id).first<{ n: number }>())!.n;
    await json(s.env, s.cookie, "POST", `/api/documents/${doc.id}/send`, { version: doc.version });
    await runJobs(s.env, s.jobs);
    // Two signers (the request and the signed PDF each) and one copy (the signed PDF).
    expect(await sends()).toBe(5);

    await remindAndExpireDocuments(s.env, new Date(Date.now() + 2 * 24 * 3600 * 1000));
    expect(await sends()).toBe(7);
  });

  it("tries the PDF again at most once an hour when Remind finds the document never got it", async () => {
    const s = await sessionAs("sales");
    htmlDependentBrowser(s);
    const { dealId } = await openDeal(s.env, s.user.id);
    const t = await template(s, "One signer.");
    let doc = await newDoc(s, s.cookie, t.id, dealId);
    doc = await saveDraft(s, s.cookie, doc, { route: [{ role: "sign", step: 1, userId: null, email: "e@globex.example", name: "E" }] });
    await json(s.env, s.cookie, "POST", `/api/documents/${doc.id}/send`, { version: doc.version });
    s.jobs.splice(0);
    expect((await json(s.env, s.cookie, "POST", `/api/documents/${doc.id}/remind`)).status).toBe(200);
    expect((await json<Err>(s.env, s.cookie, "POST", `/api/documents/${doc.id}/remind`)).body.error.code).toBe("reminded_recently");
    expect(s.jobs.filter((j) => j.type === "document.sent")).toHaveLength(1);
  });

  it("the scheduled reminder does not unlock a locked link", async () => {
    const s = await sessionAs("sales");
    htmlDependentBrowser(s);
    const { dealId } = await openDeal(s.env, s.user.id);
    const t = await template(s, "One signer.");
    let doc = await newDoc(s, s.cookie, t.id, dealId);
    doc = await saveDraft(s, s.cookie, doc, { route: [{ role: "sign", step: 1, userId: null, email: "d@globex.example", name: "D" }] });
    await json(s.env, s.cookie, "POST", `/api/documents/${doc.id}/send`, { version: doc.version });
    await runJobs(s.env, s.jobs);
    const link = linkIn(mailTo(s, "d@globex.example")[0]);
    await form(s.env, `/s/${link}/code`, {});
    const recipient = (await s.env.DB.prepare("SELECT id FROM route_recipients WHERE email = 'd@globex.example' AND subject_id = ?").bind(doc.id).first<{ id: string }>())!;
    await s.env.DB.prepare("UPDATE signer_codes SET failed_total = 15, created_at = '2000-01-01T00:00:00.000Z' WHERE recipient_id = ?").bind(recipient.id).run();

    await remindDocument(s.env, await loadDocument(s.env.DB, doc.id), null, async () => async () => {});
    expect((await form(s.env, `/s/${link}/code`, {})).location).toBe(`/s/${link}?m=too_many_codes`);
  });

  it("sends the signed PDF only to colleagues who can still see the document's record", async () => {
    const s = await sessionAs("sales");
    htmlDependentBrowser(s);
    const { dealId } = await openDeal(s.env, s.user.id);
    const colleague = await person(s, "sales", {}, "Cole Copy");
    const t = await template(s, "One signer.");
    let doc = await newDoc(s, s.cookie, t.id, dealId);
    doc = await saveDraft(s, s.cookie, doc, {
      route: [
        { role: "sign", step: 1, userId: null, email: "d@globex.example", name: "Dee Signer" },
        { role: "copy", step: 1, userId: colleague.id, email: "", name: "" },
      ],
    });
    expect((await json(s.env, s.cookie, "POST", `/api/documents/${doc.id}/send`, { version: doc.version })).status).toBe(200);
    await runJobs(s.env, s.jobs);
    await s.env.DB.prepare("INSERT INTO settings (key, value, updated_at) VALUES ('own_records_only', '1', ?) ON CONFLICT (key) DO UPDATE SET value = '1'").bind(new Date().toISOString()).run();
    try {
      await signAs(s, linkIn(mailTo(s, "d@globex.example")[0]), "d@globex.example", "Dee Signer");
      await runJobs(s.env, s.jobs);
      expect(mailTo(s, "d@globex.example").some((m) => m.subject?.startsWith("Signed:"))).toBe(true);
      expect(mailTo(s, colleague.email).some((m) => m.subject?.startsWith("Signed:"))).toBe(false);
      const after = (await json<{ afterCompletion: { kind: string; names?: string[] }[] }>(s.env, s.cookie, "GET", `/api/documents/${doc.id}`)).body.afterCompletion;
      expect(after.find((i) => i.kind === "emailed")?.names).toEqual(["Dee Signer"]);
      // Without the recorded list, the page claims no one was emailed.
      await s.env.DB.prepare("DELETE FROM audit_log WHERE action = 'document.final_emailed' AND object_id = ?").bind(doc.id).run();
      const unrecorded = (await json<{ afterCompletion: { kind: string }[] }>(s.env, s.cookie, "GET", `/api/documents/${doc.id}`)).body.afterCompletion;
      expect(unrecorded.some((i) => i.kind === "emailed")).toBe(false);
      // A recorded list with no deliveries (every send failed) shows no line either.
      await s.env.DB.prepare("INSERT INTO audit_log (id, at, actor_id, action, object_type, object_id, detail) VALUES ('none-sent', ?, NULL, 'document.final_emailed', 'document', ?, '{\"rowIds\":[]}')").bind(new Date().toISOString(), doc.id).run();
      const noneSent = (await json<{ afterCompletion: { kind: string }[] }>(s.env, s.cookie, "GET", `/api/documents/${doc.id}`)).body.afterCompletion;
      expect(noneSent.some((i) => i.kind === "emailed")).toBe(false);
    } finally {
      await s.env.DB.prepare("DELETE FROM settings WHERE key = 'own_records_only'").run();
    }
  });

  async function completeWithSenderOnRoute(failSenderCopy: boolean) {
    const s = await sessionAs("sales");
    htmlDependentBrowser(s);
    const { dealId } = await openDeal(s.env, s.user.id);
    const typed = `Sam.Sender.${crypto.randomUUID().slice(0, 8)}@acme.example`;
    await s.env.DB.prepare("UPDATE users SET email = ? WHERE id = ?").bind(typed, s.user.id).run();
    const t = await template(s, "One signer.");
    let doc = await newDoc(s, s.cookie, t.id, dealId);
    doc = await saveDraft(s, s.cookie, doc, {
      route: [
        { role: "sign", step: 1, userId: null, email: "d@globex.example", name: "Dee Signer" },
        // The sender twice: as a colleague (address as typed) and as an outside copy (stored lowercased).
        { role: "copy", step: 1, userId: s.user.id, email: "", name: "" },
        { role: "copy", step: 1, userId: null, email: typed, name: "Sam" },
      ],
    });
    expect((await json(s.env, s.cookie, "POST", `/api/documents/${doc.id}/send`, { version: doc.version })).status).toBe(200);
    await runJobs(s.env, s.jobs);
    const before = s.sent.length;
    const send = s.env.EMAIL.send.bind(s.env.EMAIL) as (message: EmailMessage | EmailMessageBuilder) => Promise<EmailSendResult>;
    s.env.EMAIL.send = (async (message: EmailMessage | EmailMessageBuilder) => {
      if (failSenderCopy && "subject" in message && message.subject.startsWith("Signed:") && String(message.to).toLowerCase() === typed.toLowerCase()) throw new Error("mail down");
      return send(message);
    }) as SendEmail["send"];
    await signAs(s, linkIn(mailTo(s, "d@globex.example")[0]), "d@globex.example", "Dee Signer");
    await runJobs(s.env, s.jobs);
    const toSender = s.sent.slice(before).filter((m) => String(m.to).toLowerCase() === typed.toLowerCase());
    const after = (await json<{ afterCompletion: { kind: string; names?: string[] }[] }>(s.env, s.cookie, "GET", `/api/documents/${doc.id}`)).body.afterCompletion;
    const emailed = after.find((i) => i.kind === "emailed")?.names ?? [];
    return { toSender: toSender.map((m) => ({ to: m.to, signed: Boolean(m.subject?.startsWith("Signed:")) })), emailedSam: emailed.includes("Sam"), typed };
  }

  it("sends the sender one signed copy and no completion notice when the route lists their address in other case", async () => {
    const { toSender, emailedSam, typed } = await completeWithSenderOnRoute(false);
    // One signed copy, to the address as first seen on the route, and both of the sender's rows count as emailed.
    expect(toSender).toEqual([{ to: typed, signed: true }]);
    expect(emailedSam).toBe(true);
  });

  it("sends the sender the completion notice when their own signed copy fails", async () => {
    const { toSender, emailedSam } = await completeWithSenderOnRoute(true);
    expect(toSender.map((m) => m.signed)).toEqual([false]);
    expect(emailedSam).toBe(false);
  });

  it("tells the sender of a return only while they can still see the document's record", async () => {
    const s = await sessionAs("sales", { name: "Sam Sender" });
    const { approver, docId } = await sentNda(s);
    const other = await sessionAs("sales");
    const { subject_id } = (await s.env.DB.prepare("SELECT subject_id FROM documents WHERE id = ?").bind(docId).first<{ subject_id: string }>())!;
    await s.env.DB.prepare("UPDATE deals SET owner_id = ? WHERE id = ?").bind(other.user.id, subject_id).run();
    await s.env.DB.prepare("INSERT INTO settings (key, value, updated_at) VALUES ('own_records_only', '1', ?) ON CONFLICT (key) DO UPDATE SET value = '1'").bind(new Date().toISOString()).run();
    try {
      const returned = await json<DocResponse>(s.env, approver.cookie, "POST", `/api/documents/${docId}/return`, { note: "Fix clause 2" });
      expect(returned.body.document.status).toBe("draft");
      expect(mailTo(s, s.user.email).some((m) => m.subject?.startsWith("Returned:"))).toBe(false);
    } finally {
      await s.env.DB.prepare("DELETE FROM settings WHERE key = 'own_records_only'").run();
    }
  });

  it("a decline stops the route; a return sends it back to draft and a new send starts over", async () => {
    const s = await sessionAs("sales", { name: "Sam Sender" });
    const { approver, docId } = await sentNda(s);
    const returned = await json<DocResponse>(s.env, approver.cookie, "POST", `/api/documents/${docId}/return`, { note: "Fix clause 2" });
    expect(returned.body.document.status).toBe("draft");
    expect(mailTo(s, s.user.email).some((m) => m.subject?.startsWith("Returned:") && m.text?.includes("Fix clause 2"))).toBe(true);

    let doc = (await json<DocResponse>(s.env, s.cookie, "GET", `/api/documents/${docId}`)).body.document;
    doc = await saveDraft(s, s.cookie, doc, { body: `${doc.body} Clause 2 fixed.` });
    await json(s.env, s.cookie, "POST", `/api/documents/${docId}/send`, { version: doc.version });
    await runJobs(s.env, s.jobs);
    const live = (await json<DocResponse>(s.env, s.cookie, "GET", `/api/documents/${docId}`)).body;
    expect(live.tracker.every((r) => r.status === "waiting")).toBe(true);
    const cancelled = await s.env.DB.prepare("SELECT COUNT(*) AS n FROM route_recipients WHERE subject_id = ? AND status = 'cancelled'").bind(docId).first<{ n: number }>();
    // Round one: the approver returned it; the two signers and the Copy were cancelled.
    expect(cancelled!.n).toBe(3);

    await json(s.env, approver.cookie, "POST", `/api/documents/${docId}/approve`, {});
    const token = linkIn(mailTo(s, "hank@globex.example").at(-1));
    await form(s.env, `/s/${token}/code`, {});
    const session = (await form(s.env, `/s/${token}/verify`, { code: codeIn(mailTo(s, "hank@globex.example").at(-1)) })).cookie;
    // A missing reason comes back with the decline sheet open.
    expect((await form(s.env, `/s/${token}/decline`, { reason: "" }, session)).location).toBe(`/s/${token}?m=reason_needed#decline`);
    await form(s.env, `/s/${token}/decline`, { reason: "Not now" }, session);
    const declined = (await json<DocResponse>(s.env, s.cookie, "GET", `/api/documents/${docId}`)).body;
    expect(declined.document.status).toBe("declined");
    expect(declined.tracker.find((r) => r.role === "sign" && r.status === "waiting")).toBeUndefined();
    expect(mailTo(s, s.user.email).some((m) => m.subject?.startsWith("Declined:"))).toBe(true);
  });

  it("Send again makes a declined document a draft that shows the reason, and the next send starts a new round", async () => {
    const s = await sessionAs("sales", { name: "Sam Sender" });
    const { approver, docId } = await sentNda(s);
    // Only a declined document can be sent again.
    expect((await json<Err>(s.env, s.cookie, "POST", `/api/documents/${docId}/send-again`, {})).body.error.code).toBe("not_declined");

    await json(s.env, approver.cookie, "POST", `/api/documents/${docId}/approve`, {});
    const firstLink = linkIn(mailTo(s, "hank@globex.example").at(-1));
    await form(s.env, `/s/${firstLink}/code`, {});
    const session = (await form(s.env, `/s/${firstLink}/verify`, { code: codeIn(mailTo(s, "hank@globex.example").at(-1)) })).cookie;
    await form(s.env, `/s/${firstLink}/decline`, { reason: "Clause 3 needs review" }, session);

    const viewer = await person(s, "viewer", {}, "Val Viewer");
    expect((await json<Err>(s.env, viewer.cookie, "POST", `/api/documents/${docId}/send-again`, {})).status).toBe(403);

    const reopened = await json<DocResponse & { declined: { by: string; note: string } | null }>(s.env, s.cookie, "POST", `/api/documents/${docId}/send-again`, {});
    expect(reopened.status).toBe(200);
    expect(reopened.body.document.status).toBe("draft");
    expect(reopened.body.declined).toEqual({ by: "Hank Scorpio", note: "Clause 3 needs review" });
    expect((await json<Err>(s.env, s.cookie, "POST", `/api/documents/${docId}/send-again`, {})).body.error.code).toBe("not_declined");

    const doc = await saveDraft(s, s.cookie, reopened.body.document, { body: `${reopened.body.document.body} Clause 3 changed.` });
    expect((await json(s.env, s.cookie, "POST", `/api/documents/${docId}/send`, { version: doc.version })).status).toBe(200);
    await runJobs(s.env, s.jobs);
    const live = (await json<DocResponse>(s.env, s.cookie, "GET", `/api/documents/${docId}`)).body;
    expect(live.document.status).toBe("sent");
    expect(live.tracker.every((r) => r.status === "waiting")).toBe(true);
    // The declined round stays on record, and its old link still says it was declined.
    const declinedRows = await s.env.DB.prepare("SELECT COUNT(*) AS n FROM route_recipients WHERE subject_id = ? AND status = 'declined'").bind(docId).first<{ n: number }>();
    expect(declinedRows!.n).toBe(1);
    expect(await page(s.env, `/s/${firstLink}`)).toContain("Declined");
    const audit = await s.env.DB.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE object_id = ? AND action = 'document.reopened'").bind(docId).first<{ n: number }>();
    expect(audit!.n).toBe(1);

    // Declined again: the report shows this round's decline, not the first one.
    await s.env.DB.prepare("UPDATE doc_events SET at = '2000-01-01T00:00:00.000Z' WHERE document_id = ? AND kind = 'declined'").bind(docId).run();
    await json(s.env, approver.cookie, "POST", `/api/documents/${docId}/approve`, {});
    const secondLink = linkIn(mailTo(s, "hank@globex.example").at(-1));
    expect(secondLink).not.toBe(firstLink);
    await form(s.env, `/s/${secondLink}/code`, {});
    const second = (await form(s.env, `/s/${secondLink}/verify`, { code: codeIn(mailTo(s, "hank@globex.example").at(-1)) })).cookie;
    await form(s.env, `/s/${secondLink}/decline`, { reason: "Still no" }, second);
    const report = await json<{ latest: { id: string; status: string; sentAt: string; declinedAt: string | null }[] }>(s.env, s.cookie, "GET", "/api/reports/documents?days=14");
    const card = report.body.latest.find((d) => d.id === docId)!;
    expect(card.status).toBe("declined");
    expect(card.declinedAt! >= card.sentAt).toBe(true);
  });

  it("void revokes every link", async () => {
    const s = await sessionAs("sales");
    const { approver, docId } = await sentNda(s);
    await json(s.env, approver.cookie, "POST", `/api/documents/${docId}/approve`, {});
    const token = linkIn(mailTo(s, "hank@globex.example")[0]);
    expect((await json<DocResponse>(s.env, s.cookie, "POST", `/api/documents/${docId}/void`, {})).body.document.status).toBe("voided");
    expect((await app.request(`/s/${token}`, {}, s.env)).status).toBe(404);
  });
});

describe("after completion, reminders and expiry", () => {
  it("completion leaves the stage of a deal archived while the document was out", async () => {
    const s = await sessionAs("sales");
    htmlDependentBrowser(s);
    const { dealId } = await openDeal(s.env, s.user.id);
    const t = await template(s, "SOW.", { options: { remindEveryDays: 0, needsSeal: false, onComplete: { stageId: "stage-negotiation", createTask: false, offerInvoice: false } } });
    let doc = await newDoc(s, s.cookie, t.id, dealId);
    doc = await saveDraft(s, s.cookie, doc, { route: [{ role: "sign", step: 1, userId: null, email: "ivy@globex.example", name: "Ivy" }] });
    await json(s.env, s.cookie, "POST", `/api/documents/${doc.id}/send`, { version: doc.version });
    await runJobs(s.env, s.jobs);
    const before = await s.env.DB.prepare("SELECT stage_id FROM deals WHERE id = ?").bind(dealId).first<{ stage_id: string }>();
    await s.env.DB.prepare("UPDATE deals SET archived_at = ? WHERE id = ?").bind(new Date().toISOString(), dealId).run();
    await signAs(s, linkIn(mailTo(s, "ivy@globex.example")[0]), "ivy@globex.example", "Ivy Example");
    await runJobs(s.env, s.jobs);
    const after = await s.env.DB.prepare("SELECT stage_id FROM deals WHERE id = ?").bind(dealId).first<{ stage_id: string }>();
    expect(after!.stage_id).toBe(before!.stage_id);
  });

  it("can move the deal, create a task and allow an invoice before the deal is won", async () => {
    const s = await sessionAs("sales");
    htmlDependentBrowser(s);
    const { dealId } = await openDeal(s.env, s.user.id);
    const t = await template(s, "SOW.", { options: { remindEveryDays: 0, needsSeal: false, onComplete: { stageId: "stage-negotiation", createTask: true, offerInvoice: true } } });
    let doc = await newDoc(s, s.cookie, t.id, dealId);
    doc = await saveDraft(s, s.cookie, doc, { route: [{ role: "sign", step: 1, userId: null, email: "hank@globex.example", name: "Hank" }] });
    // Before signing, an open deal can't be invoiced.
    expect((await json(s.env, s.cookie, "POST", "/api/invoices", { dealId })).status).toBe(409);
    await json(s.env, s.cookie, "POST", `/api/documents/${doc.id}/send`, { version: doc.version });
    await runJobs(s.env, s.jobs);
    await signAs(s, linkIn(mailTo(s, "hank@globex.example")[0]), "hank@globex.example", "Hank Scorpio");
    await runJobs(s.env, s.jobs);
    const deal = await s.env.DB.prepare("SELECT stage_id FROM deals WHERE id = ?").bind(dealId).first<{ stage_id: string }>();
    expect(deal!.stage_id).toBe("stage-negotiation");
    const task = await s.env.DB.prepare("SELECT owner_id FROM activities WHERE deal_id = ? AND type = 'task'").bind(dealId).first<{ owner_id: string }>();
    expect(task!.owner_id).toBe(s.user.id);
    expect((await json(s.env, s.cookie, "POST", "/api/invoices", { dealId })).status).toBe(201);

    // The document page lists what completion did, from the audit trail.
    const detail = await json<{ afterCompletion: { kind: string; to?: string; from?: string | null; subject?: string }[] }>(s.env, s.cookie, "GET", `/api/documents/${doc.id}`);
    const kinds = detail.body.afterCompletion.map((i) => i.kind);
    expect(kinds).toEqual(["emailed", "stage", "task"]);
    expect(detail.body.afterCompletion[1]).toMatchObject({ kind: "stage", to: "Negotiation", from: "Proposal" });
    expect(detail.body.afterCompletion[2]).toMatchObject({ kind: "task", subject: "Follow up: Mutual NDA is signed", owner: s.user.email });
    // Read from the document's own rows (the object index), not by searching the deal's and task's details.
    const own = await s.env.DB.prepare("SELECT detail FROM audit_log WHERE object_type = 'document' AND object_id = ? AND action = 'document.on_complete' ORDER BY at, id")
      .bind(doc.id)
      .all<{ detail: string }>();
    expect(own.results.map((r) => JSON.parse(r.detail).kind)).toEqual(["stage", "task"]);
    // A copy completed before those rows existed reads the deal's and the task's own rows instead.
    await s.env.DB.prepare("DELETE FROM audit_log WHERE object_type = 'document' AND object_id = ? AND action = 'document.on_complete'").bind(doc.id).run();
    const older = await json<{ afterCompletion: { kind: string; to?: string; from?: string | null; subject?: string }[] }>(s.env, s.cookie, "GET", `/api/documents/${doc.id}`);
    // The fallback reads the deal's and the task's rows, whose times can be a millisecond off the document's own.
    const withoutTimes = (items: object[]) => items.map(({ at: _at, ...rest }: { at?: string }) => rest);
    expect(withoutTimes(older.body.afterCompletion)).toEqual(withoutTimes(detail.body.afterCompletion));
    // Rows about another document on the same deal don't count.
    await s.env.DB.prepare("UPDATE audit_log SET detail = json_set(detail, '$.documentId', 'other') WHERE action IN ('deal.stage_changed', 'activity.created') AND json_extract(detail, '$.documentId') = ?")
      .bind(doc.id)
      .run();
    const unrelated = await json<{ afterCompletion: { kind: string }[] }>(s.env, s.cookie, "GET", `/api/documents/${doc.id}`);
    expect(unrelated.body.afterCompletion.map((i) => i.kind)).toEqual(["emailed"]);
  });

  it("the cron reminds open steps every N days and expires documents after 30 days", async () => {
    const s = await sessionAs("sales");
    const { approver, docId } = await sentNda(s);
    const before = mailTo(s, approver.email).length;
    // Two days on: too soon (every 3 days). Four days on: reminded.
    await handleSchedule(s.env, new Date(Date.now() + 2 * 86_400_000));
    expect(mailTo(s, approver.email).length).toBe(before);
    await handleSchedule(s.env, new Date(Date.now() + 4 * 86_400_000));
    expect(mailTo(s, approver.email).at(-1)?.subject).toMatch(/^Reminder: Approve:/);
    // (Read straight from D1: 31 days on, the cron's cleanup has also ended our test session.)
    await handleSchedule(s.env, new Date(Date.now() + 31 * 86_400_000));
    const doc = await s.env.DB.prepare("SELECT status FROM documents WHERE id = ?").bind(docId).first<{ status: string }>();
    expect(doc!.status).toBe("expired");
    const waiting = await s.env.DB.prepare("SELECT COUNT(*) AS n FROM route_recipients WHERE subject_id = ? AND status = 'waiting'").bind(docId).first<{ n: number }>();
    expect(waiting!.n).toBe(0);
  });

  it("the Approvals list shows documents to document approvers", async () => {
    const s = await sessionAs("sales");
    const { approver, docId } = await sentNda(s);
    const list = await json<{ documents: { mine: { id: string }[] } }>(s.env, approver.cookie, "GET", "/api/approvals");
    expect(list.body.documents.mine.map((d) => d.id)).toContain(docId);
  });
});

describe("a template's approval steps", () => {
  it("Sales can't send without them; a Manager may change them on one document", async () => {
    const s = await sessionAs("sales");
    const { dealId } = await openDeal(s.env, s.user.id);
    const approver = await person(s, "accounts", { approve: true }, "Lee Legal");
    const t = await template(s, "Needs approval.", {
      defaultRoute: [
        { role: "approve", step: 1, who: `user:${approver.id}` },
        { role: "sign", step: 2, who: "primary_contact" },
      ],
    });
    const signOnly = [{ role: "sign", step: 1, userId: null, email: "hank@globex.example", name: "Hank Scorpio" }];

    // Sales took the approver out: refused at send.
    let doc = await newDoc(s, s.cookie, t.id, dealId);
    doc = await saveDraft(s, s.cookie, doc, { route: signOnly });
    const refused = await json<Err>(s.env, s.cookie, "POST", `/api/documents/${doc.id}/send`, { version: doc.version });
    expect(refused.status).toBe(400);
    expect(refused.body.error.code).toBe("approval_required");

    // Sales moved the approval after the signer: also refused.
    doc = await saveDraft(s, s.cookie, doc, {
      route: [
        { role: "sign", step: 1, userId: null, email: "hank@globex.example", name: "Hank Scorpio" },
        { role: "approve", step: 2, userId: approver.id, email: "", name: "" },
      ],
    });
    expect((await json<Err>(s.env, s.cookie, "POST", `/api/documents/${doc.id}/send`, { version: doc.version })).body.error.code).toBe("approval_required");

    // A Manager sends the same kind of draft without approval.
    const manager = await person(s, "manager");
    let theirs = await newDoc(s, manager.cookie, t.id, dealId);
    theirs = await saveDraft(s, manager.cookie, theirs, { route: signOnly });
    expect((await json(s.env, manager.cookie, "POST", `/api/documents/${theirs.id}/send`, { version: theirs.version })).status).toBe(200);
  });

  it("one approver can't stand in for another, and a kept approver can't be moved behind the signer", async () => {
    const s = await sessionAs("sales");
    const { dealId } = await openDeal(s.env, s.user.id);
    const required = await person(s, "accounts", { approve: true }, "Lee Legal");
    const other = await person(s, "accounts", { approve: true }, "Ola Other");
    const t = await template(s, "Needs Lee first.", {
      defaultRoute: [
        { role: "approve", step: 1, who: `user:${required.id}` },
        { role: "sign", step: 2, who: "primary_contact" },
      ],
    });
    const hank = { role: "sign", userId: null, email: "hank@globex.example", name: "Hank Scorpio" };
    let doc = await newDoc(s, s.cookie, t.id, dealId);
    // Someone else approves first and Lee only after Hank has signed: Hank would get it before Lee approved.
    doc = await saveDraft(s, s.cookie, doc, {
      route: [
        { role: "approve", step: 1, userId: other.id, email: "", name: "" },
        { ...hank, step: 2 },
        { role: "approve", step: 3, userId: required.id, email: "", name: "" },
      ],
    });
    expect((await json<Err>(s.env, s.cookie, "POST", `/api/documents/${doc.id}/send`, { version: doc.version })).body.error.code).toBe("approval_required");
  });

  it("accepts a route that meets every step, however the rows are paired", async () => {
    const s = await sessionAs("sales");
    const { dealId } = await openDeal(s.env, s.user.id);
    const ana = await person(s, "accounts", { approve: true }, "Ana Approver");
    const t = await template(s, "Anyone first, Ana after.", {
      defaultRoute: [
        { role: "approve", step: 1, who: "any_approver" },
        { role: "sign", step: 2, who: "primary_contact" },
        { role: "approve", step: 3, who: `user:${ana.id}` },
      ],
    });
    let doc = await newDoc(s, s.cookie, t.id, dealId);
    // Ana's first row can only be the early "any approver" step; her second meets the named one.
    doc = await saveDraft(s, s.cookie, doc, {
      route: [
        { role: "approve", step: 1, userId: ana.id, email: "", name: "" },
        { role: "sign", step: 2, userId: null, email: "hank@globex.example", name: "Hank Scorpio" },
        { role: "approve", step: 3, userId: ana.id, email: "", name: "" },
      ],
    });
    expect((await json(s.env, s.cookie, "POST", `/api/documents/${doc.id}/send`, { version: doc.version })).status).toBe(200);
  });

  it("one person can't meet two \"any approver\" rows of the same send", async () => {
    const s = await sessionAs("sales");
    const { dealId } = await openDeal(s.env, s.user.id);
    const ana = await person(s, "accounts", { approve: true }, "Ana Approver");
    const ben = await person(s, "accounts", { approve: true }, "Ben Approver");
    const t = await template(s, "Two people approve.", {
      defaultRoute: [
        { role: "approve", step: 1, who: "any_approver" },
        { role: "approve", step: 1, who: "any_approver" },
        { role: "sign", step: 2, who: "primary_contact" },
      ],
    });
    let doc = await newDoc(s, s.cookie, t.id, dealId);
    const anyone = { role: "approve", step: 1, userId: null, email: "", name: "" };
    doc = await saveDraft(s, s.cookie, doc, { route: [anyone, anyone, { role: "sign", step: 2, userId: null, email: "hank@globex.example", name: "Hank Scorpio" }] });
    expect((await json(s.env, s.cookie, "POST", `/api/documents/${doc.id}/send`, { version: doc.version })).status).toBe(200);
    expect((await json(s.env, ana.cookie, "POST", `/api/documents/${doc.id}/approve`, {})).status).toBe(200);
    expect((await json<Err>(s.env, ana.cookie, "POST", `/api/documents/${doc.id}/approve`, {})).body.error.code).toBe("not_your_step");
    expect((await json(s.env, ben.cookie, "POST", `/api/documents/${doc.id}/approve`, {})).status).toBe(200);
  });

  it("two approvals sent at once by one person fill only one \"any approver\" row", async () => {
    const s = await sessionAs("sales");
    const { dealId } = await openDeal(s.env, s.user.id);
    const ana = await person(s, "accounts", { approve: true }, "Ana Approver");
    const t = await template(s, "Two people approve.", {
      defaultRoute: [
        { role: "approve", step: 1, who: "any_approver" },
        { role: "approve", step: 1, who: "any_approver" },
        { role: "sign", step: 2, who: "primary_contact" },
      ],
    });
    let doc = await newDoc(s, s.cookie, t.id, dealId);
    const anyone = { role: "approve", step: 1, userId: null, email: "", name: "" };
    doc = await saveDraft(s, s.cookie, doc, { route: [anyone, anyone, { role: "sign", step: 2, userId: null, email: "hank@globex.example", name: "Hank Scorpio" }] });
    expect((await json(s.env, s.cookie, "POST", `/api/documents/${doc.id}/send`, { version: doc.version })).status).toBe(200);
    const approve = () => json(s.env, ana.cookie, "POST", `/api/documents/${doc.id}/approve`, {});
    const statuses = (await Promise.all([approve(), approve()])).map((r) => r.status).sort();
    expect(statuses[0]).toBe(200);
    expect(statuses[1]).toBeGreaterThanOrEqual(403);
    const approved = await s.env.DB.prepare("SELECT COUNT(*) AS n FROM route_recipients WHERE subject_id = ? AND status = 'approved'").bind(doc.id).first<{ n: number }>();
    expect(approved?.n).toBe(1);
  });

  it("the record's owner must approve in person when the template says so", async () => {
    const s = await sessionAs("sales");
    await s.env.DB.prepare("UPDATE users SET can_approve_documents = 1 WHERE id = ?").bind(s.user.id).run();
    const { dealId } = await openDeal(s.env, s.user.id);
    const sender = await person(s, "accounts");
    const anyone = await person(s, "accounts", { approve: true }, "Ola Other");
    const t = await template(s, "Owner approves.", {
      defaultRoute: [
        { role: "approve", step: 1, who: "record_owner" },
        { role: "sign", step: 2, who: "primary_contact" },
      ],
    });
    const hank = { role: "sign", step: 2, userId: null, email: "hank@globex.example", name: "Hank Scorpio" };
    let doc = await newDoc(s, sender.cookie, t.id, dealId);
    doc = await saveDraft(s, sender.cookie, doc, { route: [{ role: "approve", step: 1, userId: anyone.id, email: "", name: "" }, hank] });
    expect((await json<Err>(s.env, sender.cookie, "POST", `/api/documents/${doc.id}/send`, { version: doc.version })).body.error.code).toBe("approval_required");
    doc = await saveDraft(s, sender.cookie, doc, { route: [{ role: "approve", step: 1, userId: s.user.id, email: "", name: "" }, hank] });
    expect((await json(s.env, sender.cookie, "POST", `/api/documents/${doc.id}/send`, { version: doc.version })).status).toBe(200);
  });

  it("an unassigned record still needs the template's owner approval, from any approver", async () => {
    const s = await sessionAs("sales");
    await s.env.DB.prepare("UPDATE users SET can_approve_documents = 1 WHERE id = ?").bind(s.user.id).run();
    const { dealId } = await openDeal(s.env, s.user.id);
    const anyone = await person(s, "accounts", { approve: true }, "Pia Approver");
    const t = await template(s, "Owner approves.", {
      defaultRoute: [
        { role: "approve", step: 1, who: "record_owner" },
        { role: "sign", step: 2, who: "primary_contact" },
      ],
    });
    const hank = { role: "sign", step: 2, userId: null, email: "hank@globex.example", name: "Hank Scorpio" };
    let doc = await newDoc(s, s.cookie, t.id, dealId);
    // The owner lets the deal go, then drops the approval step from the draft.
    await s.env.DB.prepare("UPDATE deals SET owner_id = NULL WHERE id = ?").bind(dealId).run();
    doc = await saveDraft(s, s.cookie, doc, { route: [hank] });
    expect((await json<Err>(s.env, s.cookie, "POST", `/api/documents/${doc.id}/send`, { version: doc.version })).body.error.code).toBe("approval_required");
    doc = await saveDraft(s, s.cookie, doc, { route: [{ role: "approve", step: 1, userId: anyone.id, email: "", name: "" }, hank] });
    expect((await json(s.env, s.cookie, "POST", `/api/documents/${doc.id}/send`, { version: doc.version })).status).toBe(200);
  });

});
