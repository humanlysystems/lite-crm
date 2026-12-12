import { z } from "zod";
import { worksDealsSql } from "../auth/roles";
import { AppError } from "../lib/errors";
import { newId } from "../lib/ids";
import { notFound, text } from "./common";
import { newDealCurrency } from "./currencies";
import { DateOnly, MinorAmount, assertEnabledCurrency, assertLiveRecord, newDealStatements, resolveStage } from "./deals";
import { type LeadRow, leadJson } from "./leads";
import { InvalidDomainError, emailDomain, isFreeMailDomain, normaliseDomain } from "./normalise";
import { type Guard, guardedAuditStatement, ifWritten, versionedUpdate } from "./versioned-write";
import { canLinkRecord, canSeeRecord } from "./visibility";

const Id = z.string().max(64);

export const ConvertBody = z.object({
  version: z.number().int().positive(),
  contact: z.discriminatedUnion("mode", [z.object({ mode: z.literal("existing"), id: Id }), z.object({ mode: z.literal("new") })]),
  company: z.discriminatedUnion("mode", [
    z.object({ mode: z.literal("existing"), id: Id }),
    z.object({ mode: z.literal("new"), name: text(200).optional(), domain: text(253).optional() }),
    z.object({ mode: z.literal("none") }),
  ]),
  deal: z
    .object({
      name: text(200).min(1),
      amount: MinorAmount.default(0),
      currency: z.string().regex(/^[A-Z]{3}$/).optional(),
      stageId: Id.optional(),
      expectedClose: DateOnly.nullable().default(null),
    })
    .nullable()
    .default(null),
});
export type ConvertInput = z.infer<typeof ConvertBody>;

export interface ConvertResult {
  contactId: string;
  companyId: string | null;
  dealId: string | null;
}

/** "Ada King Lovelace" → first "Ada", last "King Lovelace". A lead has one name field; contacts have two. */
export function splitName(name: string): { first: string; last: string } {
  const trimmed = name.trim();
  const space = trimmed.indexOf(" ");
  return space === -1 ? { first: trimmed, last: "" } : { first: trimmed.slice(0, space), last: trimmed.slice(space + 1).trim() };
}

/** The lead's source fields, without the empty ones, as copied onto the contact and the deal. */
function sourceOf(lead: LeadRow): Record<string, string> {
  return Object.fromEntries(Object.entries(leadJson(lead).source).filter(([, value]) => value !== ""));
}

/** Domain for a new company: what the person typed, else the lead's email domain unless it's free mail. */
function newCompanyDomain(typed: string | undefined, leadEmail: string | null): string | null {
  try {
    if (typed !== undefined && typed !== "") return normaliseDomain(typed);
  } catch (error) {
    if (error instanceof InvalidDomainError) throw new AppError(400, "invalid_domain", "That doesn't look like a web domain.");
    throw error;
  }
  const fromEmail = emailDomain(leadEmail);
  return fromEmail && !isFreeMailDomain(fromEmail) ? fromEmail : null;
}

/**
 * Converts a lead into a contact, optionally a company, and optionally a deal (design §3), as ONE batch:
 * the lead UPDATE is guarded on its version and `status != 'converted'`, and every INSERT after it runs
 * only if that update carried this write's id. Two people converting the same lead at once: the second
 * batch matches no lead row, writes nothing, and gets 409 `stale`. The unique index on
 * deals.source_lead_id is a second lock on the same door.
 */
/**
 * An "existing" company or contact picked during conversion must be live AND within the converting person's
 * scope ("Sales see only their own records"); otherwise a rep could attach their lead, deal and activities to
 * another rep's record by id. Out of scope answers 404, like the record's own page.
 */
async function assertExistingTargetUsable(
  db: D1Database,
  table: "companies" | "contacts",
  id: string,
  converterOwnerScope: string | null,
): Promise<void> {
  // Their own book only: a record they see through someone else's deal team would stay visible to them through
  // this lead's new deal after they leave that team (canLinkRecord).
  if (!(await canLinkRecord(db, converterOwnerScope, table, id))) throw notFound();
  await assertLiveRecord(db, table, id);
}

/**
 * `converterOwnerScope` is ownerScope() of the person converting: null when they may see every record.
 */
