import { type Context, Hono } from "hono";
import { z } from "zod";
import { auditStatement } from "../audit";
import { requireUser } from "../auth/require-user";
import { ARCHIVE_CONFIG, archiveRoutes } from "../crm/archive";
import { matchingIds } from "../crm/bulk-ids";
import { ListQuery, type OwnerColumns, VersionBody, firstPageTotal, notFound, ownerJson, pageOf, parseQuery, requireWriter, text, updatedSinceBinds, updatedSinceSql } from "../crm/common";
import { assertLinkable, assertVisible, canSee, canSeeRecord, guardRecord, ownerScope, relatedScope, visibleColumn, visibleFilter, visibleSqlWithParam } from "../crm/visibility";
import { CustomChangesBody, RECORD_JSON_BYTES, customUpdate, parseCustomValues, withCustomFieldNames } from "../crm/custom-fields";
import { LinkedInUrlSchema } from "../crm/linkedin-url";
import { CommonFilterParams, createdSql, customFiltersSql, joinSql, ownerSql } from "../crm/list-filters";
import { normaliseEmail } from "../crm/normalise";
import { assertActiveOwner, assertOwnerChangeAllowed } from "../crm/owners";
import { loadTimeline, withRemoveRights } from "../crm/timeline";
import { type ColumnValues, changeDetail, changedFields, runMappingUniqueErrors, versionedUpdate } from "../crm/versioned-write";
import { AppError } from "../lib/errors";
import { newId } from "../lib/ids";
import { nowIso } from "../lib/time";
import { parseJson } from "../lib/validate";
import type { AppEnv } from "../types";

const ContactFields = z.object({
  firstName: text(100).optional(),
  lastName: text(100).optional(),
  email: z.union([z.literal(""), z.email().max(254)]).optional(),
  phone: text(40).optional(),
  title: text(120).optional(),
  linkedinUrl: LinkedInUrlSchema.optional(),
  companyId: z.string().max(64).nullable().optional(),
  ownerId: z.string().max(64).nullable().optional(),
  custom: CustomChangesBody,
});
const CreateBody = ContactFields.refine((b) => (b.firstName ?? "") !== "" || (b.lastName ?? "") !== "" || (b.email ?? "") !== "", {
  message: "name or email required",
});
const UpdateBody = ContactFields.extend(VersionBody.shape);

const ContactListParams = ListQuery.extend({ ...CommonFilterParams.shape, company: z.string().max(64).optional() });

interface ContactRow extends OwnerColumns {
  id: string;
  first_name: string;
  last_name: string;
  email: string | null;
  phone: string;
  title: string;
  linkedin_url: string;
  company_id: string | null;
  company_name: string | null;
  company_owner_id: string | null;
  custom_values?: string;
  version: number;
  created_at: string;
  updated_at: string;
  archived_at: string | null;
}

/** The contact list's columns; `extra` adds computed ones (", <expr> AS name"). */
const selectContacts = (extra = "") => `SELECT p.*${extra}, o.name AS owner_name, o.email AS owner_email, co.name AS company_name, co.owner_id AS company_owner_id
                  FROM contacts p LEFT JOIN users o ON o.id = p.owner_id LEFT JOIN companies co ON co.id = p.company_id`;

/**
 * `related` is relatedScope() of the reader. An Admin can link a rep's contact to another rep's company; with
 * other reps' records hidden, the company isn't named, and companyHidden tells the form to leave the link alone
 * rather than send it back as "no company". `companyVisible` says the reader may see the company another way (a
 * deal team they're on), checked by the caller.
 */
export function contactJson(row: ContactRow, related: string | null = null, companyVisible = false) {
  const companyHidden = row.company_id !== null && !companyVisible && !canSee(related, row.company_owner_id);
  return {
    id: row.id,
    firstName: row.first_name,
    lastName: row.last_name,
    email: row.email,
    phone: row.phone,
    title: row.title,
    linkedinUrl: row.linkedin_url,
    company: row.company_id && !companyHidden ? { id: row.company_id, name: row.company_name ?? "" } : null,
    companyHidden,
    owner: ownerJson(row),
    custom: parseCustomValues(row.custom_values),
    version: row.version,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    archivedAt: row.archived_at,
  };
}

