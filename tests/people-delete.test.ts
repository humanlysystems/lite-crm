import { describe, expect, it } from "vitest";
import { call, json, seedUser, sessionAs, signIn } from "./helpers";
import { newInvoice, wonDeal } from "./invoice-fixtures";
import { signerForToken } from "../src/documents/signer";
import { sha256Hex } from "../src/lib/crypto";
import { markDeletedStatement } from "../src/people/delete-person";

/**
 * Deleting a person (Settings › People › Delete, migration 0023). Someone who signed in keeps their row for
 * history and hands their live work to one recipient; someone who never signed in is removed for good.
 */

interface Holdings {
  deals: number;
  leads: number;
  contacts: number;
  companies: number;
  tasks: number;
  intake: number;
}

/** A signed-in Sales rep who owns an open deal (with its company and contact), a won deal, a lead, a task and an API key. */
async function repWithWork() {
  const admin = await sessionAs("admin", { name: "Sam Admin" });
  const { env } = admin;
  const rep = await seedUser(env, { role: "sales", name: "Marco Neri" });
  await signIn(env, admin.sent, rep.email);
  const heir = await seedUser(env, { role: "sales", name: "Aisha Khan" });
  const open = await wonDeal(env, rep.id);
  await env.DB.prepare("UPDATE deals SET outcome = 'open', closed_at = NULL WHERE id = ?").bind(open.dealId).run();
  const closed = await wonDeal(env, rep.id);
  const lead = await json<{ lead: { id: string } }>(env, admin.cookie, "POST", "/api/leads", { name: "Dana Brooks", ownerId: rep.id });
  expect(lead.status).toBe(201);
  const at = new Date().toISOString();
  // Storage is shared across this file: ids carry a tag.
  const tag = crypto.randomUUID().slice(0, 8);
  const taskId = `task-${tag}`;
  const keyId = `key-${tag}`;
  await env.DB.batch([
    env.DB.prepare("INSERT INTO activities (id, type, subject, owner_id, deal_id, created_at, updated_at) VALUES (?, 'task', 'Send answers', ?, ?, ?, ?)").bind(
      taskId,
      rep.id,
      open.dealId,
      at,
      at,
    ),
    env.DB.prepare("INSERT INTO api_keys (id, name, key_hash, key_prefix, default_owner_id, created_at) VALUES (?, 'Site', ?, 'lc_', ?, ?)").bind(keyId, `hash-${tag}`, rep.id, at),
    // The heir already works the open deal with the rep: taking it over moves them from team to owner.
    env.DB.prepare("INSERT INTO deal_team (deal_id, user_id, added_at) VALUES (?, ?, ?)").bind(open.dealId, heir.id, at),
  ]);
  return { env, admin, rep, heir, openDealId: open.dealId, closedDealId: closed.dealId, leadId: lead.body.lead.id, taskId, keyId };
}

const remove = (s: { env: Env; cookie: string }, id: string, recipientId: string | null) => json<{ error?: { code: string } }>(s.env, s.cookie, "DELETE", `/api/users/${id}`, { recipientId });

