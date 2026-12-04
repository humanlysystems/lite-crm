import { describe, expect, it } from "vitest";
import { type EmailReceivedJob, MAX_EMAIL_BYTES, forwardedSender, processEmail, receiveEmail } from "../src/intake/email-intake";
import { handleJobs } from "../src/jobs/queue";
import { bccByUser, forwardedByUser, htmlOnly, plainFromStranger } from "./fixtures/emails";
import { json, seedUser, sessionAs, testEnv } from "./helpers";

const LEADS = "leads@acme.example";

/** The env every email test uses: the leads address allowed, and a JOBS queue that records what was sent. */
async function emailEnv() {
  const admin = await sessionAs("admin");
  expect((await json(admin.env, admin.cookie, "PUT", "/api/settings/email-intake", { addresses: ["Leads@Acme.example"] })).status).toBe(200);
  const jobs: EmailReceivedJob[] = [];
  const env: Env = { ...admin.env, JOBS: { send: async (body: EmailReceivedJob) => void jobs.push(body), sendBatch: async () => undefined } as unknown as Queue };
  return { env, jobs };
}

function fakeMessage(raw: string, opts: { to?: string; from?: string; size?: number } = {}) {
  const rejected: string[] = [];
  const message = {
    from: opts.from ?? "omar@haddad-group.example",
    to: opts.to ?? LEADS,
    raw: new Response(raw).body!,
    rawSize: opts.size ?? raw.length,
    headers: new Headers(),
    setReject: (reason: string) => void rejected.push(reason),
    forward: async () => ({}) as EmailSendResult,
    reply: async () => ({}) as EmailSendResult,
  } as unknown as ForwardableEmailMessage;
  return { message, rejected };
}

/** Receives a message and runs the queued job, as the real email() → queue() path does. */
async function deliver(env: Env, jobs: EmailReceivedJob[], raw: string, from?: string) {
  const { message, rejected } = fakeMessage(raw, { from });
  await receiveEmail(message, env);
  expect(rejected).toEqual([]);
  return processEmail(env, jobs.at(-1)!);
}

describe("email() handler", () => {
  it("stores the raw message in R2 and queues it", async () => {
    const { env, jobs } = await emailEnv();
    const { message } = fakeMessage(plainFromStranger);
    await receiveEmail(message, env);
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({ type: "email.received", to: LEADS });
    expect(await (await env.FILES.get(jobs[0]!.key))!.text()).toContain("Pricing for 40 seats");
  });

  it("rejects unknown recipients, oversize messages and a sender over the limit", async () => {
    const { env, jobs } = await emailEnv();
    const unknown = fakeMessage(plainFromStranger, { to: "ceo@acme.example" });
    await receiveEmail(unknown.message, env);
    expect(unknown.rejected).toEqual(["Unknown recipient"]);

    const big = fakeMessage(plainFromStranger, { size: MAX_EMAIL_BYTES + 1 });
    await receiveEmail(big.message, env);
    expect(big.rejected).toEqual(["Message too large"]);

    const limited = fakeMessage(plainFromStranger);
    await receiveEmail(limited.message, { ...env, INTAKE_LIMITER: { limit: async () => ({ success: false }) } });
    expect(limited.rejected[0]).toMatch(/Too many messages/);
    expect(jobs).toHaveLength(0);
  });

  it("is off until an Admin adds an address", async () => {
    const { env } = testEnv();
    await env.DB.prepare("DELETE FROM settings WHERE key = 'email_intake'").run();
    const { message, rejected } = fakeMessage(plainFromStranger);
    await receiveEmail(message, env);
    expect(rejected).toEqual(["Unknown recipient"]);
  });
});