export async function convertLead(
  db: D1Database,
  lead: LeadRow,
  input: ConvertInput,
  actorId: string,
  converterOwnerScope: string | null,
): Promise<ConvertResult> {
  if (lead.status === "converted") throw new AppError(409, "already_converted", "This lead has already been converted.");
  if (lead.archived_at) throw new AppError(409, "archived", "Restore this lead before converting it.");

  // Everything the lead becomes belongs to the lead's owner, or to whoever converts an unowned lead.
  const ownerId = lead.owner_id ?? actorId;
  const source = sourceOf(lead);

  // ---- company ----
  let companyId: string | null = null;
  let newCompany: { name: string; domain: string | null } | null = null;
  if (input.company.mode === "existing") {
    await assertExistingTargetUsable(db, "companies", input.company.id, converterOwnerScope);
    companyId = input.company.id;
  } else if (input.company.mode === "new") {
    const name = (input.company.name ?? lead.company_name).trim();
    if (name === "") throw new AppError(400, "invalid_input", "Give the new company a name.");
    const domain = newCompanyDomain(input.company.domain, lead.email);
    if (domain) {
      const taken = await db.prepare("SELECT id, name FROM companies WHERE domain = ? AND archived_at IS NULL").bind(domain).first<{ id: string; name: string }>();
      // The name is shown only to someone who may open that company; a domain is unique, so the clash itself shows.
      if (taken) {
        const named = await canSeeRecord(db, converterOwnerScope, "companies", taken.id);
        throw new AppError(409, "domain_taken", named ? `${taken.name} already uses ${domain}. Pick that company instead.` : `Another company already uses ${domain}.`);
      }
    }
    companyId = newId();
    newCompany = { name, domain };
  }

  // ---- contact ----
  let contactId: string;
  let createContact = false;
  if (input.contact.mode === "existing") {
    await assertExistingTargetUsable(db, "contacts", input.contact.id, converterOwnerScope);
    contactId = input.contact.id;
  } else {
    if (lead.email) {
      const taken = await db.prepare("SELECT id FROM contacts WHERE email = ? AND archived_at IS NULL").bind(lead.email).first();
      if (taken) throw new AppError(409, "email_taken", "A contact with this email already exists. Convert into that contact instead.");
    }
    contactId = newId();
    createContact = true;
  }

  // ---- deal ----
  let deal: Parameters<typeof newDealStatements>[1] | null = null;
  if (input.deal) {
    const currency = input.deal.currency ?? (await newDealCurrency(db));
    await assertEnabledCurrency(db, currency);
    deal = {
      id: newId(),
      name: input.deal.name,
      companyId,
      primaryContactId: contactId,
      ownerId,
      stageId: await resolveStage(db, input.deal.stageId),
      amount: input.deal.amount,
      currency,
      expectedClose: input.deal.expectedClose,
      nextStep: "",
      sourceLeadId: lead.id,
      source,
    };
  }

  const result: ConvertResult = { contactId, companyId, dealId: deal?.id ?? null };
  await versionedUpdate(db, {
    table: "leads",
    id: lead.id,
    expectedVersion: input.version,
    set: { status: "converted" },
    actorId,
    audit: { action: "lead.converted", objectType: "lead", detail: { ...result, status: { from: lead.status, to: "converted" } } },
    extraWhere: "status != 'converted' AND archived_at IS NULL",
    followUps: (writeId, at) => {
      const guard = ifWritten("leads", lead.id, writeId);
      const statements: D1PreparedStatement[] = [];
      if (newCompany && companyId) statements.push(...newCompanyStatements(db, guard, companyId, newCompany, ownerId, actorId, at));
      if (createContact) statements.push(...newContactStatements(db, guard, contactId, lead, companyId, ownerId, source, actorId, at));
      if (deal) statements.push(...newDealStatements(db, deal, actorId, at, guard), carryTeamStatement(db, guard, lead.id, deal.id, ownerId, actorId, at));
      // Set after the contact exists: leads.matched_contact_id is a foreign key, checked per statement.
      statements.push(db.prepare("UPDATE leads SET matched_contact_id = ? WHERE id = ? AND last_write_id = ?").bind(contactId, lead.id, writeId));
      // The lead's notes and tasks follow it onto the contact (and the deal), and stay on the lead too.
      statements.push(
        db
          .prepare(`UPDATE activities SET contact_id = COALESCE(contact_id, ?), deal_id = COALESCE(deal_id, ?) WHERE lead_id = ? AND ${guard.sql}`)
          .bind(contactId, deal?.id ?? null, lead.id, ...guard.binds),
      );
      return statements;
    },
  });
  return result;
}

/**
 * The lead's team becomes the deal's team (mock lead-teams, frame 3), less the deal's owner, who is never a team row,
 * and anyone who no longer works records. The lead keeps its own team rows as history.
 */
function carryTeamStatement(db: D1Database, guard: Guard, leadId: string, dealId: string, dealOwnerId: string, actorId: string, at: string): D1PreparedStatement {
  return db
    .prepare(
      `INSERT OR IGNORE INTO deal_team (deal_id, user_id, added_by, added_at)
       SELECT ?, t.user_id, ?, ? FROM lead_team t JOIN users u ON u.id = t.user_id
        WHERE t.lead_id = ? AND t.user_id != ? AND u.active = 1 AND ${worksDealsSql("u")} AND ${guard.sql}`,
    )
    .bind(dealId, actorId, at, leadId, dealOwnerId, ...guard.binds);
}

function newCompanyStatements(
  db: D1Database,
  guard: Guard,
  id: string,
  company: { name: string; domain: string | null },
  ownerId: string,
  actorId: string,
  at: string,
): D1PreparedStatement[] {
  return [
    db
      .prepare(
        `INSERT INTO companies (id, name, domain, owner_id, created_at, updated_at, created_by, updated_by)
         SELECT ?, ?, ?, ?, ?, ?, ?, ? WHERE ${guard.sql}`,
      )
      .bind(id, company.name, company.domain, ownerId, at, at, actorId, actorId, ...guard.binds),
    guardedAuditStatement(db, guard, { actorId, action: "company.created", objectType: "company", objectId: id, detail: { via: "conversion" } }),
  ];
}

function newContactStatements(
  db: D1Database,
  guard: Guard,
  id: string,
  lead: LeadRow,
  companyId: string | null,
  ownerId: string,
  source: Record<string, string>,
  actorId: string,
  at: string,
): D1PreparedStatement[] {
  const { first, last } = splitName(lead.name);
  return [
    db
      .prepare(
        `INSERT INTO contacts (id, first_name, last_name, email, phone, title, company_id, owner_id, source_json, created_at, updated_at, created_by, updated_by)
         SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE ${guard.sql}`,
      )
      .bind(id, first, last, lead.email, lead.phone, lead.title, companyId, ownerId, JSON.stringify(source), at, at, actorId, actorId, ...guard.binds),
    guardedAuditStatement(db, guard, {
      actorId,
      action: "contact.created",
      objectType: "contact",
      objectId: id,
      detail: { via: "conversion", leadId: lead.id },
    }),
  ];
}
