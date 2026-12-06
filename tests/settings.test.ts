import { env as baseEnv } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { call, seedUser, signIn, testEnv } from "./helpers";

describe("company name", () => {
  it("is null until an Admin sets it, then /api/me returns it", async () => {
    const { env, sent } = testEnv();
    const { email } = await seedUser(env, { role: "admin" });
    const cookie = await signIn(env, sent, email);

    expect(await (await call(env, "GET", "/api/me", { cookie })).json()).toMatchObject({ company: { name: null } });

    const res = await call(env, "PUT", "/api/settings/company", { cookie, body: { name: "  Acme Labs  " } });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ company: { name: "Acme Labs" } });
    expect(await (await call(env, "GET", "/api/me", { cookie })).json()).toMatchObject({ company: { name: "Acme Labs" } });
  });

  it("writes an audit row", async () => {
    const { env, sent } = testEnv();
    const { id, email } = await seedUser(env, { role: "admin" });
    const cookie = await signIn(env, sent, email);
    await call(env, "PUT", "/api/settings/company", { cookie, body: { name: "Northwind" } });
    const row = await env.DB.prepare("SELECT object_id, detail FROM audit_log WHERE actor_id = ? AND action = 'settings.updated'")
      .bind(id)
      .first<{ object_id: string; detail: string }>();
    expect(row).toMatchObject({ object_id: "company_name" });
    expect(JSON.parse(row!.detail)).toEqual({ name: "Northwind" });
  });

  it("only Admins can set it", async () => {
    const { env, sent } = testEnv();
    for (const role of ["sales", "viewer"] as const) {
      const { email } = await seedUser(env, { role });
      const cookie = await signIn(env, sent, email);
      expect((await call(env, "PUT", "/api/settings/company", { cookie, body: { name: "X" } })).status).toBe(403);
    }
    expect((await call(env, "PUT", "/api/settings/company", { body: { name: "X" } })).status).toBe(401);
  });

  it("rejects a blank or over-long name", async () => {
    const { env, sent } = testEnv();
    const { email } = await seedUser(env, { role: "admin" });
    const cookie = await signIn(env, sent, email);
    expect((await call(env, "PUT", "/api/settings/company", { cookie, body: { name: "   " } })).status).toBe(400);
    expect((await call(env, "PUT", "/api/settings/company", { cookie, body: { name: "x".repeat(121) } })).status).toBe(400);
  });
});

describe("GET /api/public-config", () => {
  it("returns the Turnstile site key and the mail domain for the placeholder, nothing that names the company", async () => {
    const { env } = testEnv();
    const res = await call(env, "GET", "/api/public-config");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ turnstileSiteKey: baseEnv.TURNSTILE_SITE_KEY, emailDomain: expect.any(String), workspaceDomain: null });
  });

  it("names this install's own mail domain, and none while MAIL_FROM is still the example", async () => {
    const { env } = testEnv();
    // Env's generated type pins MAIL_FROM to the example config's value; each install sets its own.
    const mailingFrom = (from: string) => Object.assign({}, env, { MAIL_FROM: from });
    const example = await (await call(mailingFrom("crm@example.com"), "GET", "/api/public-config")).json<{ emailDomain: string; workspaceDomain: string | null }>();
    expect(example).toMatchObject({ emailDomain: "company.com", workspaceDomain: null });
    const own = await (await call(mailingFrom("CRM@Acme.Test"), "GET", "/api/public-config")).json<{ emailDomain: string; workspaceDomain: string | null }>();
    expect(own).toMatchObject({ emailDomain: "acme.test", workspaceDomain: "acme.test" });
  });
});
