import { type Context, Hono } from "hono";
import { z } from "zod";
import { requireUser } from "../auth/require-user";
import { worksDealsSql } from "../auth/roles";
import { ARCHIVE_CONFIG, archiveRoutes } from "../crm/archive";
import { ConvertBody, convertLead } from "../crm/convert";
import { ListPaging, VersionBody, firstPageTotal, notFound, pageOf, parseQuery, requireWriter, text, updatedSinceBinds, updatedSinceSql } from "../crm/common";
import { LEAD_SELECT, type LeadRow, OPEN_STATUS_SQL, createLead, leadJson, suggestedCompanyFor } from "../crm/leads";
import { CustomChangesBody, customUpdate, withCustomFieldNames } from "../crm/custom-fields";
import { CommonFilterParams, createdSql, customFiltersSql, joinSql, ownerSql } from "../crm/list-filters";
import { matchingIds } from "../crm/bulk-ids";
import { normaliseEmail } from "../crm/normalise";
import { assertActiveOwner, assertOwnerChangeAllowed } from "../crm/owners";
import { loadTimeline } from "../crm/timeline";
import { canSee, canSeeRecord, guardRecord, ownerScope, relatedScope, visibleFilter } from "../crm/visibility";
import { type ColumnValues, changeDetail, changedFields, ifWritten, versionedUpdate } from "../crm/versioned-write";
import { addMemberStatements, ownerChangeTeamStatements, parseTeam, removeMemberStatements } from "../crm/teams";
import { dealEventData, emitSafely, leadEventData } from "../events";
import { announceNewLead } from "../intake/pipeline";
import { AppError } from "../lib/errors";
import { queueLeadAssigned, queueLeadTeamOwnerChanged } from "../notify";
import { nowIso } from "../lib/time";
import { parseJson } from "../lib/validate";
import type { AppEnv } from "../types";

const Email = z.union([z.literal(""), z.email().max(254)]);
// `converted` is set only by conversion (Plan 4), never by hand.
export const EditableStatus = z.enum(["new", "working", "qualified", "disqualified"]);

const LeadFields = z.object({
  name: text(200).optional(),
  email: Email.optional(),
  phone: text(40).optional(),
  companyName: text(200).optional(),
  title: text(120).optional(),
  message: text(5000).optional(),
  ownerId: z.string().max(64).nullable().optional(),
  custom: CustomChangesBody,
});
const CreateBody = LeadFields.refine((b) => (b.name ?? "") !== "" || (b.email ?? "") !== "", { message: "name or email required" });
const UpdateBody = LeadFields.extend({ status: EditableStatus.optional(), ...VersionBody.shape });

const ListParams = ListPaging.extend({
  ...CommonFilterParams.shape,
  view: z.enum(["open", "unassigned", "all"]).default("open"),
  // Comma-separated statuses, from the Filter sheet: "new,working" is "New or Working".
  status: z
    .string()
    .max(80)
    .transform((text) => text.split(","))
    .pipe(z.array(z.enum(["new", "working", "qualified", "disqualified", "converted"])).max(5))
    .optional(),
  // A lead's source site as the list shows it; "" is a lead added by hand (shown as Manual).
  site: z.string().max(200).optional(),
});

const VIEW_SQL = {
  open: `l.${OPEN_STATUS_SQL}`,
  unassigned: `l.${OPEN_STATUS_SQL} AND l.owner_id IS NULL`,
  all: "1 = 1",
} as const;

/** A converted lead's team moved to its deal, and an archived lead is put away: neither team changes. */
function assertTeamEditable(lead: LeadRow): void {
  if (lead.status === "converted") throw new AppError(409, "locked", "This lead has been converted and can no longer be changed.");
  if (lead.archived_at) throw new AppError(409, "archived", "Restore this lead before changing it.");
}

/**
 * The owner and the team work the lead together: when the reader is one of them, each sees everyone's notes and
 * tasks on it (as on a deal). Others get no extra people, so the usual own-records filter applies.
 */
function leadWorkers(row: LeadRow, scope: string | null): string[] {
  const team = parseTeam(row).map((member) => member.id);
  const works = scope !== null && (row.owner_id === scope || team.includes(scope));
  return works ? [row.owner_id, ...team].filter((v): v is string => v !== null) : [];
}

