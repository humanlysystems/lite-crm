import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { BOT_OK, ageSessions, call, json, seedUser, sessionAs, signIn } from "./helpers";

/**
 * The passkey requirement (src/auth/passkey-policy.ts). The shared test setup turns the Admin requirement off;
 * these tests remove that row so the real default (on for Admins) applies, and clean up after themselves.
 */
type Session = Awaited<ReturnType<typeof sessionAs>>;

async function useRealDefaults(env: Session["env"]) {
  await env.DB.prepare("DELETE FROM settings WHERE key IN ('require_passkey_admins', 'require_passkey_everyone')").run();
}

async function givePasskey(env: Session["env"], userId: string, id = crypto.randomUUID()) {
  await env.DB.prepare("INSERT INTO passkeys (id, user_id, public_key, counter, transports, name, created_at) VALUES (?, ?, ?, 0, '[]', 'Laptop', ?)")
    .bind(id, userId, new Uint8Array([1, 2, 3]), new Date().toISOString())
    .run();
  return id;
}

/** Treats the person's live sessions as made with a passkey, as signing in with one (or adding one in a session) does. */
async function markPasskeySessions(env: Session["env"], userId: string) {
  await env.DB.prepare("UPDATE sessions SET sign_in_method = 'passkey' WHERE user_id = ?").bind(userId).run();
}

let admin: Session;
beforeEach(async () => {
  // Signed in before the defaults return, then given a passkey: an Admin who already meets the requirement.
  admin = await sessionAs("admin", { name: "Ada Admin" });
  await givePasskey(admin.env, admin.user.id);
  await markPasskeySessions(admin.env, admin.user.id);
  await useRealDefaults(admin.env);
});
afterEach(async () => {
  await admin.env.DB.prepare(
    "INSERT INTO settings (key, value, updated_at) VALUES ('require_passkey_admins', '0', 'x') ON CONFLICT(key) DO UPDATE SET value = '0'",
  ).run();
  await admin.env.DB.prepare("DELETE FROM settings WHERE key = 'require_passkey_everyone'").run();
});

describe("passkey requirement: defaults", () => {
  it("is on for Admins and off for everyone else", async () => {
    const rules = await json<{ requirePasskeyAdmins: boolean; requirePasskeyEveryone: boolean }>(admin.env, admin.cookie, "GET", "/api/settings/sign-in");
    expect(rules.body).toMatchObject({ requirePasskeyAdmins: true, requirePasskeyEveryone: false });

    const rep = await seedUser(admin.env, { role: "sales" });
    const repCookie = await signIn(admin.env, admin.sent, rep.email);
    expect((await json<{ mustAddPasskey: boolean }>(admin.env, repCookie, "GET", "/api/me")).body.mustAddPasskey).toBe(false);
    expect((await json(admin.env, repCookie, "GET", "/api/leads")).status).toBe(200);
  });

  it("lets an Admin without a passkey in by link, but only to add one", async () => {
    const newAdmin = await seedUser(admin.env, { role: "admin" });
    const cookie = await signIn(admin.env, admin.sent, newAdmin.email);
    expect((await json<{ mustAddPasskey: boolean }>(admin.env, cookie, "GET", "/api/me")).body.mustAddPasskey).toBe(true);
    expect((await json(admin.env, cookie, "GET", "/api/passkeys")).status).toBe(200);
    expect((await json(admin.env, cookie, "POST", "/api/passkeys/register/options")).status).toBe(200);
    const blocked = await json<{ error: { code: string } }>(admin.env, cookie, "GET", "/api/leads");
    expect(blocked.status).toBe(403);
    expect(blocked.body.error.code).toBe("passkey_required");

    // A passkey added somewhere else ends this link session: it now has to be a passkey sign-in.
    await givePasskey(admin.env, newAdmin.id);
    expect((await json(admin.env, cookie, "GET", "/api/me")).status).toBe(401);
  });

  it("ends a link session when its person is promoted to Admin and has a passkey", async () => {
    const rep = await seedUser(admin.env, { role: "sales" });
    await givePasskey(admin.env, rep.id);
    const repCookie = await signIn(admin.env, admin.sent, rep.email);
    expect((await json(admin.env, repCookie, "GET", "/api/me")).status).toBe(200);
    expect((await json(admin.env, admin.cookie, "PATCH", `/api/users/${rep.id}`, { role: "admin" })).status).toBe(200);
    expect((await json(admin.env, repCookie, "GET", "/api/me")).status).toBe(401);
  });

  it("keeps the link session of someone promoted to Admin who has no passkey yet, limited to adding one", async () => {
    const rep = await seedUser(admin.env, { role: "sales" });
    const repCookie = await signIn(admin.env, admin.sent, rep.email);
    expect((await json(admin.env, admin.cookie, "PATCH", `/api/users/${rep.id}`, { role: "admin" })).status).toBe(200);
    expect((await json<{ mustAddPasskey: boolean }>(admin.env, repCookie, "GET", "/api/me")).body.mustAddPasskey).toBe(true);
  });

  it("keeps a passkey session when its person is promoted to Admin", async () => {
    const rep = await seedUser(admin.env, { role: "sales" });
    const repCookie = await signIn(admin.env, admin.sent, rep.email);
    await givePasskey(admin.env, rep.id);
    await markPasskeySessions(admin.env, rep.id);
    expect((await json(admin.env, admin.cookie, "PATCH", `/api/users/${rep.id}`, { role: "admin" })).status).toBe(200);
    expect((await json(admin.env, repCookie, "GET", "/api/me")).status).toBe(200);
  });
});