async function loadContact(db: D1Database, id: string): Promise<ContactRow> {
  const row = await db.prepare(`${selectContacts()} WHERE p.id = ?`).bind(id).first<ContactRow>();
  if (!row) throw notFound();
  return row;
}

async function assertLiveCompany(db: D1Database, companyId: string | null | undefined): Promise<void> {
  if (!companyId) return;
  const row = await db.prepare("SELECT 1 AS yes FROM companies WHERE id = ? AND archived_at IS NULL").bind(companyId).first();
  if (!row) throw new AppError(400, "invalid_company", "Pick a company from the list.");
}

export type ContactUpdate = z.infer<typeof UpdateBody>;

/** Applies one edit to a contact with every rule the contact page's Save has. Shared by PATCH /:id and bulk actions. */
export async function updateContact(c: Context<AppEnv>, id: string, body: ContactUpdate): Promise<ContactRow> {
  const actor = c.get("user");
  const current = await loadContact(c.env.DB, id);
  if (current.archived_at) throw new AppError(409, "archived", "Restore this contact before editing it.");

  const next: ColumnValues = {};
  if (body.firstName !== undefined) next.first_name = body.firstName;
  if (body.lastName !== undefined) next.last_name = body.lastName;
  if (body.email !== undefined) next.email = normaliseEmail(body.email);
  if (body.phone !== undefined) next.phone = body.phone;
  if (body.title !== undefined) next.title = body.title;
  if (body.linkedinUrl !== undefined) next.linkedin_url = body.linkedinUrl;
  if (body.companyId !== undefined) {
    await assertLiveCompany(c.env.DB, body.companyId);
    // The company already on the contact needs only to be visible; a new one must be from the reader's own book.
    if (body.companyId === current.company_id) await assertVisible(c, "companies", body.companyId);
    else await assertLinkable(c, "companies", body.companyId);
    next.company_id = body.companyId;
  }
  const custom = await customUpdate(c.env.DB, "contacts", current.custom_values ?? "{}", body.custom);
  if (custom) next.custom_values = custom.json;
  if (body.ownerId !== undefined) {
    assertOwnerChangeAllowed(actor, current.owner_id, body.ownerId);
    await assertActiveOwner(c.env.DB, body.ownerId);
    next.owner_id = body.ownerId;
  }
  const merged = { first_name: current.first_name, last_name: current.last_name, email: current.email, ...next };
  if (merged.first_name === "" && merged.last_name === "" && merged.email === null) {
    throw new AppError(400, "invalid_input", "A contact needs a name or an email.");
  }
  const changed = changedFields(current as unknown as ColumnValues, next);
  if (Object.keys(changed).length === 0) return current;

  await versionedUpdate(c.env.DB, {
    table: "contacts",
    id,
    expectedVersion: body.version,
    set: changed,
    actorId: actor.id,
    audit: { action: "contact.updated", objectType: "contact", detail: withCustomFieldNames(changeDetail(current.owner_id, changed), custom?.changedNames ?? []) },
    extraWhere: "archived_at IS NULL",
  });
  return loadContact(c.env.DB, id);
}

/** The list's WHERE clause from its query: the Filter sheet's choices and what the reader may see. */
async function contactListWhere(c: Context<AppEnv>) {
  const query = c.req.query();
  const params = parseQuery(ContactListParams, query);
  const filters = joinSql(
    ownerSql(params.owner, c.get("user").id, "contacts", "p"),
    params.company ? { sql: " AND p.company_id = ?", binds: [params.company] } : { sql: "", binds: [] },
    createdSql("p", params.createdFrom, params.createdTo),
    await customFiltersSql(c.env.DB, "contacts", query, "p"),
  );
  const scope = visibleFilter(await ownerScope(c), "contacts", "p");
  const where = `p.archived_at IS NULL${filters.sql}${scope.sql}${updatedSinceSql("p")}`;
  return { params, where, filterBinds: [...filters.binds, ...scope.binds, ...updatedSinceBinds(params.updatedSince)] };
}

