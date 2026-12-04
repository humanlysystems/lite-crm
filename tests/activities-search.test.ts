import { describe, expect, it } from "vitest";
import { call, json, sessionAs, signIn, seedUser, testEnv } from "./helpers";

type Entry = { kind: string; id: string; type?: string; subject?: string; body?: string; doneAt?: string | null; action?: string };

async function newLead(env: Env, cookie: string, name = "Lead") {
  return (await json<{ lead: { id: string; version: number } }>(env, cookie, "POST", "/api/leads", { name })).body.lead;
}

describe("activities", () => {
  it("adds a note to a lead and shows it on the timeline", async () => {
    const { env, cookie } = await sessionAs("sales");
    const lead = await newLead(env, cookie);
    const res = await json(env, cookie, "POST", "/api/activities", { type: "note", body: "Wants a demo next week", leadId: lead.id });
    expect(res.status).toBe(201);
    const timeline = (await json<{ timeline: Entry[] }>(env, cookie, "GET", `/api/leads/${lead.id}`)).body.timeline;
    expect(timeline[0]).toMatchObject({ kind: "activity", type: "note", body: "Wants a demo next week" });
    // The audit row for writing the note exists but isn't shown twice.
    expect(timeline.filter((e) => e.action === "activity.created")).toHaveLength(0);
  });

  it("works on contacts and companies too", async () => {
    const { env, cookie } = await sessionAs("sales");
    const co = (await json<{ company: { id: string } }>(env, cookie, "POST", "/api/companies", { name: "Lumen" })).body.company;
    const p = (await json<{ contact: { id: string } }>(env, cookie, "POST", "/api/contacts", { firstName: "Tomás" })).body.contact;
    expect((await json(env, cookie, "POST", "/api/activities", { type: "call", subject: "Intro call", companyId: co.id })).status).toBe(201);
    expect((await json(env, cookie, "POST", "/api/activities", { type: "meeting", subject: "Onsite", contactId: p.id })).status).toBe(201);
    const t = (await json<{ timeline: Entry[] }>(env, cookie, "GET", `/api/contacts/${p.id}`)).body.timeline;
    expect(t[0]).toMatchObject({ type: "meeting", subject: "Onsite" });
  });

  it("needs exactly one record, some text, and a due date only on tasks", async () => {
    const { env, cookie } = await sessionAs("sales");
    const lead = await newLead(env, cookie);
    const bad = [
      { type: "note", body: "x" },
      { type: "note", body: "x", leadId: lead.id, companyId: "c" },
      { type: "note", leadId: lead.id },
      { type: "note", body: "x", leadId: lead.id, dueAt: "2027-01-01T09:00:00.000Z" },
      { type: "lunch", body: "x", leadId: lead.id },
    ];
    for (const body of bad) expect((await json(env, cookie, "POST", "/api/activities", body)).status).toBe(400);
    expect((await json(env, cookie, "POST", "/api/activities", { type: "note", body: "x", leadId: "missing" })).status).toBe(404);
  });

  it("ticks a task off and back on", async () => {
    const { env, cookie } = await sessionAs("sales");
    const lead = await newLead(env, cookie);
    const task = (await json<{ activity: { id: string } }>(env, cookie, "POST", "/api/activities", {
      type: "task",
      subject: "Send pricing",
      dueAt: "2027-01-05T09:00:00.000Z",
      leadId: lead.id,
    })).body.activity;
    const done = await json<{ activity: { doneAt: string | null } }>(env, cookie, "PATCH", `/api/activities/${task.id}`, { done: true });
    expect(done.body.activity.doneAt).not.toBeNull();
    const undone = await json<{ activity: { doneAt: string | null } }>(env, cookie, "PATCH", `/api/activities/${task.id}`, { done: false });
    expect(undone.body.activity.doneAt).toBeNull();
  });

  it("only the author or an Admin rewords a note; a note cannot be marked done", async () => {
    const { env, sent, cookie } = await sessionAs("sales");
    const lead = await newLead(env, cookie);
    const note = (await json<{ activity: { id: string } }>(env, cookie, "POST", "/api/activities", { type: "note", body: "mine", leadId: lead.id })).body.activity;
    const other = await seedUser(env, { role: "sales" });
    const otherCookie = await signIn(env, sent, other.email);
    expect((await json(env, otherCookie, "PATCH", `/api/activities/${note.id}`, { body: "theirs" })).status).toBe(403);
    expect((await json(env, otherCookie, "PATCH", `/api/activities/${note.id}`, { done: true })).status).toBe(400);
    expect((await json(env, cookie, "PATCH", `/api/activities/${note.id}`, { body: "mine, edited" })).status).toBe(200);
  });

  it("refuses activity on an archived record", async () => {
    const { env, cookie } = await sessionAs("sales");
    const lead = await newLead(env, cookie);
    await json(env, cookie, "POST", `/api/leads/${lead.id}/archive`, { version: 1 });
    expect((await json(env, cookie, "POST", "/api/activities", { type: "note", body: "x", leadId: lead.id })).status).toBe(409);
  });
});

