import { describe, expect, it } from "vitest";
import { splitName } from "../src/crm/convert";
import { json, sessionAs } from "./helpers";

type Lead = { id: string; version: number };
type Converted = { contactId: string; companyId: string | null; dealId: string | null };
type Err = { error: { code: string } };

async function newLead(env: Env, cookie: string, body: Record<string, unknown>) {
  const res = await json<{ lead: Lead }>(env, cookie, "POST", "/api/leads", body);
  return res.body.lead;
}

describe("lead conversion", () => {
  it("splits a one-field name into first and last", () => {
    expect(splitName("Ada King Lovelace")).toEqual({ first: "Ada", last: "King Lovelace" });
    expect(splitName("Cher")).toEqual({ first: "Cher", last: "" });
  });

  it("makes a contact, a company from the email domain and a deal, and carries activities over", async () => {
    const { env, cookie } = await sessionAs("sales");
    const lead = await newLead(env, cookie, { name: "Ada Lovelace", email: "ada@engines.example", companyName: "Analytical Engines", title: "CTO" });
    await json(env, cookie, "POST", "/api/activities", { type: "note", body: "Met at the expo", leadId: lead.id });

    const res = await json<Converted>(env, cookie, "POST", `/api/leads/${lead.id}/convert`, {
      version: lead.version,
      contact: { mode: "new" },
      company: { mode: "new" },
      deal: { name: "Engines pilot", amount: 5_000_00 },
    });
    expect(res.status).toBe(200);
    const { contactId, companyId, dealId } = res.body;

    const contact = await json<{ contact: { firstName: string; lastName: string; title: string; company: { id: string } }; timeline: { body?: string }[] }>(
      env,
      cookie,
      "GET",
      `/api/contacts/${contactId}`,
    );
    expect(contact.body.contact).toMatchObject({ firstName: "Ada", lastName: "Lovelace", title: "CTO", company: { id: companyId } });
    expect(contact.body.timeline.find((e) => e.body === "Met at the expo")).toBeTruthy();

    const company = await json<{ company: { name: string; domain: string } }>(env, cookie, "GET", `/api/companies/${companyId}`);
    expect(company.body.company).toMatchObject({ name: "Analytical Engines", domain: "engines.example" });

    const deal = await json<{ deal: { sourceLeadId: string; primaryContact: { id: string } }; sourceLead: { name: string } | null; cycle: { leadToDealDays: number }; timeline: { body?: string }[] }>(
      env,
      cookie,
      "GET",
      `/api/deals/${dealId}`,
    );
    expect(deal.body.deal).toMatchObject({ sourceLeadId: lead.id, primaryContact: { id: contactId } });
    expect(deal.body.cycle.leadToDealDays).toBe(0);
    // The deal's timeline opens with "Created from lead Ada Lovelace".
    expect(deal.body.sourceLead).toEqual({ name: "Ada Lovelace" });
    expect(deal.body.timeline.find((e) => e.body === "Met at the expo")).toBeTruthy();

    // Under "Sales see only own records", a lead since given to another rep isn't named on the deal.
    const other = await sessionAs("sales");
    await env.DB.prepare("UPDATE leads SET owner_id = ? WHERE id = ?").bind(other.user.id, lead.id).run();
    const sourceLeadNow = async () => (await json<{ sourceLead: { name: string } | null }>(env, cookie, "GET", `/api/deals/${dealId}`)).body.sourceLead;
    expect(await sourceLeadNow()).toEqual({ name: "Ada Lovelace" });
    await env.DB.prepare("INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES ('own_records_only', '1', ?)").bind(new Date().toISOString()).run();
    try {
      expect(await sourceLeadNow()).toBeNull();
    } finally {
      await env.DB.prepare("DELETE FROM settings WHERE key = 'own_records_only'").run();
    }
    await env.DB.prepare("UPDATE leads SET owner_id = ? WHERE id = ?").bind((await env.DB.prepare("SELECT owner_id FROM deals WHERE id = ?").bind(dealId).first<{ owner_id: string }>())!.owner_id, lead.id).run();

    const after = await json<{ lead: { status: string } }>(env, cookie, "GET", `/api/leads/${lead.id}`);
    expect(after.body.lead.status).toBe("converted");
  });

  it("can convert into an existing contact with no company and no deal", async () => {
    const { env, cookie } = await sessionAs("sales");
    const existing = await json<{ contact: { id: string } }>(env, cookie, "POST", "/api/contacts", { firstName: "Grace", email: "grace@navy.example" });
    const lead = await newLead(env, cookie, { name: "Grace H", email: "grace@navy.example" });
    const res = await json<Converted>(env, cookie, "POST", `/api/leads/${lead.id}/convert`, {
      version: lead.version,
      contact: { mode: "existing", id: existing.body.contact.id },
      company: { mode: "none" },
    });
    expect(res.body).toEqual({ contactId: existing.body.contact.id, companyId: null, dealId: null });
  });

  it("refuses a new contact whose email is taken, and a new company whose domain is taken", async () => {
    const { env, cookie } = await sessionAs("sales");
    await json(env, cookie, "POST", "/api/contacts", { firstName: "Lin", email: "lin@taken.example" });
    const lead = await newLead(env, cookie, { name: "Lin", email: "lin@taken.example" });
    const emailTaken = await json<Err>(env, cookie, "POST", `/api/leads/${lead.id}/convert`, { version: lead.version, contact: { mode: "new" }, company: { mode: "none" } });
    expect(emailTaken.body.error.code).toBe("email_taken");

    await json(env, cookie, "POST", "/api/companies", { name: "Orbit", domain: "orbit.example" });
    const lead2 = await newLead(env, cookie, { name: "Sam", email: "sam@orbit.example", companyName: "Orbit Ltd" });
    const domainTaken = await json<Err>(env, cookie, "POST", `/api/leads/${lead2.id}/convert`, { version: lead2.version, contact: { mode: "new" }, company: { mode: "new" } });
    expect(domainTaken.body.error.code).toBe("domain_taken");
  });

  it("two conversions at once: exactly one succeeds and nothing is doubled", async () => {
    const { env, cookie } = await sessionAs("sales");
    const lead = await newLead(env, cookie, { name: "Race Case", email: "race@speed.example", companyName: "Speed" });
    const body = { version: lead.version, contact: { mode: "new" }, company: { mode: "new" }, deal: { name: "Race deal" } };
    const results = await Promise.all([
      json(env, cookie, "POST", `/api/leads/${lead.id}/convert`, body),
      json(env, cookie, "POST", `/api/leads/${lead.id}/convert`, body),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    const counts = await env.DB.prepare(
      `SELECT (SELECT COUNT(*) FROM contacts WHERE email = 'race@speed.example') AS contacts,
              (SELECT COUNT(*) FROM companies WHERE domain = 'speed.example') AS companies,
              (SELECT COUNT(*) FROM deals WHERE source_lead_id = ?) AS deals`,
    )
      .bind(lead.id)
      .first();
    expect(counts).toEqual({ contacts: 1, companies: 1, deals: 1 });
  });

  it("a converted lead can't be converted again", async () => {
    const { env, cookie } = await sessionAs("sales");
    const lead = await newLead(env, cookie, { name: "Once", email: "once@one.example" });
    await json(env, cookie, "POST", `/api/leads/${lead.id}/convert`, { version: lead.version, contact: { mode: "new" }, company: { mode: "none" } });
    const again = await json<Err>(env, cookie, "POST", `/api/leads/${lead.id}/convert`, { version: lead.version + 1, contact: { mode: "new" }, company: { mode: "none" } });
    expect(again.body.error.code).toBe("already_converted");
  });
});
