import { describe, expect, it } from "vitest";
import { app } from "../src/app";
import { call, json, sessionAs } from "./helpers";

type Field = { id: string; name: string; type: string; choices: string[]; used?: number; choiceCounts?: Record<string, number> };
type FieldLists = Record<"leads" | "contacts" | "companies" | "deals", Field[]>;
type Err = { error: { code: string; message: string } };
type Lead = { id: string; version: number; custom: Record<string, unknown> };

async function addField(env: Env, cookie: string, recordType: keyof FieldLists, body: { name: string; type: string; choices?: string[] }): Promise<Field> {
  const res = await json<FieldLists>(env, cookie, "POST", `/api/custom-fields/${recordType}`, body);
  expect(res.status).toBe(201);
  return res.body[recordType].find((f) => f.name === body.name)!;
}

async function newLead(env: Env, cookie: string, body: Record<string, unknown>): Promise<Lead> {
  const res = await json<{ lead: Lead }>(env, cookie, "POST", "/api/leads", body);
  expect(res.status).toBe(201);
  return res.body.lead;
}

async function lastAudit(env: Env, action: string) {
  const row = await env.DB.prepare("SELECT detail FROM audit_log WHERE action = ? ORDER BY id DESC LIMIT 1").bind(action).first<{ detail: string }>();
  return JSON.parse(row!.detail) as Record<string, unknown>;
}

