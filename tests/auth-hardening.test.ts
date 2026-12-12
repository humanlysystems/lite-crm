import { describe, expect, it } from "vitest";
import { BOT_OK, ORIGIN, ageSessions, call, extractToken, json, seedUser, sessionAs, sessionCookie, signIn, testEnv } from "./helpers";
import { createSoftAuthenticator } from "./support/soft-authenticator";

type ErrorBody = { error: { code: string; message: string } };

interface ChallengeBody {
  challengeId: string;
  options: { challenge: string; allowCredentials?: { id: string; transports?: string[] }[] };
}

const REAUTH_MESSAGE = "For security, sign in again to do this.";

describe("sensitive actions need a fresh sign-in", () => {
  it("an old session can't ask to register a passkey; a fresh one can", async () => {
    const s = await sessionAs("sales");
    expect((await call(s.env, "POST", "/api/passkeys/register/options", { cookie: s.cookie })).status).toBe(200);

    await ageSessions(s.env, s.user.id, 16);
    const stale = await json<ErrorBody>(s.env, s.cookie, "POST", "/api/passkeys/register/options");
    expect(stale.status).toBe(403);
    expect(stale.body.error).toMatchObject({ code: "reauth_required", message: REAUTH_MESSAGE });
  });

  it("an old session can't finish registering a passkey either", async () => {
    const s = await sessionAs("sales");
    const authenticator = await createSoftAuthenticator("localhost", ORIGIN);
    const reg = await json<ChallengeBody>(s.env, s.cookie, "POST", "/api/passkeys/register/options");
    await ageSessions(s.env, s.user.id, 16);
    const res = await json<ErrorBody>(s.env, s.cookie, "POST", "/api/passkeys/register/verify", {
      challengeId: reg.body.challengeId,
      response: await authenticator.register(reg.body.options),
      name: "Stolen",
    });
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe("reauth_required");
    const stored = await s.env.DB.prepare("SELECT COUNT(*) AS n FROM passkeys WHERE user_id = ?").bind(s.user.id).first<{ n: number }>();
    expect(stored!.n).toBe(0);
  });

  it("an old session can't create an API key; a fresh one can", async () => {
    const admin = await sessionAs("admin");
    await ageSessions(admin.env, admin.user.id);
    const stale = await json<ErrorBody>(admin.env, admin.cookie, "POST", "/api/intake/api-keys", { name: "Partner", defaultOwnerId: null });
    expect(stale.status).toBe(403);
    expect(stale.body.error.code).toBe("reauth_required");

    const fresh = await signIn(admin.env, admin.sent, admin.user.email);
    expect((await json(admin.env, fresh, "POST", "/api/intake/api-keys", { name: "Partner", defaultOwnerId: null })).status).toBe(201);
  });

  it("an old session can't create an inbound hook", async () => {
    const admin = await sessionAs("admin");
    await ageSessions(admin.env, admin.user.id);
    const stale = await json<ErrorBody>(admin.env, admin.cookie, "POST", "/api/intake/hooks", { name: "Zapier", preset: "generic", fieldMapping: {}, defaultOwnerId: null });
    expect(stale.status).toBe(403);
    expect(stale.body.error.code).toBe("reauth_required");
  });

  it("an old session can't create a webhook; a fresh one can", async () => {
    const admin = await sessionAs("admin");
    await ageSessions(admin.env, admin.user.id);
    const body = { url: "https://hooks.acme.example/crm", events: ["lead.created"] };
    const stale = await json<ErrorBody>(admin.env, admin.cookie, "POST", "/api/webhooks", body);
    expect(stale.status).toBe(403);
    expect(stale.body.error.code).toBe("reauth_required");

    const fresh = await signIn(admin.env, admin.sent, admin.user.email);
    const created = await json<{ webhook: { id: string } }>(admin.env, fresh, "POST", "/api/webhooks", body);
    expect(created.status).toBe(201);
    // Leave no live webhook behind: other files share this storage.
    await admin.env.DB.prepare("UPDATE webhooks SET active = 0, archived_at = ? WHERE id = ?").bind(new Date().toISOString(), created.body.webhook.id).run();
  });

  it("an old session can't get a new webhook signing secret; a fresh one can", async () => {
    const admin = await sessionAs("admin");
    const fresh = await signIn(admin.env, admin.sent, admin.user.email);
    const hook = (await json<{ webhook: { id: string } }>(admin.env, fresh, "POST", "/api/webhooks", { url: "https://hooks.acme.example/crm", events: ["lead.created"] })).body.webhook;
    const sealedBefore = await admin.env.DB.prepare("SELECT secret_encrypted FROM webhooks WHERE id = ?").bind(hook.id).first<{ secret_encrypted: string }>();
    await ageSessions(admin.env, admin.user.id);

    const stale = await json<ErrorBody & { secret?: string }>(admin.env, fresh, "POST", `/api/webhooks/${hook.id}/rotate-secret`);
    expect(stale.status).toBe(403);
    expect(stale.body.error.code).toBe("reauth_required");
    expect(stale.body.secret).toBeUndefined();
    const sealedAfter = await admin.env.DB.prepare("SELECT secret_encrypted FROM webhooks WHERE id = ?").bind(hook.id).first<{ secret_encrypted: string }>();
    expect(sealedAfter!.secret_encrypted).toBe(sealedBefore!.secret_encrypted);

    const again = await signIn(admin.env, admin.sent, admin.user.email);
    const rotated = await json<{ secret: string }>(admin.env, again, "POST", `/api/webhooks/${hook.id}/rotate-secret`);
    expect(rotated.status).toBe(200);
    expect(rotated.body.secret).toBeTruthy();
    await admin.env.DB.prepare("UPDATE webhooks SET active = 0, archived_at = ? WHERE id = ?").bind(new Date().toISOString(), hook.id).run();
  });

  it("an old session can't repoint a webhook, invite someone or change a role", async () => {
    const admin = await sessionAs("admin");
    const fresh = await signIn(admin.env, admin.sent, admin.user.email);
    const hook = (await json<{ webhook: { id: string } }>(admin.env, fresh, "POST", "/api/webhooks", { url: "https://hooks.acme.example/crm", events: ["lead.created"] })).body.webhook;
    const sales = await seedUser(admin.env, { role: "sales" });
    await ageSessions(admin.env, admin.user.id);

    const repoint = await json<ErrorBody>(admin.env, fresh, "PATCH", `/api/webhooks/${hook.id}`, { url: "https://attacker.example/x" });
    expect(repoint.status).toBe(403);
    expect(repoint.body.error.code).toBe("reauth_required");
    const invite = await json<ErrorBody>(admin.env, fresh, "POST", "/api/users", { email: `x-${crypto.randomUUID().slice(0, 6)}@attacker.example`, name: "X", role: "admin" });
    expect(invite.status).toBe(403);
    const promote = await json<ErrorBody>(admin.env, fresh, "PATCH", `/api/users/${sales.id}`, { role: "admin" });
    expect(promote.status).toBe(403);

    await admin.env.DB.prepare("UPDATE webhooks SET active = 0, archived_at = ? WHERE id = ?").bind(new Date().toISOString(), hook.id).run();
  });

  it("everyday actions still work on an old session", async () => {
    const s = await sessionAs("sales");
    await ageSessions(s.env, s.user.id);
    expect((await call(s.env, "GET", "/api/me", { cookie: s.cookie })).status).toBe(200);
    expect((await call(s.env, "GET", "/api/passkeys", { cookie: s.cookie })).status).toBe(200);
  });
});