export const contactRoutes = new Hono<AppEnv>()
  .use("*", requireUser)
  .use("/:id", guardRecord("contacts"))
  .use("/:id/*", guardRecord("contacts"))

  // "Select all that match": the same filters as the list, ids only.
  .get("/ids", async (c) => {
    const { where, filterBinds } = await contactListWhere(c);
    return c.json(await matchingIds(c.env.DB, "contacts p", "p", where, filterBinds));
  })

  .get("/", async (c) => {
    const ownScope = await ownerScope(c);
    const { params: { cursor, limit }, where, filterBinds } = await contactListWhere(c);
    // Whether the reader may see each contact's company another way (a deal they work), as the detail page asks.
    const companyVisible = visibleColumn(ownScope, "companies", "co");
    const [{ results }, total] = await Promise.all([
      c.env.DB.prepare(
        `${selectContacts(`, ${companyVisible.sql} AS company_visible`)}
          WHERE ${where} AND (? IS NULL OR p.id < ?) ORDER BY p.id DESC LIMIT ${limit + 1}`,
      )
        .bind(...companyVisible.binds, ...filterBinds, cursor ?? null, cursor ?? null)
        .all<ContactRow & { company_visible: number }>(),
      firstPageTotal(c.env.DB, !cursor, "contacts p", where, filterBinds),
    ]);
    const page = pageOf(results, limit);
    const related = await relatedScope(c);
    return c.json({
      contacts: page.items.map((row) => contactJson(row, related, row.company_id !== null && row.company_visible === 1)),
      nextCursor: page.nextCursor,
      total,
    });
  })

  .post("/", requireWriter, async (c) => {
    const body = await parseJson(c, CreateBody, RECORD_JSON_BYTES);
    const actor = c.get("user");
    const ownerId = body.ownerId === undefined ? actor.id : body.ownerId;
    assertOwnerChangeAllowed(actor, null, ownerId);
    await assertActiveOwner(c.env.DB, ownerId);
    await assertLiveCompany(c.env.DB, body.companyId);
    await assertLinkable(c, "companies", body.companyId);
    const custom = await customUpdate(c.env.DB, "contacts", "{}", body.custom);
    const id = newId();
    const now = nowIso();
    await runMappingUniqueErrors(c.env.DB, [
      c.env.DB.prepare(
        `INSERT INTO contacts (id, first_name, last_name, email, phone, title, linkedin_url, company_id, owner_id, custom_values, created_at, updated_at, created_by, updated_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).bind(
        id,
        body.firstName ?? "",
        body.lastName ?? "",
        normaliseEmail(body.email),
        body.phone ?? "",
        body.title ?? "",
        body.linkedinUrl ?? "",
        body.companyId ?? null,
        ownerId,
        custom?.json ?? "{}",
        now,
        now,
        actor.id,
        actor.id,
      ),
      auditStatement(c.env.DB, { actorId: actor.id, action: "contact.created", objectType: "contact", objectId: id }),
    ]);
    return c.json({ contact: contactJson(await loadContact(c.env.DB, id), await relatedScope(c)) }, 201);
  })

  .get("/:id", async (c) => {
    const id = c.req.param("id");
    const row = await loadContact(c.env.DB, id);
    const [scope, related] = [await ownerScope(c), await relatedScope(c)];
    // Leads whose email matched this contact (design §3 dedupe rule 1): shown so nobody works the same person twice.
    const { results: leads } = await c.env.DB.prepare(
      `SELECT id, name, status, created_at, COALESCE(${visibleSqlWithParam("leads", "leads", "?3")}, 0) AS can_open FROM leads
        WHERE matched_contact_id = ?1 AND archived_at IS NULL AND (?2 IS NULL OR ${visibleSqlWithParam("leads", "leads", "?2")}) ORDER BY id DESC LIMIT 50`,
    )
      .bind(id, related, scope)
      .all<{ id: string; name: string; status: string; created_at: string; can_open: number }>();
    const companyVisible = row.company_id !== null && related !== null && (await canSeeRecord(c.env.DB, related, "companies", row.company_id));
    return c.json({
      contact: contactJson(row, related, companyVisible),
      leads: leads.map((l) => ({ id: l.id, name: l.name, status: l.status, createdAt: l.created_at, canOpen: scope === null || l.can_open === 1 })),
      timeline: withRemoveRights(await loadTimeline(c.env.DB, "contact", id, related), c.get("user")),
    });
  })

  .patch("/:id", requireWriter, async (c) => c.json({ contact: contactJson(await updateContact(c, c.req.param("id"), await parseJson(c, UpdateBody, RECORD_JSON_BYTES)), await relatedScope(c)) }))

  .route("/", archiveRoutes(ARCHIVE_CONFIG.contacts));