// Storage is shared by the tests of one file, so each test names its fields apart from the others'.
describe("custom fields", () => {
  it("lets Admins define fields; everyone reads them, only Admins see usage", async () => {
    const admin = await sessionAs("admin");
    const field = await addField(admin.env, admin.cookie, "leads", { name: "Fleet size", type: "dropdown", choices: ["1 to 10", "", "11 to 50"] });
    expect(field).toMatchObject({ type: "dropdown", choices: ["1 to 10", "11 to 50"], used: 0 });
    expect((await lastAudit(admin.env, "custom_field.created")).name).toBe("Fleet size");

    const dupe = await json<Err>(admin.env, admin.cookie, "POST", "/api/custom-fields/leads", { name: "fleet SIZE", type: "text" });
    expect(dupe.status).toBe(409);
    expect(dupe.body.error.code).toBe("name_taken");
    expect((await json(admin.env, admin.cookie, "POST", "/api/custom-fields/leads", { name: "No choices", type: "dropdown", choices: [] })).status).toBe(400);
    expect((await json(admin.env, admin.cookie, "POST", "/api/custom-fields/notes", { name: "X", type: "text" })).status).toBe(404);
    // A lead submission's "company" fills the built-in field, so a lead custom field can't take that name.
    expect((await json(admin.env, admin.cookie, "POST", "/api/custom-fields/leads", { name: "Company", type: "text" })).status).toBe(400);
    expect((await json(admin.env, admin.cookie, "POST", "/api/custom-fields/contacts", { name: "Company", type: "text" })).status).toBe(201);

    const manager = await sessionAs("manager");
    expect((await json(manager.env, manager.cookie, "POST", "/api/custom-fields/leads", { name: "Mine", type: "text" })).status).toBe(403);
    const read = await json<FieldLists>(manager.env, manager.cookie, "GET", "/api/custom-fields");
    const seen = read.body.leads.find((f) => f.id === field.id)!;
    expect(seen.name).toBe("Fleet size");
    expect(seen.used).toBeUndefined();
  });

  it("saves checked values on a lead, records the changed names in the audit log, and skips no-op saves", async () => {
    const { env, cookie } = await sessionAs("admin");
    const budget = await addField(env, cookie, "leads", { name: "Budget", type: "number" });
    const decision = await addField(env, cookie, "leads", { name: "Decision by", type: "date" });
    const site = await addField(env, cookie, "leads", { name: "Portal", type: "link" });
    const vip = await addField(env, cookie, "leads", { name: "VIP", type: "checkbox" });

    const lead = await newLead(env, cookie, { name: "Nora Hunt", custom: { [budget.id]: 48000, [decision.id]: "2027-03-15", [vip.id]: false } });
    expect(lead.custom).toEqual({ [budget.id]: 48000, [decision.id]: "2027-03-15" });

    const bad = [
      { [budget.id]: "48k" },
      { [decision.id]: "2027-02-30" },
      { [site.id]: "javascript:alert(1)" },
      { [vip.id]: "yes" },
    ];
    for (const custom of bad) {
      const res = await json<Err>(env, cookie, "PATCH", `/api/leads/${lead.id}`, { version: lead.version, custom });
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe("invalid_custom_value");
    }

    const saved = await json<{ lead: Lead }>(env, cookie, "PATCH", `/api/leads/${lead.id}`, {
      version: lead.version,
      custom: { [budget.id]: null, [vip.id]: true, [site.id]: "https://portal.riverbend.example", REMOVED0000000000000000000: "x" },
    });
    expect(saved.status).toBe(200);
    expect(saved.body.lead.custom).toEqual({ [decision.id]: "2027-03-15", [site.id]: "https://portal.riverbend.example", [vip.id]: true });
    const detail = await lastAudit(env, "lead.updated");
    expect(detail).toEqual({ fields: [], customFields: ["Budget", "Portal", "VIP"] });

    const again = await json<{ lead: Lead }>(env, cookie, "PATCH", `/api/leads/${lead.id}`, { version: saved.body.lead.version, custom: { [vip.id]: true } });
    expect(again.body.lead.version).toBe(saved.body.lead.version);
  });

  it("takes a record with every field filled to its longest", async () => {
    const { env, cookie } = await sessionAs("admin");
    const custom: Record<string, string> = {};
    for (let i = 0; i < 30; i += 1) {
      const existing = (await json<FieldLists>(env, cookie, "GET", "/api/custom-fields")).body.contacts.length;
      if (existing >= 30) break;
      custom[(await addField(env, cookie, "contacts", { name: `Notes ${i}`, type: "long_text" })).id] = "\u0001".repeat(5000);
    }
    const res = await json(env, cookie, "POST", "/api/contacts", { firstName: "Iris", custom });
    // Every test in this file shares one database: give the other tests their room back.
    await env.DB.prepare("DELETE FROM custom_fields WHERE id IN (SELECT value FROM json_each(?))").bind(JSON.stringify(Object.keys(custom))).run();
    expect(res.status).toBe(201);
  });

  it("keeps values on contacts, companies and deals too", async () => {
    const { env, cookie } = await sessionAs("admin");
    const newsletter = await addField(env, cookie, "contacts", { name: "Newsletter", type: "checkbox" });
    const industry = await addField(env, cookie, "companies", { name: "Sector", type: "dropdown", choices: ["Retail", "Health"] });
    const region = await addField(env, cookie, "deals", { name: "Region", type: "text" });

    const contact = await json<{ contact: { id: string; version: number; custom: object } }>(env, cookie, "POST", "/api/contacts", { firstName: "Lena", custom: { [newsletter.id]: true } });
    expect(contact.body.contact.custom).toEqual({ [newsletter.id]: true });
    const company = await json<{ company: { id: string; version: number; custom: object } }>(env, cookie, "POST", "/api/companies", { name: "Harborview", custom: { [industry.id]: "Health" } });
    expect(company.body.company.custom).toEqual({ [industry.id]: "Health" });
    const deal = await json<{ deal: { id: string; version: number; custom: object } }>(env, cookie, "POST", "/api/deals", { name: "Fleet renewal", custom: { [region.id]: "West" } });
    expect(deal.body.deal.custom).toEqual({ [region.id]: "West" });

    const edited = await json<{ company: { custom: object } }>(env, cookie, "PATCH", `/api/companies/${company.body.company.id}`, {
      version: company.body.company.version,
      custom: { [industry.id]: "Retail" },
    });
    expect(edited.body.company.custom).toEqual({ [industry.id]: "Retail" });
    expect(await lastAudit(env, "company.updated")).toEqual({ fields: [], customFields: ["Sector"] });
  });

  it("renames and removes dropdown choices in the records that hold them", async () => {
    const { env, cookie } = await sessionAs("admin");
    const tier = await addField(env, cookie, "leads", { name: "Tier", type: "dropdown", choices: ["Gold", "Silver", "Bronze"] });
    const gold = await newLead(env, cookie, { name: "Gold lead", custom: { [tier.id]: "Gold" } });
    const bronze = await newLead(env, cookie, { name: "Bronze lead", custom: { [tier.id]: "Bronze" } });

    const usage = await json<FieldLists>(env, cookie, "GET", "/api/custom-fields");
    expect(usage.body.leads.find((f) => f.id === tier.id)).toMatchObject({ used: 2, choiceCounts: { Gold: 1, Bronze: 1 } });

    // A rename the editor names: records keep their value under the new name.
    await json(env, cookie, "PATCH", `/api/custom-fields/${tier.id}`, { choices: ["Platinum", "Silver", "Bronze"], renames: [["Gold", "Platinum"]] });
    const renamed = await json<{ lead: Lead }>(env, cookie, "GET", `/api/leads/${gold.id}`);
    expect(renamed.body.lead.custom[tier.id]).toBe("Platinum");
    // The record counts as changed, so a sync asking for what changed since its last run sees it.
    const stamped = await env.DB.prepare("SELECT updated_at > created_at AS later FROM leads WHERE id = ?").bind(gold.id).first<{ later: number }>();
    expect(stamped?.later).toBe(1);

    // A choice dropped with nothing added: removed, and cleared from its records.
    await json(env, cookie, "PATCH", `/api/custom-fields/${tier.id}`, { choices: ["Platinum", "Silver"] });
    const cleared = await json<{ lead: Lead }>(env, cookie, "GET", `/api/leads/${bronze.id}`);
    expect(cleared.body.lead.custom[tier.id]).toBeUndefined();
    expect(await lastAudit(env, "custom_field.updated")).toMatchObject({ choicesRemoved: ["Bronze"] });

    // A rename must take a choice that left to one that arrived.
    expect((await json(env, cookie, "PATCH", `/api/custom-fields/${tier.id}`, { choices: ["Platinum", "Silver"], renames: [["Silver", "Gold"]] })).status).toBe(400);

    // A reorder changes nothing in the records.
    await json(env, cookie, "PATCH", `/api/custom-fields/${tier.id}`, { choices: ["Silver", "Platinum"] });
    expect((await json<{ lead: Lead }>(env, cookie, "GET", `/api/leads/${gold.id}`)).body.lead.custom[tier.id]).toBe("Platinum");

    // Choices replaced with no renames named: never guessed as renames, the old values are cleared.
    await json(env, cookie, "PATCH", `/api/custom-fields/${tier.id}`, { choices: ["Red", "Blue"] });
    expect((await json<{ lead: Lead }>(env, cookie, "GET", `/api/leads/${gold.id}`)).body.lead.custom[tier.id]).toBeUndefined();
  });

  it("marks the records holding a value changed when the field is renamed, and leaves the rest", async () => {
    const { env, cookie } = await sessionAs("admin");
    const region = await addField(env, cookie, "leads", { name: "Region", type: "text" });
    const held = await newLead(env, cookie, { name: "Held value", custom: { [region.id]: "West" } });
    const empty = await newLead(env, cookie, { name: "No value" });
    expect((await json(env, cookie, "PATCH", `/api/custom-fields/${region.id}`, { name: "Sales region" })).status).toBe(200);
    expect((await json<{ lead: Lead }>(env, cookie, "GET", `/api/leads/${held.id}`)).body.lead.version).toBe(held.version + 1);
    expect((await json<{ lead: Lead }>(env, cookie, "GET", `/api/leads/${empty.id}`)).body.lead.version).toBe(empty.version);
  });

  it("removing a field deletes its values from every record, and a form opened before can't write them back", async () => {
    const { env, cookie } = await sessionAs("admin");
    const score = await addField(env, cookie, "leads", { name: "Score", type: "number" });
    const lead = await newLead(env, cookie, { name: "Owen Graham", custom: { [score.id]: 7 } });
    const res = await json<FieldLists>(env, cookie, "DELETE", `/api/custom-fields/${score.id}`);
    expect(res.status).toBe(200);
    expect(res.body.leads.some((f) => f.id === score.id)).toBe(false);
    const after = await json<{ lead: Lead }>(env, cookie, "GET", `/api/leads/${lead.id}`);
    expect(after.body.lead.custom[score.id]).toBeUndefined();
    expect(after.body.lead.version).toBe(lead.version + 1);
    const stale = await json<Err>(env, cookie, "PATCH", `/api/leads/${lead.id}`, { version: lead.version, name: "Owen G" });
    expect(stale.status).toBe(409);
    expect(await lastAudit(env, "custom_field.removed")).toEqual({ recordType: "leads", name: "Score", valuesDeleted: 1 });
  });

  it("reorders a record type's fields, refusing a stale list", async () => {
    const { env, cookie } = await sessionAs("admin");
    const a = await addField(env, cookie, "contacts", { name: "Order A", type: "text" });
    const b = await addField(env, cookie, "contacts", { name: "Order B", type: "text" });
    const ids = (await json<FieldLists>(env, cookie, "GET", "/api/custom-fields")).body.contacts.map((f) => f.id);
    const swapped = ids.map((id) => (id === a.id ? b.id : id === b.id ? a.id : id));
    const res = await json<FieldLists>(env, cookie, "PUT", "/api/custom-fields/contacts/order", { ids: swapped });
    expect(res.body.contacts.map((f) => f.id)).toEqual(swapped);
    expect((await json(env, cookie, "PUT", "/api/custom-fields/contacts/order", { ids: [a.id] })).status).toBe(409);
  });

  it("exports one column per field and imports it back, failing rows whose cells don't fit", async () => {
    const { env, cookie } = await sessionAs("admin");
    const size = await addField(env, cookie, "companies", { name: "Headcount", type: "number" });
    const partner = await addField(env, cookie, "companies", { name: "Partner", type: "checkbox" });
    await json(env, cookie, "POST", "/api/companies", { name: "Oakline Builders", custom: { [size.id]: 120, [partner.id]: true } });

    const csv = await (await call(env, "GET", "/api/export/companies", { cookie })).text();
    const [header, ...rows] = csv.trim().split(/\r?\n/);
    expect(header).toContain("Headcount,Partner");
    expect(rows.find((r) => r.startsWith("Oakline Builders"))).toMatch(/,120,Yes$/);

    const fields = await json<Record<string, { key: string; label: string }[]>>(env, cookie, "GET", "/api/import/fields");
    expect(fields.body.companies).toContainEqual({ key: `custom:${size.id}`, label: "Headcount" });

    const file = "Name,Headcount,Partner\nBluewater Marine,\"1,200\",yes\nRiverbend Auto,many,no\nHarbor Clinic,\"1,5\",no\n";
    const preview = await json<{ mapping: Record<string, string>; counts: { create: number; error: number }; issues: { message: string }[] }>(
      env,
      cookie,
      "POST",
      "/api/import/companies/preview",
      { csv: file },
    );
    expect(preview.body.mapping).toEqual({ Name: "name", Headcount: `custom:${size.id}`, Partner: `custom:${partner.id}` });
    // "1,5" is a decimal comma, not fifteen: refused rather than misread.
    expect(preview.body.counts).toMatchObject({ create: 1, error: 2 });
    expect(preview.body.issues[0]!.message).toBe("Headcount: “many” isn't a number.");

    await json(env, cookie, "POST", "/api/import/companies", { csv: file });
    const row = await env.DB.prepare("SELECT custom_values FROM companies WHERE name = 'Bluewater Marine'").first<{ custom_values: string }>();
    expect(JSON.parse(row!.custom_values)).toEqual({ [size.id]: 1200, [partner.id]: true });
  });

  it("fills lead fields by name from the lead API, keeps values that don't fit in extra, and sends fields by name to webhooks", async () => {
    const admin = await sessionAs("admin");
    const { env, cookie } = admin;
    const seats = await addField(env, cookie, "leads", { name: "Seats", type: "number" });
    const key = (await json<{ key: { secret: string } }>(env, cookie, "POST", "/api/intake/api-keys", { name: "Partner portal", defaultOwnerId: admin.user.id })).body.key;
    await json(env, cookie, "POST", "/api/webhooks", { url: "https://hooks.acme.example/crm", events: ["lead.created"] });

    const post = (body: unknown) =>
      app.request("/v1/leads", { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${key.secret}` }, body: JSON.stringify(body) }, env);
    const res = await post({ name: "Leah Ward", email: "leah@oakline.example", fields: { seats: "25", Color: "blue" } });
    expect(res.status).toBe(201);
    const { lead } = (await res.json()) as { lead: { id: string } };
    const row = await env.DB.prepare("SELECT custom_values, extra FROM leads WHERE id = ?").bind(lead.id).first<{ custom_values: string; extra: string }>();
    expect(JSON.parse(row!.custom_values)).toEqual({ [seats.id]: 25 });
    expect(JSON.parse(row!.extra)).toEqual({ Color: "blue" });

    const delivery = await env.DB.prepare("SELECT payload FROM webhook_deliveries WHERE event = 'lead.created' ORDER BY id DESC LIMIT 1").first<{ payload: string }>();
    const sent = JSON.parse(delivery!.payload) as { data: { lead: Record<string, unknown> } };
    expect(sent.data.lead.fields).toEqual({ Seats: 25 });
    expect(sent.data.lead.custom).toBeUndefined();

    const odd = await post({ name: "Gavin Morgan", email: "gavin@bluewater.example", fields: { Seats: "lots" } });
    const oddLead = (await odd.json()) as { lead: { id: string } };
    const oddRow = await env.DB.prepare("SELECT custom_values, extra FROM leads WHERE id = ?").bind(oddLead.lead.id).first<{ custom_values: string; extra: string }>();
    expect(JSON.parse(oddRow!.custom_values)).toEqual({});
    expect(JSON.parse(oddRow!.extra)).toEqual({ Seats: "lots" });
  });

  // Last: it fills the deal type to its limit.
  it("holds up to 30 fields per record type", async () => {
    const { env, cookie } = await sessionAs("admin");
    const have = (await json<FieldLists>(env, cookie, "GET", "/api/custom-fields")).body.deals.length;
    for (let i = have; i < 30; i++) await addField(env, cookie, "deals", { name: `Limit ${i}`, type: "text" });
    const res = await json<Err>(env, cookie, "POST", "/api/custom-fields/deals", { name: "One more", type: "text" });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe("too_many_fields");
  });
});
