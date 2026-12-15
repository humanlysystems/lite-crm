import { describe, expect, it } from "vitest";
import { createLead } from "../src/crm/leads";
import { json, seedUser, sessionAs } from "./helpers";

type Lead = { id: string; name: string; email: string | null; status: string; version: number; owner: { id: string } | null; matchedContactId: string | null };
type Detail = {
  lead: Lead;
  matchedContact: { id: string; name: string } | null;
  suggestedCompany: { id: string; name: string } | null;
  timeline: { kind: string; type?: string; subject?: string; action?: string; detail?: Record<string, unknown> }[];
};

const uniqueEmail = (domain = "lead.example") => `p${crypto.randomUUID().slice(0, 8)}@${domain}`;

describe("creating leads", () => {
  it("creates an open lead owned by the creator", async () => {
    const { env, cookie, user } = await sessionAs("sales");
    const res = await json<{ lead: Lead }>(env, cookie, "POST", "/api/leads", { name: "Halima Rahman", email: uniqueEmail() });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ lead: { status: "new", version: 1, owner: { id: user.id } } });
  });

  it("can be left unassigned", async () => {
    const { env, cookie } = await sessionAs("sales");
    const res = await json<{ lead: Lead }>(env, cookie, "POST", "/api/leads", { name: "Tomás", ownerId: null });
    expect(res.body.lead.owner).toBeNull();
  });

  it("needs a name or an email", async () => {
    const { env, cookie } = await sessionAs("sales");
    expect((await json(env, cookie, "POST", "/api/leads", { phone: "+1" })).status).toBe(400);
  });
});

describe("dedupe", () => {
  const received = (email: string, name: string, message = "") => ({ name, email, phone: "", companyName: "", title: "", message, consent: "", ownerId: null, source: { site: "acmelabs.example", form: "Contact us" } });

  it("folds a second submission from a form within 24 hours into the open lead", async () => {
    const { env, cookie } = await sessionAs("sales");
    const email = uniqueEmail();
    const first = await json<{ lead: Lead }>(env, cookie, "POST", "/api/leads", { name: "Omar", email });
    const again = await createLead(env.DB, received(email.toUpperCase(), "Omar H", "Any news?"), null);
    expect(again).toEqual({ leadId: first.body.lead.id, deduped: true });
    const detail = await json<Detail>(env, cookie, "GET", `/api/leads/${first.body.lead.id}`);
    expect(detail.body.timeline).toContainEqual(expect.objectContaining({ kind: "activity", type: "note", subject: "Submitted again via acmelabs.example Contact us" }));
  });

  it("makes a new lead every time one is typed in by hand, even with the same email", async () => {
    const { env, cookie } = await sessionAs("sales");
    const email = uniqueEmail();
    const first = await json<{ lead: Lead }>(env, cookie, "POST", "/api/leads", { name: "Omar", email });
    const second = await json<{ lead: Lead }>(env, cookie, "POST", "/api/leads", { name: "Omar, second project", email: email.toUpperCase() });
    expect(second.status).toBe(201);
    expect(second.body.lead.id).not.toBe(first.body.lead.id);
    expect(second.body.lead.email).toBe(email);
    const count = await env.DB.prepare("SELECT COUNT(*) AS n FROM leads WHERE email = ?").bind(email).first<{ n: number }>();
    expect(count?.n).toBe(2);
  });

  it("makes a new lead from a form when the earlier one is closed or older than 24 hours", async () => {
    const { env, cookie } = await sessionAs("sales");
    const email = uniqueEmail();
    const first = (await json<{ lead: Lead }>(env, cookie, "POST", "/api/leads", { name: "Jonas", email })).body.lead;
    await env.DB.prepare("UPDATE leads SET created_at = '2020-01-01T00:00:00.000Z' WHERE id = ?").bind(first.id).run();
    expect((await createLead(env.DB, received(email, "Jonas"), null)).deduped).toBe(false);

    const email2 = uniqueEmail();
    const closed = (await json<{ lead: Lead }>(env, cookie, "POST", "/api/leads", { name: "Ethan", email: email2 })).body.lead;
    await json(env, cookie, "PATCH", `/api/leads/${closed.id}`, { status: "disqualified", version: 1 });
    expect((await createLead(env.DB, received(email2, "Ethan"), null)).deduped).toBe(false);
  });

  it("links a lead whose email belongs to a contact, without merging", async () => {
    const { env, cookie } = await sessionAs("sales");
    const email = uniqueEmail();
    const contact = (await json<{ contact: { id: string } }>(env, cookie, "POST", "/api/contacts", { firstName: "Halima", lastName: "Rahman", email })).body.contact;
    const lead = (await json<{ lead: Lead }>(env, cookie, "POST", "/api/leads", { name: "H. Rahman", email })).body.lead;
    expect(lead.matchedContactId).toBe(contact.id);
    const detail = await json<Detail>(env, cookie, "GET", `/api/leads/${lead.id}`);
    expect(detail.body.matchedContact).toMatchObject({ id: contact.id, name: "Halima Rahman" });
    const contacts = await env.DB.prepare("SELECT COUNT(*) AS n FROM contacts WHERE email = ?").bind(email).first<{ n: number }>();
    expect(contacts!.n).toBe(1);
  });

  it("suggests the company whose domain matches the email, but never for free mail", async () => {
    const { env, cookie } = await sessionAs("sales");
    const domain = `${crypto.randomUUID().slice(0, 8)}.example`;
    const company = (await json<{ company: { id: string } }>(env, cookie, "POST", "/api/companies", { name: "Kessler AG", domain })).body.company;
    const lead = (await json<{ lead: Lead }>(env, cookie, "POST", "/api/leads", { name: "J", email: uniqueEmail(domain) })).body.lead;
    expect((await json<Detail>(env, cookie, "GET", `/api/leads/${lead.id}`)).body.suggestedCompany).toMatchObject({ id: company.id });

    const free = (await json<{ lead: Lead }>(env, cookie, "POST", "/api/leads", { name: "G", email: uniqueEmail("gmail.com") })).body.lead;
    expect((await json<Detail>(env, cookie, "GET", `/api/leads/${free.id}`)).body.suggestedCompany).toBeNull();
  });
});

