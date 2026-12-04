import { describe, expect, it } from "vitest";
import { call, extractToken, seedUser, signIn, testEnv } from "./helpers";

async function adminSession() {
  const { env, sent } = testEnv();
  const admin = await seedUser(env, { role: "admin" });
  const cookie = await signIn(env, sent, admin.email);
  return { env, sent, admin, cookie };
}

describe("users admin", () => {
  it("lists users with their passkey count", async () => {
    const { env, cookie } = await adminSession();
    const res = await call(env, "GET", "/api/users", { cookie });
    expect(res.status).toBe(200);
    const body = await res.json<{ users: { email: string; passkeys: number }[] }>();
    expect(body.users[0]).toHaveProperty("passkeys", 0);
  });

  it("invites a person and emails them a 3-day link", async () => {
    const { env, sent, cookie } = await adminSession();
    const res = await call(env, "POST", "/api/users", { cookie, body: { email: "new@acme.example", name: "New", role: "sales" } });
    expect(res.status).toBe(201);
    const invite = sent.at(-1);
    expect(invite?.subject).toMatch(/invited/);
    const redeem = await call(env, "POST", "/api/auth/redeem", { body: { token: extractToken(invite) } });
    expect(redeem.status).toBe(200);
  });

  it("refuses a duplicate email with 409", async () => {
    const { env, admin, cookie } = await adminSession();
    const res = await call(env, "POST", "/api/users", { cookie, body: { email: admin.email.toUpperCase(), name: "", role: "viewer" } });
    expect(res.status).toBe(409);
  });

  it("changes a role and records it in the audit log", async () => {
    const { env, cookie } = await adminSession();
    const target = await seedUser(env, { role: "viewer" });
    const res = await call(env, "PATCH", `/api/users/${target.id}`, { cookie, body: { role: "sales" } });
    expect(res.status).toBe(200);
    const audit = await env.DB.prepare("SELECT detail FROM audit_log WHERE action = 'user.updated' AND object_id = ?")
      .bind(target.id)
      .first<{ detail: string }>();
    expect(JSON.parse(audit!.detail)).toMatchObject({ role: "sales" });
  });

  it("deactivating a user ends their sessions", async () => {
    const { env, sent, cookie } = await adminSession();
    const target = await seedUser(env);
    const targetCookie = await signIn(env, sent, target.email);
    await call(env, "PATCH", `/api/users/${target.id}`, { cookie, body: { active: false } });
    expect((await call(env, "GET", "/api/me", { cookie: targetCookie })).status).toBe(401);
  });

  it("will not demote or deactivate the last active admin", async () => {
    const { env, admin, cookie } = await adminSession();
    // Earlier tests in this file left other admins behind; make this one the only active admin.
    await env.DB.prepare("UPDATE users SET active = 0 WHERE role = 'admin' AND id != ?").bind(admin.id).run();
    expect((await call(env, "PATCH", `/api/users/${admin.id}`, { cookie, body: { role: "sales" } })).status).toBe(409);
    expect((await call(env, "PATCH", `/api/users/${admin.id}`, { cookie, body: { active: false } })).status).toBe(409);
  });
});

describe("last-admin guard under concurrency", () => {
  it("two admins demoting each other at once still leave one active admin", async () => {
    const { env, sent } = testEnv();
    await env.DB.prepare("UPDATE users SET active = 0 WHERE role = 'admin'").run();
    const a = await seedUser(env, { role: "admin" });
    const b = await seedUser(env, { role: "admin" });
    const cookieA = await signIn(env, sent, a.email);
    const cookieB = await signIn(env, sent, b.email);
    const results = await Promise.all([
      call(env, "PATCH", `/api/users/${b.id}`, { cookie: cookieA, body: { role: "sales" } }),
      call(env, "PATCH", `/api/users/${a.id}`, { cookie: cookieB, body: { role: "sales" } }),
    ]);
    const statuses = results.map((r) => r.status).sort();
    expect(statuses).toEqual([200, 409]);
    const admins = await env.DB.prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'admin' AND active = 1").first<{ n: number }>();
    expect(admins!.n).toBe(1);
  });

  it("a refused change leaves no audit row and no revoked sessions", async () => {
    const { env, sent } = testEnv();
    await env.DB.prepare("UPDATE users SET active = 0 WHERE role = 'admin'").run();
    const solo = await seedUser(env, { role: "admin" });
    const cookie = await signIn(env, sent, solo.email);
    expect((await call(env, "PATCH", `/api/users/${solo.id}`, { cookie, body: { active: false } })).status).toBe(409);
    const audit = await env.DB.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'user.updated' AND object_id = ?").bind(solo.id).first<{ n: number }>();
    expect(audit!.n).toBe(0);
    expect((await call(env, "GET", "/api/me", { cookie })).status).toBe(200);
  });
});

describe("role matrix for /api/users", () => {
  const routes: [string, string, unknown?][] = [
    ["GET", "/api/users"],
    ["POST", "/api/users", { email: "x@acme.example", name: "", role: "viewer" }],
    ["PATCH", "/api/users/some-id", { role: "viewer" }],
  ];
  for (const role of ["manager", "sales", "viewer"] as const) {
    for (const [method, path, body] of routes) {
      it(`${role} gets 403 on ${method} ${path}`, async () => {
        const { env, sent } = testEnv();
        const u = await seedUser(env, { role });
        const cookie = await signIn(env, sent, u.email);
        expect((await call(env, method, path, { cookie, body })).status).toBe(403);
      });
    }
  }
  for (const [method, path, body] of routes) {
    it(`signed out gets 401 on ${method} ${path}`, async () => {
      const { env } = testEnv();
      expect((await call(env, method, path, { body })).status).toBe(401);
    });
  }
});

describe("Manager role", () => {
  it("an Admin can make someone a Manager", async () => {
    const { env, sent } = testEnv();
    const admin = await seedUser(env, { role: "admin" });
    const cookie = await signIn(env, sent, admin.email);
    const target = await seedUser(env, { role: "sales" });
    const res = await call(env, "PATCH", `/api/users/${target.id}`, { cookie, body: { role: "manager" } });
    expect(res.status).toBe(200);
  });

  it("a Manager cannot manage people", async () => {
    const { env, sent } = testEnv();
    const manager = await seedUser(env, { role: "manager" });
    const cookie = await signIn(env, sent, manager.email);
    expect((await call(env, "GET", "/api/users", { cookie })).status).toBe(403);
  });
});
