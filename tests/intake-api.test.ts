import { describe, expect, it } from "vitest";
import { app } from "../src/app";
import { json, sessionAs } from "./helpers";

async function adminWithKey(opts: { ownerId?: string | null } = {}) {
  const admin = await sessionAs("admin");
  const res = await json<{ key: { id: string; secret: string } }>(admin.env, admin.cookie, "POST", "/api/intake/api-keys", {
    name: "Partner portal",
    defaultOwnerId: opts.ownerId === undefined ? admin.user.id : opts.ownerId,
  });
  expect(res.status).toBe(201);
  return { ...admin, key: res.body.key };
}

function postLead(env: Env, secret: string | null, body: unknown, headers: Record<string, string> = {}) {
  return app.request(
    "/v1/leads",
    {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(secret ? { Authorization: `Bearer ${secret}` } : {}), ...headers },
      body: typeof body === "string" ? body : JSON.stringify(body),
    },
    env,
  );
}

describe("POST /v1/leads", () => {
  it("creates a lead with the key's owner, API as the site and the given form label", async () => {
    const { env, key, user } = await adminWithKey();
    const res = await postLead(env, key.secret, {
      name: "Priya Natarajan",
      email: "priya@arcadia.example",
      company: "Arcadia Energy",
      form: "partner referral",
      channel: "Partner",
      extra: { partnerId: 42 },
    });
    expect(res.status).toBe(201);
    const { lead } = (await res.json()) as { lead: { id: string } };
    const row = await env.DB.prepare("SELECT * FROM leads WHERE id = ?").bind(lead.id).first<Record<string, string>>();
    expect(row).toMatchObject({ owner_id: user.id, source_site: "API", source_form: "partner referral", source_channel: "Partner", intake_ref: key.id });
    expect(JSON.parse(row!.extra!)).toEqual({ partnerId: "42" });
    const used = await env.DB.prepare("SELECT last_used_at FROM api_keys WHERE id = ?").bind(key.id).first<{ last_used_at: string }>();
    expect(used!.last_used_at).not.toBeNull();
  });

  it("names the website when the caller gives one, and keeps a repeat's extra fields", async () => {
    const { env, key } = await adminWithKey();
    const body = { name: "Ravi K", email: "ravi@delta.example", message: "Need a demo", site: " criuslogic.com\n", form: "contact", extra: { subject: "Request a Demo" } };
    const first = await postLead(env, key.secret, body);
    expect(first.status).toBe(201);
    const { lead } = (await first.json()) as { lead: { id: string } };
    const row = await env.DB.prepare("SELECT source_site, source_form FROM leads WHERE id = ?").bind(lead.id).first();
    expect(row).toEqual({ source_site: "criuslogic.com", source_form: "contact" });

    const again = await postLead(env, key.secret, { ...body, message: "Following up", extra: { subject: "Security" } });
    expect(again.status).toBe(200);
    const note = await env.DB.prepare("SELECT subject, body FROM activities WHERE lead_id = ? AND type = 'note'").bind(lead.id).first();
    expect(note).toEqual({ subject: "Submitted again via criuslogic.com contact", body: "Following up\nsubject: Security" });
  });

  it("refuses a missing, wrong or revoked key", async () => {
    const { env, cookie, key } = await adminWithKey();
    expect((await postLead(env, null, { name: "A" })).status).toBe(401);
    expect((await postLead(env, "lcrm_wrong", { name: "A" })).status).toBe(401);
    expect((await json(env, cookie, "POST", `/api/intake/api-keys/${key.id}/revoke`)).status).toBe(200);
    expect((await postLead(env, key.secret, { name: "A" })).status).toBe(401);
  });

  it("never lists the key itself", async () => {
    const { env, cookie, key } = await adminWithKey();
    const list = await json<{ keys: Record<string, unknown>[] }>(env, cookie, "GET", "/api/intake/api-keys");
    expect(JSON.stringify(list.body)).not.toContain(key.secret);
    expect(list.body.keys.find((k) => k.id === key.id)).toMatchObject({ prefix: key.secret.slice(0, 12) });
  });

  it("replays the first answer for the same Idempotency-Key and body", async () => {
    const { env, key } = await adminWithKey();
    const body = { name: "Omar Haddad", email: "omar@haddad.example" };
    const first = await postLead(env, key.secret, body, { "Idempotency-Key": "abc-1" });
    const again = await postLead(env, key.secret, body, { "Idempotency-Key": "abc-1" });
    expect(first.status).toBe(201);
    expect(again.status).toBe(201);
    expect(await again.json()).toEqual(await first.json());
    const { results } = await env.DB.prepare("SELECT id FROM leads WHERE email = 'omar@haddad.example'").all();
    expect(results).toHaveLength(1);
    const notes = await env.DB.prepare("SELECT COUNT(*) AS n FROM activities WHERE lead_id = ?").bind(results[0]!.id).first<{ n: number }>();
    expect(notes!.n).toBe(0);
  });

  it("refuses the same key with a different body, and releases a key whose request failed", async () => {
    const { env, key } = await adminWithKey();
    await postLead(env, key.secret, { name: "One", email: "one@x.example" }, { "Idempotency-Key": "k2" });
    expect((await postLead(env, key.secret, { name: "Two", email: "two@x.example" }, { "Idempotency-Key": "k2" })).status).toBe(409);

    expect((await postLead(env, key.secret, { budget: 1 }, { "Idempotency-Key": "k3" })).status).toBe(400);
    expect((await postLead(env, key.secret, { name: "Fixed", email: "fixed@x.example" }, { "Idempotency-Key": "k3" })).status).toBe(201);
  });

  it("answers in_progress while the first request with a key hasn't finished", async () => {
    const { env, key } = await adminWithKey();
    const body = JSON.stringify({ name: "Slow" });
    const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(body));
    const hex = [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, "0")).join("");
    await env.DB.prepare("INSERT INTO idempotency_keys (api_key_id, key, request_hash, created_at) VALUES (?, 'k4', ?, ?)").bind(key.id, hex, new Date().toISOString()).run();
    const res = await postLead(env, key.secret, body, { "Idempotency-Key": "k4" });
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("in_progress");
  });

  it("rejects non-JSON, oversize bodies and rate-limited keys", async () => {
    const { env, key } = await adminWithKey();
    expect((await postLead(env, key.secret, "not json")).status).toBe(400);
    expect((await postLead(env, key.secret, { name: "A", message: "x".repeat(33 * 1024) })).status).toBe(413);
    const limited = { ...env, API_LIMITER: { limit: async () => ({ success: false }) } };
    expect((await postLead(limited, key.secret, { name: "A" })).status).toBe(429);
  });

  it("is not behind the app's CSRF guard: a server call with no Origin works", async () => {
    const { env, key } = await adminWithKey();
    expect((await postLead(env, key.secret, { name: "Server", email: "server@x.example" })).status).toBe(201);
  });
});

