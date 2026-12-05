import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cleanUp } from "../src/jobs/cleanup";
import { ageSessions, json, seedUser, sessionAs, signIn } from "./helpers";

/** Session limits set in Settings › Security (src/auth/session-limits.ts). */
type Session = Awaited<ReturnType<typeof sessionAs>>;
type Limits = { idleMinutes: number; maxHours: number };

const minutesAgo = (n: number) => new Date(Date.now() - n * 60_000).toISOString();

async function setIdle(env: Session["env"], userId: string, minutes: number) {
  await env.DB.prepare("UPDATE sessions SET last_seen_at = ? WHERE user_id = ?").bind(minutesAgo(minutes), userId).run();
}

let admin: Session;
beforeEach(async () => {
  admin = await sessionAs("admin", { name: "Ada Admin" });
});
afterEach(async () => {
  await admin.env.DB.prepare("DELETE FROM settings WHERE key IN ('session_idle_minutes', 'session_max_hours')").run();
});

describe("session limits", () => {
  it("default to 15 minutes idle and 24 hours, and /api/me says the idle limit", async () => {
    const res = await json<Limits>(admin.env, admin.cookie, "GET", "/api/settings/session-limits");
    expect(res.body).toMatchObject({ idleMinutes: 15, maxHours: 24 });
    expect((await json<{ sessionIdleMinutes: number }>(admin.env, admin.cookie, "GET", "/api/me")).body.sessionIdleMinutes).toBe(15);
  });

  it("a longer idle limit keeps a session alive, and a shorter one ends it at once", async () => {
    const rep = await seedUser(admin.env, { role: "sales" });
    const cookie = await signIn(admin.env, admin.sent, rep.email);
    expect((await json(admin.env, admin.cookie, "PUT", "/api/settings/session-limits", { idleMinutes: 30 })).status).toBe(200);
    await setIdle(admin.env, rep.id, 20);
    expect((await json(admin.env, cookie, "GET", "/api/me")).status).toBe(200);

    await json(admin.env, admin.cookie, "PUT", "/api/settings/session-limits", { idleMinutes: 15 });
    await setIdle(admin.env, rep.id, 20);
    expect((await json(admin.env, cookie, "GET", "/api/me")).status).toBe(401);
  });

  it("a shorter maximum ends sessions older than it", async () => {
    const rep = await seedUser(admin.env, { role: "sales" });
    const cookie = await signIn(admin.env, admin.sent, rep.email);
    await ageSessions(admin.env, rep.id, 13 * 60);
    expect((await json(admin.env, cookie, "GET", "/api/me")).status).toBe(200);
    expect((await json(admin.env, admin.cookie, "PUT", "/api/settings/session-limits", { maxHours: 12 })).status).toBe(200);
    expect((await json(admin.env, cookie, "GET", "/api/me")).status).toBe(401);
  });

  it("a session ended by a shorter limit stays ended when the limit is raised again", async () => {
    const rep = await seedUser(admin.env, { role: "sales" });
    const cookie = await signIn(admin.env, admin.sent, rep.email);
    await ageSessions(admin.env, rep.id, 13 * 60);
    await json(admin.env, admin.cookie, "PUT", "/api/settings/session-limits", { maxHours: 12 });
    expect((await json(admin.env, cookie, "GET", "/api/me")).status).toBe(401);
    await json(admin.env, admin.cookie, "PUT", "/api/settings/session-limits", { maxHours: 24 });
    expect((await json(admin.env, cookie, "GET", "/api/me")).status).toBe(401);
  });

  it("cleanup removes only sessions past today's limits", async () => {
    const rep = await seedUser(admin.env, { role: "sales" });
    await signIn(admin.env, admin.sent, rep.email);
    await json(admin.env, admin.cookie, "PUT", "/api/settings/session-limits", { idleMinutes: 30 });
    await setIdle(admin.env, rep.id, 20);
    await cleanUp(admin.env.DB);
    const left = await admin.env.DB.prepare("SELECT COUNT(*) AS n FROM sessions WHERE user_id = ?").bind(rep.id).first<{ n: number }>();
    expect(left?.n).toBe(1);
    await json(admin.env, admin.cookie, "PUT", "/api/settings/session-limits", { idleMinutes: 15 });
    await cleanUp(admin.env.DB);
    const after = await admin.env.DB.prepare("SELECT COUNT(*) AS n FROM sessions WHERE user_id = ?").bind(rep.id).first<{ n: number }>();
    expect(after?.n).toBe(0);
  });

  it("accepts only the offered choices", async () => {
    expect((await json(admin.env, admin.cookie, "PUT", "/api/settings/session-limits", { idleMinutes: 45 })).status).toBe(400);
    expect((await json(admin.env, admin.cookie, "PUT", "/api/settings/session-limits", { maxHours: 720 })).status).toBe(400);
  });

  it("can be changed only by an Admin with a fresh sign-in, and each change is logged", async () => {
    const manager = await seedUser(admin.env, { role: "manager" });
    const managerCookie = await signIn(admin.env, admin.sent, manager.email);
    expect((await json(admin.env, managerCookie, "PUT", "/api/settings/session-limits", { idleMinutes: 60 })).status).toBe(403);

    expect((await json(admin.env, admin.cookie, "PUT", "/api/settings/session-limits", { idleMinutes: 60 })).status).toBe(200);
    const logged = await admin.env.DB.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'settings.updated' AND object_id = 'session_limits'").first<{
      n: number;
    }>();
    expect(logged?.n).toBeGreaterThan(0);

    await ageSessions(admin.env, admin.user.id);
    const stale = await json<{ error: { code: string } }>(admin.env, admin.cookie, "PUT", "/api/settings/session-limits", { maxHours: 168 });
    expect(stale.body.error.code).toBe("reauth_required");
  });
});
