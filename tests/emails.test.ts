import { describe, expect, it } from "vitest";
import { EMAILS_PER_DAY } from "../src/crm/emails";
import { factsSeenBy, subjectFacts } from "../src/documents/repo";
import { json, seedUser, sessionAs, signIn } from "./helpers";

type Err = { error: { code: string; message: string } };
type Template = { id: string; name: string; subject: string; body: string; canEdit: boolean; author: { id: string } | null };
type Timeline = { timeline: { kind: string; type?: string; subject?: string; sentTo?: { name: string; email: string } | null }[] };

const AFTER_DEMO = {
  name: "After the demo",
  subject: "Thanks for your time today, {{client.first_name}}",
  body: "Hi {{client.first_name}},\n\nThanks for walking us through {{client.company}}'s fleet. {{deal.name}}\n\n{{sender.name}}\n{{company.name}}",
};

async function newTemplate(env: Env, cookie: string, body: Record<string, unknown> = AFTER_DEMO) {
  const res = await json<{ template: Template }>(env, cookie, "POST", "/api/email-templates", body);
  expect(res.status).toBe(201);
  return res.body.template;
}

async function newLead(env: Env, cookie: string, body: Record<string, unknown> = {}) {
  const res = await json<{ lead: { id: string; version: number } }>(env, cookie, "POST", "/api/leads", {
    name: "Nora Hunt",
    email: `nora-${crypto.randomUUID().slice(0, 8)}@riverbendauto.example`,
    companyName: "Riverbend Auto",
    ...body,
  });
  expect(res.status).toBe(201);
  return res.body.lead;
}

const send = (env: Env, cookie: string, body: Record<string, unknown>) => json<Err & { activity: { id: string } }>(env, cookie, "POST", "/api/emails", body);

describe("email templates", () => {
  it("are shared with the team; only the author or an Admin changes one", async () => {
    const { env, cookie, sent } = await sessionAs("sales", { name: "Marco Neri" });
    const template = await newTemplate(env, cookie);
    expect(template).toMatchObject({ name: "After the demo", canEdit: true });

    const other = await seedUser(env, { role: "sales" });
    const otherCookie = await signIn(env, sent, other.email);
    const list = await json<{ templates: Template[] }>(env, otherCookie, "GET", "/api/email-templates");
    expect(list.body.templates.find((t) => t.id === template.id)).toMatchObject({ canEdit: false, subject: AFTER_DEMO.subject });
    expect((await json(env, otherCookie, "PATCH", `/api/email-templates/${template.id}`, { name: "Mine now" })).status).toBe(403);
    expect((await json(env, otherCookie, "DELETE", `/api/email-templates/${template.id}`)).status).toBe(403);

    const admin = await seedUser(env, { role: "admin" });
    const adminCookie = await signIn(env, sent, admin.email);
    expect((await json(env, adminCookie, "PATCH", `/api/email-templates/${template.id}`, { name: "After a demo" })).status).toBe(200);
    expect((await json(env, adminCookie, "DELETE", `/api/email-templates/${template.id}`)).status).toBe(200);
  });

  it("are not for Viewers, who can't send either", async () => {
    const { env, cookie } = await sessionAs("viewer");
    expect((await json(env, cookie, "GET", "/api/email-templates")).status).toBe(403);
    expect((await send(env, cookie, { kind: "lead", id: "x", to: "x", subject: "Hi", body: "Hi" })).status).toBe(403);
  });
});

