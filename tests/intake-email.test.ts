import { describe, expect, it } from "vitest";
import { type EmailReceivedJob, InboundLimitReached, MAX_EMAIL_BYTES, forwardedSender, processEmail, receiveEmail } from "../src/intake/email-intake";
import { dmarcPassedFor, firstHeaderField, parseAuthenticationResults, readHeaderBlock } from "../src/intake/authentication-results";
import { loadTimeline } from "../src/crm/timeline";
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

/** What Cloudflare Email Routing writes when the sender's domain passed (or failed) DMARC. */
function cloudflareAuthResults(envelopeFrom: string, dmarc = "pass") {
  const domain = envelopeFrom.split("@")[1];
  return `mx.cloudflare.net; dkim=pass header.d=${domain} header.s=sel header.b=abc; spf=pass (mx.cloudflare.net: domain of ${envelopeFrom} designates 192.0.2.1 as permitted sender) smtp.mailfrom=${envelopeFrom}; dmarc=${dmarc} header.from=${domain}`;
}

function fakeMessage(raw: string, opts: { to?: string; from?: string; size?: number; authenticated?: boolean; authResults?: string[] } = {}) {
  const rejected: string[] = [];
  const envelopeFrom = opts.from ?? "omar@haddad-group.example";
  const headers = new Headers();
  const authResults = opts.authResults ?? (opts.authenticated ? [cloudflareAuthResults(envelopeFrom)] : []);
  // Email Routing prepends its field to the raw message; headers.get would join them all into one string.
  for (const value of authResults) headers.append("Authentication-Results", value);
  const withAuthResults = authResults.map((value) => `Authentication-Results: ${value}\r\n`).join("") + raw;
  const message = {
    from: envelopeFrom,
    to: opts.to ?? LEADS,
    raw: new Response(withAuthResults).body!,
    rawSize: opts.size ?? raw.length,
    headers,
    setReject: (reason: string) => void rejected.push(reason),
    forward: async () => ({}) as EmailSendResult,
    reply: async () => ({}) as EmailSendResult,
  } as unknown as ForwardableEmailMessage;
  return { message, rejected };
}

