import { describe, expect, it } from "vitest";
import { handleJobs, type Job } from "../src/jobs/queue";
import { json, seedUser, sessionAs, signIn } from "./helpers";

type Session = Awaited<ReturnType<typeof sessionAs>>;
interface Outcome {
  changed: number;
  changedIds: string[];
  skipped: { reason: string; count: number }[];
}
interface Err {
  error: { code: string; message: string };
}

const bulk = (s: Session, body: unknown) => json<Outcome & Err>(s.env, s.cookie, "POST", "/api/bulk", body);

async function lead(s: Session, body: Record<string, unknown>): Promise<string> {
  return (await json<{ lead: { id: string } }>(s.env, s.cookie, "POST", "/api/leads", { name: "Lead", ...body })).body.lead.id;
}

async function deal(s: Session, body: Record<string, unknown> = {}): Promise<{ id: string; version: number }> {
  return (await json<{ deal: { id: string; version: number } }>(s.env, s.cookie, "POST", "/api/deals", { name: "Deal", ...body })).body.deal;
}

async function leadRow(s: Session, id: string) {
  return s.env.DB.prepare("SELECT owner_id, status, archived_at FROM leads WHERE id = ?").bind(id).first<{ owner_id: string | null; status: string; archived_at: string | null }>();
}

async function runJob(s: Session, job: Job) {
  await handleJobs(
    { queue: "lite-crm-jobs", messages: [{ id: "m", body: job, attempts: 1, timestamp: new Date(), ack() {}, retry() {} }], ackAll() {}, retryAll() {} } as unknown as MessageBatch<Job>,
    s.env,
  );
}