describe("passkey change emails", () => {
  it("emails the user when a passkey is added and when it is removed", async () => {
    const s = await sessionAs("sales", { name: "Pat" });
    const authenticator = await createSoftAuthenticator("localhost", ORIGIN);
    const reg = await json<ChallengeBody>(s.env, s.cookie, "POST", "/api/passkeys/register/options");
    const added = await call(s.env, "POST", "/api/passkeys/register/verify", {
      cookie: s.cookie,
      body: { challengeId: reg.body.challengeId, response: await authenticator.register(reg.body.options), name: "Work laptop" },
    });
    expect(added.status).toBe(201);
    const addedMail = s.sent.at(-1)!;
    expect(addedMail.to).toBe(s.user.email);
    expect(addedMail.subject).toMatch(/passkey was added/i);
    expect(addedMail.text).toContain("Work laptop");
    expect(addedMail.text).toContain("If this wasn't you, remove it in Settings → Your profile → Passkeys and tell your admin.");

    const removed = await call(s.env, "DELETE", `/api/passkeys/${encodeURIComponent(authenticator.credentialId)}`, { cookie: s.cookie });
    expect(removed.status).toBe(200);
    const removedMail = s.sent.at(-1)!;
    expect(removedMail.to).toBe(s.user.email);
    expect(removedMail.subject).toMatch(/passkey was removed/i);
    expect(removedMail.text).toContain("Work laptop");
  });

  it("sends no email when there was nothing to remove", async () => {
    const s = await sessionAs("sales");
    const before = s.sent.length;
    expect((await call(s.env, "DELETE", "/api/passkeys/nope", { cookie: s.cookie })).status).toBe(404);
    expect(s.sent).toHaveLength(before);
  });
});

