import { Hono } from "hono";
import { z } from "zod";
import { requireUser } from "../auth/require-user";
import { PAGE_SIZE, firstPageTotal, parseQuery } from "../crm/common";
import { ownerScope, visibleColumn } from "../crm/visibility";
import { nowIso } from "../lib/time";
import type { AppEnv } from "../types";

const TasksQuery = z.object({
  view: z.enum(["open", "overdue", "done"]).default("open"),
  owner: z.enum(["me", "all"]).default("me"),
  // Offset paging: tasks sort by due date, not id, so an id cursor wouldn't hold its place.
  offset: z.coerce.number().int().min(0).max(100_000).default(0),
});

interface TaskRow {
  id: string;
  subject: string;
  body: string;
  due_at: string | null;
  done_at: string | null;
  owner_id: string | null;
  owner_name: string | null;
  lead_id: string | null;
  contact_id: string | null;
  company_id: string | null;
  deal_id: string | null;
  record_name: string | null;
}

/** The record a task sits on, as the web app links to it. */
function recordOf(t: TaskRow) {
  if (t.deal_id) return { type: "deal", id: t.deal_id, name: t.record_name ?? "" };
  if (t.lead_id) return { type: "lead", id: t.lead_id, name: t.record_name ?? "" };
  if (t.contact_id) return { type: "contact", id: t.contact_id, name: t.record_name ?? "" };
  return { type: "company", id: t.company_id!, name: t.record_name ?? "" };
}

const VIEW_SQL = {
  open: "t.done_at IS NULL",
  overdue: "t.done_at IS NULL AND t.due_at IS NOT NULL AND t.due_at < ?",
  done: "t.done_at IS NOT NULL",
} as const;

/**
 * The Tasks tab: every task across leads, contacts, companies and deals. Open tasks come soonest due first,
 * undated ones last; done tasks newest first. Ticking one off goes through PATCH /api/activities/:id.
 */
export const taskRoutes = new Hono<AppEnv>()
  .use("*", requireUser)
  // For the sidebar badge: my own tasks that are past due, as the Tasks tab opens on "mine".
  .get("/counts", async (c) => {
    const row = await c.env.DB.prepare(
      `SELECT COUNT(*) AS overdue FROM activities t
        WHERE t.type = 'task' AND t.archived_at IS NULL AND ${VIEW_SQL.overdue} AND t.owner_id = ?`,
    )
      .bind(nowIso(), c.get("user").id)
      .first<{ overdue: number }>();
    return c.json({ overdue: row?.overdue ?? 0 });
  })
  .get("/", async (c) => {
    const params = parseQuery(TasksQuery, c.req.query());
    const user = c.get("user");
    const scope = await ownerScope(c);
    const owner = params.owner === "me" ? user.id : scope;
    // A task can outlive its owner's access to its record (the record moved to another rep, or they left its
    // team): the task stays on their list, but the record's name is shown only while they may still open it.
    const shown = [visibleColumn(scope, "deals", "d"), visibleColumn(scope, "leads", "l"), visibleColumn(scope, "contacts", "p"), visibleColumn(scope, "companies", "co")];
    const recordShown = `CASE WHEN t.deal_id IS NOT NULL THEN ${shown[0]!.sql} WHEN t.lead_id IS NOT NULL THEN ${shown[1]!.sql}
                              WHEN t.contact_id IS NOT NULL THEN ${shown[2]!.sql} ELSE ${shown[3]!.sql} END`;
    const binds: unknown[] = [];
    if (params.view === "overdue") binds.push(nowIso());
    if (owner) binds.push(owner);
    const order = params.view === "done" ? "t.done_at DESC" : "t.due_at IS NULL, t.due_at, t.id";
    const where = `t.type = 'task' AND t.archived_at IS NULL AND ${VIEW_SQL[params.view]}${owner ? " AND t.owner_id = ?" : ""}`;
    const [{ results }, total] = await Promise.all([
      c.env.DB.prepare(
        `SELECT t.id, t.subject, t.body, t.due_at, t.done_at, t.owner_id, o.name AS owner_name,
                t.lead_id, t.contact_id, t.company_id, t.deal_id,
                CASE WHEN ${recordShown} = 1
                     THEN COALESCE(d.name, NULLIF(l.name, ''), l.email, TRIM(p.first_name || ' ' || p.last_name), co.name) END AS record_name
           FROM activities t
           LEFT JOIN users o ON o.id = t.owner_id
           LEFT JOIN deals d ON d.id = t.deal_id
           LEFT JOIN leads l ON l.id = t.lead_id
           LEFT JOIN contacts p ON p.id = t.contact_id
           LEFT JOIN companies co ON co.id = t.company_id
          WHERE ${where}
          ORDER BY ${order} LIMIT ${PAGE_SIZE + 1} OFFSET ${params.offset}`,
      )
        .bind(...shown.flatMap((column) => column.binds), ...binds)
        .all<TaskRow>(),
      firstPageTotal(c.env.DB, params.offset === 0, "activities t", where, binds),
    ]);
    const items = results.slice(0, PAGE_SIZE);
    return c.json({
      tasks: items.map((t) => ({
        id: t.id,
        subject: t.subject,
        body: t.body,
        dueAt: t.due_at,
        doneAt: t.done_at,
        owner: t.owner_id ? { id: t.owner_id, name: t.owner_name ?? "" } : null,
        record: recordOf(t),
      })),
      nextOffset: results.length > PAGE_SIZE ? params.offset + PAGE_SIZE : null,
      total,
    });
  });
