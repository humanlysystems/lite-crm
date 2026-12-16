import { beforeEach, describe, expect, it } from "vitest";
import { queueMailboxSyncsUnlessRestoring } from "../src/email-sync/sync";
import type { WebhookDeliverJob } from "../src/events";
import { cleanUp } from "../src/jobs/cleanup";
import { type Job, handleJobs, handleSchedule } from "../src/jobs/queue";
import { RETRY_DELAYS_SECONDS, deliverWebhook, signatureHeader } from "../src/jobs/webhook-delivery";
import { hmacSha256Hex } from "../src/lib/crypto";
import { openSecret, sealSecret } from "../src/lib/secret-box";
import { webhookUrlProblem } from "../src/lib/webhook-url";
import { intakeLead } from "../src/intake/pipeline";
import { remindDueTasks } from "../src/notify";
import { json, seedUser, sessionAs } from "./helpers";

const RECEIVER = "https://hooks.acme.example/crm";
type Err = { error: { code: string; message: string } };

/** Storage is shared across this file: every test starts with no live webhooks. */
beforeEach(async () => {
  const admin = await sessionAs("admin");
  await admin.env.DB.prepare("UPDATE webhooks SET active = 0, archived_at = '2026-01-01T00:00:00.000Z' WHERE archived_at IS NULL").run();
});

async function adminWithWebhook(events: string[] = ["lead.created"]) {
  const admin = await sessionAs("admin");
  const res = await json<{ webhook: { id: string; secret: string } }>(admin.env, admin.cookie, "POST", "/api/webhooks", { url: RECEIVER, events });
  expect(res.status).toBe(201);
  return { ...admin, webhook: res.body.webhook };
}

const deliverJobs = (jobs: Job[]) => jobs.filter((j): j is WebhookDeliverJob => j.type === "webhook.deliver");

async function delivery(env: Env, id: string) {
  return env.DB.prepare("SELECT * FROM webhook_deliveries WHERE id = ?").bind(id).first<{
    status: string;
    attempts: number;
    event: string;
    event_id: string;
    payload: string;
    last_status: number | null;
    next_attempt_at: string | null;
  }>();
}

/** A receiver that records what it was sent and answers with `status`. */
function receiver(status: number | (() => never)) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetcher = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    if (typeof status === "function") status();
    // 204 and 304 can't carry a body.
    return new Response([204, 304].includes(status as number) ? null : "ok", { status: status as number });
  }) as unknown as typeof fetch;
  return { calls, fetcher };
}

describe("webhook URL rules", () => {
  it.each([
    ["https://hooks.acme.example/crm", null],
    ["http://hooks.acme.example/crm", "Webhooks are sent over HTTPS only."],
    ["https://localhost/x", "Use a public address."],
    ["https://box.local/x", "Use a public address."],
    ["https://db.internal/x", "Use a public address."],
    ["https://intranet/x", "Use a public address."],
    ["https://10.0.0.1/x", "Use a host name, not an IP address."],
    ["https://[::1]/x", "Use a host name, not an IP address."],
    ["https://user:pw@hooks.acme.example/", "Put credentials in the receiver's check of the signature, not in the address."],
    ["https://crm.acme.example/api", "A webhook can't point at this CRM."],
    ["not a url", "Enter a full address, like https://hooks.example.com/crm."],
  ])("%s", (url, problem) => {
    expect(webhookUrlProblem(url, "https://crm.acme.example")).toBe(problem);
  });
});

describe("secret box", () => {
  it("opens what it sealed, and nothing sealed for another purpose", async () => {
    const sealed = await sealSecret("k".repeat(32), "a", "whsec_123");
    expect(sealed).not.toContain("whsec_123");
    expect(await openSecret("k".repeat(32), "a", sealed)).toBe("whsec_123");
    await expect(openSecret("k".repeat(32), "b", sealed)).rejects.toThrow();
    await expect(openSecret("x".repeat(32), "a", sealed)).rejects.toThrow();
  });
});

