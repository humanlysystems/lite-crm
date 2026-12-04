import { describe, expect, it } from "vitest";
import { app } from "../src/app";
import { json, sessionAs, stubTurnstile } from "./helpers";

const SITE_ORIGIN = "https://acmelabs.example";

interface FormJson {
  id: string;
  actionUrl: string;
  embedUrl: string;
}

/** An Admin with one site (Turnstile on or off) and one form on it. */
async function siteWithForm(opts: { turnstile?: boolean; redirectUrl?: string; fieldMapping?: Record<string, string>; ownerId?: string | null } = {}) {
  const admin = await sessionAs("admin", { name: "Ada Admin" });
  const site = await json<{ site: { id: string } }>(admin.env, admin.cookie, "POST", "/api/intake/sites", {
    name: "acmelabs.example",
    allowedOrigins: [`${SITE_ORIGIN}/contact`],
    turnstile: opts.turnstile ?? false,
  });
  expect(site.status).toBe(201);
  const form = await json<{ form: FormJson }>(admin.env, admin.cookie, "POST", "/api/intake/forms", {
    siteId: site.body.site.id,
    name: "demo request",
    redirectUrl: opts.redirectUrl ?? "",
    fieldMapping: opts.fieldMapping ?? {},
    defaultOwnerId: opts.ownerId === undefined ? admin.user.id : opts.ownerId,
  });
  expect(form.status).toBe(201);
  return { ...admin, siteId: site.body.site.id, form: form.body.form };
}

function submit(env: Env, formId: string, fields: Record<string, string>, opts: { origin?: string | null; accept?: string; referer?: string } = {}) {
  const headers: Record<string, string> = { "Content-Type": "application/x-www-form-urlencoded" };
  if (opts.origin !== null) headers.Origin = opts.origin ?? SITE_ORIGIN;
  if (opts.accept) headers.Accept = opts.accept;
  if (opts.referer) headers.Referer = opts.referer;
  return app.request(`/f/${formId}`, { method: "POST", headers, body: new URLSearchParams(fields).toString() }, env);
}

async function leadByEmail(env: Env, email: string) {
  return env.DB.prepare("SELECT * FROM leads WHERE email = ?").bind(email).first<Record<string, string | null>>();
}