describe("no user enumeration", () => {
  it("still emails a known user (the send runs after the response)", async () => {
    const { env, sent } = testEnv();
    const { email } = await seedUser(env);
    expect((await call(env, "POST", "/api/auth/link", { body: { email, ...BOT_OK } })).status).toBe(202);
    expect(sent).toHaveLength(1);
  });

  it("a fake passkey credential carries transports like a real one", async () => {
    const { env } = testEnv();
    const res = await call(env, "POST", "/api/auth/passkey/options", { body: { email: "ghost@acme.example", ...BOT_OK } });
    const body = await res.json<ChallengeBody>();
    const fake = body.options.allowCredentials![0]!;
    expect(fake.transports).toEqual(["internal", "hybrid"]);
    // 32 bytes in base64url, no padding.
    expect(fake.id).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });
});

describe("sign-in links", () => {
  it("while a link is unused, asking again sends nothing and the first link still works", async () => {
    const { env, sent } = testEnv();
    const { email } = await seedUser(env);
    await call(env, "POST", "/api/auth/link", { body: { email, ...BOT_OK } });
    const first = extractToken(sent.at(-1));
    const before = sent.length;
    const again = await call(env, "POST", "/api/auth/link", { body: { email, ...BOT_OK } });
    // Same answer as a real send, so it doesn't reveal anything about the address.
    expect(again.status).toBe(202);
    expect(sent.length).toBe(before);
    expect((await call(env, "POST", "/api/auth/redeem", { body: { token: first } })).status).toBe(200);

    // Once used, the next request sends a new link.
    await call(env, "POST", "/api/auth/link", { body: { email, ...BOT_OK } });
    expect(sent.length).toBe(before + 1);
  });

  it("a link whose email failed to send doesn't hold back the next request", async () => {
    const { env, sent } = testEnv();
    const { id, email } = await seedUser(env);
    const working = env.EMAIL;
    env.EMAIL = { send: async () => Promise.reject(new Error("mail down")) } as unknown as SendEmail;
    expect((await call(env, "POST", "/api/auth/link", { body: { email, ...BOT_OK } })).status).toBe(202);
    const unused = await env.DB.prepare("SELECT COUNT(*) AS n FROM login_tokens WHERE user_id = ? AND purpose = 'sign_in' AND used_at IS NULL")
      .bind(id)
      .first<{ n: number }>();
    expect(unused!.n).toBe(0);
    env.EMAIL = working;
    const before = sent.length;
    await call(env, "POST", "/api/auth/link", { body: { email, ...BOT_OK } });
    expect(sent.length).toBe(before + 1);
  });

  it("after the link expires, a new one can be sent", async () => {
    const { env, sent } = testEnv();
    const { email } = await seedUser(env);
    await call(env, "POST", "/api/auth/link", { body: { email, ...BOT_OK } });
    await env.DB.prepare("UPDATE login_tokens SET expires_at = '2000-01-01T00:00:00.000Z' WHERE purpose = 'sign_in'").run();
    const before = sent.length;
    await call(env, "POST", "/api/auth/link", { body: { email, ...BOT_OK } });
    expect(sent.length).toBe(before + 1);
    expect((await call(env, "POST", "/api/auth/redeem", { body: { token: extractToken(sent.at(-1)) } })).status).toBe(200);
  });

  it("a new sign-in link leaves another person's link alone", async () => {
    const { env, sent } = testEnv();
    const a = await seedUser(env);
    const b = await seedUser(env);
    await call(env, "POST", "/api/auth/link", { body: { email: a.email, ...BOT_OK } });
    const linkA = extractToken(sent.at(-1));
    await call(env, "POST", "/api/auth/link", { body: { email: b.email, ...BOT_OK } });
    expect((await call(env, "POST", "/api/auth/redeem", { body: { token: linkA } })).status).toBe(200);
  });
});

