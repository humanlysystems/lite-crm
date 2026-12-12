import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { BOT_OK, call, extractToken, seedUser, sessionCookie, signIn, testEnv, stubTurnstile } from "./helpers";

describe("POST /api/auth/start", () => {
  it("says no passkey for a user without one", async () => {
    const { env } = testEnv();
    const { email } = await seedUser(env);
    const res = await call(env, "POST", "/api/auth/start", { body: { email, ...BOT_OK } });
    expect(await res.json()).toEqual({ passkey: false });
  });

  it("says passkey for a user with one", async () => {
    const { env } = testEnv();
    const { id, email } = await seedUser(env);
    await env.DB.prepare("INSERT INTO passkeys (id, user_id, public_key, created_at) VALUES ('cred-1', ?, x'00', 'now')").bind(id).run();
    const res = await call(env, "POST", "/api/auth/start", { body: { email, ...BOT_OK } });
    expect(await res.json()).toEqual({ passkey: true });
  });

  it("gives unknown emails a stable answer of the same shape", async () => {
    const { env } = testEnv();
    const first = await (await call(env, "POST", "/api/auth/start", { body: { email: "nobody@acme.example", ...BOT_OK } })).json();
    const second = await (await call(env, "POST", "/api/auth/start", { body: { email: "NOBODY@acme.example", ...BOT_OK } })).json();
    expect(first).toEqual(second);
    expect(Object.keys(first as object)).toEqual(["passkey"]);
  });
});

describe("magic link", () => {
  it("emails an active user a link and redeems it once", async () => {
    const { env, sent } = testEnv();
    const { email } = await seedUser(env);
    const linkRes = await call(env, "POST", "/api/auth/link", { body: { email, ...BOT_OK } });
    expect(linkRes.status).toBe(202);
    expect(sent).toHaveLength(1);
    const token = extractToken(sent[0]);

    const first = await call(env, "POST", "/api/auth/redeem", { body: { token } });
    expect(first.status).toBe(200);
    expect(sessionCookie(first)).toMatch(/^__Host-session=/);
    expect(first.headers.get("Set-Cookie")).toMatch(/HttpOnly/i);
    expect(first.headers.get("Set-Cookie")).toMatch(/Secure/i);
    expect(first.headers.get("Set-Cookie")).toMatch(/SameSite=Lax/i);

    const second = await call(env, "POST", "/api/auth/redeem", { body: { token } });
    expect(second.status).toBe(400);
  });

  it("names the link's account without using the link up", async () => {
    const { env, sent } = testEnv();
    const { email } = await seedUser(env);
    await call(env, "POST", "/api/auth/link", { body: { email, ...BOT_OK } });
    const token = extractToken(sent[0]);
    const account = await call(env, "POST", "/api/auth/link-account", { body: { token } });
    expect(account.status).toBe(200);
    expect(await account.json()).toEqual({ email });
    expect(sessionCookie(account)).toBeFalsy();
    expect((await call(env, "POST", "/api/auth/redeem", { body: { token } })).status).toBe(200);
    // A used link names nobody.
    expect((await call(env, "POST", "/api/auth/link-account", { body: { token } })).status).toBe(400);
    expect((await call(env, "POST", "/api/auth/link-account", { body: { token: "x".repeat(43) } })).status).toBe(400);
  });

  it("answers 202 for unknown and inactive emails without sending mail", async () => {
    const { env, sent } = testEnv();
    const { email } = await seedUser(env, { active: false });
    expect((await call(env, "POST", "/api/auth/link", { body: { email, ...BOT_OK } })).status).toBe(202);
    expect((await call(env, "POST", "/api/auth/link", { body: { email: "ghost@acme.example", ...BOT_OK } })).status).toBe(202);
    expect(sent).toHaveLength(0);
  });

  it("rejects an expired token", async () => {
    const { env, sent } = testEnv();
    const { email } = await seedUser(env);
    await call(env, "POST", "/api/auth/link", { body: { email, ...BOT_OK } });
    await env.DB.prepare("UPDATE login_tokens SET expires_at = '2000-01-01T00:00:00.000Z'").run();
    const res = await call(env, "POST", "/api/auth/redeem", { body: { token: extractToken(sent[0]) } });
    expect(res.status).toBe(400);
  });

  it("does not sign in a user deactivated after the link was sent", async () => {
    const { env, sent } = testEnv();
    const { id, email } = await seedUser(env);
    await call(env, "POST", "/api/auth/link", { body: { email, ...BOT_OK } });
    await env.DB.prepare("UPDATE users SET active = 0 WHERE id = ?").bind(id).run();
    const res = await call(env, "POST", "/api/auth/redeem", { body: { token: extractToken(sent[0]) } });
    expect(res.status).toBe(400);
  });
});

