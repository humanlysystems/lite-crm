import { describe, expect, it } from "vitest";
import { ageSessions, call, json, sessionAs } from "./helpers";

type Err = { error: { code: string; message: string } };
type Found = {
  email: string;
  leads: { id: string; name: string; status: string; createdAt: string }[];
  contacts: { id: string; name: string; title: string; companyName: string }[];
  activities: number;
  intakeEmails: number;
  deals: { id: string; name: string }[];
  invoices: { id: string; number: string | null; status: string; sentAt: string | null }[];
  documents: { id: string; title: string; status: string; completedAt: string | null }[];
};
type Erased = { leads: number; contacts: number; activities: number; intakeEmails: number; deals: number; invoices: number; documents: number };

const AT = "2026-12-01T10:00:00.000Z";
const mailKey = (tag: string) => `mail/2026-12/privacy-${tag}.eml`;
const emailOf = (tag: string) => `nora.hunt.${tag}@riverbendauto.example`;

/**
 * One person, spread over every place the CRM keeps someone: a lead (with a form payload and custom values),
 * a contact on a deal, notes on both, an intake email in R2, a webhook delivery about the lead, a sent invoice
 * billed to them and a document they signed. A second person's lead stays untouched.
 */
async function seedPerson(env: Env, ownerId: string, tag: string) {
  const MAIL_KEY = mailKey(tag);
  const run = (sql: string, ...binds: unknown[]) => env.DB.prepare(sql).bind(...binds).run();
  await run(
    `INSERT INTO leads (id, name, email, company_name, status, owner_id, raw, custom_values, created_at, updated_at)
     VALUES ('pl-1-${tag}', 'Nora Hunt', '${emailOf(tag)}', 'Riverbend Auto', 'qualified', ?, ?, '{}', ?, ?)`,
    ownerId, JSON.stringify({ r2Key: MAIL_KEY, subject: "Fleet quote" }), AT, AT,
  );
  await run(`INSERT INTO leads (id, name, email, created_at, updated_at) VALUES ('pl-other-${tag}', 'Owen Grant', 'owen@harborclinic.example', ?, ?)`, AT, AT);
  await run(`INSERT INTO lead_team (lead_id, user_id, added_at) VALUES ('pl-1-${tag}', ?, ?)`, ownerId, AT);
  await run(`INSERT INTO companies (id, name, created_at, updated_at) VALUES ('pc-1-${tag}', 'Riverbend Auto', ?, ?)`, AT, AT);
  await run(
    `INSERT INTO contacts (id, first_name, last_name, email, title, company_id, owner_id, created_at, updated_at)
     VALUES ('pct-1-${tag}', 'Nora', 'Hunt', '${emailOf(tag)}', 'IT Manager', 'pc-1-${tag}', ?, ?, ?)`,
    ownerId, AT, AT,
  );
  await run(
    `INSERT INTO deals (id, name, company_id, primary_contact_id, owner_id, stage_id, stage_entered_at, currency, source_lead_id, created_at, updated_at)
     VALUES ('pd-1-${tag}', 'Riverbend fleet renewal', 'pc-1-${tag}', 'pct-1-${tag}', ?, 'stage-discovery', ?, 'USD', 'pl-1-${tag}', ?, ?)`,
    ownerId, AT, AT, AT,
  );
  await run(`INSERT INTO deal_contacts (deal_id, contact_id, created_at) VALUES ('pd-1-${tag}', 'pct-1-${tag}', ?)`, AT);
  const note = (id: string, column: string, recordId: string, sourceRef: string | null = null) =>
    run(`INSERT INTO activities (id, type, subject, body, ${column}, owner_id, created_at, updated_at, source_ref) VALUES (?, 'note', 'Call', 'Wants 40 vans', ?, ?, ?, ?, ?)`,
      id, recordId, ownerId, AT, AT, sourceRef);
  await note(`pa-1-${tag}`, "lead_id", `pl-1-${tag}`);
  await note(`pa-2-${tag}`, "contact_id", `pct-1-${tag}`);
  await note(`pa-3-${tag}`, "contact_id", `pct-1-${tag}`, `email:${MAIL_KEY}`);
  await note(`pa-other-${tag}`, "lead_id", `pl-other-${tag}`);
  await env.FILES.put(MAIL_KEY, `From: Nora Hunt <${emailOf(tag)}>\r\nSubject: Fleet quote\r\n\r\nWe run 40 vans.`);
  await run(
    `INSERT INTO invoices (id, number, status, template_id, contact_id, company_id, currency, issue_date, due_date, bill_to, sent_at, created_at, updated_at)
     VALUES ('pi-1-${tag}', 'INV-0042', 'sent', 'template-minimal', 'pct-1-${tag}', 'pc-1-${tag}', 'USD', '2026-12-04', '2027-01-03', ?, ?, ?, ?)`,
    JSON.stringify({ name: "Riverbend Auto", contactName: "Nora Hunt", email: emailOf(tag).replace("nora", "Nora") }), AT, AT, AT,
  );
  await run(
    `INSERT INTO documents (id, subject_type, subject_id, title, status, body_markdown, completed_at, created_at, updated_at)
     VALUES ('pdoc-1-${tag}', 'deal', 'pd-1-${tag}', 'Mutual NDA', 'completed', 'Terms', ?, ?, ?)`,
    AT, AT, AT,
  );
  await run(
    `INSERT INTO route_recipients (id, subject_type, subject_id, step, role, email, name, status, created_at)
     VALUES ('prr-1-${tag}', 'document', 'pdoc-1-${tag}', 1, 'sign', '${emailOf(tag)}', 'Nora Hunt', 'signed', ?)`,
    AT,
  );
  await run(
    `INSERT INTO webhooks (id, url, events, secret_encrypted, created_by, created_at, updated_at) VALUES ('pw-1-${tag}', 'https://hooks.example/crm', '["lead.created"]', 'x', ?, ?, ?)`,
    ownerId, AT, AT,
  );
  await run(
    `INSERT INTO webhook_deliveries (id, webhook_id, event_id, event, payload, status, created_at, updated_at)
     VALUES ('pwd-1-${tag}', 'pw-1-${tag}', 'e1', 'lead.created', ?, 'delivered', ?, ?)`,
    JSON.stringify({ data: { lead: { id: `pl-1-${tag}` } } }), AT, AT,
  );
  // Someone else's delivery whose address merely contains this one: never matched.
  await run(
    `INSERT INTO webhook_deliveries (id, webhook_id, event_id, event, payload, status, created_at, updated_at)
     VALUES ('pwd-other-${tag}', 'pw-1-${tag}', 'e2', 'lead.created', ?, 'delivered', ?, ?)`,
    JSON.stringify({ data: { lead: { email: `${emailOf(tag)}.net` } } }), AT, AT,
  );
  await run(`INSERT INTO api_keys (id, name, key_hash, key_prefix, created_at) VALUES ('pk-1-${tag}', 'Website', 'hash-${tag}', 'lcrm_', ?)`, AT);
  await run(`INSERT INTO idempotency_keys (api_key_id, key, request_hash, lead_id, created_at) VALUES ('pk-1-${tag}', 'retry-1', 'h', 'pl-1-${tag}', ?)`, AT);
}