describe("webhooks admin", () => {
  it("creates with a secret shown once, lists, edits and archives; Admin only", async () => {
    const { env, cookie, webhook } = await adminWithWebhook(["lead.created", "deal.won"]);
    expect(webhook.secret).toMatch(/^whsec_/);
    const stored = await env.DB.prepare("SELECT secret_encrypted FROM webhooks WHERE id = ?").bind(webhook.id).first<{ secret_encrypted: string }>();
    expect(stored!.secret_encrypted).not.toContain(webhook.secret);

    const list = await json<{ webhooks: { id: string; events: string[]; active: boolean }[] }>(env, cookie, "GET", "/api/webhooks");
    expect(list.body.webhooks).toEqual([expect.objectContaining({ id: webhook.id, events: ["lead.created", "deal.won"], active: true })]);
    expect(JSON.stringify(list.body)).not.toContain("whsec_");

    const off = await json<{ webhook: { active: boolean } }>(env, cookie, "PATCH", `/api/webhooks/${webhook.id}`, { active: false });
    expect(off.body.webhook.active).toBe(false);
    const rotated = await json<{ secret: string }>(env, cookie, "POST", `/api/webhooks/${webhook.id}/rotate-secret`);
    expect(rotated.body.secret).toMatch(/^whsec_/);
    expect(rotated.body.secret).not.toBe(webhook.secret);
    expect((await json(env, cookie, "POST", `/api/webhooks/${webhook.id}/archive`)).status).toBe(200);
    expect((await json<{ webhooks: unknown[] }>(env, cookie, "GET", "/api/webhooks")).body.webhooks).toHaveLength(0);

    const sales = await sessionAs("sales");
    expect((await json(sales.env, sales.cookie, "GET", "/api/webhooks")).status).toBe(403);
  });

  it("refuses unsafe URLs and empty or unknown events", async () => {
    const { env, cookie } = await sessionAs("admin");
    const http = await json<Err>(env, cookie, "POST", "/api/webhooks", { url: "http://hooks.acme.example", events: ["lead.created"] });
    expect(http.body.error).toMatchObject({ code: "invalid_url", message: "Webhooks are sent over HTTPS only." });
    const own = await json<Err>(env, cookie, "POST", "/api/webhooks", { url: "https://localhost:8787/x", events: ["lead.created"] });
    expect(own.status).toBe(400);
    expect((await json(env, cookie, "POST", "/api/webhooks", { url: RECEIVER, events: [] })).status).toBe(400);
    expect((await json(env, cookie, "POST", "/api/webhooks", { url: RECEIVER, events: ["lead.deleted"] })).status).toBe(400);
  });
});