describe("passkey requirement: emailed links", () => {
  it("sends 'use your passkey' instead of a link, with the same answer", async () => {
    const before = admin.sent.length;
    const res = await call(admin.env, "POST", "/api/auth/link", { body: { email: admin.user.email, ...BOT_OK } });
    expect(res.status).toBe(202);
    const mail = admin.sent.slice(before);
    expect(mail).toHaveLength(1);
    expect(mail[0]!.text).toContain("requires a passkey");
    expect(mail[0]!.text).not.toContain("#token=");
  });

  it("refuses a link issued before the requirement covered the person", async () => {
    const rep = await seedUser(admin.env, { role: "sales" });
    await givePasskey(admin.env, rep.id);
    await call(admin.env, "POST", "/api/auth/link", { body: { email: rep.email, ...BOT_OK } });
    const token = ((admin.sent.at(-1)!.text ?? "").match(/#token=([A-Za-z0-9_-]+)/) ?? [])[1];
    expect(token).toBeTruthy();
    await json(admin.env, admin.cookie, "PUT", "/api/settings/sign-in", { requirePasskeyEveryone: true });
    const res = await json<{ error: { code: string } }>(admin.env, "", "POST", "/api/auth/redeem", { token });
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe("passkey_sign_in_required");
  });
});

describe("passkey requirement: settings", () => {
  it("for everyone covers Admins too, even with the Admin switch off", async () => {
    const saved = await json<{ requirePasskeyAdmins: boolean; requirePasskeyEveryone: boolean; withoutPasskey: { everyone: number } }>(
      admin.env,
      admin.cookie,
      "PUT",
      "/api/settings/sign-in",
      { requirePasskeyAdmins: false, requirePasskeyEveryone: true },
    );
    expect(saved.body).toMatchObject({ requirePasskeyAdmins: true, requirePasskeyEveryone: true });
    expect(saved.body.withoutPasskey.everyone).toBeGreaterThan(0);

    const rep = await seedUser(admin.env, { role: "viewer" });
    const cookie = await signIn(admin.env, admin.sent, rep.email);
    expect((await json(admin.env, cookie, "GET", "/api/leads")).status).toBe(403);
  });

  it("turning it on signs out the people it newly covers who have a passkey, not the Admin making the change", async () => {
    // Signed in by link while not covered: Sales, with a passkey, and Sales without one.
    const withKey = await seedUser(admin.env, { role: "sales" });
    await givePasskey(admin.env, withKey.id);
    const withKeyCookie = await signIn(admin.env, admin.sent, withKey.email);
    const without = await seedUser(admin.env, { role: "sales" });
    const withoutCookie = await signIn(admin.env, admin.sent, without.email);

    expect((await json(admin.env, admin.cookie, "PUT", "/api/settings/sign-in", { requirePasskeyEveryone: true })).status).toBe(200);
    expect((await json(admin.env, withKeyCookie, "GET", "/api/me")).status).toBe(401);
    // No passkey yet: still signed in, and the enrolment gate limits them to adding one.
    expect((await json(admin.env, withoutCookie, "GET", "/api/me")).status).toBe(200);
    expect((await json(admin.env, withoutCookie, "GET", "/api/leads")).status).toBe(403);
    // The Admin making the change keeps the session they are using.
    expect((await json(admin.env, admin.cookie, "GET", "/api/me")).status).toBe(200);
  });

  it("ends the link session of the Admin turning it on when they have a passkey", async () => {
    const other = await seedUser(admin.env, { role: "admin" });
    await givePasskey(admin.env, other.id);
    await admin.env.DB.prepare("INSERT INTO settings (key, value, updated_at) VALUES ('require_passkey_admins', '0', 'x') ON CONFLICT(key) DO UPDATE SET value = '0'").run();
    const linkCookie = await signIn(admin.env, admin.sent, other.email);
    expect((await json(admin.env, linkCookie, "PUT", "/api/settings/sign-in", { requirePasskeyAdmins: true })).status).toBe(200);
    expect((await json(admin.env, linkCookie, "GET", "/api/me")).status).toBe(401);
  });

  it("can be changed only by an Admin with a fresh sign-in", async () => {
    const manager = await seedUser(admin.env, { role: "manager" });
    const managerCookie = await signIn(admin.env, admin.sent, manager.email);
    expect((await json(admin.env, managerCookie, "PUT", "/api/settings/sign-in", { requirePasskeyAdmins: false })).status).toBe(403);
    await ageSessions(admin.env, admin.user.id);
    const stale = await json<{ error: { code: string } }>(admin.env, admin.cookie, "PUT", "/api/settings/sign-in", { requirePasskeyAdmins: false });
    expect(stale.body.error.code).toBe("reauth_required");
  });
});

describe("passkey requirement: losing a passkey", () => {
  it("keeps the last passkey of someone it covers", async () => {
    const [only] = (await json<{ passkeys: { id: string }[] }>(admin.env, admin.cookie, "GET", "/api/passkeys")).body.passkeys;
    const res = await json<{ error: { code: string } }>(admin.env, admin.cookie, "DELETE", `/api/passkeys/${only!.id}`);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe("last_passkey");
    // A refused removal isn't logged as a removal.
    const logged = await admin.env.DB.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'passkey.removed' AND object_id = ?").bind(only!.id).first<{ n: number }>();
    expect(logged?.n).toBe(0);
  });

  it("two removals at once can't take both of the last two passkeys", async () => {
    await givePasskey(admin.env, admin.user.id);
    const { passkeys } = (await json<{ passkeys: { id: string }[] }>(admin.env, admin.cookie, "GET", "/api/passkeys")).body;
    expect(passkeys).toHaveLength(2);
    const results = await Promise.all(passkeys.map((p) => json(admin.env, admin.cookie, "DELETE", `/api/passkeys/${p.id}`)));
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    const left = await admin.env.DB.prepare("SELECT COUNT(*) AS n FROM passkeys WHERE user_id = ?").bind(admin.user.id).first<{ n: number }>();
    expect(left?.n).toBe(1);
  });

  it("an Admin's reset removes the passkeys, signs them out and lets them back in by link to add one", async () => {
    const rep = await seedUser(admin.env, { role: "admin" });
    // Signed in before the passkey exists (links stop working after), so there is a live session to end.
    const oldCookie = await signIn(admin.env, admin.sent, rep.email);
    await givePasskey(admin.env, rep.id);
    await markPasskeySessions(admin.env, rep.id);
    expect((await json(admin.env, oldCookie, "GET", "/api/me")).status).toBe(200);
    const before = admin.sent.length;
    const reset = await json<{ removed: number }>(admin.env, admin.cookie, "POST", `/api/users/${rep.id}/reset-passkeys`);
    expect(reset.status).toBe(200);
    expect(reset.body.removed).toBe(1);
    expect(admin.sent.slice(before).some((m) => JSON.stringify(m.to).includes(rep.email) && m.subject.includes("passkeys were reset"))).toBe(true);
    expect((await json(admin.env, oldCookie, "GET", "/api/me")).status).toBe(401);

    const cookie = await signIn(admin.env, admin.sent, rep.email);
    expect((await json<{ mustAddPasskey: boolean }>(admin.env, cookie, "GET", "/api/me")).body.mustAddPasskey).toBe(true);
    const audit = await admin.env.DB.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'user.passkeys_reset' AND object_id = ?").bind(rep.id).first<{ n: number }>();
    expect(audit?.n).toBe(1);
  });

  it("an Admin's reset needs a fresh sign-in", async () => {
    const rep = await seedUser(admin.env, { role: "sales" });
    await ageSessions(admin.env, admin.user.id);
    expect((await json(admin.env, admin.cookie, "POST", `/api/users/${rep.id}/reset-passkeys`)).status).toBe(403);
  });
});
