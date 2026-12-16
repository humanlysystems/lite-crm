import { type Context, Hono } from "hono";
import { z } from "zod";
import { auditStatement } from "../audit";
import { requireUser } from "../auth/require-user";
import { ARCHIVE_CONFIG, archiveRoutes } from "../crm/archive";
import { matchingIds } from "../crm/bulk-ids";
import {
  ListQuery,
  type OwnerColumns,
  VersionBody,
  notFound,
  ownerJson,
  firstPageTotal,
  pageOf,
  parseQuery,
  requireWriter,
  text,
  updatedSinceBinds,
  updatedSinceSql,
} from "../crm/common";
import { guardRecord, ownerScope, relatedScope, visibleColumn, visibleFilter } from "../crm/visibility";
import { CustomChangesBody, RECORD_JSON_BYTES, customUpdate, parseCustomValues, withCustomFieldNames } from "../crm/custom-fields";
import { CommonFilterParams, createdSql, customFiltersSql, joinSql, ownerSql } from "../crm/list-filters";
import { InvalidDomainError, normaliseDomain } from "../crm/normalise";
import { assertActiveOwner, assertOwnerChangeAllowed } from "../crm/owners";
import { loadTimeline, withRemoveRights } from "../crm/timeline";
import { type ColumnValues, changeDetail, changedFields, runMappingUniqueErrors, versionedUpdate } from "../crm/versioned-write";
import { AppError } from "../lib/errors";
import { newId } from "../lib/ids";
import { nowIso } from "../lib/time";
import { parseJson } from "../lib/validate";
import type { AppEnv } from "../types";

const CompanyFields = z.object({
  name: text(200).min(1),
  domain: text(253).optional(),
  industry: text(120).optional(),
  size: text(40).optional(),
  country: text(80).optional(),
  ownerId: z.string().max(64).nullable().optional(),
  custom: CustomChangesBody,
});
const CreateBody = CompanyFields;
const UpdateBody = CompanyFields.partial().extend(VersionBody.shape);

interface CompanyRow extends OwnerColumns {
  id: string;
  name: string;
  domain: string | null;
  industry: string;
  size: string;
  country: string;
  custom_values?: string;
  version: number;
  created_at: string;
  updated_at: string;
  archived_at: string | null;
  contact_count?: number;
}

const SELECT = `SELECT c.*, o.name AS owner_name, o.email AS owner_email FROM companies c LEFT JOIN users o ON o.id = c.owner_id`;

export function companyJson(row: CompanyRow) {
  return {
    id: row.id,
    name: row.name,
    domain: row.domain,
    industry: row.industry,
    size: row.size,
    country: row.country,
    owner: ownerJson(row),
    custom: parseCustomValues(row.custom_values),
    version: row.version,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    archivedAt: row.archived_at,
    contactCount: row.contact_count,
  };
}

function domainOrThrow(raw: string | undefined): string | null {
  try {
    return normaliseDomain(raw);
  } catch (error) {
    if (error instanceof InvalidDomainError) throw new AppError(400, "invalid_domain", "Enter a domain like acme.example.");
    throw error;
  }
}

async function loadCompany(db: D1Database, id: string): Promise<CompanyRow> {
  const row = await db.prepare(`${SELECT} WHERE c.id = ?`).bind(id).first<CompanyRow>();
  if (!row) throw notFound();
  return row;
}

export type CompanyUpdate = z.infer<typeof UpdateBody>;

/** Applies one edit to a company with every rule the company page's Save has. Shared by PATCH /:id and bulk actions. */
export async function updateCompany(c: Context<AppEnv>, id: string, body: CompanyUpdate): Promise<CompanyRow> {
  const actor = c.get("user");
  const current = await loadCompany(c.env.DB, id);
  if (current.archived_at) throw new AppError(409, "archived", "Restore this company before editing it.");

  const next: ColumnValues = {};
  if (body.name !== undefined) next.name = body.name;
  if (body.domain !== undefined) next.domain = domainOrThrow(body.domain);
  if (body.industry !== undefined) next.industry = body.industry;
  if (body.size !== undefined) next.size = body.size;
  if (body.country !== undefined) next.country = body.country;
  const custom = await customUpdate(c.env.DB, "companies", current.custom_values ?? "{}", body.custom);
  if (custom) next.custom_values = custom.json;
  if (body.ownerId !== undefined) {
    assertOwnerChangeAllowed(actor, current.owner_id, body.ownerId);
    await assertActiveOwner(c.env.DB, body.ownerId);
    next.owner_id = body.ownerId;
  }
  const changed = changedFields(current as unknown as ColumnValues, next);
  if (Object.keys(changed).length === 0) return current;

  await versionedUpdate(c.env.DB, {
    table: "companies",
    id,
    expectedVersion: body.version,
    set: changed,
    actorId: actor.id,
    audit: { action: "company.updated", objectType: "company", detail: withCustomFieldNames(changeDetail(current.owner_id, changed), custom?.changedNames ?? []) },
    extraWhere: "archived_at IS NULL",
  });
  return loadCompany(c.env.DB, id);
}

