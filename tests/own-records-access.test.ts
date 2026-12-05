import { afterEach, describe, expect, it } from "vitest";
import { json, seedUser, sessionAs, signIn } from "./helpers";
import { wonDeal } from "./invoice-fixtures";

/**
 * "Sales see only their own records" must also hold on the side doors: lead dedupe, customer tax IDs and
 * converting into an existing company or contact. Storage is shared in this file, so the switch is turned
 * back off after every test.
 */
afterEach(async () => {
  const { env } = await sessionAs("admin");
  await env.DB.prepare("DELETE FROM settings WHERE key IN ('own_records_only', 'related_records_of_others')").run();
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

describe("own records only: other reps' records on a rep's own pages", () => {
  /** The rep's company, with one contact of theirs, one of the other rep's, and an activity by each person. */
  async function companyWithMixedOwners() {
    const setup = await twoRepsWithOwnRecordsOnly();
    const { env, admin, otherRep, rep } = setup;
    const company = (await json<{ company: { id: string } }>(env, admin.cookie, "POST", "/api/companies", { name: "Mixed Co", ownerId: rep.id })).body.company;
    for (const [firstName, ownerId] of [["Mine", rep.id], ["Theirs", otherRep.id]] as const) {
      expect((await json(env, admin.cookie, "POST", "/api/contacts", { firstName, companyId: company.id, ownerId })).status).toBe(201);
    }
    // Written directly: the other rep can't reach this company through the API, which is the point.
    const now = new Date().toISOString();
    await env.DB.prepare(
      "INSERT INTO activities (id, type, subject, body, owner_id, company_id, created_at, updated_at, created_by) VALUES (?, 'note', 'theirs', '', ?, ?, ?, ?, ?)",
    )
      .bind(crypto.randomUUID(), otherRep.id, company.id, now, now, otherRep.id)
      .run();
    // A note the other rep wrote before the company was reassigned: notes have no owner, only an author.
    await env.DB.prepare(
      "INSERT INTO activities (id, type, subject, body, owner_id, company_id, created_at, updated_at, created_by) VALUES (?, 'note', 'their note', '', NULL, ?, ?, ?, ?)",
    )
      .bind(crypto.randomUUID(), company.id, now, now, otherRep.id)
      .run();
    expect((await json(env, admin.cookie, "POST", "/api/activities", { type: "note", body: "from the admin", companyId: company.id })).status).toBe(201);
    return { ...setup, company };
  }

  type CompanyDetail = { contacts: { firstName: string; canOpen: boolean }[]; timeline: { kind: string; subject?: string; body?: string }[] };
  const notes = (d: CompanyDetail) => d.timeline.filter((e) => e.kind === "activity").map((e) => e.subject || e.body);

  it("hides them by default, keeping an Admin's note", async () => {
    const { env, rep, company } = await companyWithMixedOwners();
    const page = (await json<CompanyDetail>(env, rep.cookie, "GET", `/api/companies/${company.id}`)).body;
    expect(page.contacts.map((p) => p.firstName)).toEqual(["Mine"]);
    expect(notes(page)).toEqual(["from the admin"]);
  });

  it("lists them, not openable, when the Admin sets them to visible", async () => {
    const { env, admin, rep, company } = await companyWithMixedOwners();
    const saved = await json<{ relatedRecordsOfOthers: string }>(env, admin.cookie, "PUT", "/api/settings/general", { relatedRecordsOfOthers: "visible" });
    expect(saved.body.relatedRecordsOfOthers).toBe("visible");
    const page = (await json<CompanyDetail>(env, rep.cookie, "GET", `/api/companies/${company.id}`)).body;
    expect(page.contacts.map((p) => [p.firstName, p.canOpen]).sort()).toEqual([
      ["Mine", true],
      ["Theirs", false],
    ]);
    expect(notes(page).sort()).toEqual(["from the admin", "their note", "theirs"]);
  });
});

describe("own records only: a rep's contact linked to another rep's company", () => {
  it("doesn't name the company while hidden, and saving the contact keeps the link", async () => {
    const { env, admin, otherRep, rep } = await twoRepsWithOwnRecordsOnly();
    const theirCompany = (await json<{ company: { id: string } }>(env, admin.cookie, "POST", "/api/companies", { name: "Their Secret Co", ownerId: otherRep.id })).body.company;
    const contact = (await json<{ contact: { id: string } }>(env, admin.cookie, "POST", "/api/contacts", { firstName: "Mo", companyId: theirCompany.id, ownerId: rep.id })).body.contact;

    type ContactOut = { company: { name: string } | null; companyHidden: boolean; version: number };
    const detail = await json<{ contact: ContactOut }>(env, rep.cookie, "GET", `/api/contacts/${contact.id}`);
    expect(detail.body.contact).toMatchObject({ company: null, companyHidden: true });
    const list = await json<{ contacts: (ContactOut & { id: string })[] }>(env, rep.cookie, "GET", "/api/contacts");
    expect(list.body.contacts.find((p) => p.id === contact.id)).toMatchObject({ company: null, companyHidden: true });

    // The form leaves companyId out for a hidden company; the edit goes through and the link stays.
    const saved = await json<{ contact: ContactOut }>(env, rep.cookie, "PATCH", `/api/contacts/${contact.id}`, { title: "CTO", version: detail.body.contact.version });
    expect(saved.status).toBe(200);
    expect(saved.body.contact).toMatchObject({ company: null, companyHidden: true });
    const row = await env.DB.prepare("SELECT company_id FROM contacts WHERE id = ?").bind(contact.id).first<{ company_id: string }>();
    expect(row?.company_id).toBe(theirCompany.id);
  });
});

describe("own records only: a rep's deal", () => {
  it("hides another rep's contacts and notes on it, and their tasks can't be ticked even when shown", async () => {
    const { env, admin, otherRep, rep } = await twoRepsWithOwnRecordsOnly();
    const deal = (await json<{ deal: { id: string } }>(env, admin.cookie, "POST", "/api/deals", { name: "Shared history", ownerId: rep.id })).body.deal;
    const theirContact = (await json<{ contact: { id: string } }>(env, admin.cookie, "POST", "/api/contacts", { firstName: "Theirs", ownerId: otherRep.id })).body.contact;
    expect((await json(env, admin.cookie, "PUT", `/api/deals/${deal.id}/contacts/${theirContact.id}`, { role: "champion" })).status).toBe(200);
    const now = new Date().toISOString();
    const taskId = crypto.randomUUID();
    await env.DB.prepare(
      "INSERT INTO activities (id, type, subject, body, owner_id, deal_id, created_at, updated_at, created_by) VALUES (?, 'task', 'their task', '', ?, ?, ?, ?, ?)",
    )
      .bind(taskId, otherRep.id, deal.id, now, now, otherRep.id)
      .run();

    type DealDetail = { contacts: { id: string; canOpen: boolean }[]; timeline: { kind: string; subject?: string }[] };
    const hidden = (await json<DealDetail>(env, rep.cookie, "GET", `/api/deals/${deal.id}`)).body;
    expect(hidden.contacts).toEqual([]);
    expect(hidden.timeline.filter((e) => e.kind === "activity")).toEqual([]);

    await json(env, admin.cookie, "PUT", "/api/settings/general", { relatedRecordsOfOthers: "visible" });
    const shown = (await json<DealDetail>(env, rep.cookie, "GET", `/api/deals/${deal.id}`)).body;
    expect(shown.contacts).toEqual([expect.objectContaining({ id: theirContact.id, canOpen: false })]);
    expect(shown.timeline.some((e) => e.subject === "their task")).toBe(true);
    expect((await json(env, rep.cookie, "PATCH", `/api/activities/${taskId}`, { done: true })).status).toBe(404);
  });
});

describe("own records only: a rep's deal linked to another rep's company and contact", () => {
  it("doesn't name them while hidden, and saving the deal keeps the links in either mode", async () => {
    const { env, admin, otherRep, rep } = await twoRepsWithOwnRecordsOnly();
    const theirCompany = (await json<{ company: { id: string } }>(env, admin.cookie, "POST", "/api/companies", { name: "Their Secret Co", ownerId: otherRep.id })).body.company;
    const theirContact = (await json<{ contact: { id: string } }>(env, admin.cookie, "POST", "/api/contacts", { firstName: "Secret", companyId: theirCompany.id, ownerId: otherRep.id })).body
      .contact;
    const created = await json<{ deal: { id: string } }>(env, admin.cookie, "POST", "/api/deals", {
      name: "Linked across",
      ownerId: rep.id,
      companyId: theirCompany.id,
      primaryContactId: theirContact.id,
    });
    expect(created.status).toBe(201);
    const dealId = created.body.deal.id;

    type DealOut = { id: string; company: { name: string } | null; companyHidden: boolean; primaryContact: { name: string } | null; primaryContactHidden: boolean; version: number };
    const hiddenShape = { company: null, companyHidden: true, primaryContact: null, primaryContactHidden: true };
    const detail = await json<{ deal: DealOut }>(env, rep.cookie, "GET", `/api/deals/${dealId}`);
    expect(detail.body.deal).toMatchObject(hiddenShape);
    const list = await json<{ deals: DealOut[] }>(env, rep.cookie, "GET", "/api/deals");
    expect(list.body.deals.find((d) => d.id === dealId)).toMatchObject(hiddenShape);
    const board = await json<{ deals: DealOut[] }>(env, rep.cookie, "GET", "/api/deals/board");
    expect(board.body.deals.find((d) => d.id === dealId)).toMatchObject(hiddenShape);

    // The form leaves hidden links out; the edit goes through and the links stay.
    const saved = await json<{ deal: DealOut }>(env, rep.cookie, "PATCH", `/api/deals/${dealId}`, { nextStep: "Call", version: detail.body.deal.version });
    expect(saved.status).toBe(200);
    expect(saved.body.deal).toMatchObject(hiddenShape);

    // Hidden: sending the linked company's id answers like any other hidden id, so it can't confirm a guess.
    const guess = await json(env, rep.cookie, "PATCH", `/api/deals/${dealId}`, { companyId: theirCompany.id, version: saved.body.deal.version });
    expect(guess.status).toBe(404);

    // Visible: named, and sending the same links back (as the form does when unchanged) is not a new choice.
    await json(env, admin.cookie, "PUT", "/api/settings/general", { relatedRecordsOfOthers: "visible" });
    const shown = await json<{ deal: DealOut }>(env, rep.cookie, "GET", `/api/deals/${dealId}`);
    expect(shown.body.deal).toMatchObject({ company: { name: "Their Secret Co" }, primaryContact: { name: "Secret" } });
    const resent = await json(env, rep.cookie, "PATCH", `/api/deals/${dealId}`, {
      nextStep: "Call again",
      companyId: theirCompany.id,
      primaryContactId: theirContact.id,
      version: shown.body.deal.version,
    });
    expect(resent.status).toBe(200);
    const row = await env.DB.prepare("SELECT company_id, primary_contact_id FROM deals WHERE id = ?").bind(dealId).first<{ company_id: string; primary_contact_id: string }>();
    expect(row).toEqual({ company_id: theirCompany.id, primary_contact_id: theirContact.id });
  });
});

describe("own records only: signer titles on a document draft", () => {
  it("a rep's draft shows no job title for another rep's contact or lead put on the route", async () => {
    const { env, admin, otherRep, rep } = await twoRepsWithOwnRecordsOnly();
    const theirContactEmail = uniqueEmail("their-contact");
    const theirLeadEmail = uniqueEmail("their-lead");
    const ownContactEmail = uniqueEmail("own-contact");
    expect((await json(env, admin.cookie, "POST", "/api/contacts", { firstName: "Hidden", email: theirContactEmail, title: "Chief Secret Officer", ownerId: otherRep.id })).status).toBe(201);
    expect((await json(env, admin.cookie, "POST", "/api/leads", { name: "Hidden Lead", email: theirLeadEmail, title: "Head of Hidden", ownerId: otherRep.id })).status).toBe(201);
    expect((await json(env, rep.cookie, "POST", "/api/contacts", { firstName: "Mine", email: ownContactEmail, title: "Head of Risk" })).status).toBe(201);

    const template = await json<{ template: { id: string } }>(env, admin.cookie, "POST", "/api/doc-templates", { name: `NDA ${crypto.randomUUID().slice(0, 6)}`, typeLabel: "NDA", body: "Plain text." });
    expect(template.status).toBe(201);
    const { dealId } = await wonDeal(env, rep.id);
    const created = await json<{ document: { id: string; version: number; body: string } }>(env, rep.cookie, "POST", "/api/documents", { templateId: template.body.template.id, subjectType: "deal", subjectId: dealId });
    expect(created.status).toBe(201);
    const doc = created.body.document;
    const route = [theirContactEmail, theirLeadEmail, ownContactEmail].map((email, index) => ({ role: "sign", step: index + 1, userId: null, email, name: email }));
    const saved = await json<{ signerTitles: Record<string, string> }>(env, rep.cookie, "PUT", `/api/documents/${doc.id}`, { version: doc.version, title: "NDA", body: doc.body, route });
    expect(saved.status).toBe(200);
    expect(saved.body.signerTitles).toEqual({ [ownContactEmail]: "Head of Risk" });

    // The Admin sees everyone, so the same draft shows all three titles.
    const asAdmin = await json<{ signerTitles: Record<string, string> }>(env, admin.cookie, "GET", `/api/documents/${doc.id}`);
    expect(asAdmin.body.signerTitles).toEqual({ [ownContactEmail]: "Head of Risk", [theirContactEmail]: "Chief Secret Officer", [theirLeadEmail]: "Head of Hidden" });
  });
});
