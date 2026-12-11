import { describe, expect, it } from "vitest";
import { ageSessions, call, extractToken, json, seedUser, sessionAs, signIn } from "./helpers";

/**
 * An Admin sends a new invite link to someone who hasn't signed in yet, and Settings › People says when a person's
 * invite links have all run out (mock resend-invite).
 */
interface ListedPerson {
  id: string;
  hasSignedIn: boolean;
  inviteLinkUntil: string | null;
}
interface ErrorBody {
  error: { code: string };
}

/** Invites someone new; storage is shared in this file, so each address is unique. Returns their id and address. */
async function invite(admin: Awaited<ReturnType<typeof sessionAs>>): Promise<{ id: string; email: string }> {
  const email = `owen.${crypto.randomUUID()}@acme.example`;
  const res = await json<{ user: { id: string } }>(admin.env, admin.cookie, "POST", "/api/users", { email, name: "Owen Graham", role: "sales" });
  expect(res.status).toBe(201);
  return { id: res.body.user.id, email };
}

async function listed(admin: Awaited<ReturnType<typeof sessionAs>>, id: string): Promise<ListedPerson | undefined> {
  return (await json<{ users: ListedPerson[] }>(admin.env, admin.cookie, "GET", "/api/users")).body.users.find((u) => u.id === id);
}

/** Moves this person's invites back in time: sent an hour ago (past the resend cooldown), and expired too if asked. */
const ageInvites = (admin: Awaited<ReturnType<typeof sessionAs>>, id: string, { expired }: { expired: boolean }) =>
  admin.env.DB.prepare(
    `UPDATE login_tokens SET created_at = ?2, expires_at = CASE WHEN ?3 THEN '2020-01-01T00:00:00.000Z' ELSE expires_at END
      WHERE user_id = ?1 AND purpose = 'invite'`,
  )
    .bind(id, new Date(Date.now() - 3_600_000).toISOString(), expired ? 1 : 0)
    .run();