/** Receives a message and runs the queued job, as the real email() → queue() path does. */
async function deliver(env: Env, jobs: EmailReceivedJob[], raw: string, from?: string, opts: { authenticated?: boolean } = {}) {
  const { message, rejected } = fakeMessage(raw, { from, authenticated: opts.authenticated });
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

  it("rejects unknown recipients and oversize messages, and defers a sender over the limit", async () => {
    const { env, jobs } = await emailEnv();
    const unknown = fakeMessage(plainFromStranger, { to: "ceo@acme.example" });
    await receiveEmail(unknown.message, env);
    expect(unknown.rejected).toEqual(["Unknown recipient"]);

    const big = fakeMessage(plainFromStranger, { size: MAX_EMAIL_BYTES + 1 });
    await receiveEmail(big.message, env);
    expect(big.rejected).toEqual(["Message too large"]);

    const limited = fakeMessage(plainFromStranger);
    // Thrown, so Cloudflare answers with a temporary 4xx and the sender retries; setReject would be a permanent bounce.
    await expect(receiveEmail(limited.message, { ...env, INTAKE_LIMITER: { limit: async () => ({ success: false }) } })).rejects.toThrow(InboundLimitReached);
    expect(limited.rejected).toEqual([]);
    expect(jobs).toHaveLength(0);
  });

  it("limits per sender, per sender domain and across all inbound mail", async () => {
    const { env, jobs } = await emailEnv();
    const keys: string[] = [];
    const limiterRefusing = (refusedKey: string | null): RateLimit => ({
      limit: async ({ key }: { key: string }) => {
        keys.push(key);
        return { success: key !== refusedKey };
      },
    });
    const allowed = fakeMessage(plainFromStranger, { from: "Omar@Haddad-Group.example" });
    await receiveEmail(allowed.message, { ...env, INTAKE_LIMITER: limiterRefusing(null) });
    expect(keys).toEqual(["mail:omar@haddad-group.example", "mail-domain:haddad-group.example", "email:all"]);
    expect(allowed.rejected).toEqual([]);

    // A spammer rotating mailboxes on one domain is caught by the domain key; a flood from many domains by the global one.
    for (const refusedKey of ["mail-domain:haddad-group.example", "email:all"]) {
      const limited = fakeMessage(plainFromStranger, { from: `x${crypto.randomUUID().slice(0, 6)}@haddad-group.example` });
      await expect(receiveEmail(limited.message, { ...env, INTAKE_LIMITER: limiterRefusing(refusedKey) })).rejects.toThrow(InboundLimitReached);
    }
    expect(jobs).toHaveLength(1);
  });

  it("counts a teammate's authenticated mail on its own key, past a flood that filled every stranger key", async () => {
    const { env, jobs } = await emailEnv();
    const teammate = await seedUser(env, { role: "sales", email: "dana.reed@lakeview-team.example" });
    const keys: string[] = [];
    // A stranger claiming the team's domain filled the address, domain and shared keys.
    const strangerKeysFull: RateLimit = {
      limit: async ({ key }: { key: string }) => {
        keys.push(key);
        return { success: key.startsWith("mail-team:") };
      },
    };
    await receiveEmail(fakeMessage(plainFromStranger, { from: teammate.email, authenticated: true }).message, { ...env, INTAKE_LIMITER: strangerKeysFull });
    expect(keys).toEqual(["mail-team:dana.reed@lakeview-team.example"]);
    expect(jobs).toHaveLength(1);
  });

  it("records the envelope sender and whether Cloudflare saw DMARC pass for its domain", async () => {
    const { env, jobs } = await emailEnv();
    await receiveEmail(fakeMessage(plainFromStranger, { from: "Omar@haddad-group.example", authenticated: true }).message, env);
    await receiveEmail(fakeMessage(plainFromStranger).message, env);
    expect(jobs[0]).toMatchObject({ envelopeFrom: "omar@haddad-group.example", senderAuthenticated: true });
    expect(jobs[1]).toMatchObject({ envelopeFrom: "omar@haddad-group.example", senderAuthenticated: false });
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
    const outcome = await deliver(env, jobs, forwardedByUser(sam.email), sam.email, { authenticated: true });
    expect(outcome).toEqual({ kind: "activity", on: "contact", recordId: "c-jonas" });
    const activity = await env.DB.prepare("SELECT * FROM activities WHERE contact_id = 'c-jonas'").first<Record<string, string>>();
    expect(activity).toMatchObject({ type: "email", subject: "Fwd: Renewal question", owner_id: sam.id, created_by: sam.id });
    expect(activity!.body).toContain("move the renewal to January");
    // The timeline says it was logged by email rather than typed in; a hand-written note doesn't.
    await env.DB.prepare("INSERT INTO activities (id, type, subject, body, contact_id, created_at, updated_at) VALUES ('a-typed', 'note', '', 'Typed', 'c-jonas', ?, ?)")
      .bind(now, now)
      .run();
    const timeline = await loadTimeline(env.DB, "contact", "c-jonas");
    expect(timeline.find((e) => e.kind === "activity" && e.type === "email")).toMatchObject({ loggedByEmail: true });
    expect(timeline.find((e) => e.id === "a-typed")).toMatchObject({ loggedByEmail: false });
  });

  it("a user's BCC logs an email on the client's open lead", async () => {
    const { env, jobs } = await emailEnv();
    const sam = await seedUser(env, { role: "sales" });
    const first = await deliver(env, jobs, plainFromStranger.replace(/omar@haddad-group\.example/g, "priya@arcadia.example"), "priya@arcadia.example");
    expect(first.kind).toBe("lead");
    const outcome = await deliver(env, jobs, bccByUser(sam.email, "priya@arcadia.example"), sam.email, { authenticated: true });
    expect(outcome).toMatchObject({ kind: "activity", on: "lead" });
  });

  it("a user's forward about someone unknown creates a lead owned by that user", async () => {
    const { env, jobs } = await emailEnv();
    const sam = await seedUser(env, { role: "sales" });
    const raw = forwardedByUser(sam.email).replace("j.weber@kessler-ag.example", "new.person@fresh.example");
    const outcome = await deliver(env, jobs, raw, sam.email, { authenticated: true });
    expect(outcome.kind).toBe("lead");
    const lead = await env.DB.prepare("SELECT name, owner_id, source_form FROM leads WHERE email = 'new.person@fresh.example'").first();
    expect(lead).toEqual({ name: "Jonas Weber", owner_id: sam.id, source_form: "forwarded" });
  });

  it("mail from a Viewer or Accounts user logs nothing, as they can't add to records in the app", async () => {
    const { env, jobs } = await emailEnv();
    for (const role of ["viewer", "accounts"] as const) {
      const reader = await seedUser(env, { role });
      const raw = forwardedByUser(reader.email).replace("j.weber@kessler-ag.example", `someone-${role}@fresh.example`);
      expect(await deliver(env, jobs, raw, reader.email, { authenticated: true })).toEqual({ kind: "ignored", reason: "sender can't add to records" });
      expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM leads WHERE email = ?").bind(`someone-${role}@fresh.example`).first<{ n: number }>()).toEqual({ n: 0 });
    }
  });

  it("with own records on, a rep's mail logs nothing on another rep's contact", async () => {
    const { env, jobs } = await emailEnv();
    const sam = await seedUser(env, { role: "sales" });
    const other = await seedUser(env, { role: "sales" });
    const now = new Date().toISOString();
    const email = `hidden-${crypto.randomUUID().slice(0, 6)}@kessler-ag.example`;
    await env.DB.prepare("INSERT INTO contacts (id, first_name, last_name, email, owner_id, created_at, updated_at) VALUES (?, 'Jonas', 'Weber', ?, ?, ?, ?)")
      .bind(`c-${email}`, email, other.id, now, now)
      .run();
    await env.DB.prepare("INSERT INTO settings (key, value, updated_at) VALUES ('own_records_only', '1', ?) ON CONFLICT(key) DO UPDATE SET value = '1'").bind(now).run();
    try {
      const outcome = await deliver(env, jobs, forwardedByUser(sam.email).replace("j.weber@kessler-ag.example", email), sam.email, { authenticated: true });
      expect(outcome).toEqual({ kind: "ignored", reason: "record not visible to sender" });
    } finally {
      await env.DB.prepare("DELETE FROM settings WHERE key = 'own_records_only'").run();
    }
  });

  it("a forged From naming one of our users, without DMARC pass, is treated as a stranger's lead", async () => {
    const { env, jobs } = await emailEnv();
    const sam = await seedUser(env, { role: "sales", email: "sam.forged@acme.example" });
    const now = new Date().toISOString();
    await env.DB.prepare("INSERT INTO contacts (id, first_name, last_name, email, created_at, updated_at) VALUES ('c-forged', 'Jonas', 'Weber', 'j.weber.forged@kessler-ag.example', ?, ?)")
      .bind(now, now)
      .run();
    // The attacker's own server: the envelope is theirs, the header From is Sam's, and nothing passed DMARC.
    const raw = forwardedByUser(sam.email).replace("j.weber@kessler-ag.example", "j.weber.forged@kessler-ag.example");
    const outcome = await deliver(env, jobs, raw, "attacker@evil.example");
    expect(outcome.kind).toBe("lead");
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM activities WHERE contact_id = 'c-forged'").first<{ n: number }>()).toEqual({ n: 0 });
    const lead = await env.DB.prepare("SELECT owner_id, source_form FROM leads WHERE email = ?").bind(sam.email).first();
    expect(lead).toEqual({ owner_id: null, source_form: LEADS });
  });

  it("needs DMARC pass AND an envelope sender equal to the header From to count as a user's mail", async () => {
    const { env, jobs } = await emailEnv();
    const sam = await seedUser(env, { role: "sales", email: "sam.envelope@acme.example" });
    // Same envelope, but DMARC failed.
    const failed = fakeMessage(forwardedByUser(sam.email), { from: sam.email, authResults: [cloudflareAuthResults(sam.email, "fail")] });
    await receiveEmail(failed.message, env);
    expect((await processEmail(env, jobs.at(-1)!)).kind).toBe("lead");
    // DMARC passed, but for a different envelope sender than the header From.
    const mismatched = fakeMessage(forwardedByUser(sam.email), { from: "someone.else@acme.example", authenticated: true });
    await receiveEmail(mismatched.message, env);
    expect((await processEmail(env, jobs.at(-1)!)).kind).toBe("lead");
    // A job queued before this change carries neither field: never trusted.
    // Stored under a key of its own: each stored message becomes a lead only once.
    const legacyKey = `${jobs.at(-1)!.key}.legacy`;
    await env.FILES.put(legacyKey, await (await env.FILES.get(jobs.at(-1)!.key))!.arrayBuffer());
    const legacyJob: EmailReceivedJob = { type: "email.received", key: legacyKey, to: LEADS };
    expect((await processEmail(env, legacyJob)).kind).toBe("lead");
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM activities WHERE owner_id = ?").bind(sam.id).first<{ n: number }>()).toEqual({ n: 0 });
  });

  it("processing the same job twice logs the activity once (queues deliver at least once)", async () => {
    const { env, jobs } = await emailEnv();
    const sam = await seedUser(env, { role: "sales", email: "sam.retry@acme.example" });
    const now = new Date().toISOString();
    await env.DB.prepare("INSERT INTO contacts (id, first_name, last_name, email, created_at, updated_at) VALUES ('c-retry', 'Jonas', 'Weber', 'j.weber.retry@kessler-ag.example', ?, ?)")
      .bind(now, now)
      .run();
    const raw = forwardedByUser(sam.email).replace("j.weber@kessler-ag.example", "j.weber.retry@kessler-ag.example");
    const first = await deliver(env, jobs, raw, sam.email, { authenticated: true });
    const redelivered = await processEmail(env, jobs.at(-1)!);
    expect(first).toEqual({ kind: "activity", on: "contact", recordId: "c-retry" });
    expect(redelivered).toEqual(first);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM activities WHERE contact_id = 'c-retry'").first<{ n: number }>()).toEqual({ n: 1 });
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

describe("dmarcPassedFor", () => {
  const pass = "mx.cloudflare.net; dkim=pass header.d=acme.example; spf=pass smtp.mailfrom=sam@acme.example; dmarc=pass header.from=acme.example";

  it("accepts only a DMARC pass for exactly the sender's domain", () => {
    expect(dmarcPassedFor(pass, "acme.example")).toBe(true);
    expect(dmarcPassedFor(pass.toUpperCase(), "acme.example")).toBe(true);
    expect(dmarcPassedFor(pass, "evil.example")).toBe(false);
    expect(dmarcPassedFor(pass.replace("dmarc=pass", "dmarc=fail"), "acme.example")).toBe(false);
    expect(dmarcPassedFor(pass.replace(" header.from=acme.example", ""), "acme.example")).toBe(false);
    expect(dmarcPassedFor(pass.replace("header.from=acme.example", "header.from=acme.example.evil.example"), "acme.example")).toBe(false);
    expect(dmarcPassedFor(null, "acme.example")).toBe(false);
    expect(dmarcPassedFor("mx.cloudflare.net; spf=pass smtp.mailfrom=sam@acme.example", "acme.example")).toBe(false);
  });

  it("trusts only a field that names Cloudflare", () => {
    expect(dmarcPassedFor("relay.evil.example; dmarc=pass header.from=acme.example", "acme.example")).toBe(false);
    expect(dmarcPassedFor("mx.cloudflare.net.evil.example; dmarc=pass header.from=acme.example", "acme.example")).toBe(false);
  });

  it("reads quotes and comments as data, never as structure", () => {
    expect(dmarcPassedFor("mx.cloudflare.net; dmarc=fail (dmarc=pass header.from=acme.example) header.from=acme.example", "acme.example")).toBe(false);
    // A quoted "(" can't open a comment that hides the real result.
    expect(dmarcPassedFor('mx.cloudflare.net; spf=pass smtp.mailfrom="("@evil.example; dmarc=fail header.from=acme.example', "acme.example")).toBe(false);
    // A quoted ";" or "," can't cut the field short of its pass.
    expect(dmarcPassedFor('mx.cloudflare.net; spf=pass smtp.mailfrom="a,b;c"@acme.example; dmarc=pass header.from=acme.example', "acme.example")).toBe(true);
    // A quote or comment left open makes the field unreadable.
    expect(dmarcPassedFor('mx.cloudflare.net; spf=pass smtp.mailfrom="open@acme.example; dmarc=pass header.from=acme.example', "acme.example")).toBe(false);
    expect(dmarcPassedFor("mx.cloudflare.net; spf=pass ) dmarc=pass header.from=acme.example", "acme.example")).toBe(false);
  });
});

describe("parseAuthenticationResults", () => {
  const domain = "acme.example";
  it("counts a DMARC result with a method version like any other", () => {
    expect(dmarcPassedFor("mx.cloudflare.net; dmarc=pass header.from=acme.example; dmarc/1=fail header.from=acme.example", domain)).toBe(false);
    expect(dmarcPassedFor("mx.cloudflare.net; dmarc/1=pass header.from=acme.example", domain)).toBe(true);
  });

  it("treats a field that breaks the grammar as no result", () => {
    expect(dmarcPassedFor("mx.cloudflare.net nonsense; dmarc=pass header.from=acme.example", domain)).toBe(false);
    expect(dmarcPassedFor("mx.cloudflare.net; dmarc=pass1 header.from=acme.example", domain)).toBe(false);
    expect(dmarcPassedFor("mx.cloudflare.net; dmarc=pass x-header.from=acme.example", domain)).toBe(false);
    expect(dmarcPassedFor("mx.cloudflare.net; dmarc=pass header.from=acme.example garbage", domain)).toBe(false);
    expect(dmarcPassedFor("mx.cloudflare.net", domain)).toBe(false);
  });

  it("reads space around the property dot, a quoted authserv-id, a version and the no-result form", () => {
    expect(dmarcPassedFor("mx.cloudflare.net; dmarc=pass header . from=acme.example", domain)).toBe(true);
    expect(dmarcPassedFor('"mx.cloudflare.net"; dmarc=pass header.from=acme.example', domain)).toBe(true);
    expect(dmarcPassedFor("mx.cloudflare.net 1; dmarc=pass header.from=acme.example", domain)).toBe(true);
    expect(parseAuthenticationResults("mx.cloudflare.net; none")).toEqual({ authservId: "mx.cloudflare.net", results: [] });
  });

  it("reads every property value form the grammar allows", () => {
    expect(dmarcPassedFor('mx.cloudflare.net; dmarc=pass header.from=acme.example policy.foo=""', domain)).toBe(true);
    expect(dmarcPassedFor('mx.cloudflare.net; spf=pass smtp.mailfrom="sam" (comment) @acme.example; dmarc=pass header.from=acme.example', domain)).toBe(true);
    expect(dmarcPassedFor("mx.cloudflare.net; dmarc=pass header.from=acme.example policy.-rule=x", domain)).toBe(true);
    expect(dmarcPassedFor("mx.cloudflare.net; spf=pass smtp.mailfrom=jos\u00e9@acme.example; dmarc=pass header.from=acme.example", domain)).toBe(true);
    expect(dmarcPassedFor('mx.cloudflare.net; spf=pass smtp.mailfrom=sam."smith" (x) . jr@acme.example; dmarc=pass header.from=acme.example', domain)).toBe(true);
  });

  it("rejects malformed values, separators, reason order and empty results", () => {
    for (const field of [
      'mx.cloudflare.net; dmarc=pass header.from=acme."example"',
      "mx.cloudflare.net; spf=pass smtp.mailfrom=a@@b; dmarc=pass header.from=acme.example",
      "mx.cloudflare.net; dmarc=pass header.from=acme.example reason=x",
      "mx.cloudflare.net; dmarc=pass reason=x reason=y header.from=acme.example",
      'mx.cloudflare.net; dmarc=pass reason="ok"header.from=acme.example',
      '"mx.cloudflare.net"1; dmarc=pass header.from=acme.example',
      "mx.cloudflare.net; dmarc=pass header.from=acme.example; none",
      "mx.cloudflare.net; dmarc=pass header.from=acme.example;",
      "mx.cloudflare.net; dmarc=pass header.from=evil.example header.from=acme.example",
      "mx.cloudflare.net; dkim=pass header.b=Ab(c; dmarc=pass header.from=acme.example",
      "mx.cloudflare.net; spf=pass smtp.mailfrom=sam@ (x) acme.example; dmarc=pass header.from=acme.example",
      "mx.cloudflare.net; dkim=pass header.i=@example; dmarc=pass header.from=acme.example",
    ])
      expect(dmarcPassedFor(field, domain), field).toBe(false);
    expect(parseAuthenticationResults("mx.cloudflare.net;")).toBeNull();
  });

  it("keeps the case of property values", () => {
    expect(parseAuthenticationResults('mx.cloudflare.net; dkim=pass header.b="Ab+c/D="')?.results[0]?.properties.get("header.b")).toBe("Ab+c/D=");
  });

  it("reads a field shaped like the ones Cloudflare writes", () => {
    const field =
      'mx.cloudflare.net; dkim=pass header.d=acme.example header.s=s1 header.b=Ab+c/D=; dmarc=pass header.from=acme.example policy.dmarc=reject; spf=pass (mx.cloudflare.net: domain of sam@acme.example designates 192.0.2.1 as permitted sender) smtp.mailfrom="sam"@acme.example; arc=none smtp.remote-ip=2001:db8::1';
    expect(dmarcPassedFor(field, domain)).toBe(true);
    expect(dmarcPassedFor(field.replace("dmarc=pass", "dmarc=fail"), domain)).toBe(false);
  });
});

describe("readHeaderBlock", () => {
  const streamOf = (...chunks: (string | Uint8Array)[]) =>
    new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(typeof chunk === "string" ? new TextEncoder().encode(chunk) : chunk);
        controller.close();
      },
    });
  const cap = 256 * 1024;

  it("finds the end of the headers across chunk boundaries, with CRLF or LF", async () => {
    expect(await readHeaderBlock(streamOf("A: 1\r", "\n\r", "\nbody"))).toBe("A: 1");
    expect(await readHeaderBlock(streamOf("A: 1\n", "\nbody"))).toBe("A: 1");
    expect(await readHeaderBlock(streamOf("A: 1\r\nB: 2"))).toBe("A: 1\r\nB: 2");
  });

  it("stops at an empty first line, so body text never reads as a header", async () => {
    expect(await readHeaderBlock(streamOf("\r\nAuthentication-Results: mx.cloudflare.net; dmarc=pass header.from=acme.example\r\n\r\n"))).toBe("");
    expect(await readHeaderBlock(streamOf("\r", "\nAuthentication-Results: x\r\n\r\n"))).toBe("");
  });

  it("keeps a block of exactly the cap however the break is split, and counts bytes, not characters", async () => {
    const block = `X: ${"a".repeat(cap - 3)}`;
    expect(await readHeaderBlock(streamOf(`${block}\r\n\r\nbody`))).toBe(block);
    expect(await readHeaderBlock(streamOf(`${block}\r`, "\n\r\nbody"))).toBe(block);
    expect(await readHeaderBlock(streamOf(`${block}a\r\n\r\nbody`))).toBeNull();
    expect(await readHeaderBlock(streamOf(`X: ${"\u00e9".repeat(140000)}\r\n\r\nbody`))).toBeNull();
  });
});