describe("public form POST /f/:formId", () => {
  it("saves a lead with its source, owner, extra fields and the raw submission", async () => {
    const { env, form, user } = await siteWithForm();
    const res = await submit(
      env,
      form.id,
      { "Full Name": "Halima Rahman", email: "Halima@Northwind.example", company: "Northwind Bank", budget: "50k", utm_medium: "cpc", utm_campaign: "gcc-q4" },
      { referer: `${SITE_ORIGIN}/platform/risk` },
    );
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("Thanks, we got it");
    const lead = await leadByEmail(env, "halima@northwind.example");
    expect(lead).toMatchObject({
      name: "Halima Rahman",
      company_name: "Northwind Bank",
      owner_id: user.id,
      source_site: "acmelabs.example",
      source_form: "demo request",
      source_channel: "Paid search",
      utm_campaign: "gcc-q4",
      landing_page: `${SITE_ORIGIN}/platform/risk`,
      intake_ref: form.id,
    });
    expect(JSON.parse(lead!.extra!)).toEqual({ budget: "50k" });
    expect(JSON.parse(lead!.raw!)).toMatchObject({ "Full Name": "Halima Rahman", budget: "50k" });
  });

  it("redirects with 303 when the form has a redirect URL, and answers JSON with CORS to the embed script", async () => {
    const { env, form } = await siteWithForm({ redirectUrl: "https://acmelabs.example/thanks" });
    const redirect = await submit(env, form.id, { name: "Tomás", email: "tomas@lumen.example" });
    expect(redirect.status).toBe(303);
    expect(redirect.headers.get("location")).toBe("https://acmelabs.example/thanks");

    const fetched = await submit(env, form.id, { name: "Grace", email: "grace@meridian.example" }, { accept: "application/json" });
    expect(fetched.status).toBe(200);
    expect(await fetched.json()).toEqual({ ok: true });
    expect(fetched.headers.get("access-control-allow-origin")).toBe(SITE_ORIGIN);
  });

  it("refuses a wrong or missing Origin, and an archived form", async () => {
    const { env, cookie, form } = await siteWithForm();
    expect((await submit(env, form.id, { name: "X", email: "x1@x.example" }, { origin: "https://evil.example" })).status).toBe(403);
    expect((await submit(env, form.id, { name: "X", email: "x2@x.example" }, { origin: null })).status).toBe(403);
    expect((await json(env, cookie, "POST", `/api/intake/forms/${form.id}/archive`)).status).toBe(200);
    expect((await submit(env, form.id, { name: "X", email: "x3@x.example" })).status).toBe(404);
    expect(await leadByEmail(env, "x1@x.example")).toBeNull();
  });

  it("drops a filled honeypot without saying so", async () => {
    const { env, form } = await siteWithForm();
    const res = await submit(env, form.id, { name: "Bot", email: "bot@spam.example", _hp: "http://spam.example" }, { accept: "application/json" });
    expect(res.status).toBe(200);
    expect(await leadByEmail(env, "bot@spam.example")).toBeNull();
  });

  it("checks Turnstile when the site has it on", async () => {
    const { env, form } = await siteWithForm({ turnstile: true });
    expect((await submit(env, form.id, { name: "No token", email: "nt@x.example" })).status).toBe(400);
    stubTurnstile(false);
    expect((await submit(env, form.id, { name: "Bad token", email: "bt@x.example", "cf-turnstile-response": "bad" })).status).toBe(400);
    stubTurnstile(true);
    expect((await submit(env, form.id, { name: "Good", email: "good@x.example", "cf-turnstile-response": "ok" })).status).toBe(200);
    const lead = await leadByEmail(env, "good@x.example");
    expect(JSON.parse(lead!.raw!)).not.toHaveProperty("cf-turnstile-response");
  });

  it("rejects an oversize body and one without a name or email", async () => {
    const { env, form } = await siteWithForm();
    expect((await submit(env, form.id, { name: "Big", message: "x".repeat(33 * 1024) })).status).toBe(413);
    expect((await submit(env, form.id, { budget: "50k" })).status).toBe(400);
  });

  it("answers 429 when the per-IP limit trips", async () => {
    const { env, form } = await siteWithForm();
    const limited = { ...env, INTAKE_LIMITER: { limit: async () => ({ success: false }) } };
    expect((await submit(limited, form.id, { name: "Y", email: "y@x.example" })).status).toBe(429);
  });

  it("applies the form's own mapping and puts a second submission in a day onto the open lead", async () => {
    const { env, form } = await siteWithForm({ fieldMapping: { org_role: "title" } });
    await submit(env, form.id, { name: "Jonas Weber", email: "jonas@kessler.example", org_role: "CTO", message: "First" });
    await submit(env, form.id, { name: "Jonas Weber", email: "jonas@kessler.example", message: "Second" });
    const { results } = await env.DB.prepare("SELECT id, title FROM leads WHERE email = 'jonas@kessler.example'").all<{ id: string; title: string }>();
    expect(results).toHaveLength(1);
    expect(results[0]!.title).toBe("CTO");
    const note = await env.DB.prepare("SELECT subject, body FROM activities WHERE lead_id = ?").bind(results[0]!.id).first();
    expect(note).toMatchObject({ subject: "Submitted again via acmelabs.example demo request", body: "Second" });
  });

  it("falls back to Unassigned when the default owner is deactivated", async () => {
    const { env, form, user } = await siteWithForm();
    await env.DB.prepare("UPDATE users SET active = 0 WHERE id = ?").bind(user.id).run();
    await submit(env, form.id, { name: "Fatima", email: "fatima@gulfport.example" });
    expect((await leadByEmail(env, "fatima@gulfport.example"))!.owner_id).toBeNull();
  });

  it("allows a CORS preflight only from the site's origins", async () => {
    const { env, form } = await siteWithForm();
    const ok = await app.request(`/f/${form.id}`, { method: "OPTIONS", headers: { Origin: SITE_ORIGIN } }, env);
    expect(ok.status).toBe(204);
    expect(ok.headers.get("access-control-allow-origin")).toBe(SITE_ORIGIN);
    expect((await app.request(`/f/${form.id}`, { method: "OPTIONS", headers: { Origin: "https://evil.example" } }, env)).status).toBe(403);
  });
});