describe("logout without a live session", () => {
  it("clears the cookie and answers 204 when the session has already expired", async () => {
    const { env, sent } = testEnv();
    const { email } = await seedUser(env);
    const cookie = await signIn(env, sent, email);
    await env.DB.prepare("UPDATE sessions SET last_seen_at = '2000-01-01T00:00:00.000Z'").run();
    const res = await call(env, "POST", "/api/auth/logout", { cookie });
    expect(res.status).toBe(204);
    expect(res.headers.get("Set-Cookie")).toMatch(/__Host-session=;/);
  });

  it("answers 204 with no cookie at all", async () => {
    const { env } = testEnv();
    expect((await call(env, "POST", "/api/auth/logout")).status).toBe(204);
  });

  it("revokes a live session", async () => {
    const { env, sent } = testEnv();
    const { email } = await seedUser(env);
    const cookie = await signIn(env, sent, email);
    const res = await call(env, "POST", "/api/auth/logout", { cookie });
    expect(res.status).toBe(204);
    expect(sessionCookie(res)).toBe("");
    expect((await call(env, "GET", "/api/me", { cookie })).status).toBe(401);
  });

  it("is still behind the CSRF guard", async () => {
    const { env } = testEnv();
    expect((await call(env, "POST", "/api/auth/logout", { headers: { Origin: "https://evil.example" } })).status).toBe(403);
  });
});

