import { afterEach, describe, expect, it } from "vitest";
import { handleJobs, type Job } from "../src/jobs/queue";
import { call, json, seedUser, sessionAs, signIn } from "./helpers";

/**
 * Lead teams (migration 0024): people who work a lead with its owner, under the same rules as deal teams. With
 * "Sales see only own records" on, a team member sees and works the lead as its owner does. Storage is shared in
 * this file, so the switch is turned back off after every test.
 */
afterEach(async () => {
  const { env } = await sessionAs("admin");
  await env.DB.prepare("DELETE FROM settings WHERE key IN ('own_records_only', 'related_records_of_others')").run();
});

interface TeamLead {
  id: string;
  version: number;
  status: string;
  owner: { id: string } | null;
  ownerRole: string | null;
  team: { id: string; role: string }[];
}

/** An Admin, a lead owned by one Sales rep, and a second signed-in rep, with own-records on. */
async function ownerAndRep() {
  const admin = await sessionAs("admin");
  const owner = await seedUser(admin.env, { role: "sales" });
  const rep = await seedUser(admin.env, { role: "sales", name: "Jordan Lee" });
  const repCookie = await signIn(admin.env, admin.sent, rep.email);
  const created = await json<{ lead: TeamLead }>(admin.env, admin.cookie, "POST", "/api/leads", { name: "Nora Hunt", email: `nora.${crypto.randomUUID()}@riverbend.example`, ownerId: owner.id });
  expect(created.status).toBe(201);
  expect((await json(admin.env, admin.cookie, "PUT", "/api/settings/general", { ownRecordsOnly: true })).status).toBe(200);
  return { env: admin.env, admin, owner, rep: { ...rep, name: "Jordan Lee", cookie: repCookie }, leadId: created.body.lead.id };
}

const addToTeam = (s: { env: Env; cookie: string }, leadId: string, userId: string) => json<{ lead: TeamLead | null }>(s.env, s.cookie, "PUT", `/api/leads/${leadId}/team/${userId}`);
const loadLead = async (s: { env: Env; cookie: string }, leadId: string) => (await json<{ lead: TeamLead }>(s.env, s.cookie, "GET", `/api/leads/${leadId}`)).body.lead;

