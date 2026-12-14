import { Hono } from "hono";
import { z } from "zod";
import { auditStatement } from "../audit";
import { requireUser } from "../auth/require-user";
import { hasAnyRole } from "../auth/roles";
import { notFound, parseQuery } from "../crm/common";
import { AppError } from "../lib/errors";
import { newId } from "../lib/ids";
import { nowIso } from "../lib/time";
import { parseJson } from "../lib/validate";
import type { AppEnv } from "../types";

/** Saved views (mock saved-views): named filters for Leads, Contacts, Companies and Pipeline. */

export const VIEW_LISTS = ["leads", "contacts", "companies", "pipeline"] as const;
export const MAX_VIEWS_PER_PERSON = 50;
const MAX_FILTERS_JSON = 4000;

const Name = z.string().trim().min(1, "Give the view a name.").max(60);
// The Filter sheet's choices. The app reads them; the server only bounds their size and shape.
const Filters = z.record(z.string().max(80), z.union([z.string().max(200), z.record(z.string().max(80), z.string().max(200))]));
const CreateBody = z.object({ list: z.enum(VIEW_LISTS), name: Name, filters: Filters, shared: z.boolean().default(false) });
const UpdateBody = z.object({ name: Name.optional(), filters: Filters.optional(), shared: z.boolean().optional() });

interface ViewRow {
  id: string;
  user_id: string;
  list: (typeof VIEW_LISTS)[number];
  name: string;
  filters: string;
  shared: number;
  maker_name: string | null;
}

type User = AppEnv["Variables"]["user"];

const canShare = (user: User) => hasAnyRole(user, "admin", "manager");
const canEdit = (user: User, row: Pick<ViewRow, "user_id">) => row.user_id === user.id || hasAnyRole(user, "admin");

function viewJson(row: ViewRow, user: User) {
  return { id: row.id, list: row.list, name: row.name, filters: JSON.parse(row.filters) as unknown, shared: row.shared === 1, mine: row.user_id === user.id, canEdit: canEdit(user, row), maker: row.maker_name ?? "" };
}

function filtersJson(filters: z.infer<typeof Filters>): string {
  const json = JSON.stringify(filters);
  if (json.length > MAX_FILTERS_JSON) throw new AppError(400, "invalid_input", "This view has too many filters.");
  return json;
}

const nameTaken = () => new AppError(409, "name_taken", "You already have a view with this name. Choose another.");
const isUniqueError = (e: unknown) => e instanceof Error && /UNIQUE/i.test(e.message);

async function loadView(db: D1Database, id: string): Promise<ViewRow> {
  const row = await db
    .prepare("SELECT v.*, u.name AS maker_name FROM saved_views v LEFT JOIN users u ON u.id = v.user_id WHERE v.id = ?")
    .bind(id)
    .first<ViewRow>();
  if (!row) throw notFound();
  return row;
}

/** A shared view is seen by everyone, so its life is in the audit log; a private view is the person's own business. */
const auditShared = (db: D1Database, actorId: string, action: string, row: { id: string; name: string; list: string }) =>
  auditStatement(db, { actorId, action, objectType: "saved_view", objectId: row.id, detail: { name: row.name, list: row.list } });

export const viewRoutes = new Hono<AppEnv>()
  .use("*", requireUser)

  // One list's views: the person's own, then those shared by others, each in name order.
  .get("/", async (c) => {
    const { list } = parseQuery(z.object({ list: z.enum(VIEW_LISTS) }), c.req.query());
    const user = c.get("user");
    const { results } = await c.env.DB.prepare(
      `SELECT v.*, u.name AS maker_name FROM saved_views v LEFT JOIN users u ON u.id = v.user_id
        WHERE v.list = ? AND (v.user_id = ? OR v.shared = 1)
        ORDER BY v.user_id = ? DESC, lower(v.name)`,
    )
      .bind(list, user.id, user.id)
      .all<ViewRow>();
    return c.json({ views: results.map((row) => viewJson(row, user)) });
  })

  .post("/", async (c) => {
    const body = await parseJson(c, CreateBody);
    const user = c.get("user");
    if (body.shared && !canShare(user)) throw new AppError(403, "forbidden", "Only Admins and Managers can share a view with everyone.");
    const count = await c.env.DB.prepare("SELECT COUNT(*) AS n FROM saved_views WHERE user_id = ?").bind(user.id).first<{ n: number }>();
    if ((count?.n ?? 0) >= MAX_VIEWS_PER_PERSON) throw new AppError(409, "too_many_views", `You have ${MAX_VIEWS_PER_PERSON} saved views. Delete one to save another.`);
    const id = newId();
    const now = nowIso();
    const insert = c.env.DB.prepare("INSERT INTO saved_views (id, user_id, list, name, filters, shared, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)").bind(
      id,
      user.id,
      body.list,
      body.name,
      filtersJson(body.filters),
      body.shared ? 1 : 0,
      now,
      now,
    );
    try {
      await c.env.DB.batch(body.shared ? [insert, auditShared(c.env.DB, user.id, "saved_view.created", { id, ...body })] : [insert]);
    } catch (e) {
      if (isUniqueError(e)) throw nameTaken();
      throw e;
    }
    return c.json({ view: viewJson(await loadView(c.env.DB, id), user) }, 201);
  })

  .patch("/:id", async (c) => {
    const body = await parseJson(c, UpdateBody);
    const user = c.get("user");
    const row = await loadView(c.env.DB, c.req.param("id"));
    // Someone else's private view doesn't exist as far as this person knows.
    if (row.user_id !== user.id && row.shared !== 1) throw notFound();
    if (!canEdit(user, row)) throw new AppError(403, "forbidden", "Only the person who made this view or an Admin can change it.");
    if (body.shared && row.shared !== 1 && !canShare(user)) throw new AppError(403, "forbidden", "Only Admins and Managers can share a view with everyone.");
    const next = { name: body.name ?? row.name, filters: body.filters ? filtersJson(body.filters) : row.filters, shared: body.shared === undefined ? row.shared : body.shared ? 1 : 0 };
    const update = c.env.DB.prepare("UPDATE saved_views SET name = ?, filters = ?, shared = ?, updated_at = ? WHERE id = ?").bind(next.name, next.filters, next.shared, nowIso(), row.id);
    const audited = row.shared === 1 || next.shared === 1;
    try {
      await c.env.DB.batch(audited ? [update, auditShared(c.env.DB, user.id, "saved_view.updated", { id: row.id, name: next.name, list: row.list })] : [update]);
    } catch (e) {
      if (isUniqueError(e)) throw nameTaken();
      throw e;
    }
    return c.json({ view: viewJson(await loadView(c.env.DB, row.id), user) });
  })

  .delete("/:id", async (c) => {
    const user = c.get("user");
    const row = await loadView(c.env.DB, c.req.param("id"));
    if (row.user_id !== user.id && row.shared !== 1) throw notFound();
    if (!canEdit(user, row)) throw new AppError(403, "forbidden", "Only the person who made this view or an Admin can delete it.");
    const remove = c.env.DB.prepare("DELETE FROM saved_views WHERE id = ?").bind(row.id);
    await c.env.DB.batch(row.shared === 1 ? [remove, auditShared(c.env.DB, user.id, "saved_view.deleted", row)] : [remove]);
    return c.json({ ok: true });
  });