describe("events", () => {
  it("a new lead queues lead.created to subscribed webhooks only; a resubmission queues nothing", async () => {
    const { env, cookie, jobs, webhook } = await adminWithWebhook(["lead.created"]);
    await json(env, cookie, "POST", "/api/webhooks", { url: "https://other.acme.example/x", events: ["deal.won"] });

    const res = await json<{ lead: { id: string } }>(env, cookie, "POST", "/api/leads", { name: "Ada", email: "ada@events.example" });
    const queued = deliverJobs(jobs);
    expect(queued).toHaveLength(1);
    const row = await delivery(env, queued[0]!.deliveryId);
    expect(row).toMatchObject({ status: "pending", attempts: 0, event: "lead.created" });
    const payload = JSON.parse(row!.payload) as { id: string; type: string; data: { lead: { id: string; raw?: unknown } } };
    expect(payload).toMatchObject({ type: "lead.created", data: { lead: { id: res.body.lead.id } } });
    expect(payload.id).toMatch(/^evt_/);
    expect(payload.data.lead.raw).toBeUndefined();
    const owner = await env.DB.prepare("SELECT webhook_id FROM webhook_deliveries WHERE id = ?").bind(queued[0]!.deliveryId).first<{ webhook_id: string }>();
    expect(owner!.webhook_id).toBe(webhook.id);

    // The same person sends a form within 24 hours: folded into Ada's lead, so no new lead.created.
    const again = { name: "Ada again", email: "ada@events.example" };
    const result = await intakeLead(env, { fields: again, extra: {} }, { site: "s", form: "f", defaultOwnerId: null, ownHosts: [], ref: "f", channel: "Test" }, again);
    expect(result).toMatchObject({ leadId: res.body.lead.id, deduped: true });
    expect(deliverJobs(jobs)).toHaveLength(1);
  });

  it("intake leads queue lead.created too", async () => {
    const { env, cookie, jobs } = await adminWithWebhook(["lead.created"]);
    const site = await json<{ site: { id: string } }>(env, cookie, "POST", "/api/intake/sites", { name: "s", allowedOrigins: ["https://s.example"], turnstile: false });
    const form = await json<{ form: { id: string } }>(env, cookie, "POST", "/api/intake/forms", { siteId: site.body.site.id, name: "f" });
    expect((await json(env, cookie, "POST", `/api/intake/forms/${form.body.form.id}/test`)).status).toBe(201);
    expect(deliverJobs(jobs)).toHaveLength(1);
  });

  it("deals queue created, stage_changed (with from and to), won and lost; conversion queues converted and the new deal", async () => {
    const { env, cookie, jobs } = await adminWithWebhook(["lead.converted", "deal.created", "deal.stage_changed", "deal.won", "deal.lost"]);
    const events = async () =>
      Promise.all(deliverJobs(jobs).map(async (j) => JSON.parse((await delivery(env, j.deliveryId))!.payload) as { type: string; data: Record<string, unknown> }));

    const a = (await json<{ deal: { id: string; version: number } }>(env, cookie, "POST", "/api/deals", { name: "A" })).body.deal;
    const moved = await json<{ deal: { version: number } }>(env, cookie, "POST", `/api/deals/${a.id}/stage`, { version: a.version, stageId: "stage-proposal" });
    await json(env, cookie, "POST", `/api/deals/${a.id}/won`, { version: moved.body.deal.version });
    const b = (await json<{ deal: { id: string; version: number } }>(env, cookie, "POST", "/api/deals", { name: "B" })).body.deal;
    await json(env, cookie, "POST", `/api/deals/${b.id}/lost`, { version: b.version, reasonId: "lost-competitor" });

    const lead = (await json<{ lead: { id: string; version: number } }>(env, cookie, "POST", "/api/leads", { name: "Cy", email: "cy@events.example" })).body.lead;
    await json(env, cookie, "POST", `/api/leads/${lead.id}/convert`, { version: lead.version, contact: { mode: "new" }, company: { mode: "none" }, deal: { name: "Cy deal" } });

    const sent = await events();
    expect(sent.map((e) => e.type)).toEqual(["deal.created", "deal.stage_changed", "deal.won", "deal.created", "deal.lost", "lead.converted", "deal.created"]);
    expect(sent[1]!.data).toMatchObject({ from: { id: "stage-discovery" }, to: { id: "stage-proposal" } });
    expect(sent[2]!.data).toMatchObject({ deal: { id: a.id, outcome: "won" } });
    expect(sent[5]!.data).toMatchObject({ lead: { id: lead.id, status: "converted" }, contactId: expect.any(String), dealId: expect.any(String) });
  });

  it("a test event goes to that webhook only, and needs it on", async () => {
    const { env, cookie, jobs, webhook } = await adminWithWebhook(["deal.won"]);
    expect((await json(env, cookie, "POST", `/api/webhooks/${webhook.id}/test`)).status).toBe(202);
    const [job] = deliverJobs(jobs);
    expect((await delivery(env, job!.deliveryId))!.event).toBe("webhook.test");
    await json(env, cookie, "PATCH", `/api/webhooks/${webhook.id}`, { active: false });
    expect((await json<Err>(env, cookie, "POST", `/api/webhooks/${webhook.id}/test`)).body.error.code).toBe("inactive");
  });
});