describe("sessions", () => {
  it("GET /api/me returns the signed-in user", async () => {
    const { env, sent } = testEnv();
    const { email } = await seedUser(env, { role: "viewer", name: "Vi" });
    const cookie = await signIn(env, sent, email);
    const res = await call(env, "GET", "/api/me", { cookie });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ user: { email, role: "viewer", name: "Vi" } });
  });

  it("GET /api/me without a session is 401", async () => {
    const { env } = testEnv();
    expect((await call(env, "GET", "/api/me")).status).toBe(401);
  });

  it("a session ends after 15 minutes without use", async () => {
    const { env, sent } = testEnv();
    const { id, email } = await seedUser(env);
    const cookie = await signIn(env, sent, email);
    const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000).toISOString();
    await env.DB.prepare("UPDATE sessions SET last_seen_at = ? WHERE user_id = ?").bind(minutesAgo(14), id).run();
    expect((await call(env, "GET", "/api/me", { cookie })).status).toBe(200);
    // That request counted as use; now leave it idle past the limit.
    await env.DB.prepare("UPDATE sessions SET last_seen_at = ? WHERE user_id = ?").bind(minutesAgo(16), id).run();
    expect((await call(env, "GET", "/api/me", { cookie })).status).toBe(401);
  });

  it("renews a session's last use at most once a minute", async () => {
    const { env, sent } = testEnv();
    const { id, email } = await seedUser(env);
    const cookie = await signIn(env, sent, email);
    const secondsAgo = (s: number) => new Date(Date.now() - s * 1000).toISOString();
    const lastSeen = async () => (await env.DB.prepare("SELECT last_seen_at FROM sessions WHERE user_id = ?").bind(id).first<{ last_seen_at: string }>())!.last_seen_at;
    // Used 30 seconds ago: this request is served without a second trip to write the time again.
    const recent = secondsAgo(30);
    await env.DB.prepare("UPDATE sessions SET last_seen_at = ? WHERE user_id = ?").bind(recent, id).run();
    expect((await call(env, "GET", "/api/me", { cookie })).status).toBe(200);
    expect(await lastSeen()).toBe(recent);
    // Used 90 seconds ago: renewed.
    await env.DB.prepare("UPDATE sessions SET last_seen_at = ? WHERE user_id = ?").bind(secondsAgo(90), id).run();
    expect((await call(env, "GET", "/api/me", { cookie })).status).toBe(200);
    expect(Date.now() - Date.parse(await lastSeen())).toBeLessThan(5_000);
  });

  it("a session ends 24 hours after sign-in however busy it is", async () => {
    const { env, sent } = testEnv();
    const { id, email } = await seedUser(env);
    const cookie = await signIn(env, sent, email);
    const row = await env.DB.prepare("SELECT created_at, expires_at FROM sessions WHERE user_id = ?").bind(id).first<{ created_at: string; expires_at: string }>();
    expect(Date.parse(row!.expires_at) - Date.parse(row!.created_at)).toBe(24 * 60 * 60_000);
    await env.DB.prepare("UPDATE sessions SET expires_at = ? WHERE user_id = ?").bind(new Date(Date.now() - 1000).toISOString(), id).run();
    expect((await call(env, "GET", "/api/me", { cookie })).status).toBe(401);
  });

  it("a session made under the old 30-day limit still ends 24 hours after sign-in", async () => {
    const { env, sent } = testEnv();
    const { id, email } = await seedUser(env);
    const cookie = await signIn(env, sent, email);
    const daysAgo = (d: number) => new Date(Date.now() + d * 86_400_000).toISOString();
    await env.DB.prepare("UPDATE sessions SET created_at = ?, expires_at = ? WHERE user_id = ?").bind(daysAgo(-2), daysAgo(28), id).run();
    expect((await call(env, "GET", "/api/me", { cookie })).status).toBe(401);
  });

  it("the idle probe says whether a session is live without renewing it", async () => {
    const { env, sent } = testEnv();
    const { id, email } = await seedUser(env);
    const cookie = await signIn(env, sent, email);
    const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000).toISOString();
    const seen = minutesAgo(10);
    await env.DB.prepare("UPDATE sessions SET last_seen_at = ? WHERE user_id = ?").bind(seen, id).run();
    expect((await call(env, "GET", "/api/auth/session", { cookie })).status).toBe(204);
    const row = await env.DB.prepare("SELECT last_seen_at FROM sessions WHERE user_id = ?").bind(id).first<{ last_seen_at: string }>();
    expect(row!.last_seen_at).toBe(seen);
    await env.DB.prepare("UPDATE sessions SET last_seen_at = ? WHERE user_id = ?").bind(minutesAgo(16), id).run();
    expect((await call(env, "GET", "/api/auth/session", { cookie })).status).toBe(401);
    expect((await call(env, "GET", "/api/auth/session")).status).toBe(401);
  });

  it("logout ends this session only", async () => {
    const { env, sent } = testEnv();
    const { email } = await seedUser(env);
    const a = await signIn(env, sent, email);
    const b = await signIn(env, sent, email);
    expect((await call(env, "POST", "/api/auth/logout", { cookie: a })).status).toBe(204);
    expect((await call(env, "GET", "/api/me", { cookie: a })).status).toBe(401);
    expect((await call(env, "GET", "/api/me", { cookie: b })).status).toBe(200);
  });

  it("logout-all ends every session of the user", async () => {
    const { env, sent } = testEnv();
    const { email } = await seedUser(env);
    const a = await signIn(env, sent, email);
    const b = await signIn(env, sent, email);
    await call(env, "POST", "/api/auth/logout-all", { cookie: a });
    expect((await call(env, "GET", "/api/me", { cookie: b })).status).toBe(401);
  });

  it("deactivating a user ends their sessions immediately", async () => {
    const { env, sent } = testEnv();
    const { id, email } = await seedUser(env);
    const cookie = await signIn(env, sent, email);
    await env.DB.prepare("UPDATE users SET active = 0 WHERE id = ?").bind(id).run();
    expect((await call(env, "GET", "/api/me", { cookie })).status).toBe(401);
  });
});

