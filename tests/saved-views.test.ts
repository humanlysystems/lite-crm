import { describe, expect, it } from "vitest";
import { json, seedUser, sessionAs } from "./helpers";

type Err = { error: { code: string } };
type Rows = { leads?: { id: string }[]; contacts?: { id: string }[]; companies?: { id: string }[] };
type View = { id: string; name: string; shared: boolean; mine: boolean; canEdit: boolean; filters: Record<string, unknown> };

// Storage is shared by the tests of one file: each test checks only the records it made, by id.
const tag = () => crypto.randomUUID().slice(0, 8);
const ids = (rows: { id: string }[] | undefined) => new Set((rows ?? []).map((r) => r.id));

type Session = Awaited<ReturnType<typeof sessionAs>>;

async function field(admin: Session, recordType: string, body: Record<string, unknown>): Promise<string> {
  const name = `F ${tag()}`;
  const res = await json<Record<string, { id: string; name: string }[]>>(admin.env, admin.cookie, "POST", `/api/custom-fields/${recordType}`, { name, ...body });
  expect(res.status).toBe(201);
  return res.body[recordType]!.find((f) => f.name === name)!.id;
}

async function lead(s: Session, body: Record<string, unknown>): Promise<string> {
  const res = await json<{ lead: { id: string } }>(s.env, s.cookie, "POST", "/api/leads", { name: `Lead ${tag()}`, email: `${tag()}@filters.example`, ...body });
  expect(res.status).toBe(201);
  return res.body.lead.id;
}

describe("list filters", () => {
  it("narrows leads by owner, status, source, received and custom fields", async () => {
    const admin = await sessionAs("admin");
    const rep = await seedUser(admin.env, { role: "sales" });
    const tier = await field(admin, "leads", { type: "dropdown", choices: ["Gold", "Silver"] });
    const budget = await field(admin, "leads", { type: "number" });
    const partner = await field(admin, "leads", { type: "checkbox" });

    const gold = await lead(admin, { ownerId: rep.id, custom: { [tier]: "Gold", [budget]: 20000, [partner]: true } });
    const silver = await lead(admin, { ownerId: null, custom: { [tier]: "Silver", [budget]: 5000 } });
    await admin.env.DB.prepare("UPDATE leads SET source_site = 'acme.example' WHERE id = ?").bind(gold).run();
    await admin.env.DB.prepare("UPDATE leads SET status = 'qualified', created_at = '2020-01-01T00:00:00.000Z' WHERE id = ?").bind(silver).run();

    const list = async (query: string) => ids((await json<Rows>(admin.env, admin.cookie, "GET", `/api/leads?view=all&${query}`)).body.leads);
    const check = async (query: string, has: string[], hasNot: string[]) => {
      const found = await list(query);
      for (const id of has) expect(found.has(id), `${query} should have ${id}`).toBe(true);
      for (const id of hasNot) expect(found.has(id), `${query} should not have ${id}`).toBe(false);
    };
    await check(`owner=${rep.id}`, [gold], [silver]);
    await check("owner=none", [silver], [gold]);
    await check("status=new,working", [gold], [silver]);
    await check("site=acme.example", [gold], [silver]);
    await check("site=", [silver], [gold]);
    await check(`createdFrom=${encodeURIComponent("2024-01-01T00:00:00Z")}`, [gold], [silver]);
    await check(`cf_${tier}=${encodeURIComponent("is:Gold")}`, [gold], [silver]);
    await check(`cf_${budget}=range:10000:50000`, [gold], [silver]);
    await check(`cf_${budget}=range::10000`, [silver], [gold]);
    await check(`cf_${partner}=checked`, [gold], [silver]);
    await check(`cf_${partner}=unchecked`, [silver], [gold]);

    const sources = await json<{ sites: string[] }>(admin.env, admin.cookie, "GET", "/api/leads/sources");
    expect(sources.body.sites).toContain("acme.example");
  });

  it("refuses filters it can't apply", async () => {
    const admin = await sessionAs("admin");
    const note = await field(admin, "leads", { type: "text" });
    const amount = await field(admin, "leads", { type: "number" });
    const bad = async (query: string) => (await json<Err>(admin.env, admin.cookie, "GET", `/api/leads?${query}`)).body.error?.code;
    expect(await bad(`cf_${note}=is:x`)).toBe("invalid_filter");
    expect(await bad(`cf_${amount}=range:a:b`)).toBe("invalid_filter");
    expect(await bad(`cf_${amount}=range::`)).toBe("invalid_filter");
    expect(await bad("cf_01ARZ3NDEKTSV4RRFFQ69G5FAV=empty")).toBe("invalid_filter");
    expect(await bad("status=maybe")).toBe("invalid_input");
  });

  it("never shows a rep more than they can see", async () => {
    const admin = await sessionAs("admin");
    const rep = await sessionAs("sales");
    const other = await seedUser(admin.env, { role: "sales" });
    const theirs = await lead(admin, { ownerId: other.id });
    await json(admin.env, admin.cookie, "PUT", "/api/settings/general", { ownRecordsOnly: true });
    try {
      const found = ids((await json<Rows>(rep.env, rep.cookie, "GET", `/api/leads?view=all&owner=${other.id}`)).body.leads);
      expect(found.has(theirs)).toBe(false);
    } finally {
      await admin.env.DB.prepare("DELETE FROM settings WHERE key = 'own_records_only'").run();
    }
  });

  it("narrows contacts by company and the board by owner, amount and expected close", async () => {
    const admin = await sessionAs("admin");
    const company = (await json<{ company: { id: string } }>(admin.env, admin.cookie, "POST", "/api/companies", { name: `Co ${tag()}` })).body.company.id;
    const inCompany = (await json<{ contact: { id: string } }>(admin.env, admin.cookie, "POST", "/api/contacts", { firstName: "In", companyId: company })).body.contact.id;
    const outside = (await json<{ contact: { id: string } }>(admin.env, admin.cookie, "POST", "/api/contacts", { firstName: "Out" })).body.contact.id;
    const contacts = ids((await json<Rows>(admin.env, admin.cookie, "GET", `/api/contacts?company=${company}`)).body.contacts);
    expect(contacts.has(inCompany)).toBe(true);
    expect(contacts.has(outside)).toBe(false);

    const rep = await seedUser(admin.env, { role: "sales" });
    const deal = async (body: Record<string, unknown>) =>
      (await json<{ deal: { id: string } }>(admin.env, admin.cookie, "POST", "/api/deals", { name: `Deal ${tag()}`, currency: "USD", ...body })).body.deal.id;
    const big = await deal({ amount: 3_000_000, expectedClose: "2030-05-10", ownerId: rep.id });
    const small = await deal({ amount: 100_000, expectedClose: null });
    const board = async (query: string) => ids((await json<{ deals: { id: string }[] }>(admin.env, admin.cookie, "GET", `/api/deals/board?${query}`)).body.deals);
    // 3,000,000 cents is 30k dollars: over 25k. The filter is in whole units of the deal's currency.
    expect((await board("amount=range:25000:")).has(big)).toBe(true);
    expect((await board("amount=range:25000:")).has(small)).toBe(false);
    expect((await board("close=range:2030-05-01:2030-05-31")).has(big)).toBe(true);
    expect((await board("close=empty")).has(small)).toBe(true);
    expect((await board("close=empty")).has(big)).toBe(false);
    expect((await board(`owner=${rep.id}`)).has(small)).toBe(false);
  });
});