describe("delivery", () => {
  async function queuedTest() {
    const ctx = await adminWithWebhook(["lead.created"]);
    await json(ctx.env, ctx.cookie, "POST", `/api/webhooks/${ctx.webhook.id}/test`);
    return { ...ctx, job: deliverJobs(ctx.jobs)[0]! };
  }

  it("signs the exact body with the webhook's secret and marks it delivered", async () => {
    const { env, job, webhook } = await queuedTest();
    const { calls, fetcher } = receiver(204);
    expect(await deliverWebhook(env, job, fetcher)).toEqual({ kind: "done" });
    const { url, init } = calls[0]!;
    expect(url).toBe(RECEIVER);
    expect(init.redirect).toBe("manual");
    const headers = init.headers as Record<string, string>;
    expect(headers["X-Webhook-Id"]).toBe(job.deliveryId);
    expect(headers["X-Webhook-Event"]).toBe("webhook.test");
    const [, t, v1] = headers["X-Signature"]!.match(/^t=(\d+),v1=([0-9a-f]{64})$/)!;
    expect(v1).toBe(await hmacSha256Hex(webhook.secret, `${t}.${init.body as string}`));
    expect(await delivery(env, job.deliveryId)).toMatchObject({ status: "delivered", attempts: 1, last_status: 204 });

    // A redelivered queue message never sends twice.
    expect(await deliverWebhook(env, job, fetcher)).toEqual({ kind: "done" });
    expect(calls).toHaveLength(1);
  });

  it("retries on the schedule, then gives up; 410 gives up at once", async () => {
    const { env, job } = await queuedTest();
    const failing = receiver(503);
    for (const [i, delay] of RETRY_DELAYS_SECONDS.entries()) {
      expect(await deliverWebhook(env, job, failing.fetcher)).toEqual({ kind: "retry", delaySeconds: delay });
      expect(await delivery(env, job.deliveryId)).toMatchObject({ status: "retrying", attempts: i + 1, last_status: 503 });
    }
    expect(await deliverWebhook(env, job, failing.fetcher)).toEqual({ kind: "done" });
    expect(await delivery(env, job.deliveryId)).toMatchObject({ status: "dead", attempts: 9, next_attempt_at: null });

    const second = await queuedTest();
    await deliverWebhook(second.env, second.job, receiver(410).fetcher);
    expect(await delivery(second.env, second.job.deliveryId)).toMatchObject({ status: "dead", attempts: 1, last_status: 410 });
  });

  it("an unreachable receiver or a redirect is a failed attempt", async () => {
    const { env, job } = await queuedTest();
    const down = receiver(() => {
      throw new TypeError("network");
    });
    expect((await deliverWebhook(env, job, down.fetcher)).kind).toBe("retry");
    expect(await delivery(env, job.deliveryId)).toMatchObject({ status: "retrying", last_status: null });
    expect((await deliverWebhook(env, job, receiver(302).fetcher)).kind).toBe("retry");
  });

  it("a webhook turned off before sending ends its deliveries", async () => {
    const { env, cookie, job, webhook } = await queuedTest();
    await json(env, cookie, "PATCH", `/api/webhooks/${webhook.id}`, { active: false });
    const { calls, fetcher } = receiver(200);
    await deliverWebhook(env, job, fetcher);
    expect(calls).toHaveLength(0);
    expect((await delivery(env, job.deliveryId))!.status).toBe("dead");
  });

  it("the queue retries with the planned delay; the dead-letter queue marks it dead", async () => {
    const { env, job } = await queuedTest();
    const calls: string[] = [];
    const msg = (body: Job) => ({ id: "m", body, attempts: 1, timestamp: new Date(), ack: () => calls.push("ack"), retry: (o?: { delaySeconds?: number }) => calls.push(`retry:${o?.delaySeconds}`) });
    // The real fetch can't reach this made-up host: a failed attempt, retried after a minute.
    await handleJobs({ queue: "lite-crm-jobs", messages: [msg(job)], ackAll() {}, retryAll() {} } as unknown as MessageBatch<Job>, env);
    expect(calls).toEqual(["retry:60"]);
    await handleJobs({ queue: "lite-crm-jobs-dlq", messages: [msg(job)], ackAll() {}, retryAll() {} } as unknown as MessageBatch<Job>, env);
    expect(calls).toEqual(["retry:60", "ack"]);
    expect((await delivery(env, job.deliveryId))!.status).toBe("dead");
  });

  it("while a restore holds the queue, a job on its last retry goes back as a fresh copy instead of dying", async () => {
    const { env, job, jobs } = await queuedTest();
    const calls: string[] = [];
    const msg = (attempts: number) => ({ id: "m", body: job, attempts, timestamp: new Date(), ack: () => calls.push("ack"), retry: () => calls.push("retry") });
    await env.DB.prepare("INSERT INTO backup_restores (id, backup_id, status, started_at, started_by) VALUES ('r2', 'b1', 'restored', ?, 'u0')").bind(new Date().toISOString()).run();
    const queued = jobs.length;
    const sync = { id: "s", body: { type: "email_sync.mailbox", mailboxId: "mb" }, attempts: 1, timestamp: new Date(), ack: () => calls.push("ack-sync"), retry: () => calls.push("retry-sync") };
    await handleJobs({ queue: "lite-crm-jobs", messages: [msg(1), msg(5), sync], ackAll() {}, retryAll() {} } as unknown as MessageBatch<Job>, env);
    // The 5-minute cron queues no mailbox runs while the restore holds the CRM.
    expect(await queueMailboxSyncsUnlessRestoring(env)).toBe(0);
    await env.DB.prepare("DELETE FROM backup_restores WHERE id = 'r2'").run();
    // A mailbox sync isn't kept: the cron queues a fresh one after the restore.
    expect(calls).toEqual(["retry", "ack", "ack-sync"]);
    expect(jobs.slice(queued)).toEqual([job]);
  });

  it("a job that ran out of retries while a restore held it goes back on the queue instead of dying", async () => {
    const { env, job, jobs } = await queuedTest();
    const calls: string[] = [];
    const msg = (body: Job) => ({ id: "m", body, attempts: 6, timestamp: new Date(), ack: () => calls.push("ack"), retry: () => calls.push("retry") });
    await env.DB.prepare("INSERT INTO backup_restores (id, backup_id, status, started_at, started_by) VALUES ('r1', 'b1', 'restored', ?, 'u0')").bind(new Date().toISOString()).run();
    const queued = jobs.length;
    await handleJobs({ queue: "lite-crm-jobs-dlq", messages: [msg(job)], ackAll() {}, retryAll() {} } as unknown as MessageBatch<Job>, env);
    await env.DB.prepare("DELETE FROM backup_restores WHERE id = 'r1'").run();
    expect(calls).toEqual(["ack"]);
    expect(jobs.slice(queued)).toEqual([job]);
    expect((await delivery(env, job.deliveryId))!.status).not.toBe("dead");
  });

  it("replay sends the same event again as a new delivery; the list shows both", async () => {
    const { env, cookie, job, jobs, webhook } = await queuedTest();
    await deliverWebhook(env, job, receiver(410).fetcher);
    const replay = await json<{ delivery: { id: string } }>(env, cookie, "POST", `/api/webhooks/${webhook.id}/deliveries/${job.deliveryId}/replay`);
    expect(replay.status).toBe(202);
    expect(deliverJobs(jobs).at(-1)!.deliveryId).toBe(replay.body.delivery.id);
    const [original, copy] = [await delivery(env, job.deliveryId), await delivery(env, replay.body.delivery.id)];
    expect(copy).toMatchObject({ status: "pending", event_id: original!.event_id, payload: original!.payload });

    const list = await json<{ deliveries: { id: string; status: string; replayOf: string | null }[] }>(env, cookie, "GET", `/api/webhooks/${webhook.id}/deliveries`);
    expect(list.body.deliveries.map((d) => [d.status, d.replayOf])).toEqual([
      ["pending", job.deliveryId],
      ["dead", null],
    ]);
  });
});