describe("resend invite", () => {
  it("lists when the invite link runs out, and null once it has", async () => {
    const admin = await sessionAs("admin");
    const { id } = await invite(admin);
    const before = await listed(admin, id);
    expect(before?.hasSignedIn).toBe(false);
    expect(Date.parse(before!.inviteLinkUntil!)).toBeGreaterThan(Date.now() + 71 * 3_600_000);

    await ageInvites(admin, id, { expired: true });
    expect((await listed(admin, id))?.inviteLinkUntil).toBeNull();
    // Someone who has signed in has no invite to speak of.
    expect((await listed(admin, admin.user.id))?.inviteLinkUntil).toBeNull();
  });

  it("emails a new link that signs them in, after the first one expired", async () => {
    const admin = await sessionAs("admin");
    const { id, email } = await invite(admin);
    const firstToken = extractToken(admin.sent.at(-1));
    await ageInvites(admin, id, { expired: true });

    const res = await json<{ sentTo: string }>(admin.env, admin.cookie, "POST", `/api/users/${id}/resend-invite`);
    expect(res).toEqual({ status: 200, body: { sentTo: email } });
    const mail = admin.sent.at(-1);
    expect(mail?.to).toBe(email);
    expect(mail?.subject).toMatch(/invited/);
    expect((await listed(admin, id))?.inviteLinkUntil).not.toBeNull();

    expect((await call(admin.env, "POST", "/api/auth/redeem", { body: { token: firstToken } })).status).toBe(400);
    expect((await call(admin.env, "POST", "/api/auth/redeem", { body: { token: extractToken(mail) } })).status).toBe(200);

    const audit = await admin.env.DB.prepare("SELECT actor_id FROM audit_log WHERE action = 'user.invite_resent' AND object_id = ?")
      .bind(id)
      .first<{ actor_id: string }>();
    expect(audit?.actor_id).toBe(admin.user.id);
  });

  it("leaves an earlier link that still works alone", async () => {
    const admin = await sessionAs("admin");
    const { id } = await invite(admin);
    const firstToken = extractToken(admin.sent.at(-1));
    await ageInvites(admin, id, { expired: false });
    expect((await json(admin.env, admin.cookie, "POST", `/api/users/${id}/resend-invite`)).status).toBe(200);
    expect((await call(admin.env, "POST", "/api/auth/redeem", { body: { token: firstToken } })).status).toBe(200);
  });

  it("sends nothing more within minutes of the last invite, however often it's pressed", async () => {
    const admin = await sessionAs("admin");
    const { id } = await invite(admin);
    const sentBefore = admin.sent.length;
    const justInvited = await json<ErrorBody>(admin.env, admin.cookie, "POST", `/api/users/${id}/resend-invite`);
    expect(justInvited).toMatchObject({ status: 429, body: { error: { code: "invite_just_sent" } } });

    await ageInvites(admin, id, { expired: true });
    const both = await Promise.all([1, 2].map(() => json<ErrorBody>(admin.env, admin.cookie, "POST", `/api/users/${id}/resend-invite`)));
    expect(both.map((r) => r.status).sort()).toEqual([200, 429]);
    expect(admin.sent.length).toBe(sentBefore + 1);
  });

  it("an invite that never went out holds nothing back: Resend works at once", async () => {
    const admin = await sessionAs("admin");
    const realSend = admin.env.EMAIL.send;
    admin.env.EMAIL.send = async () => {
      throw new Error("mail is down");
    };
    const email = `owen.${crypto.randomUUID()}@acme.example`;
    const failed = await json(admin.env, admin.cookie, "POST", "/api/users", { email, name: "Owen Graham", role: "sales" });
    admin.env.EMAIL.send = realSend;
    expect(failed.status).toBe(500);

    const id = (await json<{ users: (ListedPerson & { email: string })[] }>(admin.env, admin.cookie, "GET", "/api/users")).body.users.find((u) => u.email === email)!.id;
    expect((await listed(admin, id))?.inviteLinkUntil).toBeNull();
    expect((await json(admin.env, admin.cookie, "POST", `/api/users/${id}/resend-invite`)).status).toBe(200);
  });

  it("refuses someone who has signed in, someone deactivated, and someone unknown", async () => {
    const admin = await sessionAs("admin");
    const sentBefore = admin.sent.length;
    const signedIn = await json<ErrorBody>(admin.env, admin.cookie, "POST", `/api/users/${admin.user.id}/resend-invite`);
    expect(signedIn).toMatchObject({ status: 409, body: { error: { code: "already_signed_in" } } });

    const off = await seedUser(admin.env, { active: false });
    const deactivated = await json<ErrorBody>(admin.env, admin.cookie, "POST", `/api/users/${off.id}/resend-invite`);
    expect(deactivated).toMatchObject({ status: 409, body: { error: { code: "deactivated" } } });

    expect((await json(admin.env, admin.cookie, "POST", "/api/users/no-such-person/resend-invite")).status).toBe(404);
    expect(admin.sent.length).toBe(sentBefore);
  });

  it("needs a recent sign-in", async () => {
    const admin = await sessionAs("admin");
    const invitee = await seedUser(admin.env);
    await ageSessions(admin.env, admin.user.id);
    const stale = await json<ErrorBody>(admin.env, admin.cookie, "POST", `/api/users/${invitee.id}/resend-invite`);
    expect(stale).toMatchObject({ status: 403, body: { error: { code: "reauth_required" } } });
    const fresh = await signIn(admin.env, admin.sent, admin.user.email);
    expect((await json(admin.env, fresh, "POST", `/api/users/${invitee.id}/resend-invite`)).status).toBe(200);
  });

  it("is for Admins only", async () => {
    const manager = await sessionAs("manager");
    const invitee = await seedUser(manager.env);
    expect((await json(manager.env, manager.cookie, "POST", `/api/users/${invitee.id}/resend-invite`)).status).toBe(403);
  });
});