describe("bulk actions", () => {
  it("gives many leads a new owner, skips what can't change and sends one email", async () => {
    const admin = await sessionAs("admin");
    const dana = await seedUser(admin.env, { role: "sales", name: "Dana Reyes" });
    const ids = [await lead(admin, { name: "Avery Cole" }), await lead(admin, { name: "Morgan Lee" }), await lead(admin, { name: "Brooks" })];
    await admin.env.DB.prepare("UPDATE leads SET status = 'converted' WHERE id = ?").bind(ids[2]).run();
    admin.jobs.length = 0;

    const res = await bulk(admin, { list: "leads", ids, action: { type: "owner", ownerId: dana.id } });
    expect(res.status).toBe(200);
    expect(res.body.changed).toBe(2);
    expect(res.body.skipped).toEqual([{ reason: "This lead has been converted and can no longer be changed.", count: 1 }]);
    expect((await leadRow(admin, ids[0]!))?.owner_id).toBe(dana.id);
    expect((await leadRow(admin, ids[2]!))?.owner_id).toBe(admin.user.id);

    // The previous owner joins the team, as on a single change, and each lead gets its own audit entry.
    const team = await admin.env.DB.prepare("SELECT user_id FROM lead_team WHERE lead_id = ?").bind(ids[0]).all<{ user_id: string }>();
    expect(team.results.map((r) => r.user_id)).toEqual([admin.user.id]);
    const audits = await admin.env.DB.prepare(`SELECT COUNT(*) AS n FROM audit_log WHERE action = 'lead.updated' AND object_id IN (?, ?)`).bind(ids[0], ids[1]).first<{ n: number }>();
    expect(audits?.n).toBe(2);

    // One email for the whole action, not one per lead.
    expect(admin.jobs.filter((j) => j.type === "notify.lead_assigned")).toHaveLength(0);
    const job = admin.jobs.find((j) => j.type === "notify.leads_assigned");
    expect(job).toEqual({ type: "notify.leads_assigned", leadIds: [ids[0], ids[1]], ownerId: dana.id });
    const before = admin.sent.length;
    await runJob(admin, job!);
    const mails = admin.sent.slice(before);
    expect(mails.map((m) => m.to)).toEqual([dana.email]);
    expect(mails[0]!.subject).toBe("2 new leads");
    expect(mails[0]!.text).toContain("Avery Cole");
  });

  it("holds Sales to the same owner rules as one record", async () => {
    const rep = await sessionAs("sales");
    const admin = { ...rep, cookie: await signIn(rep.env, rep.sent, (await seedUser(rep.env, { role: "admin" })).email) };
    const someone = await seedUser(rep.env, { role: "sales" });
    const unassigned = await lead(admin, { ownerId: null });
    const mine = await lead(rep, {});

    const giveAway = await bulk(rep, { list: "leads", ids: [mine], action: { type: "owner", ownerId: someone.id } });
    expect(giveAway.body.changed).toBe(0);
    expect(giveAway.body.skipped[0]!.reason).toBe("Only an Admin or Manager can give this record to someone else.");
    const claim = await bulk(rep, { list: "leads", ids: [unassigned], action: { type: "owner", ownerId: rep.user.id } });
    expect(claim.body.changed).toBe(1);
    // Claiming for yourself sends no email.
    expect(rep.jobs.some((j) => j.type === "notify.leads_assigned")).toBe(false);
  });

  it("never touches a record the person can't see", async () => {
    const rep = await sessionAs("sales");
    const admin = { ...rep, cookie: await signIn(rep.env, rep.sent, (await seedUser(rep.env, { role: "admin" })).email) };
    const other = await seedUser(rep.env, { role: "sales" });
    const theirs = await lead(admin, { ownerId: other.id, name: "Hidden" });
    const mine = await lead(rep, { name: "Mine" });
    await json(admin.env, admin.cookie, "PUT", "/api/settings/general", { ownRecordsOnly: true });
    try {
      const res = await bulk(rep, { list: "leads", ids: [theirs, mine], action: { type: "status", status: "working" } });
      expect(res.body.changed).toBe(1);
      expect(res.body.skipped).toEqual([{ reason: "They were deleted, or you can't see them.", count: 1 }]);
      expect((await leadRow(rep, theirs))?.status).toBe("new");
      const all = await json<{ ids: string[]; tooMany: boolean }>(rep.env, rep.cookie, "GET", "/api/leads/ids?view=all");
      expect(all.body.ids).toContain(mine);
      expect(all.body.ids).not.toContain(theirs);
    } finally {
      await json(admin.env, admin.cookie, "PUT", "/api/settings/general", { ownRecordsOnly: false });
    }
  });

  it("lists the ids that match the filters", async () => {
    const admin = await sessionAs("admin");
    const worked = await lead(admin, { name: "Worked" });
    const fresh = await lead(admin, { name: "Fresh" });
    await bulk(admin, { list: "leads", ids: [worked], action: { type: "status", status: "working" } });
    const res = await json<{ ids: string[]; tooMany: boolean }>(admin.env, admin.cookie, "GET", "/api/leads/ids?view=all&status=working");
    expect(res.body.ids).toContain(worked);
    expect(res.body.ids).not.toContain(fresh);
    expect(res.body.tooMany).toBe(false);
    for (const list of ["contacts", "companies"]) expect((await json(admin.env, admin.cookie, "GET", `/api/${list}/ids`)).status).toBe(200);
  });

  it("sets a custom field and refuses a field that is gone", async () => {
    const admin = await sessionAs("admin");
    const name = `Tier ${crypto.randomUUID().slice(0, 6)}`;
    const fields = await json<{ companies: { id: string; name: string }[] }>(admin.env, admin.cookie, "POST", "/api/custom-fields/companies", { name, type: "dropdown", choices: ["Gold", "Silver"] });
    const field = fields.body.companies.find((f) => f.name === name)!;
    const company = (await json<{ company: { id: string } }>(admin.env, admin.cookie, "POST", "/api/companies", { name: "Northwind Supply" })).body.company.id;

    expect((await bulk(admin, { list: "companies", ids: [company], action: { type: "field", fieldId: field.id, value: "Gold" } })).body.changed).toBe(1);
    const saved = await admin.env.DB.prepare("SELECT custom_values FROM companies WHERE id = ?").bind(company).first<{ custom_values: string }>();
    expect(JSON.parse(saved!.custom_values)[field.id]).toBe("Gold");
    const wrong = await bulk(admin, { list: "companies", ids: [company], action: { type: "field", fieldId: field.id, value: "Bronze" } });
    expect(wrong.body.changed).toBe(0);
    expect(wrong.body.skipped).toHaveLength(1);
    expect((await bulk(admin, { list: "companies", ids: [company], action: { type: "field", fieldId: "no-such-field", value: "Gold" } })).status).toBe(400);
  });

  it("archives and undoes, and moves only open deals", async () => {
    const admin = await sessionAs("admin");
    const ids = [await lead(admin, {}), await lead(admin, {})];
    const archived = await bulk(admin, { list: "leads", ids, action: { type: "archive" } });
    expect(archived.body.changedIds.sort()).toEqual([...ids].sort());
    expect((await leadRow(admin, ids[0]!))?.archived_at).not.toBeNull();
    expect((await bulk(admin, { list: "leads", ids: archived.body.changedIds, action: { type: "restore" } })).body.changed).toBe(2);
    expect((await leadRow(admin, ids[0]!))?.archived_at).toBeNull();

    const open = await deal(admin);
    const won = await deal(admin);
    await json(admin.env, admin.cookie, "POST", `/api/deals/${won.id}/won`, { version: won.version });
    const moved = await bulk(admin, { list: "deals", ids: [open.id, won.id], action: { type: "stage", stageId: "stage-proposal" } });
    expect(moved.body.changed).toBe(1);
    expect(moved.body.skipped).toHaveLength(1);
    const history = await admin.env.DB.prepare("SELECT to_stage_id FROM deal_stage_history WHERE deal_id = ? ORDER BY at").bind(open.id).all<{ to_stage_id: string }>();
    expect(history.results.at(-1)?.to_stage_id).toBe("stage-proposal");
  });

  it("refuses what doesn't fit the list, too many records, and people who can't change records", async () => {
    const admin = await sessionAs("admin");
    const id = await lead(admin, {});
    expect((await bulk(admin, { list: "contacts", ids: [id], action: { type: "status", status: "working" } })).status).toBe(400);
    expect((await bulk(admin, { list: "leads", ids: [id], action: { type: "stage", stageId: "stage-proposal" } })).status).toBe(400);
    const tooMany = Array.from({ length: 1001 }, (_, i) => `id-${i}`);
    expect((await bulk(admin, { list: "leads", ids: tooMany, action: { type: "archive" } })).status).toBe(400);
    const viewer = await sessionAs("viewer");
    expect((await bulk(viewer, { list: "leads", ids: [id], action: { type: "archive" } })).status).toBe(403);
  });
});