describe("saved views", () => {
  const save = (s: Session, body: Record<string, unknown>) => json<{ view: View } & Err>(s.env, s.cookie, "POST", "/api/views", { list: "leads", filters: { owner: "me" }, ...body });
  const views = async (s: Session, list = "leads") => (await json<{ views: View[] }>(s.env, s.cookie, "GET", `/api/views?list=${list}`)).body.views;

  it("keeps a private view to its maker and lists shared ones for everyone", async () => {
    const manager = await sessionAs("manager");
    const rep = await sessionAs("sales");
    const own = await save(manager, { name: `Mine ${tag()}` });
    expect(own.status).toBe(201);
    const shared = await save(manager, { name: `Team ${tag()}`, shared: true, filters: { status: "new,working", custom: { abc: "checked" } } });
    expect(shared.status).toBe(201);

    const seen = await views(rep);
    expect(seen.some((v) => v.id === own.body.view.id)).toBe(false);
    const sharedSeen = seen.find((v) => v.id === shared.body.view.id)!;
    expect(sharedSeen).toMatchObject({ shared: true, mine: false, canEdit: false, filters: { status: "new,working", custom: { abc: "checked" } } });
    expect((await views(rep, "contacts")).some((v) => v.id === shared.body.view.id)).toBe(false);

    // Someone else's private view can't be reached; a shared one can't be changed by just anyone.
    expect((await json(rep.env, rep.cookie, "PATCH", `/api/views/${own.body.view.id}`, { name: "Taken" })).status).toBe(404);
    expect((await json(rep.env, rep.cookie, "DELETE", `/api/views/${shared.body.view.id}`)).status).toBe(403);

    // An Admin can change a shared view; every change to it is in the audit log.
    const admin = await sessionAs("admin");
    expect((await json(admin.env, admin.cookie, "PATCH", `/api/views/${shared.body.view.id}`, { name: `Renamed ${tag()}` })).status).toBe(200);
    expect((await json(admin.env, admin.cookie, "DELETE", `/api/views/${shared.body.view.id}`)).status).toBe(200);
    const { results } = await admin.env.DB.prepare("SELECT action FROM audit_log WHERE object_id = ? ORDER BY at, rowid").bind(shared.body.view.id).all<{ action: string }>();
    expect(results.map((r) => r.action)).toEqual(["saved_view.created", "saved_view.updated", "saved_view.deleted"]);
    const privateAudit = await admin.env.DB.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE object_id = ?").bind(own.body.view.id).first<{ n: number }>();
    expect(privateAudit?.n).toBe(0);
  });

  it("lets only Admins and Managers share, keeps names unique and caps the count", async () => {
    const rep = await sessionAs("sales");
    expect((await save(rep, { name: "Everyone's", shared: true })).status).toBe(403);
    const first = await save(rep, { name: "Hot inbound" });
    expect(first.status).toBe(201);
    expect((await save(rep, { name: "hot INBOUND" })).body.error.code).toBe("name_taken");
    expect((await json<Err>(rep.env, rep.cookie, "PATCH", `/api/views/${first.body.view.id}`, { shared: true })).status).toBe(403);
    const viewer = await sessionAs("viewer");
    expect((await save(viewer, { name: "Read only is fine" })).status).toBe(201);

    for (let i = 1; i < 50; i += 1) expect((await save(rep, { name: `View ${i}` })).status).toBe(201);
    expect((await save(rep, { name: "One too many" })).body.error.code).toBe("too_many_views");
  });

  it("bounds what a view stores", async () => {
    const rep = await sessionAs("sales");
    expect((await save(rep, { name: "Nested", filters: { custom: { a: { b: "c" } } } })).status).toBe(400);
    expect((await save(rep, { name: "Huge", filters: Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`k${i}`, "x".repeat(150)])) })).status).toBe(400);
    expect((await save(rep, { name: "  " })).status).toBe(400);
  });
});
