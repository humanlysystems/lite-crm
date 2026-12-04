import { afterEach, describe, expect, it } from "vitest";
import { json, seedUser, sessionAs, signIn } from "./helpers";

/**
 * "Sales see only their own records" must also hold on the side doors: lead dedupe, customer tax IDs and
 * converting into an existing company or contact. Storage is shared in this file, so the switch is turned
 * back off after every test.
 */
afterEach(async () => {
  const { env } = await sessionAs("admin");
  await env.DB.prepare("DELETE FROM settings WHERE key = 'own_records_only'").run();
});

const uniqueEmail = (label: string) => `${label}-${crypto.randomUUID().slice(0, 8)}@own.example`;

/** An Admin, a signed-in Sales rep, and a second Sales rep who owns the records the first must not see. */
async function twoRepsWithOwnRecordsOnly() {
  const admin = await sessionAs("admin");
  const otherRep = await seedUser(admin.env, { role: "sales" });
  const rep = await seedUser(admin.env, { role: "sales" });
  const repCookie = await signIn(admin.env, admin.sent, rep.email);
  expect((await json(admin.env, admin.cookie, "PUT", "/api/settings/general", { ownRecordsOnly: true })).status).toBe(200);
  return { env: admin.env, admin, otherRep, rep: { ...rep, cookie: repCookie } };
}

describe("own records only: side doors", () => {
  it("a deduped lead the rep can't see answers { deduped: true } without the lead", async () => {
    const { env, admin, otherRep, rep } = await twoRepsWithOwnRecordsOnly();
    const email = uniqueEmail("dedupe");
    const theirs = await json<{ lead: { id: string } }>(env, admin.cookie, "POST", "/api/leads", { name: "Their Lead", email, ownerId: otherRep.id });
    expect(theirs.status).toBe(201);

    const again = await json<Record<string, unknown>>(env, rep.cookie, "POST", "/api/leads", { name: "Same person", email });
    expect(again.status).toBe(200);
    expect(again.body).toEqual({ deduped: true });

    // The rep's own deduped lead still comes back in full.
    const ownEmail = uniqueEmail("own");
    const mine = await json<{ lead: { id: string } }>(env, rep.cookie, "POST", "/api/leads", { name: "Mine", email: ownEmail });
    const mineAgain = await json<{ lead: { id: string }; deduped: boolean }>(env, rep.cookie, "POST", "/api/leads", { name: "Mine", email: ownEmail });
    expect(mineAgain.body).toMatchObject({ deduped: true, lead: { id: mine.body.lead.id } });
  });

  it("a rep can't read or change tax IDs of a company they can't see", async () => {
    const { env, admin, otherRep, rep } = await twoRepsWithOwnRecordsOnly();
    const theirCompany = (await json<{ company: { id: string } }>(env, admin.cookie, "POST", "/api/companies", { name: "Their Tax Co", ownerId: otherRep.id })).body.company;
    const theirTaxId = await json<{ id: string }>(env, admin.cookie, "POST", `/api/billing/tax-ids?company=${theirCompany.id}`, { label: "VAT", value: "DE123" });
    expect(theirTaxId.status).toBe(201);

    const base = `/api/billing/tax-ids?company=${theirCompany.id}`;
    expect((await json(env, rep.cookie, "GET", base)).status).toBe(404);
    expect((await json(env, rep.cookie, "POST", base, { label: "VAT", value: "X" })).status).toBe(404);
    expect((await json(env, rep.cookie, "PATCH", `/api/billing/tax-ids/${theirTaxId.body.id}`, { value: "hijacked" })).status).toBe(404);
    expect((await json(env, rep.cookie, "DELETE", `/api/billing/tax-ids/${theirTaxId.body.id}`)).status).toBe(404);
    const stored = await env.DB.prepare("SELECT value FROM tax_ids WHERE id = ?").bind(theirTaxId.body.id).first();
    expect(stored).toEqual({ value: "DE123" });

    // Their own company works as before.
    const ownCompany = (await json<{ company: { id: string } }>(env, rep.cookie, "POST", "/api/companies", { name: "My Tax Co" })).body.company;
    const ownBase = `/api/billing/tax-ids?company=${ownCompany.id}`;
    const added = await json<{ id: string }>(env, rep.cookie, "POST", ownBase, { label: "VAT", value: "FR1" });
    expect(added.status).toBe(201);
    expect((await json<{ taxIds: unknown[] }>(env, rep.cookie, "GET", ownBase)).body.taxIds).toHaveLength(1);
    expect((await json(env, rep.cookie, "PATCH", `/api/billing/tax-ids/${added.body.id}`, { value: "FR2" })).status).toBe(200);
    expect((await json(env, rep.cookie, "DELETE", `/api/billing/tax-ids/${added.body.id}`)).status).toBe(200);
  });

  it("a rep can't convert a lead into another rep's company or contact", async () => {
    const { env, admin, otherRep, rep } = await twoRepsWithOwnRecordsOnly();
    const theirCompany = (await json<{ company: { id: string } }>(env, admin.cookie, "POST", "/api/companies", { name: "Their Convert Co", ownerId: otherRep.id })).body.company;
    const theirContact = (await json<{ contact: { id: string } }>(env, admin.cookie, "POST", "/api/contacts", { firstName: "Theirs", ownerId: otherRep.id })).body.contact;
    const lead = (await json<{ lead: { id: string; version: number } }>(env, rep.cookie, "POST", "/api/leads", { name: "Convert Me", email: uniqueEmail("convert") })).body.lead;

    const intoTheirCompany = await json(env, rep.cookie, "POST", `/api/leads/${lead.id}/convert`, {
      version: lead.version,
      contact: { mode: "new" },
      company: { mode: "existing", id: theirCompany.id },
    });
    expect(intoTheirCompany.status).toBe(404);
    const intoTheirContact = await json(env, rep.cookie, "POST", `/api/leads/${lead.id}/convert`, {
      version: lead.version,
      contact: { mode: "existing", id: theirContact.id },
      company: { mode: "none" },
    });
    expect(intoTheirContact.status).toBe(404);
    const after = await json<{ lead: { status: string } }>(env, rep.cookie, "GET", `/api/leads/${lead.id}`);
    expect(after.body.lead.status).not.toBe("converted");

    // Into their own company and contact it still works.
    const ownCompany = (await json<{ company: { id: string } }>(env, rep.cookie, "POST", "/api/companies", { name: "My Convert Co" })).body.company;
    const ownContact = (await json<{ contact: { id: string } }>(env, rep.cookie, "POST", "/api/contacts", { firstName: "Mine" })).body.contact;
    const converted = await json(env, rep.cookie, "POST", `/api/leads/${lead.id}/convert`, {
      version: lead.version,
      contact: { mode: "existing", id: ownContact.id },
      company: { mode: "existing", id: ownCompany.id },
    });
    expect(converted.status).toBe(200);
  });
});