describe("notifications", () => {
  it("queues 'New lead' when someone else gives you a lead, not for your own; the job emails you", async () => {
    const { env, cookie, jobs, sent, user } = await sessionAs("admin");
    const rep = await seedUser(env, { role: "sales", email: "rep@notify.example" });
    await json(env, cookie, "POST", "/api/leads", { name: "Mine", email: "mine@notify.example" });
    expect(jobs.filter((j) => j.type === "notify.lead_assigned")).toHaveLength(0);

    const given = await json<{ lead: { id: string; version: number } }>(env, cookie, "POST", "/api/leads", { name: "Grace Hopper", ownerId: rep.id });
    const job = jobs.find((j) => j.type === "notify.lead_assigned");
    expect(job).toEqual({ type: "notify.lead_assigned", leadId: given.body.lead.id, ownerId: rep.id });

    await handleJobs({ queue: "lite-crm-jobs", messages: [{ id: "m", body: job!, attempts: 1, timestamp: new Date(), ack() {}, retry() {} }], ackAll() {}, retryAll() {} } as unknown as MessageBatch<Job>, env);
    const mail = sent.at(-1)!;
    expect(mail).toMatchObject({ to: "rep@notify.example", subject: "New lead: Grace Hopper" });
    expect(mail.text).toContain(`/leads/${given.body.lead.id}`);

    // Reassigning back to yourself queues no "New lead". The rep stays on the lead's team, so the team hears of it.
    const assigned = () => jobs.filter((j) => j.type === "notify.lead_assigned").length;
    const before = assigned();
    await json(env, cookie, "PATCH", `/api/leads/${given.body.lead.id}`, { version: given.body.lead.version, ownerId: user.id });
    expect(assigned()).toBe(before);
    expect(jobs.at(-1)).toEqual({ type: "notify.lead_team_owner_changed", leadId: given.body.lead.id, ownerId: user.id, actorId: user.id });
  });

  it("a person renames themselves in Your profile; blank names are refused", async () => {
    const { env, cookie } = await sessionAs("viewer");
    expect((await json(env, cookie, "PUT", "/api/me/name", { name: "  Jo Doyle  " })).body).toEqual({ name: "Jo Doyle" });
    expect((await json<{ user: { name: string } }>(env, cookie, "GET", "/api/me")).body.user.name).toBe("Jo Doyle");
    expect((await json(env, cookie, "PUT", "/api/me/name", { name: "   " })).status).toBe(400);
  });

  it("refuses a notification write made for another person", async () => {
    const { env, cookie, user } = await sessionAs("sales");
    // Queued as someone who has since signed out in another tab: the session now belongs to this person.
    const other = await json<{ error: { code: string } }>(env, cookie, "PUT", "/api/me/notify-email", { on: false, userId: "someone-else" });
    expect(other.status).toBe(409);
    expect(other.body.error.code).toBe("signed_in_as_someone_else");
    expect((await json<{ notifyEmail: boolean }>(env, cookie, "GET", "/api/me")).body.notifyEmail).toBe(true);
    expect((await json(env, cookie, "PUT", "/api/me/notify-email", { on: false, userId: user.id })).status).toBe(200);
    expect((await json<{ notifyEmail: boolean }>(env, cookie, "GET", "/api/me")).body.notifyEmail).toBe(false);
  });

  it("refuses a name or view currency write made for another person", async () => {
    const { env, cookie, user } = await sessionAs("sales", { name: "Sam Sales" });
    const name = await json<{ error: { code: string } }>(env, cookie, "PUT", "/api/me/name", { name: "Someone Else", userId: "someone-else" });
    expect(name.status).toBe(409);
    expect(name.body.error.code).toBe("signed_in_as_someone_else");
    const currency = await json<{ error: { code: string } }>(env, cookie, "PUT", "/api/me/view-currency", { currency: null, userId: "someone-else" });
    expect(currency.status).toBe(409);
    expect((await json<{ user: { name: string } }>(env, cookie, "GET", "/api/me")).body.user.name).toBe("Sam Sales");
    expect((await json(env, cookie, "PUT", "/api/me/name", { name: "Sam Seller", userId: user.id })).status).toBe(200);
    expect((await json<{ user: { name: string } }>(env, cookie, "GET", "/api/me")).body.user.name).toBe("Sam Seller");
  });

  it("the profile switch turns notification email off", async () => {
    const { env, cookie, sent } = await sessionAs("sales");
    expect((await json<{ notifyEmail: boolean }>(env, cookie, "GET", "/api/me")).body.notifyEmail).toBe(true);
    await json(env, cookie, "PUT", "/api/me/notify-email", { on: false });
    expect((await json<{ notifyEmail: boolean }>(env, cookie, "GET", "/api/me")).body.notifyEmail).toBe(false);

    const me = (await json<{ user: { id: string } }>(env, cookie, "GET", "/api/me")).body.user;
    const lead = (await json<{ lead: { id: string } }>(env, cookie, "POST", "/api/leads", { name: "Quiet" })).body.lead;
    await json(env, cookie, "POST", "/api/activities", { type: "task", subject: "Call back", leadId: lead.id, dueAt: new Date(Date.now() - 60_000).toISOString() });
    const count = sent.length;
    await remindDueTasks(env);
    expect(sent.length).toBe(count);
    expect(me.id).toBeTruthy();
  });

  it("'Due now' goes out once per task; tasks more than a day overdue are not mailed", async () => {
    const { env, cookie, sent } = await sessionAs("sales");
    const lead = (await json<{ lead: { id: string } }>(env, cookie, "POST", "/api/leads", { name: "Due" })).body.lead;
    const now = new Date("2026-12-04T10:00:00.000Z");
    const task = async (subject: string, dueAt: string) =>
      json(env, cookie, "POST", "/api/activities", { type: "task", subject, leadId: lead.id, dueAt });
    await task("Send quote", "2026-12-04T09:50:00.000Z");
    await task("Ancient", "2026-12-02T09:00:00.000Z");
    await task("Later", "2026-12-04T11:00:00.000Z");

    const count = sent.length;
    await handleSchedule(env, now);
    const mails = sent.slice(count).map((m) => m.subject);
    expect(mails).toContain("Due now: Send quote");
    expect(mails).not.toContain("Due now: Ancient");
    expect(mails).not.toContain("Due now: Later");

    const again = sent.length;
    await remindDueTasks(env, now);
    expect(sent.slice(again).map((m) => m.subject)).not.toContain("Due now: Send quote");
  });
});