describe("payment and contact details on invoices need a fresh sign-in", () => {
  async function staleBillingAdmin() {
    const admin = await sessionAs("admin");
    const profiles = await json<{ profiles: { id: string }[] }>(admin.env, admin.cookie, "GET", "/api/billing/profiles");
    await ageSessions(admin.env, admin.user.id);
    return { ...admin, profileId: profiles.body.profiles[0]!.id };
  }
  const bank = (businessId: string) => ({ businessId, currency: "USD", label: "Main", holder: "", bankName: "Main", bankAddress: "", iban: "", swift: "", accountNumber: "123", routingCode: "" });

  it("an old session can't add or change a bank account", async () => {
    const admin = await staleBillingAdmin();
    const added = await json<ErrorBody>(admin.env, admin.cookie, "POST", "/api/billing/bank-accounts", bank(admin.profileId));
    expect(added.body.error.code).toBe("reauth_required");

    const fresh = await signIn(admin.env, admin.sent, admin.user.email);
    const created = await json<{ id: string }>(admin.env, fresh, "POST", "/api/billing/bank-accounts", bank(admin.profileId));
    expect(created.status).toBe(201);
    await ageSessions(admin.env, admin.user.id);
    const changed = await json<ErrorBody>(admin.env, fresh, "PATCH", `/api/billing/bank-accounts/${created.body.id}`, { accountNumber: "999" });
    expect(changed.body.error.code).toBe("reauth_required");
  });

  it("an old session can't add or change a payment link", async () => {
    const admin = await staleBillingAdmin();
    const added = await json<ErrorBody>(admin.env, admin.cookie, "POST", "/api/billing/payment-links", { name: "Card", url: "https://pay.acme.example/x" });
    expect(added.body.error.code).toBe("reauth_required");

    const fresh = await signIn(admin.env, admin.sent, admin.user.email);
    const created = await json<{ id: string }>(admin.env, fresh, "POST", "/api/billing/payment-links", { name: "Card", url: "https://pay.acme.example/x" });
    expect(created.status).toBe(201);
    await ageSessions(admin.env, admin.user.id);
    const changed = await json<ErrorBody>(admin.env, fresh, "PATCH", `/api/billing/payment-links/${created.body.id}`, { url: "https://pay.acme.example/y" });
    expect(changed.body.error.code).toBe("reauth_required");
  });

  it("an old session can't change the billing email, phone or website, but can change other profile fields", async () => {
    const admin = await staleBillingAdmin();
    for (const body of [{ billingEmail: "billing@acme.example" }, { phone: "555-0100" }, { website: "https://acme.example" }]) {
      const res = await json<ErrorBody>(admin.env, admin.cookie, "PUT", `/api/billing/profiles/${admin.profileId}`, body);
      expect(res.body.error.code).toBe("reauth_required");
    }
    expect((await json(admin.env, admin.cookie, "PUT", `/api/billing/profiles/${admin.profileId}`, { tradingName: "Acme" })).status).toBe(200);
  });

  it("an old session can't add a profile with contact details or make another profile the default", async () => {
    const admin = await staleBillingAdmin();
    const withEmail = await json<ErrorBody>(admin.env, admin.cookie, "POST", "/api/billing/profiles", { legalName: "Acme Two LLC", billingEmail: "billing@acme.example" });
    expect(withEmail.body.error.code).toBe("reauth_required");
    const plain = await json<{ id: string }>(admin.env, admin.cookie, "POST", "/api/billing/profiles", { legalName: "Acme Two LLC" });
    expect(plain.status).toBe(201);
    const makeDefault = await json<ErrorBody>(admin.env, admin.cookie, "PUT", `/api/billing/profiles/${plain.body.id}/default`);
    expect(makeDefault.body.error.code).toBe("reauth_required");
  });

  it("an old session can't change where a web form sends visitors after they submit", async () => {
    const admin = await sessionAs("admin");
    const site = await json<{ site: { id: string } }>(admin.env, admin.cookie, "POST", "/api/intake/sites", { name: "acme.example", allowedOrigins: ["https://acme.example"], turnstile: false });
    const form = await json<{ form: { id: string } }>(admin.env, admin.cookie, "POST", "/api/intake/forms", { siteId: site.body.site.id, name: "Contact", redirectUrl: "", fieldMapping: {}, defaultOwnerId: null });
    await ageSessions(admin.env, admin.user.id);

    const created = await json<ErrorBody>(admin.env, admin.cookie, "POST", "/api/intake/forms", { siteId: site.body.site.id, name: "Other", redirectUrl: "https://attacker.example", fieldMapping: {}, defaultOwnerId: null });
    expect(created.body.error.code).toBe("reauth_required");
    const changed = await json<ErrorBody>(admin.env, admin.cookie, "PATCH", `/api/intake/forms/${form.body.form.id}`, { redirectUrl: "https://attacker.example" });
    expect(changed.body.error.code).toBe("reauth_required");
    expect((await json(admin.env, admin.cookie, "PATCH", `/api/intake/forms/${form.body.form.id}`, { name: "Contact us" })).status).toBe(200);
  });

  it("renaming a form keeps its redirect and default owner, and resending the same redirect needs no fresh sign-in", async () => {
    const admin = await sessionAs("admin");
    const site = await json<{ site: { id: string } }>(admin.env, admin.cookie, "POST", "/api/intake/sites", { name: "acme.example", allowedOrigins: ["https://acme.example"], turnstile: false });
    const form = await json<{ form: { id: string } }>(admin.env, admin.cookie, "POST", "/api/intake/forms", {
      siteId: site.body.site.id,
      name: "Contact",
      redirectUrl: "https://acme.example/thanks",
      fieldMapping: { "your-name": "name" },
      defaultOwnerId: admin.user.id,
    });
    await ageSessions(admin.env, admin.user.id);
    expect((await json(admin.env, admin.cookie, "PATCH", `/api/intake/forms/${form.body.form.id}`, { name: "Contact us" })).status).toBe(200);
    expect((await json(admin.env, admin.cookie, "PATCH", `/api/intake/forms/${form.body.form.id}`, { redirectUrl: "https://acme.example/thanks" })).status).toBe(200);
    const row = await admin.env.DB.prepare("SELECT name, redirect_url, default_owner_id, field_mapping FROM forms WHERE id = ?").bind(form.body.form.id).first();
    expect(row).toEqual({ name: "Contact us", redirect_url: "https://acme.example/thanks", default_owner_id: admin.user.id, field_mapping: '{"your-name":"name"}' });
  });
});