describe("queue: parsing stored email", () => {
  it("a stranger's plain-text email becomes a lead with source Email", async () => {
    const { env, jobs } = await emailEnv();
    const outcome = await deliver(env, jobs, plainFromStranger);
    expect(outcome.kind).toBe("lead");
    const lead = await env.DB.prepare("SELECT * FROM leads WHERE email = 'omar@haddad-group.example'").first<Record<string, string>>();
    expect(lead).toMatchObject({ name: "Omar Haddad", source_site: "Email", source_form: LEADS, source_channel: "Email", owner_id: null });
    expect(lead!.message).toContain("Pricing for 40 seats\n\nHello, could you send pricing");
    expect(JSON.parse(lead!.raw!)).toMatchObject({ r2Key: jobs[0]!.key, subject: "Pricing for 40 seats" });
  });

  it("an HTML-only email is turned into plain text, scripts dropped", async () => {
    const { env, jobs } = await emailEnv();
    await deliver(env, jobs, htmlOnly, "tomas@lumen-health.example");
    const lead = await env.DB.prepare("SELECT name, message FROM leads WHERE email = 'tomas@lumen-health.example'").first<{ name: string; message: string }>();
    expect(lead!.name).toBe("Lumen Health");
    expect(lead!.message).toContain("We'd like a demo next week.");
    expect(lead!.message).toContain("Thanks & regards");
    expect(lead!.message).not.toContain("alert");
  });

  it("a user's forward logs an email on the client's existing contact", async () => {
    const { env, jobs } = await emailEnv();
    const sam = await seedUser(env, { role: "sales", name: "Sam Ortiz" });
    const now = new Date().toISOString();
    await env.DB.prepare("INSERT INTO contacts (id, first_name, last_name, email, created_at, updated_at) VALUES ('c-jonas', 'Jonas', 'Weber', 'j.weber@kessler-ag.example', ?, ?)")
      .bind(now, now)
      .run();
    const outcome = await deliver(env, jobs, forwardedByUser(sam.email), sam.email);
    expect(outcome).toEqual({ kind: "activity", on: "contact", recordId: "c-jonas" });
    const activity = await env.DB.prepare("SELECT * FROM activities WHERE contact_id = 'c-jonas'").first<Record<string, string>>();
    expect(activity).toMatchObject({ type: "email", subject: "Fwd: Renewal question", owner_id: sam.id, created_by: sam.id });
    expect(activity!.body).toContain("move the renewal to January");
  });

  it("a user's BCC logs an email on the client's open lead", async () => {
    const { env, jobs } = await emailEnv();
    const sam = await seedUser(env, { role: "sales" });
    const first = await deliver(env, jobs, plainFromStranger.replace(/omar@haddad-group\.example/g, "priya@arcadia.example"), "priya@arcadia.example");
    expect(first.kind).toBe("lead");
    const outcome = await deliver(env, jobs, bccByUser(sam.email, "priya@arcadia.example"), sam.email);
    expect(outcome).toMatchObject({ kind: "activity", on: "lead" });
  });

  it("a user's forward about someone unknown creates a lead owned by that user", async () => {
    const { env, jobs } = await emailEnv();
    const sam = await seedUser(env, { role: "sales" });
    const raw = forwardedByUser(sam.email).replace("j.weber@kessler-ag.example", "new.person@fresh.example");
    const outcome = await deliver(env, jobs, raw, sam.email);
    expect(outcome.kind).toBe("lead");
    const lead = await env.DB.prepare("SELECT name, owner_id, source_form FROM leads WHERE email = 'new.person@fresh.example'").first();
    expect(lead).toEqual({ name: "Jonas Weber", owner_id: sam.id, source_form: "forwarded" });
  });

  it("the queue handler acks good messages and retries failing ones", async () => {
    const { env, jobs } = await emailEnv();
    const { message } = fakeMessage(plainFromStranger.replace(/omar@haddad-group\.example/g, "queue@x.example"));
    await receiveEmail(message, env);
    const acked: string[] = [];
    const retried: string[] = [];
    const msg = (id: string, body: EmailReceivedJob) => ({ id, body, attempts: 1, timestamp: new Date(), ack: () => acked.push(id), retry: () => retried.push(id) });
    const brokenDb = { ...env, DB: { prepare: () => { throw new Error("db down"); } } as unknown as D1Database };
    await handleJobs({ queue: "lite-crm-jobs", messages: [msg("good", jobs[0]!)], ackAll: () => {}, retryAll: () => {} } as unknown as MessageBatch<EmailReceivedJob>, env);
    await handleJobs({ queue: "lite-crm-jobs", messages: [msg("bad", jobs[0]!)], ackAll: () => {}, retryAll: () => {} } as unknown as MessageBatch<EmailReceivedJob>, brokenDb);
    expect(acked).toEqual(["good"]);
    expect(retried).toEqual(["bad"]);
  });
});

describe("forwardedSender", () => {
  it("finds the first From line that isn't ours, with its name", () => {
    const text = "From: Me <me@acme.example>\n\n> From: \"Grace Liu\" <grace@meridian.example>";
    expect(forwardedSender(text, new Set(["me@acme.example"]))).toBeNull();
    expect(forwardedSender("From: Grace Liu <grace@meridian.example>", new Set())).toEqual({ address: "grace@meridian.example", name: "Grace Liu" });
    expect(forwardedSender("**From:** Grace Liu [mailto:grace@meridian.example]", new Set())).toEqual({ address: "grace@meridian.example", name: "Grace Liu" });
  });
});
