import { limitedSalespersonSql } from "../auth/roles";
import { Hono } from "hono";
import type { TeamKind } from "../crm/teams";
import { z } from "zod";
import { auditStatement } from "../audit";
import { requireUser } from "../auth/require-user";
import { notFound, requireWriter, text } from "../crm/common";
import { assertVisible, ownerScope } from "../crm/visibility";
import { AppError } from "../lib/errors";
import { newId } from "../lib/ids";
import { nowIso } from "../lib/time";
import { jsonCapForText, parseJson } from "../lib/validate";
import type { AppEnv } from "../types";

const ActivityType = z.enum(["note", "task", "call", "meeting", "email"]);

const CreateBody = z
  .object({
    type: ActivityType,
    subject: text(200).default(""),
    body: text(10_000).default(""),
    dueAt: z.iso.datetime().nullable().optional(),
    leadId: z.string().max(64).optional(),
    contactId: z.string().max(64).optional(),
    companyId: z.string().max(64).optional(),
    dealId: z.string().max(64).optional(),
  })
  // Exactly one record per activity from this API; the schema allows several so conversion can carry a
  // lead's activities onto the new contact and deal.
  .refine((b) => [b.leadId, b.contactId, b.companyId, b.dealId].filter(Boolean).length === 1, { message: "one record" })
  .refine((b) => b.subject !== "" || b.body !== "", { message: "empty" })
  .refine((b) => b.type === "task" || b.dueAt == null, { message: "only tasks have a due date" });

const UpdateBody = z
  .object({ done: z.boolean().optional(), subject: text(200).optional(), body: text(10_000).optional(), dueAt: z.iso.datetime().nullable().optional() })
  .refine((b) => b.done !== undefined || b.subject !== undefined || b.body !== undefined || b.dueAt !== undefined);

/** A 10k-character body plus a 200-character subject, escaped worst case, is past the default 64 KB cap. */
const ACTIVITY_JSON_BYTES = jsonCapForText(10_200);

const TABLE_OF = { lead: "leads", contact: "contacts", company: "companies", deal: "deals" } as const;

/** The one record an activity is written on, as [object type, id]. */
function targetOf(body: z.infer<typeof CreateBody>): ["lead" | "contact" | "company" | "deal", string] {
  if (body.leadId) return ["lead", body.leadId];
  if (body.contactId) return ["contact", body.contactId];
  if (body.dealId) return ["deal", body.dealId];
  return ["company", body.companyId!];
}

/** The linked record must exist, be live, and (for a lead) not be converted. */
async function assertWritableTarget(db: D1Database, body: z.infer<typeof CreateBody>): Promise<void> {
  const [objectType, id] = targetOf(body);
  const table = TABLE_OF[objectType];
  const statusColumn = table === "leads" ? "status" : "'' AS status";
  const row = await db
    .prepare(`SELECT archived_at, ${statusColumn} FROM ${table} WHERE id = ?`)
    .bind(id)
    .first<{ archived_at: string | null; status: string }>();
  if (!row) throw notFound();
  if (row.archived_at) throw new AppError(409, "archived", "Restore this record before adding to it.");
  if (row.status === "converted") throw new AppError(409, "locked", "This lead has been converted. Add it to the contact or deal instead.");
}

interface ActivityRow {
  id: string;
  type: string;
  created_by: string | null;
  owner_id: string | null;
  done_at: string | null;
  lead_id: string | null;
  contact_id: string | null;
  company_id: string | null;
  deal_id: string | null;
  sent_to: string | null;
  synced_from: string | null;
}

/** Whether both people are the deal's (or lead's) owner or on its team. */
async function bothWork(db: D1Database, kind: TeamKind, id: string, first: string, second: string): Promise<boolean> {
  const [team, key] = kind === "deals" ? ["deal_team", "deal_id"] : ["lead_team", "lead_id"];
  const works = `(r.owner_id = ? OR EXISTS (SELECT 1 FROM ${team} t WHERE t.${key} = r.id AND t.user_id = ?))`;
  const row = await db.prepare(`SELECT 1 AS yes FROM ${kind} r WHERE r.id = ? AND ${works} AND ${works}`).bind(id, first, first, second, second).first();
  return row !== null;
}

/** On a deal or lead, the owner and its team work together, so one may tick or edit the other's entries there. */
async function worksWith(db: D1Database, row: ActivityRow, first: string, second: string): Promise<boolean> {
  if (row.deal_id && (await bothWork(db, "deals", row.deal_id, first, second))) return true;
  return row.lead_id !== null && (await bothWork(db, "leads", row.lead_id, first, second));
}