describe("cleanup", () => {
  it("removes dead tokens, sessions, challenges, old idempotency keys and settled old deliveries only", async () => {
    const { env, webhook } = await adminWithWebhook();
    const user = await seedUser(env);
    const now = new Date("2026-12-04T12:00:00.000Z");
    const ago = (days: number) => new Date(now.getTime() - days * 86_400_000).toISOString();
    const later = new Date(now.getTime() + 60_000).toISOString();
    const db = env.DB;
    await db.batch([
      db.prepare("INSERT INTO login_tokens (token_hash, user_id, expires_at, created_at) VALUES ('cl-old', ?, ?, ?)").bind(user.id, ago(1), ago(1)),
      db.prepare("INSERT INTO login_tokens (token_hash, user_id, expires_at, created_at) VALUES ('cl-live', ?, ?, ?)").bind(user.id, later, ago(0)),
      db.prepare("INSERT INTO sessions (id_hash, user_id, created_at, last_seen_at, expires_at) VALUES ('cl-idle', ?, ?, ?, ?)").bind(user.id, ago(10), ago(8), later),
      db.prepare("INSERT INTO sessions (id_hash, user_id, created_at, last_seen_at, expires_at) VALUES ('cl-live', ?, ?, ?, ?)").bind(user.id, ago(5 / 1440), ago(5 / 1440), later),
      db.prepare("INSERT INTO webauthn_challenges (id, challenge, purpose, expires_at) VALUES ('cl-old', 'c', 'authenticate', ?)").bind(ago(1)),
      ...["delivered", "dead", "retrying"].map((status) =>
        db
          .prepare("INSERT INTO webhook_deliveries (id, webhook_id, event_id, event, payload, status, created_at, updated_at) VALUES (?, ?, 'e', 'x', '{}', ?, ?, ?)")
          .bind(`cl-${status}`, webhook.id, status, ago(31), ago(31)),
      ),
      db
        .prepare("INSERT INTO webhook_deliveries (id, webhook_id, event_id, event, payload, status, created_at, updated_at) VALUES ('cl-recent', ?, 'e', 'x', '{}', 'delivered', ?, ?)")
        .bind(webhook.id, ago(2), ago(2)),
    ]);

    const removed = await cleanUp(db, now);
    expect(removed.challenges).toBeGreaterThanOrEqual(1);
    const ids = async (sql: string) => (await db.prepare(sql).all<{ id: string }>()).results.map((r) => r.id);
    expect(await ids("SELECT token_hash AS id FROM login_tokens WHERE token_hash LIKE 'cl-%'")).toEqual(["cl-live"]);
    expect(await ids("SELECT id_hash AS id FROM sessions WHERE id_hash LIKE 'cl-%'")).toEqual(["cl-live"]);
    expect(await ids("SELECT id FROM webauthn_challenges WHERE id LIKE 'cl-%'")).toEqual([]);
    expect((await ids("SELECT id FROM webhook_deliveries WHERE id LIKE 'cl-%'")).sort()).toEqual(["cl-recent", "cl-retrying"]);
  });
});