describe("firstHeaderField", () => {
  it("returns the topmost field, unfolded, and ignores the ones below it", () => {
    const block = "Authentication-Results: mx.cloudflare.net;\r\n dmarc=pass header.from=acme.example\r\nauthentication-results: mx.cloudflare.net; dmarc=fail\r\nSubject: x";
    expect(firstHeaderField(block, "Authentication-Results")).toBe("mx.cloudflare.net; dmarc=pass header.from=acme.example");
    expect(firstHeaderField("Subject: x", "Authentication-Results")).toBeNull();
    expect(firstHeaderField("Authentication-Results : mx.cloudflare.net; dmarc=fail\r\nAuthentication-Results: x; dmarc=pass", "Authentication-Results")).toBe("mx.cloudflare.net; dmarc=fail");
  });
});

describe("Cloudflare's field in the raw message", () => {
  it("decides from the topmost field only, whatever the sender added below it", async () => {
    const { env, jobs } = await emailEnv();
    const sam = await seedUser(env, { role: "sales", email: "sam.raw@acme.example" });
    // Cloudflare's field failed DMARC; the sender's own pass below it, even one naming Cloudflare, counts for nothing.
    const forged = fakeMessage(forwardedByUser(sam.email), {
      from: sam.email,
      authResults: [cloudflareAuthResults(sam.email, "fail"), "mx.cloudflare.net; dmarc=pass header.from=acme.example", "dmarc=pass header.from=acme.example"],
    });
    await receiveEmail(forged.message, env);
    expect(jobs.at(-1)!.senderAuthenticated).toBe(false);
    // Cloudflare's pass on top stays a pass, whatever the sender wrote below it.
    const genuine = fakeMessage(forwardedByUser(sam.email), { from: sam.email, authResults: [cloudflareAuthResults(sam.email), "relay.example; dmarc=fail header.from=acme.example"] });
    await receiveEmail(genuine.message, env);
    expect(jobs.at(-1)!.senderAuthenticated).toBe(true);
    // A header block too long to read whole counts as no result, even with Cloudflare's pass on top.
    const padded = fakeMessage(`X-Padding: ${"a".repeat(300 * 1024)}\r\n${forwardedByUser(sam.email)}`, { from: sam.email, authResults: [cloudflareAuthResults(sam.email)] });
    await receiveEmail(padded.message, env);
    expect(jobs.at(-1)!.senderAuthenticated).toBe(false);
    // The whole message, Cloudflare's field included, still reaches R2.
    expect(await (await env.FILES.get(jobs.at(-1)!.key))!.text()).toContain("Authentication-Results: mx.cloudflare.net");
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

describe("redelivered jobs", () => {
  it("turns a stranger's email into a lead once, however often the queue delivers it", async () => {
    const { env, jobs } = await emailEnv();
    const first = await deliver(env, jobs, plainFromStranger);
    expect(first.kind).toBe("lead");
    if (first.kind !== "lead") return;
    // The same sender may already have a lead from earlier tests in this file, so count rather than expect zero.
    const countNotes = async () =>
      (await env.DB.prepare("SELECT COUNT(*) AS n FROM activities WHERE lead_id = ?").bind(first.leadId).first<{ n: number }>())!.n;
    const before = await countNotes();
    expect(await processEmail(env, jobs.at(-1)!)).toEqual({ kind: "ignored", reason: "already processed" });
    expect(await countNotes()).toBe(before);
  });
});