describe("deleting a person", () => {
  it("counts what they own", async () => {
    const { env, admin, rep } = await repWithWork();
    const res = await json<{ holdings: Holdings; total: number; summary: string }>(env, admin.cookie, "GET", `/api/users/${rep.id}/holdings`);
    expect(res.body.holdings).toEqual({ deals: 1, leads: 1, contacts: 2, companies: 2, tasks: 1, intake: 1 });
    expect(res.body.summary).toBe("1 open deal, 1 lead, 2 contacts, 2 companies, 1 open task and 1 lead source (form, API key or hook)");
  });

  it("moves live work to the recipient, keeps history under their name and emails the recipient", async () => {
    const { env, admin, rep, heir, openDealId, closedDealId, leadId, taskId, keyId } = await repWithWork();
    const res = await remove(admin, rep.id, heir.id);
    expect(res.status).toBe(200);

    const owner = (table: string, id: string) => env.DB.prepare(`SELECT owner_id FROM ${table} WHERE id = ?`).bind(id).first<{ owner_id: string }>();
    expect((await owner("deals", openDealId))?.owner_id).toBe(heir.id);
    expect((await owner("deals", closedDealId))?.owner_id).toBe(rep.id);
    expect((await owner("leads", leadId))?.owner_id).toBe(heir.id);
    expect((await owner("activities", taskId))?.owner_id).toBe(heir.id);
    const key = await env.DB.prepare("SELECT default_owner_id FROM api_keys WHERE id = ?").bind(keyId).first<{ default_owner_id: string }>();
    expect(key?.default_owner_id).toBe(heir.id);
    const team = await env.DB.prepare("SELECT COUNT(*) AS n FROM deal_team WHERE deal_id = ?").bind(openDealId).first<{ n: number }>();
    expect(team?.n).toBe(0);

    // Still a row (names on history), but off the People list and unable to sign in.
    const row = await env.DB.prepare("SELECT active, deleted_at FROM users WHERE id = ?").bind(rep.id).first<{ active: number; deleted_at: string | null }>();
    expect(row?.active).toBe(0);
    expect(row?.deleted_at).not.toBeNull();
    const people = await json<{ users: { id: string }[] }>(env, admin.cookie, "GET", "/api/users");
    expect(people.body.users.map((u) => u.id)).not.toContain(rep.id);

    const timeline = await json<{ timeline: { detail?: { via?: string; owner?: { fromName?: string; toName?: string } } }[] }>(env, admin.cookie, "GET", `/api/deals/${openDealId}`);
    const moved = timeline.body.timeline.find((e) => e.detail?.via === "person_deleted");
    expect(moved?.detail?.owner).toMatchObject({ fromName: "Marco Neri", toName: "Aisha Khan" });

    const mail = admin.sent.find((m) => JSON.stringify(m.to).includes(heir.email) && m.subject.includes("are now yours"));
    expect(mail).toBeDefined();
  });

  it("signs the deleted person out", async () => {
    const admin = await sessionAs("admin");
    const rep = await seedUser(admin.env, { role: "viewer" });
    const repCookie = await signIn(admin.env, admin.sent, rep.email);
    expect((await remove(admin, rep.id, null)).status).toBe(200);
    expect((await call(admin.env, "GET", "/api/me", { cookie: repCookie })).status).toBe(401);
  });

  it("refuses yourself, a missing or unfit recipient, and anyone but an Admin", async () => {
    const { env, admin, rep } = await repWithWork();
    expect((await remove(admin, admin.user.id, null)).body.error?.code).toBe("not_on_yourself");
    expect((await remove(admin, rep.id, null)).body.error?.code).toBe("recipient_required");
    const viewer = await seedUser(env, { role: "viewer" });
    expect((await remove(admin, rep.id, viewer.id)).body.error?.code).toBe("invalid_recipient");
    expect((await remove(admin, rep.id, rep.id)).body.error?.code).toBe("invalid_recipient");
    const manager = await seedUser(env, { role: "manager" });
    const managerCookie = await signIn(env, admin.sent, manager.email);
    expect((await remove({ env, cookie: managerCookie }, rep.id, manager.id)).status).toBe(403);
    const lead = await env.DB.prepare("SELECT owner_id FROM leads WHERE owner_id = ?").bind(rep.id).first();
    expect(lead).not.toBeNull();
  });

  it("removes an invitee who never signed in for good, and the address can be invited again", async () => {
    const admin = await sessionAs("admin");
    const invited = await json<{ user: { id: string } }>(admin.env, admin.cookie, "POST", "/api/users", { email: "jo@acme.example", name: "Jo Doyle", role: "viewer" });
    expect((await remove(admin, invited.body.user.id, null)).status).toBe(200);
    expect(await admin.env.DB.prepare("SELECT 1 FROM users WHERE id = ?").bind(invited.body.user.id).first()).toBeNull();
    const again = await json(admin.env, admin.cookie, "POST", "/api/users", { email: "jo@acme.example", name: "Jo Doyle", role: "viewer" });
    expect(again.status).toBe(201);
  });

  it("inviting a deleted person's address again brings back their row, without permissions", async () => {
    const admin = await sessionAs("admin");
    const rep = await seedUser(admin.env, { role: "sales", email: "marco@acme.example" });
    await signIn(admin.env, admin.sent, rep.email);
    await admin.env.DB.prepare("UPDATE users SET can_approve_invoices = 1 WHERE id = ?").bind(rep.id).run();
    expect((await remove(admin, rep.id, null)).status).toBe(200);
    const again = await json<{ user: { id: string } }>(admin.env, admin.cookie, "POST", "/api/users", { email: "marco@acme.example", name: "Marco Neri", role: "viewer" });
    expect(again.status).toBe(201);
    expect(again.body.user.id).toBe(rep.id);
    const row = await admin.env.DB.prepare("SELECT role, active, deleted_at, can_approve_invoices FROM users WHERE id = ?").bind(rep.id).first();
    expect(row).toMatchObject({ role: "viewer", active: 1, deleted_at: null, can_approve_invoices: 0 });
  });

  it("a deleted person can't be edited or deleted again", async () => {
    const admin = await sessionAs("admin");
    const rep = await seedUser(admin.env, { role: "viewer" });
    await signIn(admin.env, admin.sent, rep.email);
    expect((await remove(admin, rep.id, null)).status).toBe(200);
    expect((await remove(admin, rep.id, null)).status).toBe(404);
    expect((await json(admin.env, admin.cookie, "PATCH", `/api/users/${rep.id}`, { active: true })).status).toBe(404);
  });

  it("a task on a colleague's record goes to that colleague, not the recipient", async () => {
    const { env, admin, rep, heir } = await repWithWork();
    const colleague = await seedUser(env, { role: "sales", name: "Jordan Lee" });
    const theirs = await wonDeal(env, colleague.id);
    await env.DB.prepare("UPDATE deals SET outcome = 'open', closed_at = NULL WHERE id = ?").bind(theirs.dealId).run();
    const at = new Date().toISOString();
    const taskId = `task-${crypto.randomUUID().slice(0, 8)}`;
    await env.DB.prepare("INSERT INTO activities (id, type, subject, owner_id, deal_id, created_at, updated_at) VALUES (?, 'task', 'Follow up', ?, ?, ?, ?)")
      .bind(taskId, rep.id, theirs.dealId, at, at)
      .run();
    const counted = await json<{ holdings: Holdings }>(env, admin.cookie, "GET", `/api/users/${rep.id}/holdings`);
    expect(counted.body.holdings.tasks).toBe(1);
    expect((await remove(admin, rep.id, heir.id)).status).toBe(200);
    const task = await env.DB.prepare("SELECT owner_id FROM activities WHERE id = ?").bind(taskId).first<{ owner_id: string }>();
    expect(task?.owner_id).toBe(colleague.id);
  });

  it("takes them out of approval steps and hands approvals waiting on them to any approver", async () => {
    const admin = await sessionAs("admin");
    const { env } = admin;
    const approver = await seedUser(env, { role: "accounts" });
    await signIn(env, admin.sent, approver.email);
    const other = await seedUser(env, { role: "accounts" });
    await env.DB.prepare("UPDATE users SET can_approve_invoices = 1 WHERE id IN (?, ?)").bind(approver.id, other.id).run();
    const steps = [[approver.id], [approver.id, other.id]];
    expect((await json(env, admin.cookie, "PUT", "/api/billing/approval", { mode: "all", thresholds: {}, steps })).status).toBe(200);
    const rowId = `rr-${crypto.randomUUID().slice(0, 8)}`;
    await env.DB.prepare("INSERT INTO route_recipients (id, subject_type, subject_id, step, role, user_id, status, created_at) VALUES (?, 'invoice', 'inv-x', 1, 'approve', ?, 'waiting', ?)")
      .bind(rowId, approver.id, new Date().toISOString())
      .run();

    expect((await remove(admin, approver.id, null)).status).toBe(200);
    const rule = JSON.parse((await env.DB.prepare("SELECT value FROM settings WHERE key = 'invoice_approval'").first<{ value: string }>())!.value) as { steps: string[][] };
    // The step that named only them stays, open to any approver: the rule keeps its two approvals.
    expect(rule.steps).toEqual([[], [other.id]]);
    const waiting = await env.DB.prepare("SELECT user_id FROM route_recipients WHERE id = ?").bind(rowId).first<{ user_id: string | null }>();
    expect(waiting?.user_id).toBeNull();
  });

  it("refuses when the person was given something after the sheet counted, or the Admin is no longer one", async () => {
    const { env, admin, rep, heir } = await repWithWork();
    const stamp = { userId: rep.id, actorId: admin.user.id, at: new Date().toISOString() };
    // No recipient, but the rep owns live records: nothing may be stranded on a deleted person.
    expect((await markDeletedStatement(env.DB, stamp, null).run()).meta.changes).toBe(0);
    await env.DB.prepare("UPDATE users SET active = 0 WHERE id = ?").bind(admin.user.id).run();
    expect((await markDeletedStatement(env.DB, stamp, heir.id).run()).meta.changes).toBe(0);
  });

  it("a deleted colleague's signing link stops working", async () => {
    const admin = await sessionAs("admin");
    const signer = await seedUser(admin.env, { role: "manager" });
    await signIn(admin.env, admin.sent, signer.email);
    const token = `tok-${crypto.randomUUID()}`;
    await admin.env.DB.prepare(
      "INSERT INTO route_recipients (id, subject_type, subject_id, step, role, user_id, email, status, token_hash, created_at) VALUES (?, 'document', 'doc-x', 1, 'sign', ?, ?, 'waiting', ?, ?)",
    )
      .bind(`rr-${crypto.randomUUID().slice(0, 8)}`, signer.id, signer.email, await sha256Hex(token), new Date().toISOString())
      .run();
    expect((await remove(admin, signer.id, null)).status).toBe(200);
    expect(await signerForToken(admin.env, token)).toBeNull();
  });

  it("a task left on their won deal goes to the recipient, who joins that deal's team", async () => {
    const { env, admin, rep, heir, closedDealId } = await repWithWork();
    const at = new Date().toISOString();
    const taskId = `task-${crypto.randomUUID().slice(0, 8)}`;
    await env.DB.prepare("INSERT INTO activities (id, type, subject, owner_id, deal_id, created_at, updated_at) VALUES (?, 'task', 'Renewal call', ?, ?, ?, ?)")
      .bind(taskId, rep.id, closedDealId, at, at)
      .run();
    expect((await remove(admin, rep.id, heir.id)).status).toBe(200);
    expect((await env.DB.prepare("SELECT owner_id FROM activities WHERE id = ?").bind(taskId).first<{ owner_id: string }>())?.owner_id).toBe(heir.id);
    expect(await env.DB.prepare("SELECT 1 FROM deal_team WHERE deal_id = ? AND user_id = ?").bind(closedDealId, heir.id).first()).not.toBeNull();
  });

  it("an approval step naming someone no longer active waits on any approver instead", async () => {
    const admin = await sessionAs("admin");
    const { env } = admin;
    const gone = await seedUser(env, { role: "accounts", active: false });
    await env.DB.prepare("INSERT INTO settings (key, value, updated_at) VALUES ('invoice_approval', ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .bind(JSON.stringify({ mode: "all", thresholds: {}, steps: [[gone.id]] }), new Date().toISOString())
      .run();
    const { dealId } = await wonDeal(env, admin.user.id);
    const inv = await newInvoice(env, admin.cookie, dealId);
    expect((await json(env, admin.cookie, "POST", `/api/invoices/${inv.id}/send`, { version: inv.version })).status).toBe(200);
    const row = await env.DB.prepare("SELECT user_id FROM route_recipients WHERE subject_id = ? AND role = 'approve'").bind(inv.id).first<{ user_id: string | null }>();
    expect(row?.user_id).toBeNull();
    await env.DB.prepare("DELETE FROM settings WHERE key = 'invoice_approval'").run();
  });
});