describe("GET /embed.js", () => {
  it("serves the form's script with its post URL, and the Turnstile key only when on", async () => {
    const off = await siteWithForm({ turnstile: false });
    const res = await app.request(`/embed.js?form=${off.form.id}`, {}, off.env);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("javascript");
    const script = await res.text();
    expect(script).toContain(`/f/${off.form.id}`);
    expect(script).toContain('"turnstileSiteKey":null');

    const on = await siteWithForm({ turnstile: true });
    expect(await (await app.request(`/embed.js?form=${on.form.id}`, {}, on.env)).text()).toContain(on.env.TURNSTILE_SITE_KEY);
  });

  it("answers 404 with a console warning for an unknown form", async () => {
    const { env } = await sessionAs("admin");
    const res = await app.request("/embed.js?form=nope", {}, env);
    expect(res.status).toBe(404);
    expect(await res.text()).toContain("console.warn");
  });
});

describe("intake settings API", () => {
  it("lists sites with their forms, snippets and this month's counts", async () => {
    const { env, cookie, form } = await siteWithForm();
    await submit(env, form.id, { name: "Ethan", email: "ethan@brooks.example" });
    const res = await json<{ sites: { id: string; allowedOrigins: string[]; leadsThisMonth: number; forms: (FormJson & { leadsThisMonth: number })[] }[] }>(
      env,
      cookie,
      "GET",
      "/api/intake/sites",
    );
    const site = res.body.sites.find((s) => s.forms.some((f) => f.id === form.id))!;
    expect(site.allowedOrigins).toEqual([SITE_ORIGIN]);
    expect(site.forms[0]!.actionUrl).toBe(`http://localhost:8787/f/${form.id}`);
    expect(site.forms[0]!.leadsThisMonth).toBe(1);
  });

  it("refuses origins that aren't https, and mappings to unknown lead fields", async () => {
    const { env, cookie, siteId } = await siteWithForm();
    const bad = await json(env, cookie, "POST", "/api/intake/sites", { name: "x", allowedOrigins: ["http://acme.example"], turnstile: true });
    expect(bad.status).toBe(400);
    const local = await json(env, cookie, "POST", "/api/intake/sites", { name: "dev", allowedOrigins: ["http://localhost:3000"], turnstile: false });
    expect(local.status).toBe(201);
    const mapping = await json(env, cookie, "POST", "/api/intake/forms", { siteId, name: "f", fieldMapping: { a: "password" } });
    expect(mapping.status).toBe(400);
  });

  it("accepts only http and https thank-you redirects", async () => {
    const { env, cookie, siteId, form } = await siteWithForm();
    for (const redirectUrl of ["javascript:alert(1)", "data:text/html,<script>alert(1)</script>", "ftp://acmelabs.example/thanks"]) {
      expect((await json(env, cookie, "POST", "/api/intake/forms", { siteId, name: "f", redirectUrl })).status).toBe(400);
      expect((await json(env, cookie, "PATCH", `/api/intake/forms/${form.id}`, { redirectUrl })).status).toBe(400);
    }
    for (const redirectUrl of ["https://acmelabs.example/thanks", "http://localhost:3000/thanks", ""]) {
      expect((await json(env, cookie, "POST", "/api/intake/forms", { siteId, name: "f", redirectUrl })).status).toBe(201);
    }
  });

  it("sends a test lead through the real pipeline", async () => {
    const { env, cookie, form, user } = await siteWithForm();
    const res = await json<{ lead: { id: string } }>(env, cookie, "POST", `/api/intake/forms/${form.id}/test`);
    expect(res.status).toBe(201);
    const lead = await env.DB.prepare("SELECT * FROM leads WHERE id = ?").bind(res.body.lead.id).first();
    expect(lead).toMatchObject({ name: "Test lead", owner_id: user.id, source_channel: "Test", intake_ref: form.id });
  });

  it("is Admin only", async () => {
    for (const role of ["manager", "sales", "viewer"] as const) {
      const { env, cookie } = await sessionAs(role);
      expect((await json(env, cookie, "GET", "/api/intake/sites")).status).toBe(403);
      expect((await json(env, cookie, "POST", "/api/intake/api-keys", { name: "k" })).status).toBe(403);
      expect((await json(env, cookie, "GET", "/api/settings/email-intake")).status).toBe(403);
    }
  });
});