async function adminWithHook(preset: "generic" | "google_ads", fieldMapping: Record<string, string> = {}) {
  const admin = await sessionAs("admin");
  const res = await json<{ hook: { id: string; secret: string; url: string } }>(admin.env, admin.cookie, "POST", "/api/intake/hooks", {
    name: preset === "generic" ? "Zapier" : "Google Ads",
    preset,
    fieldMapping,
    defaultOwnerId: null,
  });
  expect(res.status).toBe(201);
  return { ...admin, hook: res.body.hook };
}

const postHook = (env: Env, id: string, body: unknown, headers: Record<string, string> = {}) =>
  app.request(`/v1/hooks/${id}`, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body) }, env);

describe("POST /v1/hooks/:id", () => {
  it("generic: takes the secret as a bearer token or X-Hook-Secret, flat or under `fields`", async () => {
    const { env, hook } = await adminWithHook("generic", { webinar: "message" });
    const flat = await postHook(env, hook.id, { name: "Fatima", email: "fatima@gulfport.example", form: "webinar sign-up" }, { Authorization: `Bearer ${hook.secret}` });
    expect(flat.status).toBe(201);
    const nested = await postHook(env, hook.id, { fields: { name: "Ethan", email: "ethan@brooks.example", webinar: "Dec" } }, { "X-Hook-Secret": hook.secret });
    expect(nested.status).toBe(201);
    const fatima = await env.DB.prepare("SELECT * FROM leads WHERE email = 'fatima@gulfport.example'").first();
    expect(fatima).toMatchObject({ source_site: "Zapier", source_form: "webinar sign-up", owner_id: null, intake_ref: hook.id });
    expect(await env.DB.prepare("SELECT message FROM leads WHERE email = 'ethan@brooks.example'").first()).toMatchObject({ message: "Dec" });
  });

  it("generic: refuses a missing or wrong secret, and an archived hook", async () => {
    const { env, cookie, hook } = await adminWithHook("generic");
    expect((await postHook(env, hook.id, { name: "A" })).status).toBe(401);
    expect((await postHook(env, hook.id, { name: "A" }, { "X-Hook-Secret": "wrong" })).status).toBe(401);
    await json(env, cookie, "POST", `/api/intake/hooks/${hook.id}/archive`);
    expect((await postHook(env, hook.id, { name: "A" }, { "X-Hook-Secret": hook.secret })).status).toBe(404);
  });

  it("google_ads: maps the lead form columns, checks google_key and keeps the click id", async () => {
    const { env, hook } = await adminWithHook("google_ads");
    const payload = {
      lead_id: "TeSter-123",
      api_version: "1.0",
      form_id: 40000000001,
      campaign_id: 20000000002,
      google_key: hook.secret,
      is_test: true,
      gcl_id: "gclid-abc",
      user_column_data: [
        { column_name: "Full Name", string_value: "Grace Liu", column_id: "FULL_NAME" },
        { column_name: "User Email", string_value: "grace.liu@meridian.example", column_id: "EMAIL" },
        { column_name: "Company Name", string_value: "Meridian Insurance", column_id: "COMPANY_NAME" },
        { column_name: "What is your budget?", string_value: "50k", column_id: "BUDGET_QUESTION" },
      ],
    };
    expect((await postHook(env, hook.id, { ...payload, google_key: "wrong" })).status).toBe(401);
    expect((await postHook(env, hook.id, payload)).status).toBe(201);
    const lead = await env.DB.prepare("SELECT * FROM leads WHERE email = 'grace.liu@meridian.example'").first<Record<string, string>>();
    expect(lead).toMatchObject({
      name: "Grace Liu",
      company_name: "Meridian Insurance",
      source_site: "Google Ads",
      source_form: "lead form (test)",
      source_channel: "Paid search",
      utm_campaign: "20000000002",
    });
    expect(JSON.parse(lead!.extra!)).toMatchObject({ "What is your budget?": "50k", gclid: "gclid-abc" });
    expect(lead!.raw).not.toContain(hook.secret);
  });
});