describe("own records only: a lead's related records", () => {
  it("doesn't show another rep's matching contact or company on the rep's own lead", async () => {
    const { env, admin, otherRep, rep } = await twoRepsWithOwnRecordsOnly();
    const domain = `rel-${crypto.randomUUID().slice(0, 8)}.example`;
    const email = `pat@${domain}`;
    const company = (await json<{ company: { id: string } }>(env, admin.cookie, "POST", "/api/companies", { name: "Their Related Co", domain, ownerId: otherRep.id })).body.company;
    const contact = await json<{ contact: { id: string } }>(env, admin.cookie, "POST", "/api/contacts", { firstName: "Pat", email, companyId: company.id, ownerId: otherRep.id });
    expect(contact.status).toBe(201);

    const lead = await json<{ lead: { id: string } }>(env, rep.cookie, "POST", "/api/leads", { name: "Pat", email });
    expect(lead.status).toBe(201);
    const asRep = await json<{ lead: { matchedContactId: string | null }; matchedContact: unknown; suggestedCompany: unknown }>(env, rep.cookie, "GET", `/api/leads/${lead.body.lead.id}`);
    expect(asRep.body.matchedContact).toBeNull();
    expect(asRep.body.lead.matchedContactId).toBeNull();
    expect(asRep.body.suggestedCompany).toBeNull();

    // An Admin sees the same lead with its match and suggestion.
    const asAdmin = await json<{ matchedContact: { id: string } | null; suggestedCompany: { id: string } | null }>(env, admin.cookie, "GET", `/api/leads/${lead.body.lead.id}`);
    expect(asAdmin.body.matchedContact?.id).toBe(contact.body.contact.id);
    expect(asAdmin.body.suggestedCompany?.id).toBe(company.id);
  });
});