describe("listing leads", () => {
  it("filters open, unassigned and all, and counts them", async () => {
    const { env, cookie } = await sessionAs("admin");
    await env.DB.prepare("DELETE FROM activities").run();
    await env.DB.prepare("DELETE FROM leads").run();
    await json(env, cookie, "POST", "/api/leads", { name: "Mine" });
    await json(env, cookie, "POST", "/api/leads", { name: "Nobody's", ownerId: null });
    const closed = (await json<{ lead: Lead }>(env, cookie, "POST", "/api/leads", { name: "Closed" })).body.lead;
    await json(env, cookie, "PATCH", `/api/leads/${closed.id}`, { status: "disqualified", version: 1 });

    const names = async (q: string) => (await json<{ leads: Lead[] }>(env, cookie, "GET", `/api/leads${q}`)).body.leads.map((l) => l.name);
    expect(await names("")).toEqual(["Nobody's", "Mine"]);
    expect(await names("?view=unassigned")).toEqual(["Nobody's"]);
    expect(await names("?view=all")).toEqual(["Closed", "Nobody's", "Mine"]);
    expect(await names("?owner=me")).toEqual(["Mine"]);
    expect((await json(env, cookie, "GET", "/api/leads/counts")).body).toEqual({ open: 2, unassigned: 1 });
    expect((await json(env, cookie, "GET", "/api/leads?view=hot")).status).toBe(400);
  });

  it("pages with a cursor", async () => {
    const { env, cookie } = await sessionAs("admin");
    await env.DB.prepare("DELETE FROM activities").run();
    await env.DB.prepare("DELETE FROM leads").run();
    const now = new Date().toISOString();
    const inserts = Array.from({ length: 52 }, (_, i) =>
      env.DB.prepare("INSERT INTO leads (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)").bind(`L${String(i).padStart(3, "0")}`, `Lead ${i}`, now, now),
    );
    await env.DB.batch(inserts);
    const first = await json<{ leads: Lead[]; nextCursor: string | null }>(env, cookie, "GET", "/api/leads");
    expect(first.body.leads).toHaveLength(50);
    expect(first.body.nextCursor).toBe("L002");
    const second = await json<{ leads: Lead[]; nextCursor: string | null }>(env, cookie, "GET", `/api/leads?cursor=${first.body.nextCursor}`);
    expect(second.body.leads.map((l) => l.id)).toEqual(["L001", "L000"]);
    expect(second.body.nextCursor).toBeNull();
  });
});