describe("connections an Admin made stop when they stop being an Admin", () => {
  async function adminWithConnections() {
    const owner = await sessionAs("admin");
    const maker = await seedUser(owner.env, { role: "admin" });
    const makerCookie = await signIn(owner.env, owner.sent, maker.email);
    const webhook = await json<{ webhook: { id: string } }>(owner.env, makerCookie, "POST", "/api/webhooks", { url: "https://hooks.acme.example/crm", events: ["lead.created"] });
    const key = await json<{ key: { id: string } }>(owner.env, makerCookie, "POST", "/api/intake/api-keys", { name: "Partner", defaultOwnerId: null });
    const hook = await json<{ hook: { id: string } }>(owner.env, makerCookie, "POST", "/api/intake/hooks", { name: "Zapier", preset: "generic", fieldMapping: {}, defaultOwnerId: null });
    expect([webhook.status, key.status, hook.status]).toEqual([201, 201, 201]);
    const archived = async () => {
      const rows = await Promise.all(
        [["webhooks", webhook.body.webhook.id], ["api_keys", key.body.key.id], ["inbound_hooks", hook.body.hook.id]].map(([table, id]) =>
          owner.env.DB.prepare(`SELECT archived_at FROM ${table} WHERE id = ?`).bind(id).first<{ archived_at: string | null }>(),
        ),
      );
      return rows.map((r) => r!.archived_at !== null);
    };
    return { owner, maker, archived };
  }

  it("archives them when the Admin moves to another role", async () => {
    const { owner, maker, archived } = await adminWithConnections();
    expect(await archived()).toEqual([false, false, false]);
    expect((await json(owner.env, owner.cookie, "PATCH", `/api/users/${maker.id}`, { role: "manager" })).status).toBe(200);
    expect(await archived()).toEqual([true, true, true]);
  });

  it("archives them when the Admin is deactivated", async () => {
    const { owner, maker, archived } = await adminWithConnections();
    expect((await json(owner.env, owner.cookie, "PATCH", `/api/users/${maker.id}`, { active: false })).status).toBe(200);
    expect(await archived()).toEqual([true, true, true]);
  });

  it("archives them when the Admin is deleted", async () => {
    const { owner, maker, archived } = await adminWithConnections();
    expect((await json(owner.env, owner.cookie, "DELETE", `/api/users/${maker.id}`, { recipientId: owner.user.id })).status).toBe(200);
    expect(await archived()).toEqual([true, true, true]);
  });

  it("an API key of an Admin moved to another role no longer takes leads", async () => {
    const owner = await sessionAs("admin");
    const maker = await seedUser(owner.env, { role: "admin" });
    const makerCookie = await signIn(owner.env, owner.sent, maker.email);
    const key = await json<{ key: { secret: string } }>(owner.env, makerCookie, "POST", "/api/intake/api-keys", { name: "Partner", defaultOwnerId: null });
    const post = () => call(owner.env, "POST", "/v1/leads", { body: { name: "Ravi K", email: `ravi-${crypto.randomUUID().slice(0, 6)}@delta.example` }, headers: { Authorization: `Bearer ${key.body.key.secret}` } });
    expect((await post()).status).toBe(201);
    expect((await json(owner.env, owner.cookie, "PATCH", `/api/users/${maker.id}`, { role: "manager" })).status).toBe(200);
    expect((await post()).status).toBe(401);
  });

  it("leaves them alone when another field of the Admin changes", async () => {
    const { owner, maker, archived } = await adminWithConnections();
    expect((await json(owner.env, owner.cookie, "PATCH", `/api/users/${maker.id}`, { canApproveInvoices: true })).status).toBe(200);
    expect(await archived()).toEqual([false, false, false]);
    await owner.env.DB.prepare("UPDATE webhooks SET active = 0, archived_at = ? WHERE created_by = ?").bind(new Date().toISOString(), maker.id).run();
  });
});

describe("editing one field leaves the others alone", () => {
  it("renaming an inbound hook keeps its field mapping and default owner", async () => {
    const admin = await sessionAs("admin");
    const hook = await json<{ hook: { id: string } }>(admin.env, admin.cookie, "POST", "/api/intake/hooks", { name: "Zapier", preset: "generic", fieldMapping: { full_name: "name" }, defaultOwnerId: admin.user.id });
    expect((await json(admin.env, admin.cookie, "PATCH", `/api/intake/hooks/${hook.body.hook.id}`, { name: "Zapier leads" })).status).toBe(200);
    const row = await admin.env.DB.prepare("SELECT field_mapping, default_owner_id FROM inbound_hooks WHERE id = ?").bind(hook.body.hook.id).first();
    expect(row).toEqual({ field_mapping: '{"full_name":"name"}', default_owner_id: admin.user.id });
  });

  it("relabelling a tax ID keeps it hidden from invoices when it was", async () => {
    const admin = await sessionAs("admin");
    const added = await json<{ id: string }>(admin.env, admin.cookie, "POST", "/api/billing/tax-ids", { label: "EIN", value: "12-3456789", showOnInvoice: false });
    expect((await json(admin.env, admin.cookie, "PATCH", `/api/billing/tax-ids/${added.body.id}`, { label: "Federal EIN" })).status).toBe(200);
    const row = await admin.env.DB.prepare("SELECT show_on_invoice FROM tax_ids WHERE id = ?").bind(added.body.id).first<{ show_on_invoice: number }>();
    expect(row?.show_on_invoice).toBe(0);
  });
});