describe("sending email from a record", () => {
  it("fills a template for a lead, sends it with replies to the sender, and adds it to the timeline", async () => {
    const { env, cookie, sent, user } = await sessionAs("sales", { name: "Marco Neri" });
    await env.DB.prepare("INSERT INTO settings (key, value, updated_at) VALUES ('company_name', 'Acme Fleet', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .bind(new Date().toISOString())
      .run();
    const lead = await newLead(env, cookie);
    const template = await newTemplate(env, cookie);

    const recipients = await json<{ recipients: { id: string; name: string; email: string }[] }>(env, cookie, "GET", `/api/emails/recipients?kind=lead&id=${lead.id}`);
    expect(recipients.body.recipients).toEqual([expect.objectContaining({ id: lead.id, name: "Nora Hunt" })]);
    const to = recipients.body.recipients[0]!;

    const filled = await json<{ subject: string; body: string }>(env, cookie, "POST", "/api/emails/fill", { kind: "lead", id: lead.id, to: to.id, templateId: template.id });
    expect(filled.body.subject).toBe("Thanks for your time today, Nora");
    // Deal name has no value on a lead, so it stays for the sender to type over.
    expect(filled.body.body).toBe("Hi Nora,\n\nThanks for walking us through Riverbend Auto's fleet. {{deal.name}}\n\nMarco Neri\nAcme Fleet");

    const blocked = await send(env, cookie, { kind: "lead", id: lead.id, to: to.id, subject: filled.body.subject, body: filled.body.body });
    expect(blocked.status).toBe(400);
    expect(blocked.body.error).toMatchObject({ code: "unfilled_fields", message: "Fill in {{deal.name}} before sending." });

    const mailsBefore = sent.length;
    const body = filled.body.body.replace(" {{deal.name}}", "");
    const ok = await send(env, cookie, { kind: "lead", id: lead.id, to: to.id, subject: filled.body.subject, body });
    expect(ok.status).toBe(201);
    expect(sent.slice(mailsBefore)).toEqual([
      expect.objectContaining({ from: { email: env.MAIL_FROM, name: "Marco Neri, Acme Fleet" }, replyTo: user.email, to: to.email, subject: "Thanks for your time today, Nora", text: body }),
    ]);

    const detail = await json<Timeline>(env, cookie, "GET", `/api/leads/${lead.id}`);
    expect(detail.body.timeline[0]).toMatchObject({ kind: "activity", type: "email", subject: "Thanks for your time today, Nora", sentTo: { name: "Nora Hunt", email: to.email } });

    // What went out stays as it went out.
    expect((await json(env, cookie, "PATCH", `/api/activities/${ok.body.activity.id}`, { body: "Something else" })).status).toBe(409);
  });

  it("sends from a deal to one of its contacts and shows it on the contact too", async () => {
    const { env, cookie } = await sessionAs("sales");
    const nora = await json<{ contact: { id: string } }>(env, cookie, "POST", "/api/contacts", { firstName: "Nora", lastName: "Hunt", email: "nora@riverbendauto.example" });
    const stranger = await json<{ contact: { id: string } }>(env, cookie, "POST", "/api/contacts", { firstName: "Owen", email: "owen@harborview.example" });
    const deal = await json<{ deal: { id: string } }>(env, cookie, "POST", "/api/deals", { name: "Riverbend fleet renewal", amount: 100, primaryContactId: nora.body.contact.id });
    const dealId = deal.body.deal.id;

    const recipients = await json<{ recipients: { id: string }[] }>(env, cookie, "GET", `/api/emails/recipients?kind=deal&id=${dealId}`);
    expect(recipients.body.recipients.map((r) => r.id)).toEqual([nora.body.contact.id]);
    expect((await send(env, cookie, { kind: "deal", id: dealId, to: stranger.body.contact.id, subject: "Hi", body: "Hi" })).body.error.code).toBe("no_recipient");

    expect((await send(env, cookie, { kind: "deal", id: dealId, to: nora.body.contact.id, subject: "Your proposal", body: "Hi Nora" })).status).toBe(201);
    const onContact = await json<Timeline>(env, cookie, "GET", `/api/contacts/${nora.body.contact.id}`);
    expect(onContact.body.timeline.find((e) => e.type === "email")).toMatchObject({ subject: "Your proposal", sentTo: { email: "nora@riverbendauto.example" } });
  });

  it("stops at the daily limit, counting sends and not mail that sync logged", async () => {
    const { env, cookie, user } = await sessionAs("sales");
    const lead = await newLead(env, cookie);
    const now = new Date().toISOString();
    // Synced mail carries created_by and sent_to like a sent email, but it was read, not sent.
    await env.DB.batch(
      Array.from({ length: EMAILS_PER_DAY }, (_, i) =>
        env.DB.prepare("INSERT INTO activities (id, type, subject, body, lead_id, sent_to, created_at, updated_at, created_by, synced_from) VALUES (?, 'email', 'Hi', 'Hi', ?, 'x@y.example', ?, ?, ?, 'google')").bind(
          `synced-${i}-${user.id}`,
          lead.id,
          now,
          now,
          user.id,
        ),
      ),
    );
    expect((await send(env, cookie, { kind: "lead", id: lead.id, to: lead.id, subject: "Hi", body: "Hi" })).status).toBe(201);
    await env.DB.batch(
      Array.from({ length: EMAILS_PER_DAY }, (_, i) => env.DB.prepare("INSERT INTO mail_sends (id, user_id, kind, at) VALUES (?, ?, 'invoice', ?)").bind(`limit-${i}-${user.id}`, user.id, now)),
    );
    const res = await send(env, cookie, { kind: "lead", id: lead.id, to: lead.id, subject: "Hi", body: "Hi" });
    expect(res.status).toBe(429);
    expect(res.body.error.code).toBe("daily_limit");
  });

  it("refuses archived records and records the sender can't see", async () => {
    const { env, cookie, sent } = await sessionAs("sales");
    const lead = await newLead(env, cookie);
    expect((await json(env, cookie, "POST", `/api/leads/${lead.id}/archive`, { version: lead.version })).status).toBe(200);
    expect((await send(env, cookie, { kind: "lead", id: lead.id, to: lead.id, subject: "Hi", body: "Hi" })).status).toBe(409);

    // Under own records only, another rep's lead is out of reach: 404, as everywhere else.
    const admin = await seedUser(env, { role: "admin" });
    const adminCookie = await signIn(env, sent, admin.email);
    expect((await json(env, adminCookie, "PUT", "/api/settings/general", { ownRecordsOnly: true })).status).toBe(200);
    try {
      const theirs = await newLead(env, cookie);
      const rep = await seedUser(env, { role: "sales" });
      const repCookie = await signIn(env, sent, rep.email);
      expect((await json(env, repCookie, "GET", `/api/emails/recipients?kind=lead&id=${theirs.id}`)).status).toBe(404);
      expect((await send(env, repCookie, { kind: "lead", id: theirs.id, to: theirs.id, subject: "Hi", body: "Hi" })).status).toBe(404);
    } finally {
      await env.DB.prepare("DELETE FROM settings WHERE key = 'own_records_only'").run();
    }
  });

  it("lists only the company's people the sender may see", async () => {
    const { env, cookie, sent } = await sessionAs("sales");
    const admin = await seedUser(env, { role: "admin" });
    const adminCookie = await signIn(env, sent, admin.email);
    const rep = await seedUser(env, { role: "sales" });
    const repCookie = await signIn(env, sent, rep.email);
    const company = await json<{ company: { id: string } }>(env, repCookie, "POST", "/api/companies", { name: "Harborview Logistics" });
    const companyId = company.body.company.id;
    const mine = await json<{ contact: { id: string } }>(env, repCookie, "POST", "/api/contacts", { firstName: "Ada", email: "ada.cole@harborview.example", companyId });
    // Another rep's contact at the same company, added before records were limited to their owners.
    const theirs = await json<{ contact: { id: string } }>(env, cookie, "POST", "/api/contacts", { firstName: "Owen", email: "owen.price@harborview.example", companyId });
    expect(theirs.status).toBe(201);
    expect((await json(env, adminCookie, "PUT", "/api/settings/general", { ownRecordsOnly: true, relatedRecordsOfOthers: "hidden" })).status).toBe(200);
    try {

      const listed = await json<{ recipients: { id: string }[] }>(env, repCookie, "GET", `/api/emails/recipients?kind=company&id=${companyId}`);
      expect(listed.body.recipients.map((r) => r.id)).toEqual([mine.body.contact.id]);
      const res = await send(env, repCookie, { kind: "company", id: companyId, to: theirs.body.contact.id, subject: "Hi", body: "Hi" });
      expect(res.body.error.code).toBe("no_recipient");
    } finally {
      await env.DB.prepare("DELETE FROM settings WHERE key IN ('own_records_only', 'related_records_of_others')").run();
    }
  });

  it("erases a sent email by the address it went to, after that address changed", async () => {
    const { env, cookie } = await sessionAs("admin");
    const lead = await newLead(env, cookie);
    const oldEmail = (await env.DB.prepare("SELECT email FROM leads WHERE id = ?").bind(lead.id).first<{ email: string }>())!.email;
    expect((await send(env, cookie, { kind: "lead", id: lead.id, to: lead.id, subject: "Hi", body: "Hi Nora" })).status).toBe(201);
    expect((await json(env, cookie, "PATCH", `/api/leads/${lead.id}`, { version: lead.version, email: "nora.new@riverbendauto.example" })).status).toBe(200);

    expect((await json(env, cookie, "POST", "/api/privacy/erase", { email: oldEmail, confirm: oldEmail })).status).toBe(200);
    const left = await env.DB.prepare("SELECT count(*) AS n FROM activities WHERE sent_to = ?").bind(oldEmail).first<{ n: number }>();
    expect(left?.n).toBe(0);
  });
});

describe("a company hidden from the sender", () => {
  it("is never named by a template or a document's merge fields", async () => {
    const { env, cookie: adminCookie, sent } = await sessionAs("admin");
    const rep = await seedUser(env, { role: "sales" });
    const repCookie = await signIn(env, sent, rep.email);
    const company = await json<{ company: { id: string } }>(env, adminCookie, "POST", "/api/companies", { name: "Quarry Lane Freight", address: "12 Quarry Lane" });
    const contact = await json<{ contact: { id: string } }>(env, repCookie, "POST", "/api/contacts", { firstName: "Tess", email: "tess@quarrylane.example", companyId: company.body.company.id });
    expect(contact.status).toBe(201);
    const template = await newTemplate(env, adminCookie);
    expect((await json(env, adminCookie, "PUT", "/api/settings/general", { ownRecordsOnly: true, relatedRecordsOfOthers: "hidden" })).status).toBe(200);
    try {
      const filled = await json<{ body: string }>(env, repCookie, "POST", "/api/emails/fill", { kind: "contact", id: contact.body.contact.id, to: contact.body.contact.id, templateId: template.id });
      expect(filled.status).toBe(200);
      expect(filled.body.body).toContain("{{client.company}}");
      expect(filled.body.body).not.toContain("Quarry Lane Freight");

      const facts = await subjectFacts(env.DB, "contact", contact.body.contact.id);
      expect(facts.values["client.company"]).toBe("Quarry Lane Freight");
      const seen = await factsSeenBy(env.DB, facts, rep.id);
      expect(seen.values).toMatchObject({ "client.company": "", "client.address": "" });
    } finally {
      await env.DB.prepare("DELETE FROM settings WHERE key IN ('own_records_only', 'related_records_of_others')").run();
    }
  });
});
