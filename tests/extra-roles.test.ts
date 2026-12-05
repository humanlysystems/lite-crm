import { afterEach, describe, expect, it } from "vitest";
import { json, seedUser, sessionAs, signIn } from "./helpers";

/** More than one role per person (migration 0012, src/auth/roles.ts). Storage is shared, so settings are reset. */
afterEach(async () => {
  const { env } = await sessionAs("admin");
  await env.DB.prepare("DELETE FROM settings WHERE key = 'own_records_only'").run();
});

async function adminWithPerson(role: "sales" | "accounts" | "viewer" | "manager") {
  const admin = await sessionAs("admin");
  const person = await seedUser(admin.env, { role });
  return { admin, person };
}

describe("extra roles", () => {
  it("an Admin adds Accounts to a salesperson; the list and /api/me show both", async () => {
    const { admin, person } = await adminWithPerson("sales");
    const res = await json<{ user: { extraRoles: string[] } }>(admin.env, admin.cookie, "PATCH", `/api/users/${person.id}`, { extraRoles: ["accounts"] });
    expect(res.status).toBe(200);
    expect(res.body.user.extraRoles).toEqual(["accounts"]);
    const list = await json<{ users: { id: string; extraRoles: string[] }[] }>(admin.env, admin.cookie, "GET", "/api/users");
    expect(list.body.users.find((u) => u.id === person.id)?.extraRoles).toEqual(["accounts"]);
    const cookie = await signIn(admin.env, admin.sent, person.email);
    const me = await json<{ user: { role: string; roles: string[] } }>(admin.env, cookie, "GET", "/api/me");
    expect(me.body.user).toMatchObject({ role: "sales", roles: ["sales", "accounts"] });
  });

  it("rights are the union: Sales + Accounts can manage tax rates and write leads", async () => {
    const { admin, person } = await adminWithPerson("sales");
    const cookie = await signIn(admin.env, admin.sent, person.email);
    const before = await json(admin.env, cookie, "POST", "/api/billing/tax-rates", { name: "GST", ratePercent: 9, isDefault: false });
    expect(before.status).toBe(403);
    await json(admin.env, admin.cookie, "PATCH", `/api/users/${person.id}`, { extraRoles: ["accounts"] });
    const after = await json(admin.env, cookie, "POST", "/api/billing/tax-rates", { name: "GST", ratePercent: 9, isDefault: false });
    expect(after.status).toBe(201);
    expect((await json(admin.env, cookie, "POST", "/api/leads", { name: "Lead by a two-role person" })).status).toBe(201);
    // The business's own tax IDs are Admin and Accounts too.
    const taxId = await json(admin.env, cookie, "POST", "/api/billing/tax-ids", { label: "GSTIN", value: "29ABCDE1234F1Z5" });
    expect(taxId.status).toBe(201);
  });

  it("Accounts + Sales can write leads, which Accounts alone can't", async () => {
    const { admin, person } = await adminWithPerson("accounts");
    const cookie = await signIn(admin.env, admin.sent, person.email);
    expect((await json(admin.env, cookie, "POST", "/api/leads", { name: "Nope" })).status).toBe(403);
    await json(admin.env, admin.cookie, "PATCH", `/api/users/${person.id}`, { extraRoles: ["sales"] });
    expect((await json(admin.env, cookie, "POST", "/api/leads", { name: "Yes" })).status).toBe(201);
  });

  it("extras are normalized: never the main role, none for an Admin, Admin and Viewer refused as extras", async () => {
    const { admin, person } = await adminWithPerson("sales");
    const same = await json<{ user: { extraRoles: string[] } }>(admin.env, admin.cookie, "PATCH", `/api/users/${person.id}`, {
      extraRoles: ["sales", "accounts"],
    });
    expect(same.body.user.extraRoles).toEqual(["accounts"]);
    const promoted = await json<{ user: { extraRoles: string[] } }>(admin.env, admin.cookie, "PATCH", `/api/users/${person.id}`, { role: "admin" });
    expect(promoted.body.user.extraRoles).toEqual([]);
    expect((await json(admin.env, admin.cookie, "PATCH", `/api/users/${person.id}`, { extraRoles: ["admin"] })).status).toBe(400);
    expect((await json(admin.env, admin.cookie, "PATCH", `/api/users/${person.id}`, { extraRoles: ["viewer"] })).status).toBe(400);
  });

  it("an invite can carry extra roles", async () => {
    const admin = await sessionAs("admin");
    const email = `two-${crypto.randomUUID().slice(0, 8)}@roles.example`;
    const res = await json<{ user: { extraRoles: string[] } }>(admin.env, admin.cookie, "POST", "/api/users", {
      email,
      name: "Two Hats",
      role: "sales",
      extraRoles: ["accounts"],
    });
    expect(res.status).toBe(201);
    expect(res.body.user.extraRoles).toEqual(["accounts"]);
  });

  it("nobody changes their own extra roles", async () => {
    const { admin, person } = await adminWithPerson("manager");
    await json(admin.env, admin.cookie, "PATCH", `/api/users/${person.id}`, { role: "admin" });
    const cookie = await signIn(admin.env, admin.sent, person.email);
    // Main role Admin: the person tries to demote themselves to Sales with Manager on top.
    const res = await json(admin.env, cookie, "PATCH", `/api/users/${person.id}`, { role: "sales", extraRoles: ["manager"] });
    expect(res.status).toBe(400);
  });
});

describe("own records only with extra roles", () => {
  async function setup(extraRoles: string[]) {
    const admin = await sessionAs("admin");
    const otherRep = await seedUser(admin.env, { role: "sales" });
    const rep = await seedUser(admin.env, { role: "sales" });
    await json(admin.env, admin.cookie, "PATCH", `/api/users/${rep.id}`, { extraRoles });
    const repCookie = await signIn(admin.env, admin.sent, rep.email);
    expect((await json(admin.env, admin.cookie, "PUT", "/api/settings/general", { ownRecordsOnly: true })).status).toBe(200);
    const theirs = await json<{ lead: { id: string } }>(admin.env, admin.cookie, "POST", "/api/leads", { name: "Theirs", ownerId: otherRep.id });
    return { env: admin.env, repCookie, leadId: theirs.body.lead.id };
  }

  it("Sales + Accounts is still limited to their own CRM records", async () => {
    const { env, repCookie, leadId } = await setup(["accounts"]);
    expect((await json(env, repCookie, "GET", `/api/leads/${leadId}`)).status).toBe(404);
  });

  it("Sales + Manager sees everyone's records", async () => {
    const { env, repCookie, leadId } = await setup(["manager"]);
    expect((await json(env, repCookie, "GET", `/api/leads/${leadId}`)).status).toBe(200);
  });
});
