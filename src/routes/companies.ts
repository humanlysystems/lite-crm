import { Hono } from "hono";
import { z } from "zod";
import { auditStatement } from "../audit";
import { requireUser } from "../auth/require-user";
import { archiveRoutes } from "../crm/archive";
import {
  ListQuery,
  type OwnerColumns,
  VersionBody,
  notFound,
  ownerJson,
  pageOf,
  PAGE_SIZE,
  parseQuery,
  requireWriter,
  text,
} from "../crm/common";
import { canSee, guardRecord, ownerScope, relatedScope, scopeFilter } from "../crm/visibility";
import { InvalidDomainError, normaliseDomain } from "../crm/normalise";
import { assertActiveOwner, assertOwnerChangeAllowed } from "../crm/owners";
import { loadTimeline } from "../crm/timeline";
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

export const companyRoutes = new Hono<AppEnv>()
  .use("*", requireUser)
  .use("/:id", guardRecord("companies"))
  .use("/:id/*", guardRecord("companies"))

  .get("/", async (c) => {
    const { cursor } = parseQuery(ListQuery, c.req.query());
    const scope = scopeFilter(await ownerScope(c), "c.owner_id");
    const { results } = await c.env.DB.prepare(
      `SELECT c.*, o.name AS owner_name, o.email AS owner_email,
              (SELECT COUNT(*) FROM contacts p WHERE p.company_id = c.id AND p.archived_at IS NULL) AS contact_count
         FROM companies c LEFT JOIN users o ON o.id = c.owner_id
        WHERE c.archived_at IS NULL${scope.sql} AND (? IS NULL OR c.id < ?)
        ORDER BY c.id DESC LIMIT ${PAGE_SIZE + 1}`,
    )
      .bind(...scope.binds, cursor ?? null, cursor ?? null)
      .all<CompanyRow>();
    const page = pageOf(results);
    return c.json({ companies: page.items.map(companyJson), nextCursor: page.nextCursor });
  })

  .post("/", requireWriter, async (c) => {
    const body = await parseJson(c, CreateBody);
    const actor = c.get("user");
    const ownerId = body.ownerId === undefined ? actor.id : body.ownerId;
    assertOwnerChangeAllowed(actor, null, ownerId);
    await assertActiveOwner(c.env.DB, ownerId);
    const id = newId();
    const now = nowIso();
    await runMappingUniqueErrors(c.env.DB, [
      c.env.DB.prepare(
        `INSERT INTO companies (id, name, domain, industry, size, country, owner_id, created_at, updated_at, created_by, updated_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).bind(id, body.name, domainOrThrow(body.domain), body.industry ?? "", body.size ?? "", body.country ?? "", ownerId, now, now, actor.id, actor.id),
      auditStatement(c.env.DB, { actorId: actor.id, action: "company.created", objectType: "company", objectId: id }),
    ]);
    return c.json({ company: companyJson(await loadCompany(c.env.DB, id)) }, 201);
  })

  .get("/:id", async (c) => {
    const id = c.req.param("id");
    const row = await loadCompany(c.env.DB, id);
    const [scope, related] = [await ownerScope(c), await relatedScope(c)];
    const { results: contacts } = await c.env.DB.prepare(
      `SELECT id, first_name, last_name, email, title, owner_id FROM contacts
        WHERE company_id = ?1 AND archived_at IS NULL AND (?2 IS NULL OR owner_id = ?2) ORDER BY last_name, first_name LIMIT 200`,
    )
      .bind(id, related)
      .all<{ id: string; first_name: string; last_name: string; email: string | null; title: string; owner_id: string | null }>();
    return c.json({
      company: companyJson(row),
      // canOpen: with other reps' records set to visible, a rep sees their names here but cannot open them.
      contacts: contacts.map((p) => ({ id: p.id, firstName: p.first_name, lastName: p.last_name, email: p.email, title: p.title, canOpen: canSee(scope, p.owner_id) })),
      timeline: await loadTimeline(c.env.DB, "company", id, related),
    });
  })

  .patch("/:id", requireWriter, async (c) => {
    const body = await parseJson(c, UpdateBody);
    const actor = c.get("user");
    const id = c.req.param("id");
    const current = await loadCompany(c.env.DB, id);
    if (current.archived_at) throw new AppError(409, "archived", "Restore this company before editing it.");

    const next: ColumnValues = {};
    if (body.name !== undefined) next.name = body.name;
    if (body.domain !== undefined) next.domain = domainOrThrow(body.domain);
    if (body.industry !== undefined) next.industry = body.industry;
    if (body.size !== undefined) next.size = body.size;
    if (body.country !== undefined) next.country = body.country;
    if (body.ownerId !== undefined) {
      assertOwnerChangeAllowed(actor, current.owner_id, body.ownerId);
      await assertActiveOwner(c.env.DB, body.ownerId);
      next.owner_id = body.ownerId;
    }
    const changed = changedFields(current as unknown as ColumnValues, next);
    if (Object.keys(changed).length === 0) return c.json({ company: companyJson(current) });

    await versionedUpdate(c.env.DB, {
      table: "companies",
      id,
      expectedVersion: body.version,
      set: changed,
      actorId: actor.id,
      audit: { action: "company.updated", objectType: "company", detail: changeDetail(current.owner_id, changed) },
      extraWhere: "archived_at IS NULL",
    });
    return c.json({ company: companyJson(await loadCompany(c.env.DB, id)) });
  })

  .route("/", archiveRoutes({ table: "companies", objectType: "company" }));