/** The list's WHERE clause from its query: the Filter sheet's choices and what the reader may see. */
async function companyListWhere(c: Context<AppEnv>) {
  const query = c.req.query();
  const params = parseQuery(ListQuery.extend(CommonFilterParams.shape), query);
  const scope = visibleFilter(await ownerScope(c), "companies", "c");
  const filters = joinSql(
    ownerSql(params.owner, c.get("user").id, "companies", "c"),
    createdSql("c", params.createdFrom, params.createdTo),
    await customFiltersSql(c.env.DB, "companies", query, "c"),
  );
  const where = `c.archived_at IS NULL${filters.sql}${scope.sql}${updatedSinceSql("c")}`;
  return { params, where, filterBinds: [...filters.binds, ...scope.binds, ...updatedSinceBinds(params.updatedSince)] };
}

export const companyRoutes = new Hono<AppEnv>()
  .use("*", requireUser)
  .use("/:id", guardRecord("companies"))
  .use("/:id/*", guardRecord("companies"))

  // "Select all that match": the same filters as the list, ids only.
  .get("/ids", async (c) => {
    const { where, filterBinds } = await companyListWhere(c);
    return c.json(await matchingIds(c.env.DB, "companies c", "c", where, filterBinds));
  })

  .get("/", async (c) => {
    const { params: { cursor, limit }, where, filterBinds } = await companyListWhere(c);
    // Counts the contacts the company page would list for this reader, not ones hidden from them.
    const counted = visibleFilter(await relatedScope(c), "contacts", "p");
    const [{ results }, total] = await Promise.all([
      c.env.DB.prepare(
        `SELECT c.*, o.name AS owner_name, o.email AS owner_email,
                (SELECT COUNT(*) FROM contacts p WHERE p.company_id = c.id AND p.archived_at IS NULL${counted.sql}) AS contact_count
           FROM companies c LEFT JOIN users o ON o.id = c.owner_id
          WHERE ${where} AND (? IS NULL OR c.id < ?)
          ORDER BY c.id DESC LIMIT ${limit + 1}`,
      )
        .bind(...counted.binds, ...filterBinds, cursor ?? null, cursor ?? null)
        .all<CompanyRow>(),
      firstPageTotal(c.env.DB, !cursor, "companies c", where, filterBinds),
    ]);
    const page = pageOf(results, limit);
    return c.json({ companies: page.items.map(companyJson), nextCursor: page.nextCursor, total });
  })

  .post("/", requireWriter, async (c) => {
    const body = await parseJson(c, CreateBody, RECORD_JSON_BYTES);
    const actor = c.get("user");
    const ownerId = body.ownerId === undefined ? actor.id : body.ownerId;
    assertOwnerChangeAllowed(actor, null, ownerId);
    await assertActiveOwner(c.env.DB, ownerId);
    const custom = await customUpdate(c.env.DB, "companies", "{}", body.custom);
    const id = newId();
    const now = nowIso();
    await runMappingUniqueErrors(c.env.DB, [
      c.env.DB.prepare(
        `INSERT INTO companies (id, name, domain, industry, size, country, owner_id, custom_values, created_at, updated_at, created_by, updated_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).bind(id, body.name, domainOrThrow(body.domain), body.industry ?? "", body.size ?? "", body.country ?? "", ownerId, custom?.json ?? "{}", now, now, actor.id, actor.id),
      auditStatement(c.env.DB, { actorId: actor.id, action: "company.created", objectType: "company", objectId: id }),
    ]);
    return c.json({ company: companyJson(await loadCompany(c.env.DB, id)) }, 201);
  })

  .get("/:id", async (c) => {
    const id = c.req.param("id");
    const row = await loadCompany(c.env.DB, id);
    const [scope, related] = [await ownerScope(c), await relatedScope(c)];
    // Listed: contacts the reader may see (their own, or through a deal team), or all of them when other reps'
    // records are set to visible. canOpen says which of those the reader can open.
    const listed = visibleFilter(related, "contacts", "p");
    const openable = visibleColumn(scope, "contacts", "p");
    const { results: contacts } = await c.env.DB.prepare(
      `SELECT p.id, p.first_name, p.last_name, p.email, p.title, ${openable.sql} AS can_open FROM contacts p
        WHERE p.company_id = ? AND p.archived_at IS NULL${listed.sql} ORDER BY p.last_name, p.first_name LIMIT 200`,
    )
      .bind(...openable.binds, id, ...listed.binds)
      .all<{ id: string; first_name: string; last_name: string; email: string | null; title: string; can_open: number }>();
    return c.json({
      company: companyJson(row),
      // canOpen: with other reps' records set to visible, a rep sees their names here but cannot open them.
      contacts: contacts.map((p) => ({ id: p.id, firstName: p.first_name, lastName: p.last_name, email: p.email, title: p.title, canOpen: p.can_open === 1 })),
      timeline: withRemoveRights(await loadTimeline(c.env.DB, "company", id, related), c.get("user")),
    });
  })

  .patch("/:id", requireWriter, async (c) => c.json({ company: companyJson(await updateCompany(c, c.req.param("id"), await parseJson(c, UpdateBody, RECORD_JSON_BYTES))) }))

  .route("/", archiveRoutes(ARCHIVE_CONFIG.companies));