describe("audit", () => {
  it("records a successful sign-in", async () => {
    const { env, sent } = testEnv();
    const { id, email } = await seedUser(env);
    await signIn(env, sent, email);
    const row = await env.DB.prepare("SELECT action, detail FROM audit_log WHERE action = 'auth.sign_in' AND actor_id = ?")
      .bind(id)
      .first<{ action: string; detail: string }>();
    expect(row?.action).toBe("auth.sign_in");
    expect(JSON.parse(row!.detail)).toEqual({ method: "link" });
  });
});

describe("rate limiting", () => {
  it("the real limiter answers 429 after 10 link requests from one IP in a minute", async () => {
    const { env: fakeEnv } = testEnv();
    const realEnv = { ...fakeEnv, AUTH_LIMITER: env.AUTH_LIMITER };
    const statuses: number[] = [];
    for (let i = 0; i < 11; i++) {
      const res = await call(realEnv, "POST", "/api/auth/link", {
        body: { email: `limit${i}@acme.example`, ...BOT_OK },
        headers: { "cf-connecting-ip": "203.0.113.9" },
      });
      statuses.push(res.status);
    }
    expect(statuses.slice(0, 10).every((s) => s === 202)).toBe(true);
    expect(statuses[10]).toBe(429);
  });

  it("naming the account on the link page doesn't use up the sign-in attempts from that IP", async () => {
    const { env: fakeEnv } = testEnv();
    const realEnv = { ...fakeEnv, AUTH_LIMITER: env.AUTH_LIMITER };
    const headers = { "cf-connecting-ip": "203.0.113.10" };
    const token = "x".repeat(43);
    for (let i = 0; i < 10; i++) {
      expect((await call(realEnv, "POST", "/api/auth/link-account", { body: { token }, headers })).status).toBe(400);
    }
    // An unknown link: 400 while attempts remain, 429 once they are used up.
    expect((await call(realEnv, "POST", "/api/auth/redeem", { body: { token }, headers })).status).toBe(400);
    expect((await call(realEnv, "POST", "/api/auth/link-account", { body: { token }, headers })).status).toBe(429);
  });
});

describe("bot check on sign-in endpoints", () => {
  const paths = ["/api/auth/start", "/api/auth/link", "/api/auth/passkey/options"] as const;

  for (const path of paths) {
    it(`${path} refuses a failed bot check`, async () => {
      const { env } = testEnv();
      stubTurnstile(false);
      const res = await call(env, "POST", path, { body: { email: "someone@acme.example", ...BOT_OK } });
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ error: { code: "bot_check" } });
    });

    it(`${path} refuses a request with no token`, async () => {
      const { env } = testEnv();
      const res = await call(env, "POST", path, { body: { email: "someone@acme.example" } });
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ error: { code: "invalid_input" } });
    });
  }

  it("a failed bot check sends no email", async () => {
    const { env, sent } = testEnv();
    const { email } = await seedUser(env);
    stubTurnstile(false);
    await call(env, "POST", "/api/auth/link", { body: { email, ...BOT_OK, ...BOT_OK } });
    expect(sent).toHaveLength(0);
  });
});