describe("editing leads", () => {
  it("changes status and records it on the timeline", async () => {
    const { env, cookie } = await sessionAs("sales", { name: "Sam" });
    const lead = (await json<{ lead: Lead }>(env, cookie, "POST", "/api/leads", { name: "Priya" })).body.lead;
    const res = await json<{ lead: Lead }>(env, cookie, "PATCH", `/api/leads/${lead.id}`, { status: "working", version: 1 });
    expect(res.body.lead).toMatchObject({ status: "working", version: 2 });
    const detail = await json<Detail>(env, cookie, "GET", `/api/leads/${lead.id}`);
    expect(detail.body.timeline.find((e) => e.action === "lead.updated")).toMatchObject({ kind: "event", detail: { status: { from: "new", to: "working" } } });
  });

  it("records the form and the rule's owner on a received lead, for the timeline's two lines", async () => {
    const { env, cookie } = await sessionAs("admin");
    const aisha = await seedUser(env, { role: "sales", name: "Aisha" });
    const base = { email: uniqueEmail(), phone: "", companyName: "", title: "", message: "", consent: "" };
    const { leadId } = await createLead(env.DB, { ...base, name: "Halima", ownerId: aisha.id, source: { site: "acmelabs.example", form: "demo request" } }, null);
    const detail = await json<Detail>(env, cookie, "GET", `/api/leads/${leadId}`);
    const created = detail.body.timeline.find((e) => e.action === "lead.created");
    expect(created!.detail).toMatchObject({ via: "acmelabs.example", form: "demo request", owner: { from: null, to: aisha.id, toName: "Aisha" } });
  });

  it("names the people in an owner change", async () => {
    const { env, cookie } = await sessionAs("admin");
    const alex = await seedUser(env, { role: "sales", name: "Alex" });
    const lead = (await json<{ lead: Lead }>(env, cookie, "POST", "/api/leads", { name: "Grace", ownerId: null })).body.lead;
    await json(env, cookie, "PATCH", `/api/leads/${lead.id}`, { ownerId: alex.id, version: 1 });
    const detail = await json<Detail>(env, cookie, "GET", `/api/leads/${lead.id}`);
    const ownerEvent = detail.body.timeline.find((e) => e.action === "lead.updated");
    expect(ownerEvent!.detail).toMatchObject({ owner: { from: null, to: alex.id, toName: "Alex" } });
  });

  it("lets Sales claim an unassigned lead but not take someone else's", async () => {
    const { env, cookie, user } = await sessionAs("sales");
    const other = await seedUser(env, { role: "sales" });
    const free = (await json<{ lead: Lead }>(env, cookie, "POST", "/api/leads", { name: "Free", ownerId: null })).body.lead;
    expect((await json(env, cookie, "PATCH", `/api/leads/${free.id}`, { ownerId: user.id, version: 1 })).status).toBe(200);
    await env.DB.prepare("UPDATE leads SET owner_id = ? WHERE id = ?").bind(other.id, free.id).run();
    expect((await json(env, cookie, "PATCH", `/api/leads/${free.id}`, { ownerId: user.id, version: 2 })).status).toBe(403);
  });

  it("refuses a stale version and leaves no audit row", async () => {
    const { env, cookie } = await sessionAs("sales");
    const lead = (await json<{ lead: Lead }>(env, cookie, "POST", "/api/leads", { name: "Fatima" })).body.lead;
    await json(env, cookie, "PATCH", `/api/leads/${lead.id}`, { name: "Fatima A", version: 1 });
    const stale = await json<{ error: { code: string } }>(env, cookie, "PATCH", `/api/leads/${lead.id}`, { name: "Fatima B", version: 1 });
    expect(stale.status).toBe(409);
    expect(stale.body.error.code).toBe("stale");
    const audits = await env.DB.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'lead.updated' AND object_id = ?").bind(lead.id).first<{ n: number }>();
    expect(audits!.n).toBe(1);
  });

  it("two edits from the same version at once: exactly one wins", async () => {
    const { env, cookie } = await sessionAs("sales");
    const lead = (await json<{ lead: Lead }>(env, cookie, "POST", "/api/leads", { name: "Race" })).body.lead;
    const results = await Promise.all([
      json(env, cookie, "PATCH", `/api/leads/${lead.id}`, { status: "working", version: 1 }),
      json(env, cookie, "PATCH", `/api/leads/${lead.id}`, { status: "qualified", version: 1 }),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
  });

  it("will not set converted by hand, and a converted lead is read-only", async () => {
    const { env, cookie } = await sessionAs("sales");
    const lead = (await json<{ lead: Lead }>(env, cookie, "POST", "/api/leads", { name: "Brooks" })).body.lead;
    expect((await json(env, cookie, "PATCH", `/api/leads/${lead.id}`, { status: "converted", version: 1 })).status).toBe(400);
    await env.DB.prepare("UPDATE leads SET status = 'converted' WHERE id = ?").bind(lead.id).run();
    expect((await json(env, cookie, "PATCH", `/api/leads/${lead.id}`, { name: "X", version: 1 })).status).toBe(409);
    expect((await json(env, cookie, "POST", `/api/leads/${lead.id}/archive`, { version: 1 })).status).toBe(409);
  });

  it("re-matches the contact when the email changes", async () => {
    const { env, cookie } = await sessionAs("sales");
    const email = uniqueEmail();
    const contact = (await json<{ contact: { id: string } }>(env, cookie, "POST", "/api/contacts", { firstName: "Kim", email })).body.contact;
    const lead = (await json<{ lead: Lead }>(env, cookie, "POST", "/api/leads", { name: "Kim" })).body.lead;
    const res = await json<{ lead: Lead }>(env, cookie, "PATCH", `/api/leads/${lead.id}`, { email, version: 1 });
    expect(res.body.lead.matchedContactId).toBe(contact.id);
  });

  it("archives and restores", async () => {
    const { env, cookie } = await sessionAs("sales");
    const lead = (await json<{ lead: Lead }>(env, cookie, "POST", "/api/leads", { name: "Spam" })).body.lead;
    expect((await json(env, cookie, "POST", `/api/leads/${lead.id}/archive`, { version: 1 })).status).toBe(200);
    expect((await json(env, cookie, "POST", `/api/leads/${lead.id}/archive`, { version: 2 })).status).toBe(409);
    expect((await json(env, cookie, "PATCH", `/api/leads/${lead.id}`, { name: "X", version: 2 })).status).toBe(409);
    expect((await json(env, cookie, "POST", `/api/leads/${lead.id}/restore`, { version: 2 })).status).toBe(200);
  });
});