const count = async (env: Env, sql: string) => (await env.DB.prepare(sql).first<{ n: number }>())!.n;

describe("privacy requests", () => {
  it("is for Admins only", async () => {
    const EMAIL = emailOf("roles");
    const manager = await sessionAs("manager");
    expect((await json(manager.env, manager.cookie, "POST", "/api/privacy/find", { email: EMAIL })).status).toBe(403);
    expect((await json(manager.env, manager.cookie, "POST", "/api/privacy/erase", { email: EMAIL, confirm: EMAIL })).status).toBe(403);
  });

  it("finds everything held about an address, and keeps the address out of the audit log", async () => {
    const EMAIL = emailOf("find");
    const admin = await sessionAs("admin");
    await seedPerson(admin.env, admin.user.id, "find");

    const found = await json<Found>(admin.env, admin.cookie, "POST", "/api/privacy/find", { email: `  Nora.Hunt.find@RiverbendAuto.example ` });
    expect(found.status).toBe(200);
    expect(found.body).toMatchObject({
      email: EMAIL,
      leads: [{ id: "pl-1-find", name: "Nora Hunt", status: "qualified" }],
      contacts: [{ id: "pct-1-find", name: "Nora Hunt", title: "IT Manager", companyName: "Riverbend Auto" }],
      activities: 3,
      intakeEmails: 1,
      deals: [{ id: "pd-1-find", name: "Riverbend fleet renewal" }],
      invoices: [{ id: "pi-1-find", number: "INV-0042", status: "sent" }],
      documents: [{ id: "pdoc-1-find", title: "Mutual NDA", status: "completed" }],
    });

    const audit = await admin.env.DB.prepare("SELECT detail FROM audit_log WHERE action = 'privacy.searched' ORDER BY id DESC LIMIT 1").first<{ detail: string }>();
    expect(audit!.detail).not.toContain("riverbend");
    expect(JSON.parse(audit!.detail).emailHash).toMatch(/^[0-9a-f]{64}$/);

    const nothing = await json<Found>(admin.env, admin.cookie, "POST", "/api/privacy/find", { email: "nobody@example.com" });
    expect(nothing.body).toMatchObject({ leads: [], contacts: [], activities: 0, intakeEmails: 0, deals: [], invoices: [], documents: [] });
    expect((await json(admin.env, admin.cookie, "POST", "/api/privacy/find", { email: "not an address" })).status).toBe(400);
  });

  it("downloads one JSON file with the records, notes, intake emails and kept records", async () => {
    const EMAIL = emailOf("download");
    const admin = await sessionAs("admin");
    await seedPerson(admin.env, admin.user.id, "download");
    const res = await call(admin.env, "POST", "/api/privacy/download", { cookie: admin.cookie, body: { email: EMAIL } });
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Disposition")).toMatch(/^attachment; filename="nora\.hunt\.download-riverbendauto\.example-\d{4}-\d{2}-\d{2}\.json"$/);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    const file = (await res.json()) as Record<string, unknown[]> & { email: string };
    expect(file.email).toBe(EMAIL);
    expect(file.leads).toHaveLength(1);
    expect(file.contacts).toHaveLength(1);
    expect(file.activities).toHaveLength(3);
    expect(file.intakeEmails).toEqual([expect.objectContaining({ text: expect.stringContaining("We run 40 vans.") })]);
    expect(file.deals).toEqual([{ id: "pd-1-download", name: "Riverbend fleet renewal" }]);
    expect(file.invoices).toHaveLength(1);
    expect(file.documents).toHaveLength(1);
    expect(await count(admin.env, "SELECT COUNT(*) AS n FROM audit_log WHERE action = 'privacy.downloaded'")).toBe(1);
  });

  it("erases the person, keeps the records the business must keep, and needs a recent sign-in and the address typed again", async () => {
    const EMAIL = emailOf("erase");
    const admin = await sessionAs("admin");
    const { env, cookie } = admin;
    await seedPerson(env, admin.user.id, "erase");

    const wrong = await json<Err>(env, cookie, "POST", "/api/privacy/erase", { email: EMAIL, confirm: "nora@riverbendauto.example" });
    expect(wrong.status).toBe(400);

    await ageSessions(env, admin.user.id);
    const stale = await json<Err>(env, cookie, "POST", "/api/privacy/erase", { email: EMAIL, confirm: EMAIL });
    expect(stale).toMatchObject({ status: 403, body: { error: { code: "reauth_required" } } });
    await ageSessions(env, admin.user.id, 0);

    const erased = await json<Erased>(env, cookie, "POST", "/api/privacy/erase", { email: EMAIL, confirm: "NORA.HUNT.ERASE@riverbendauto.example" });
    expect(erased.status).toBe(200);
    expect(erased.body).toEqual({ leads: 1, contacts: 1, activities: 3, intakeEmails: 1, deals: 1, invoices: 1, documents: 1 });

    expect(await count(env, "SELECT COUNT(*) AS n FROM leads WHERE id = 'pl-1-erase'")).toBe(0);
    expect(await count(env, "SELECT COUNT(*) AS n FROM contacts WHERE id = 'pct-1-erase'")).toBe(0);
    expect(await count(env, "SELECT COUNT(*) AS n FROM activities WHERE id IN ('pa-1-erase', 'pa-2-erase', 'pa-3-erase')")).toBe(0);
    expect(await count(env, "SELECT COUNT(*) AS n FROM deal_contacts WHERE contact_id = 'pct-1-erase'")).toBe(0);
    expect(await count(env, "SELECT COUNT(*) AS n FROM webhook_deliveries WHERE id = 'pwd-1-erase'")).toBe(0);
    expect(await count(env, "SELECT COUNT(*) AS n FROM webhook_deliveries WHERE id = 'pwd-other-erase'")).toBe(1);
    expect(await count(env, "SELECT COUNT(*) AS n FROM idempotency_keys WHERE lead_id = 'pl-1-erase'")).toBe(0);
    expect(await env.FILES.get(mailKey("erase"))).toBeNull();

    // The deal stays, without its link to the person; the kept invoice and document are unchanged.
    expect(await env.DB.prepare("SELECT primary_contact_id, source_lead_id FROM deals WHERE id = 'pd-1-erase'").first()).toEqual({ primary_contact_id: null, source_lead_id: null });
    expect(await env.DB.prepare("SELECT number, contact_id FROM invoices WHERE id = 'pi-1-erase'").first()).toEqual({ number: "INV-0042", contact_id: null });
    expect(await count(env, "SELECT COUNT(*) AS n FROM route_recipients WHERE id = 'prr-1-erase'")).toBe(1);

    // Someone else's records are untouched.
    expect(await count(env, "SELECT COUNT(*) AS n FROM leads WHERE id = 'pl-other-erase'")).toBe(1);
    expect(await count(env, "SELECT COUNT(*) AS n FROM activities WHERE id = 'pa-other-erase'")).toBe(1);

    const after = await json<Found>(env, cookie, "POST", "/api/privacy/find", { email: EMAIL });
    expect(after.body).toMatchObject({ leads: [], contacts: [], activities: 0, intakeEmails: 0, deals: [], invoices: [{ id: "pi-1-erase" }], documents: [{ id: "pdoc-1-erase" }] });

    const audit = await env.DB.prepare("SELECT detail FROM audit_log WHERE action = 'privacy.erased' ORDER BY id DESC LIMIT 1").first<{ detail: string }>();
    expect(JSON.parse(audit!.detail)).toMatchObject({ emailHash: expect.stringMatching(/^[0-9a-f]{64}$/), erased: erased.body });
    expect(await count(env, "SELECT COUNT(*) AS n FROM audit_log WHERE detail LIKE '%riverbend%'")).toBe(0);
  });
});