async function loadLead(db: D1Database, id: string): Promise<LeadRow> {
  const row = await db.prepare(`${LEAD_SELECT} WHERE l.id = ?`).bind(id).first<LeadRow>();
  if (!row) throw notFound();
  return row;
}

/** The list's WHERE clause from its query: the view, the Filter sheet's choices and what the reader may see. */
async function leadListWhere(c: Context<AppEnv>) {
  const query = c.req.query();
  const params = parseQuery(ListParams, query);
  const scope = visibleFilter(await ownerScope(c), "leads", "l");
  const filters = joinSql(
    ownerSql(params.owner, c.get("user").id, "leads", "l"),
    params.status ? { sql: ` AND l.status IN (${params.status.map(() => "?").join(",")})`, binds: params.status } : { sql: "", binds: [] },
    params.site === undefined ? { sql: "", binds: [] } : { sql: " AND l.source_site = ?", binds: [params.site] },
    createdSql("l", params.createdFrom, params.createdTo),
    await customFiltersSql(c.env.DB, "leads", query, "l"),
  );
  const where = `l.archived_at IS NULL AND ${VIEW_SQL[params.view]}${filters.sql}${scope.sql}${updatedSinceSql("l")}`;
  return { params, where, filterBinds: [...filters.binds, ...scope.binds, ...updatedSinceBinds(params.updatedSince)] };
}

export type LeadUpdate = z.infer<typeof UpdateBody>;

export interface UpdateOptions {
  /** A bulk change sends one email for the whole action, in place of one per lead. */
  notifyOwner?: boolean;
}

/** Applies one edit to a lead with every rule the lead page's Save has. Shared by PATCH /:id and bulk actions. */
export async function updateLead(c: Context<AppEnv>, id: string, body: LeadUpdate, options: UpdateOptions = {}): Promise<LeadRow> {
  const actor = c.get("user");
  const current = await loadLead(c.env.DB, id);
  if (current.status === "converted") throw new AppError(409, "locked", "This lead has been converted and can no longer be changed.");
  if (current.archived_at) throw new AppError(409, "archived", "Restore this lead before editing it.");

  const next: ColumnValues = {};
  if (body.name !== undefined) next.name = body.name;
  if (body.email !== undefined) next.email = normaliseEmail(body.email);
  if (body.phone !== undefined) next.phone = body.phone;
  if (body.companyName !== undefined) next.company_name = body.companyName;
  if (body.title !== undefined) next.title = body.title;
  if (body.message !== undefined) next.message = body.message;
  if (body.status !== undefined) next.status = body.status;
  const custom = await customUpdate(c.env.DB, "leads", current.custom_values, body.custom);
  if (custom) next.custom_values = custom.json;
  if (body.ownerId !== undefined) {
    assertOwnerChangeAllowed(actor, current.owner_id, body.ownerId);
    await assertActiveOwner(c.env.DB, body.ownerId);
    next.owner_id = body.ownerId;
  }
  if ((next.name ?? current.name) === "" && (next.email === undefined ? current.email : next.email) === null) {
    throw new AppError(400, "invalid_input", "A lead needs a name or an email.");
  }
  const changed = changedFields(current as unknown as ColumnValues, next);
  if ("email" in changed) {
    // A new email may now match (or stop matching) a contact.
    const match = changed.email
      ? await c.env.DB.prepare("SELECT id FROM contacts WHERE email = ? AND archived_at IS NULL").bind(changed.email).first<{ id: string }>()
      : null;
    changed.matched_contact_id = match?.id ?? null;
  }
  if (Object.keys(changed).length === 0) return current;

  await versionedUpdate(c.env.DB, {
    table: "leads",
    id,
    expectedVersion: body.version,
    set: changed,
    actorId: actor.id,
    audit: { action: "lead.updated", objectType: "lead", detail: withCustomFieldNames(changeDetail(current.owner_id, changed, current.status), custom?.changedNames ?? []) },
    extraWhere: "status != 'converted' AND archived_at IS NULL",
    // A new owner leaves the team (the owner is never a team row) and the previous owner joins it, so no one
    // loses a lead they were working.
    followUps: (writeId, at) =>
      "owner_id" in changed
        ? ownerChangeTeamStatements(c.env.DB, "leads", id, { previousOwner: current.owner_id, nextOwner: body.ownerId ?? null }, actor.id, at, ifWritten("leads", id, writeId))
        : [],
  });
  const saved = await loadLead(c.env.DB, id);
  if ("owner_id" in changed) {
    if (options.notifyOwner !== false) await queueLeadAssigned(c.env, id, changed.owner_id as string | null, actor.id);
    await queueLeadTeamOwnerChanged(c.env, id, changed.owner_id as string | null, actor.id, parseTeam(saved).length);
  }
  return saved;
}