describe("search", () => {
  it("finds leads, contacts and companies by name, email and domain, and skips archived", async () => {
    const { env, cookie } = await sessionAs("sales");
    const tag = `zq${crypto.randomUUID().slice(0, 6)}`;
    await json(env, cookie, "POST", "/api/leads", { name: `Ana ${tag}` });
    await json(env, cookie, "POST", "/api/contacts", { firstName: "Bo", email: `bo@${tag}.example` });
    const co = (await json<{ company: { id: string } }>(env, cookie, "POST", "/api/companies", { name: "Archived Co", domain: `${tag}.example` })).body.company;
    let res = await json<{ leads: unknown[]; contacts: unknown[]; companies: unknown[] }>(env, cookie, "GET", `/api/search?q=${tag}`);
    expect([res.body.leads.length, res.body.contacts.length, res.body.companies.length]).toEqual([1, 1, 1]);
    await json(env, cookie, "POST", `/api/companies/${co.id}/archive`, { version: 1 });
    res = await json(env, cookie, "GET", `/api/search?q=${tag}`);
    expect(res.body.companies).toHaveLength(0);
  });

  it("takes % and _ literally", async () => {
    const { env, cookie } = await sessionAs("sales");
    await json(env, cookie, "POST", "/api/leads", { name: "Plain name" });
    const res = await json<{ leads: unknown[] }>(env, cookie, "GET", `/api/search?q=${encodeURIComponent("%_")}`);
    expect(res.body.leads).toHaveLength(0);
  });

  it("needs at least two characters", async () => {
    const { env, cookie } = await sessionAs("viewer");
    expect((await json(env, cookie, "GET", "/api/search?q=a")).status).toBe(400);
  });
});

describe("role matrix for CRM routes", () => {
  const writes: [string, string, unknown][] = [
    ["POST", "/api/leads", { name: "X" }],
    ["PATCH", "/api/leads/x", { name: "X", version: 1 }],
    ["POST", "/api/leads/x/archive", { version: 1 }],
    ["POST", "/api/contacts", { firstName: "X" }],
    ["PATCH", "/api/contacts/x", { firstName: "X", version: 1 }],
    ["POST", "/api/contacts/x/restore", { version: 1 }],
    ["POST", "/api/companies", { name: "X" }],
    ["PATCH", "/api/companies/x", { name: "X", version: 1 }],
    ["POST", "/api/activities", { type: "note", body: "x", leadId: "x" }],
    ["PATCH", "/api/activities/x", { done: true }],
  ];
  const reads = ["/api/leads", "/api/leads/counts", "/api/contacts", "/api/companies", "/api/search?q=ab", "/api/directory/users"];

  for (const [method, path, body] of writes) {
    it(`viewer gets 403 on ${method} ${path}`, async () => {
      const { env, cookie } = await sessionAs("viewer");
      expect((await call(env, method, path, { cookie, body })).status).toBe(403);
    });
    it(`signed out gets 401 on ${method} ${path}`, async () => {
      const { env } = testEnv();
      expect((await call(env, method, path, { body })).status).toBe(401);
    });
  }
  for (const path of reads) {
    it(`viewer reads ${path}`, async () => {
      const { env, cookie } = await sessionAs("viewer");
      expect((await call(env, "GET", path, { cookie })).status).toBe(200);
    });
    it(`signed out gets 401 on GET ${path}`, async () => {
      const { env } = testEnv();
      expect((await call(env, "GET", path)).status).toBe(401);
    });
  }
});