export const activityRoutes = new Hono<AppEnv>()
  .use("*", requireUser, requireWriter)

  .post("/", async (c) => {
    const body = await parseJson(c, CreateBody, ACTIVITY_JSON_BYTES);
    const actor = c.get("user");
    // Visibility first: a record outside the person's scope answers 404 before its archived or converted state can show.
    const [targetType, targetId] = targetOf(body);
    await assertVisible(c, TABLE_OF[targetType], targetId);
    await assertWritableTarget(c.env.DB, body);
    const id = newId();
    const now = nowIso();
    const [objectType, objectId] = targetOf(body);
    await c.env.DB.batch([
      c.env.DB.prepare(
        `INSERT INTO activities (id, type, subject, body, due_at, owner_id, lead_id, contact_id, company_id, deal_id, created_at, updated_at, created_by, updated_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).bind(
        id,
        body.type,
        body.subject,
        body.body,
        body.dueAt ?? null,
        // A task is the creator's to do; Plan 6 adds assigning tasks to someone else.
        body.type === "task" ? actor.id : null,
        body.leadId ?? null,
        body.contactId ?? null,
        body.companyId ?? null,
        body.dealId ?? null,
        now,
        now,
        actor.id,
        actor.id,
      ),
      // Logged against the record, so the audit log shows who wrote on it; the timeline hides this action.
      auditStatement(c.env.DB, { actorId: actor.id, action: "activity.created", objectType, objectId, detail: { activityId: id, type: body.type } }),
    ]);
    return c.json({ activity: { id, type: body.type, subject: body.subject, body: body.body, dueAt: body.dueAt ?? null, doneAt: null, createdAt: now } }, 201);
  })

  .patch("/:id", async (c) => {
    const body = await parseJson(c, UpdateBody, ACTIVITY_JSON_BYTES);
    const actor = c.get("user");
    const id = c.req.param("id");
    const row = await c.env.DB.prepare("SELECT id, type, created_by, owner_id, done_at, lead_id, contact_id, company_id, deal_id, sent_to, synced_from FROM activities WHERE id = ? AND archived_at IS NULL")
      .bind(id)
      .first<ActivityRow>();
    if (!row) throw notFound();
    // Under "own records only", an activity is reachable only through a record the person can see.
    await assertVisible(c, "leads", row.lead_id);
    await assertVisible(c, "contacts", row.contact_id);
    await assertVisible(c, "companies", row.company_id);
    await assertVisible(c, "deals", row.deal_id);
    // Another Sales rep's task or note, shown read-only when the Admin sets others' records to visible, can't be
    // ticked or changed by a rep limited to their own records (owner, or author when it has no owner).
    const scope = await ownerScope(c);
    const belongsTo = row.owner_id ?? row.created_by;
    if (scope && belongsTo && belongsTo !== scope) {
      const other = await c.env.DB.prepare(`SELECT ${limitedSalespersonSql("o")} AS limited FROM users o WHERE o.id = ?`)
        .bind(belongsTo)
        .first<{ limited: number }>();
      // v3 differs: on a deal or lead, the owner and its team work together, so one may tick or edit the other's entries there.
      if (other?.limited && !(await worksWith(c.env.DB, row, scope, belongsTo))) throw notFound();
    }
    if (body.done !== undefined && row.type !== "task") throw new AppError(400, "invalid_input", "Only tasks can be marked done.");
    if (body.dueAt !== undefined && row.type !== "task") throw new AppError(400, "invalid_input", "Only tasks have a due date.");
    // Anyone who can write may tick a task off or move its date (the next-step sheet on a pipeline card); only the
    // author or an Admin may reword what someone wrote.
    // An email sent from the CRM is a record of what went out, so its words stay as sent.
    if ((body.subject !== undefined || body.body !== undefined) && row.synced_from !== null) throw new AppError(409, "synced", "This email came from a mailbox, so it can't be changed.");
    if ((body.subject !== undefined || body.body !== undefined) && row.sent_to !== null) throw new AppError(409, "sent", "This email has been sent, so it can't be changed.");
    if ((body.subject !== undefined || body.body !== undefined) && row.created_by !== actor.id && actor.role !== "admin") {
      throw new AppError(403, "forbidden", "Only the person who wrote this, or an Admin, can edit it.");
    }
    const now = nowIso();
    const doneAt = body.done === undefined ? row.done_at : body.done ? (row.done_at ?? now) : null;
    await c.env.DB.prepare(
      `UPDATE activities SET done_at = ?, subject = COALESCE(?, subject), body = COALESCE(?, body),
              due_at = CASE WHEN ? THEN ? ELSE due_at END, updated_at = ?, updated_by = ? WHERE id = ?`,
    )
      .bind(doneAt, body.subject ?? null, body.body ?? null, body.dueAt !== undefined ? 1 : 0, body.dueAt ?? null, now, actor.id, id)
      .run();
    return c.json({ activity: { id, doneAt } });
  });