export const leadRoutes = new Hono<AppEnv>()
  .use("*", requireUser)
  .use("/:id", guardRecord("leads"))
  .use("/:id/*", guardRecord("leads"))

  .get("/", async (c) => {
    const { params, where, filterBinds } = await leadListWhere(c);
    const [{ results }, total] = await Promise.all([
      c.env.DB.prepare(`${LEAD_SELECT} WHERE ${where} AND (? IS NULL OR l.id < ?) ORDER BY l.id DESC LIMIT ${params.limit + 1}`)
        .bind(...filterBinds, params.cursor ?? null, params.cursor ?? null)
        .all<LeadRow>(),
      firstPageTotal(c.env.DB, !params.cursor, "leads l", where, filterBinds),
    ]);
    const page = pageOf(results, params.limit);
    return c.json({ leads: page.items.map(leadJson), nextCursor: page.nextCursor, total });
  })

  // "Select all that match": the same filters as the list, ids only.
  .get("/ids", async (c) => {
    const { where, filterBinds } = await leadListWhere(c);
    return c.json(await matchingIds(c.env.DB, "leads l", "l", where, filterBinds));
  })

  // The Filter sheet's Source choices: the sites the person's leads came from, most leads first.
  .get("/sources", async (c) => {
    const scope = visibleFilter(await ownerScope(c), "leads", "l");
    const { results } = await c.env.DB.prepare(
      `SELECT l.source_site AS site FROM leads l WHERE l.archived_at IS NULL AND l.source_site <> ''${scope.sql}
        GROUP BY l.source_site ORDER BY COUNT(*) DESC, l.source_site LIMIT 50`,
    )
      .bind(...scope.binds)
      .all<{ site: string }>();
    return c.json({ sites: results.map((r) => r.site) });
  })

  // For the sidebar badge and the filter labels, within the person's scope.
  .get("/counts", async (c) => {
    const scope = visibleFilter(await ownerScope(c), "leads", "l");
    const row = await c.env.DB.prepare(
      `SELECT COUNT(*) AS open, SUM(CASE WHEN l.owner_id IS NULL THEN 1 ELSE 0 END) AS unassigned
         FROM leads l WHERE l.archived_at IS NULL AND l.${OPEN_STATUS_SQL}${scope.sql}`,
    )
      .bind(...scope.binds)
      .first<{ open: number; unassigned: number | null }>();
    return c.json({ open: row?.open ?? 0, unassigned: row?.unassigned ?? 0 });
  })

  .post("/", requireWriter, async (c) => {
    const body = await parseJson(c, CreateBody);
    const actor = c.get("user");
    // A lead you type in yourself is yours unless you say otherwise.
    const ownerId = body.ownerId === undefined ? actor.id : body.ownerId;
    assertOwnerChangeAllowed(actor, null, ownerId);
    await assertActiveOwner(c.env.DB, ownerId);
    const custom = await customUpdate(c.env.DB, "leads", "{}", body.custom);
    const result = await createLead(
      c.env.DB,
      {
        name: body.name ?? "",
        email: body.email ?? null,
        phone: body.phone ?? "",
        companyName: body.companyName ?? "",
        title: body.title ?? "",
        message: body.message ?? "",
        ownerId,
        source: {},
        consent: "",
        customValues: custom ? JSON.parse(custom.json) : {},
      },
      actor.id,
    );
    if (!result.deduped) await announceNewLead(c.env, result.leadId, ownerId, actor.id);
    const row = await loadLead(c.env.DB, result.leadId);
    // Dedupe can land on another rep's lead. Under "own records only" the rep must not get that lead's body
    // (contact details, message, owner) back; they only learn it was merged, as the intake sources do.
    if (result.deduped && !(await canSeeRecord(c.env.DB, await ownerScope(c), "leads", row.id))) return c.json({ deduped: true }, 200);
    return c.json({ lead: leadJson(row), deduped: result.deduped }, result.deduped ? 200 : 201);
  })

  .get("/:id", async (c) => {
    const id = c.req.param("id");
    const row = await loadLead(c.env.DB, id);
    const [scope, related] = [await ownerScope(c), await relatedScope(c)];
    const found = row.matched_contact_id
      ? await c.env.DB.prepare(
          `SELECT p.id, p.first_name, p.last_name, p.owner_id, co.name AS company_name, co.owner_id AS company_owner_id
             FROM contacts p LEFT JOIN companies co ON co.id = p.company_id WHERE p.id = ?`,
        )
          .bind(row.matched_contact_id)
          .first<{ id: string; first_name: string; last_name: string; owner_id: string | null; company_name: string | null; company_owner_id: string | null }>()
      : null;
    // Under "own records only" a rep's own lead can match another rep's contact (same email). The match is
    // shown only when the Admin set other reps' records to visible or the rep could open that contact; the same
    // goes for its company name. canOpen tells the page whether to link it.
    const matchedContact = found && canSee(related, found.owner_id) ? found : null;
    return c.json({
      lead: { ...leadJson(row), matchedContactId: matchedContact ? row.matched_contact_id : null },
      matchedContact: matchedContact && {
        id: matchedContact.id,
        name: `${matchedContact.first_name} ${matchedContact.last_name}`.trim(),
        companyName: canSee(related, matchedContact.company_owner_id) ? matchedContact.company_name : null,
        canOpen: canSee(scope, matchedContact.owner_id),
      },
      // The suggestion feeds conversion, which may only attach a company the rep can open: always the strict scope.
      suggestedCompany: await suggestedCompanyFor(c.env.DB, row.email, scope),
      timeline: await loadTimeline(c.env.DB, "lead", id, related, leadWorkers(row, scope)),
    });
  })

  .patch("/:id", requireWriter, async (c) => c.json({ lead: leadJson(await updateLead(c, c.req.param("id"), await parseJson(c, UpdateBody))) }))

  /** Lead → contact (+ company, + deal) in one guarded batch; see convertLead. */
  .post("/:id/convert", requireWriter, async (c) => {
    const body = await parseJson(c, ConvertBody);
    const lead = await loadLead(c.env.DB, c.req.param("id"));
    const result = await convertLead(c.env.DB, lead, body, c.get("user").id, await ownerScope(c));
    await emitSafely(c.env, "lead.converted", async () => ({ ...(await leadEventData(c.env.DB, lead.id)), ...result }));
    if (result.dealId) await emitSafely(c.env, "deal.created", () => dealEventData(c.env.DB, result.dealId!));
    return c.json(result);
  })

  // ---------- the team: people who work the lead with its owner ----------

  .put("/:id/team/:userId", requireWriter, async (c) => {
    const db = c.env.DB;
    const id = c.req.param("id");
    const userId = c.req.param("userId");
    const lead = await loadLead(db, id);
    assertTeamEditable(lead);
    if (lead.owner_id === userId) throw new AppError(400, "already_owner", "They own this lead already.");
    const person = await db.prepare(`SELECT u.id FROM users u WHERE u.id = ? AND u.active = 1 AND ${worksDealsSql("u")}`).bind(userId).first();
    if (!person) throw new AppError(400, "invalid_team_member", "Pick an active Admin, Manager or Sales person.");
    await db.batch(addMemberStatements(db, "leads", id, userId, c.get("user").id, nowIso(), await ownerScope(c)));
    return c.json({ lead: leadJson(await loadLead(db, id)) });
  })

  .delete("/:id/team/:userId", requireWriter, async (c) => {
    const db = c.env.DB;
    const id = c.req.param("id");
    assertTeamEditable(await loadLead(db, id));
    await db.batch(removeMemberStatements(db, "leads", id, c.req.param("userId"), c.get("user").id, await ownerScope(c)));
    // Taking yourself off a lead you can only see through the team leaves nothing to show you.
    if (!(await canSeeRecord(db, await ownerScope(c), "leads", id))) return c.json({ lead: null });
    return c.json({ lead: leadJson(await loadLead(db, id)) });
  })

  .route("/", archiveRoutes(ARCHIVE_CONFIG.leads));
