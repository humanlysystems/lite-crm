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
