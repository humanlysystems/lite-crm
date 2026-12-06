import { afterEach, describe, expect, it } from "vitest";
import { dealCopies } from "../src/invoices/send";
import { call, json, seedUser, sessionAs, signIn } from "./helpers";
import { wonDeal } from "./invoice-fixtures";

// wonDeal gives a deal with a company, a primary contact and an owner in one go; the tests reopen it.

/**
 * Deal teams (migration 0022): people who work a deal with its owner. With "Sales see only own records" on, a
 * team member sees and works the deal, its company and its primary contact as the owner does. Storage is shared
 * in this file, so the switch is turned back off after every test.
 */
afterEach(async () => {
  const { env } = await sessionAs("admin");
  await env.DB.prepare("DELETE FROM settings WHERE key IN ('own_records_only', 'related_records_of_others')").run();
});

interface TeamDeal {
  id: string;
  version: number;
  company: { id: string } | null;
  primaryContact: { id: string } | null;
  team: { id: string; role: string }[];
}

/** An Admin, a deal owned by one Sales rep, and a second signed-in rep, with own-records on. */
async function ownerAndRep() {
  const admin = await sessionAs("admin");
  const owner = await seedUser(admin.env, { role: "sales" });
  const rep = await seedUser(admin.env, { role: "sales", name: "Jordan Lee" });
  const repCookie = await signIn(admin.env, admin.sent, rep.email);
  const { dealId, companyId } = await wonDeal(admin.env, owner.id);
  // Open again, so the board shows it and the owner can change (a closed deal is read-only).
  await admin.env.DB.prepare("UPDATE deals SET outcome = 'open', closed_at = NULL WHERE id = ?").bind(dealId).run();
  expect((await json(admin.env, admin.cookie, "PUT", "/api/settings/general", { ownRecordsOnly: true })).status).toBe(200);
  return { env: admin.env, admin, owner, rep: { ...rep, name: "Jordan Lee", cookie: repCookie }, dealId, companyId };
}

const addToTeam = (s: { env: Env; cookie: string }, dealId: string, userId: string) => json<{ deal: TeamDeal | null }>(s.env, s.cookie, "PUT", `/api/deals/${dealId}/team/${userId}`);