describe("lead teams", () => {
  it("a team member sees, lists and works the lead; before joining they get 404", async () => {
    const { env, admin, owner, rep, leadId } = await ownerAndRep();
    expect((await json(env, rep.cookie, "GET", `/api/leads/${leadId}`)).status).toBe(404);
    const hidden = await json<{ leads: { id: string }[] }>(env, rep.cookie, "GET", "/api/search?q=Nora");
    expect(hidden.body.leads.map((l) => l.id)).not.toContain(leadId);

    const added = await addToTeam(admin, leadId, rep.id);
    expect(added.status).toBe(200);
    expect(added.body.lead?.team.map((m) => m.id)).toEqual([rep.id]);
    expect(added.body.lead?.ownerRole).toBe("sales");
    expect(added.body.lead?.owner?.id).toBe(owner.id);

    const detail = await json<{ lead: TeamLead; timeline: { action?: string; detail?: { memberName?: string } }[] }>(env, rep.cookie, "GET", `/api/leads/${leadId}`);
    expect(detail.status).toBe(200);
    expect(detail.body.timeline.find((e) => e.action === "lead.team_added")?.detail?.memberName).toBe(rep.name);

    const list = await json<{ leads: { id: string }[] }>(env, rep.cookie, "GET", "/api/leads");
    expect(list.body.leads.map((l) => l.id)).toContain(leadId);
    const mine = await json<{ leads: { id: string }[] }>(env, rep.cookie, "GET", "/api/leads?owner=me");
    expect(mine.body.leads.map((l) => l.id)).toContain(leadId);
    const found = await json<{ leads: { id: string }[] }>(env, rep.cookie, "GET", "/api/search?q=Nora");
    expect(found.body.leads.map((l) => l.id)).toContain(leadId);
    const counts = await json<{ open: number }>(env, rep.cookie, "GET", "/api/leads/counts");
    expect(counts.body.open).toBeGreaterThanOrEqual(1);

    // Working it: a note and a status change go in, as for the owner.
    expect((await json(env, rep.cookie, "POST", "/api/activities", { type: "note", body: "Called them", leadId })).status).toBe(201);
    expect((await json(env, rep.cookie, "PATCH", `/api/leads/${leadId}`, { version: detail.body.lead.version, status: "working" })).status).toBe(200);
  });

  it("a team member may tick the owner's task on the lead", async () => {
    const { env, owner, rep, admin, leadId } = await ownerAndRep();
    const ownerCookie = await signIn(env, admin.sent, owner.email);
    const task = await json<{ activity: { id: string } }>(env, ownerCookie, "POST", "/api/activities", { type: "task", subject: "Send quote", leadId });
    expect(task.status).toBe(201);
    expect((await json(env, rep.cookie, "PATCH", `/api/activities/${task.body.activity.id}`, { done: true })).status).toBe(404);
    await addToTeam(admin, leadId, rep.id);
    expect((await json(env, rep.cookie, "PATCH", `/api/activities/${task.body.activity.id}`, { done: true })).status).toBe(200);
  });

  it("refuses the owner, people who don't work leads, and converted or archived leads", async () => {
    const { env, admin, owner, rep, leadId } = await ownerAndRep();
    const viewer = await seedUser(env, { role: "viewer" });
    const accounts = await seedUser(env, { role: "accounts" });
    expect((await addToTeam(admin, leadId, owner.id)).body).toMatchObject({ error: { code: "already_owner" } });
    expect((await addToTeam(admin, leadId, viewer.id)).body).toMatchObject({ error: { code: "invalid_team_member" } });
    expect((await addToTeam(admin, leadId, accounts.id)).body).toMatchObject({ error: { code: "invalid_team_member" } });
    const rows = await env.DB.prepare("SELECT COUNT(*) AS n FROM lead_team WHERE lead_id = ?").bind(leadId).first<{ n: number }>();
    expect(rows?.n).toBe(0);

    await env.DB.prepare("UPDATE leads SET archived_at = ? WHERE id = ?").bind(new Date().toISOString(), leadId).run();
    expect((await addToTeam(admin, leadId, rep.id)).status).toBe(409);
    await env.DB.prepare("UPDATE leads SET archived_at = NULL, status = 'converted' WHERE id = ?").bind(leadId).run();
    expect((await addToTeam(admin, leadId, rep.id)).status).toBe(409);
    expect((await json(env, admin.cookie, "DELETE", `/api/leads/${leadId}/team/${rep.id}`)).status).toBe(409);
  });

  it("an unassigned lead can have a team and stays under Unassigned", async () => {
    const { env, admin, rep } = await ownerAndRep();
    const created = await json<{ lead: TeamLead }>(env, admin.cookie, "POST", "/api/leads", { name: "Owen Graham", ownerId: null });
    const added = await addToTeam(admin, created.body.lead.id, rep.id);
    expect(added.body.lead?.owner).toBeNull();
    expect(added.body.lead?.team.map((m) => m.id)).toEqual([rep.id]);
    const unassigned = await json<{ leads: { id: string }[] }>(env, rep.cookie, "GET", "/api/leads?view=unassigned");
    expect(unassigned.body.leads.map((l) => l.id)).toContain(created.body.lead.id);
  });

  it("changing the owner keeps the old owner on the team, takes the new one off it, and tells the rest of the team", async () => {
    const { env, admin, owner, rep, leadId } = await ownerAndRep();
    const third = await seedUser(env, { role: "sales", email: `third.${crypto.randomUUID()}@team.example` });
    await addToTeam(admin, leadId, rep.id);
    await addToTeam(admin, leadId, third.id);
    admin.jobs.length = 0;
    const before = await loadLead(admin, leadId);
    const moved = await json<{ lead: TeamLead }>(env, admin.cookie, "PATCH", `/api/leads/${leadId}`, { version: before.version, ownerId: rep.id });
    expect(moved.status).toBe(200);
    expect(moved.body.lead.owner?.id).toBe(rep.id);
    expect(moved.body.lead.team.map((m) => m.id).sort()).toEqual([owner.id, third.id].sort());

    const job = admin.jobs.find((j) => j.type === "notify.lead_team_owner_changed");
    expect(job).toEqual({ type: "notify.lead_team_owner_changed", leadId, ownerId: rep.id, actorId: admin.user.id });
    const mailsBefore = admin.sent.length;
    await handleJobs({ queue: "lite-crm-jobs", messages: [{ id: "m", body: job!, attempts: 1, timestamp: new Date(), ack() {}, retry() {} }], ackAll() {}, retryAll() {} } as unknown as MessageBatch<Job>, env);
    const mails = admin.sent.slice(mailsBefore);
    expect(mails.map((m) => m.to).sort()).toEqual([owner.email, third.email].sort());
    expect(mails[0]!.subject).toBe("New owner: Nora Hunt");
    expect(mails[0]!.text).toContain("is now Jordan Lee's lead");
  });

  it("the person who changes the owner gets no team email", async () => {
    const { env, admin, owner, rep, leadId } = await ownerAndRep();
    const manager = await seedUser(env, { role: "manager", email: `lead.${crypto.randomUUID()}@team.example` });
    await addToTeam(admin, leadId, manager.id);
    const managerCookie = await signIn(env, admin.sent, manager.email);
    admin.jobs.length = 0;
    const before = await loadLead({ env, cookie: managerCookie }, leadId);
    // A Manager on the team hands the lead to the rep: the old owner hears about it, the Manager made the change.
    expect((await json(env, managerCookie, "PATCH", `/api/leads/${leadId}`, { version: before.version, ownerId: rep.id })).status).toBe(200);
    const job = admin.jobs.find((j) => j.type === "notify.lead_team_owner_changed")!;
    const mailsBefore = admin.sent.length;
    await handleJobs({ queue: "lite-crm-jobs", messages: [{ id: "m", body: job, attempts: 1, timestamp: new Date(), ack() {}, retry() {} }], ackAll() {}, retryAll() {} } as unknown as MessageBatch<Job>, env);
    expect(admin.sent.slice(mailsBefore).map((m) => m.to)).toEqual([owner.email]);
  });

  it("converting makes the lead's team the deal's team, less the deal's owner", async () => {
    const { env, admin, owner, rep, leadId } = await ownerAndRep();
    await addToTeam(admin, leadId, rep.id);
    const lead = await loadLead(admin, leadId);
    const result = await json<{ dealId: string }>(env, rep.cookie, "POST", `/api/leads/${leadId}/convert`, {
      version: lead.version,
      contact: { mode: "new" },
      company: { mode: "none" },
      deal: { name: "Riverbend fleet" },
    });
    expect(result.status).toBe(200);
    const deal = await json<{ deal: { owner: { id: string }; team: { id: string }[] } }>(env, rep.cookie, "GET", `/api/deals/${result.body.dealId}`);
    expect(deal.status).toBe(200);
    expect(deal.body.deal.owner.id).toBe(owner.id);
    expect(deal.body.deal.team.map((m) => m.id)).toEqual([rep.id]);
  });

  it("a rep who takes themself off a lead they only saw through the team gets { lead: null }", async () => {
    const { env, admin, rep, leadId } = await ownerAndRep();
    await addToTeam(admin, leadId, rep.id);
    const left = await json<{ lead: TeamLead | null }>(env, rep.cookie, "DELETE", `/api/leads/${leadId}/team/${rep.id}`);
    expect(left.status).toBe(200);
    expect(left.body.lead).toBeNull();
    expect((await json(env, rep.cookie, "GET", `/api/leads/${leadId}`)).status).toBe(404);
    const audit = await env.DB.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE object_id = ? AND action = 'lead.team_removed'").bind(leadId).first<{ n: number }>();
    expect(audit?.n).toBe(1);
  });

  it("turning someone off, or moving them to a role that doesn't work leads, takes them off every lead team", async () => {
    const { env, admin, rep, leadId } = await ownerAndRep();
    const second = await seedUser(env, { role: "sales" });
    await addToTeam(admin, leadId, rep.id);
    await addToTeam(admin, leadId, second.id);
    expect((await json(env, admin.cookie, "PATCH", `/api/users/${rep.id}`, { active: false })).status).toBe(200);
    expect((await json(env, admin.cookie, "PATCH", `/api/users/${second.id}`, { role: "viewer" })).status).toBe(200);
    const rows = await env.DB.prepare("SELECT COUNT(*) AS n FROM lead_team WHERE lead_id = ?").bind(leadId).first<{ n: number }>();
    expect(rows?.n).toBe(0);
  });

  it("the leads export lists the team beside the owner", async () => {
    const { env, admin, rep, leadId } = await ownerAndRep();
    await addToTeam(admin, leadId, rep.id);
    const csv = await (await call(env, "GET", "/api/export/leads", { cookie: admin.cookie })).text();
    const header = csv.split("\n")[0]!.split(",");
    expect(header[header.indexOf("Owner") + 1]).toBe("Team");
    expect(csv).toContain(rep.email);
  });
});