describe("deal teams", () => {
  it("a team member sees and works the deal, its company and contact; before joining they get 404", async () => {
    const { env, admin, rep, dealId, companyId } = await ownerAndRep();
    expect((await json(env, rep.cookie, "GET", `/api/deals/${dealId}`)).status).toBe(404);
    expect((await json(env, rep.cookie, "GET", `/api/companies/${companyId}`)).status).toBe(404);

    const added = await addToTeam(admin, dealId, rep.id);
    expect(added.status).toBe(200);
    expect(added.body.deal?.team.map((m) => m.id)).toEqual([rep.id]);
    expect(added.body.deal?.team[0]?.role).toBe("sales");

    const detail = await json<{ deal: TeamDeal; timeline: { action?: string; detail?: { memberName?: string } }[] }>(env, rep.cookie, "GET", `/api/deals/${dealId}`);
    expect(detail.status).toBe(200);
    expect(detail.body.deal.company?.id).toBe(companyId);
    expect(detail.body.deal.primaryContact).not.toBeNull();
    expect(detail.body.timeline.find((e) => e.action === "deal.team_added")?.detail?.memberName).toBe(rep.name);
    expect((await json(env, rep.cookie, "GET", `/api/companies/${companyId}`)).status).toBe(200);
    expect((await json(env, rep.cookie, "GET", `/api/contacts/${detail.body.deal.primaryContact!.id}`)).status).toBe(200);

    const mine = await json<{ deals: { id: string }[] }>(env, rep.cookie, "GET", "/api/deals/board?owner=me");
    expect(mine.body.deals.map((d) => d.id)).toContain(dealId);
    const companies = await json<{ companies: { id: string }[] }>(env, rep.cookie, "GET", "/api/companies");
    expect(companies.body.companies.map((c) => c.id)).toContain(companyId);

    // Working it: a note on the deal goes in, as for the owner.
    expect((await json(env, rep.cookie, "POST", "/api/activities", { type: "note", body: "Called them", dealId })).status).toBe(201);
  });

  it("refuses the owner, people who don't work deals and archived deals", async () => {
    const { env, admin, owner, dealId } = await ownerAndRep();
    const viewer = await seedUser(env, { role: "viewer" });
    const accounts = await seedUser(env, { role: "accounts" });
    expect((await addToTeam(admin, dealId, owner.id)).body).toMatchObject({ error: { code: "already_owner" } });
    expect((await addToTeam(admin, dealId, viewer.id)).body).toMatchObject({ error: { code: "invalid_team_member" } });
    expect((await addToTeam(admin, dealId, accounts.id)).body).toMatchObject({ error: { code: "invalid_team_member" } });
    const rows = await env.DB.prepare("SELECT COUNT(*) AS n FROM deal_team WHERE deal_id = ?").bind(dealId).first<{ n: number }>();
    expect(rows?.n).toBe(0);
  });

  it("changing the owner keeps the old owner on the team and takes the new one off it", async () => {
    const { env, admin, owner, rep, dealId } = await ownerAndRep();
    await addToTeam(admin, dealId, rep.id);
    const before = (await json<{ deal: TeamDeal }>(env, admin.cookie, "GET", `/api/deals/${dealId}`)).body.deal;
    const moved = await json<{ deal: TeamDeal & { owner: { id: string } } }>(env, admin.cookie, "PATCH", `/api/deals/${dealId}`, { version: before.version, ownerId: rep.id });
    expect(moved.status).toBe(200);
    expect(moved.body.deal.owner.id).toBe(rep.id);
    expect(moved.body.deal.team.map((m) => m.id)).toEqual([owner.id]);
  });

  it("a rep who takes themself off a deal they only saw through the team gets { deal: null }", async () => {
    const { env, admin, rep, dealId } = await ownerAndRep();
    await addToTeam(admin, dealId, rep.id);
    const left = await json<{ deal: TeamDeal | null }>(env, rep.cookie, "DELETE", `/api/deals/${dealId}/team/${rep.id}`);
    expect(left.status).toBe(200);
    expect(left.body.deal).toBeNull();
    expect((await json(env, rep.cookie, "GET", `/api/deals/${dealId}`)).status).toBe(404);
    const audit = await env.DB.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE object_id = ? AND action = 'deal.team_removed'").bind(dealId).first<{ n: number }>();
    expect(audit?.n).toBe(1);
  });

  it("turning someone off, or moving them to a role that doesn't work deals, takes them off every team", async () => {
    const { env, admin, rep, dealId } = await ownerAndRep();
    const second = await seedUser(env, { role: "sales" });
    await addToTeam(admin, dealId, rep.id);
    await addToTeam(admin, dealId, second.id);
    expect((await json(env, admin.cookie, "PATCH", `/api/users/${rep.id}`, { active: false })).status).toBe(200);
    expect((await json(env, admin.cookie, "PATCH", `/api/users/${second.id}`, { role: "viewer" })).status).toBe(200);
    const rows = await env.DB.prepare("SELECT COUNT(*) AS n FROM deal_team WHERE deal_id = ?").bind(dealId).first<{ n: number }>();
    expect(rows?.n).toBe(0);
  });

  it("the deals export lists the team, and the invoice copy goes to the owner then the team", async () => {
    const { env, admin, owner, rep, dealId } = await ownerAndRep();
    await addToTeam(admin, dealId, rep.id);
    const csv = await (await call(env, "GET", "/api/export/deals", { cookie: admin.cookie })).text();
    expect(csv.split("\n")[0]).toContain("Team");
    expect(csv).toContain(rep.email);

    const copies = await dealCopies(env.DB, dealId, "customer@globex.example");
    expect(copies.map((p) => p.email)).toEqual([owner.email, rep.email]);
    // The customer's own address never gets a second copy, even when it is a colleague's.
    expect((await dealCopies(env.DB, dealId, rep.email.toUpperCase())).map((p) => p.email)).toEqual([owner.email]);
  });

  it("a deal's owner sees its company and contact even when another rep owns them", async () => {
    const { env, admin, rep, dealId, companyId } = await ownerAndRep();
    // The company and its contact move to the rep; the deal stays with its owner.
    await env.DB.prepare("UPDATE deals SET owner_id = ? WHERE id = ?").bind(rep.id, dealId).run();
    const other = await seedUser(env, { role: "sales" });
    await env.DB.batch([
      env.DB.prepare("UPDATE companies SET owner_id = ? WHERE id = ?").bind(other.id, companyId),
      env.DB.prepare("UPDATE contacts SET owner_id = ? WHERE company_id = ?").bind(other.id, companyId),
    ]);
    expect((await json(env, rep.cookie, "GET", `/api/companies/${companyId}`)).status).toBe(200);
    const contacts = await json<{ contacts: { company: { id: string } | null }[] }>(env, rep.cookie, "GET", "/api/contacts");
    expect(contacts.body.contacts.some((p) => p.company?.id === companyId)).toBe(true);
    expect(admin.cookie).toBeTruthy();
  });

  it("an archived deal's team can't change", async () => {
    const { env, admin, rep, dealId } = await ownerAndRep();
    await env.DB.prepare("UPDATE deals SET archived_at = ? WHERE id = ?").bind(new Date().toISOString(), dealId).run();
    expect((await addToTeam(admin, dealId, rep.id)).status).toBe(409);
    expect((await json(env, admin.cookie, "DELETE", `/api/deals/${dealId}/team/${rep.id}`)).status).toBe(409);
  });

  it("a former owner who no longer works deals isn't put on the team when the deal changes hands", async () => {
    const { env, admin, owner, rep, dealId } = await ownerAndRep();
    expect((await json(env, admin.cookie, "PATCH", `/api/users/${owner.id}`, { role: "viewer" })).status).toBe(200);
    const before = (await json<{ deal: TeamDeal }>(env, admin.cookie, "GET", `/api/deals/${dealId}`)).body.deal;
    const moved = await json<{ deal: TeamDeal }>(env, admin.cookie, "PATCH", `/api/deals/${dealId}`, { version: before.version, ownerId: rep.id });
    expect(moved.status).toBe(200);
    expect(moved.body.deal.team).toEqual([]);
  });

  it("search and export leave out the company of a contact the rep sees only through a deal", async () => {
    const { env, admin, rep, dealId } = await ownerAndRep();
    const other = await seedUser(env, { role: "sales" });
    const hiddenCo = (await json<{ company: { id: string } }>(env, admin.cookie, "POST", "/api/companies", { name: "Hidden Parent Co", ownerId: other.id })).body.company;
    const contact = (await json<{ contact: { id: string } }>(env, admin.cookie, "POST", "/api/contacts", { firstName: "Zelda", lastName: "Teamlink", companyId: hiddenCo.id, ownerId: other.id })).body.contact;
    expect((await json(env, admin.cookie, "PUT", `/api/deals/${dealId}/contacts/${contact.id}`, { role: "champion" })).status).toBe(200);
    await addToTeam(admin, dealId, rep.id);

    const search = await json<{ contacts: { id: string; detail: string }[] }>(env, rep.cookie, "GET", "/api/search?q=Teamlink");
    const hit = search.body.contacts.find((p) => p.id === contact.id);
    expect(hit).toBeDefined();
    expect(hit?.detail).not.toContain("Hidden Parent Co");
    const csv = await (await call(env, "GET", "/api/export/contacts", { cookie: rep.cookie })).text();
    expect(csv).toContain("Teamlink");
    expect(csv).not.toContain("Hidden Parent Co");
  });
});
