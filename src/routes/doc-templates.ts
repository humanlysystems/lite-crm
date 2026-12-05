import { Hono } from "hono";
import { z } from "zod";
import { auditStatement } from "../audit";
import { requireRole, requireUser } from "../auth/require-user";
import { notFound } from "../crm/common";
import { DEFAULT_DOCUMENT_OPTIONS, type DocumentOptions, parseOptions } from "../documents/repo";
import { SKELETONS } from "../documents/skeletons";
import { AppError } from "../lib/errors";
import { newId } from "../lib/ids";
import { nowIso } from "../lib/time";
import { jsonCapForText, parseJson } from "../lib/validate";
import type { AppEnv } from "../types";

// Document templates (design §8): Admin and Manager edit; everyone signed in reads. Changing the text adds a
// version; documents keep the version they were made from.
// Sales no longer edit: a template carries its default approval route, and the people whose documents need
// approval shouldn't be able to take the approval step out (separation of duties, as approval setup is
// admin-level in mainstream CRMs).
const TEMPLATE_EDITORS = requireRole("admin", "manager");

/** Who fills a default-route row when a document is made from the template. */
const Who = z.union([z.enum(["primary_contact", "record_owner", "any_approver"]), z.string().regex(/^user:[A-Za-z0-9-]{1,64}$/)]);
const DefaultRouteRow = z.object({ role: z.enum(["approve", "sign", "copy"]), step: z.number().int().min(1).max(20), who: Who });

const OptionsBody = z.object({
  remindEveryDays: z.number().int().min(0).max(30).default(DEFAULT_DOCUMENT_OPTIONS.remindEveryDays),
  needsSeal: z.boolean().default(false),
  onComplete: z
    .object({ stageId: z.string().max(64).nullable().optional(), createTask: z.boolean().optional(), offerInvoice: z.boolean().optional() })
    .default({}),
});

/** Template bodies may be up to 100k characters, well past the default 64 KB JSON cap. */
const TEMPLATE_JSON_BYTES = jsonCapForText(100_000);

const TemplateBody = z.object({
  name: z.string().trim().min(1).max(120),
  typeLabel: z.string().trim().max(40).default(""),
  body: z.string().max(100_000),
  options: OptionsBody.default({ remindEveryDays: 3, needsSeal: false, onComplete: {} }),
  defaultRoute: z.array(DefaultRouteRow).max(20).default([]),
});

interface TemplateRow {
  id: string;
  name: string;
  type_label: string;
  current_version: number;
  options: string;
  default_route: string;
  archived_at: string | null;
  updated_at: string;
  body_markdown: string;
  version_id: string;
}

const SELECT = `SELECT t.id, t.name, t.type_label, t.current_version, t.options, t.default_route, t.archived_at, t.updated_at, v.body_markdown, v.id AS version_id
                  FROM doc_templates t JOIN doc_template_versions v ON v.template_id = t.id AND v.version = t.current_version`;

function templateJson(row: TemplateRow) {
  return {
    id: row.id,
    name: row.name,
    typeLabel: row.type_label,
    version: row.current_version,
    body: row.body_markdown,
    options: parseOptions(row.options) as DocumentOptions,
    defaultRoute: JSON.parse(row.default_route) as z.infer<typeof DefaultRouteRow>[],
    archived: row.archived_at !== null,
    updatedAt: row.updated_at,
  };
}

export async function loadTemplate(db: D1Database, id: string): Promise<TemplateRow> {
  const row = await db.prepare(`${SELECT} WHERE t.id = ?`).bind(id).first<TemplateRow>();
  if (!row) throw notFound();
  return row;
}

/** A named user in a default route must still be able to sign in (and approve, for approve rows). */
async function assertRouteUsers(db: D1Database, route: z.infer<typeof DefaultRouteRow>[]): Promise<void> {
  for (const r of route) {
    if (!r.who.startsWith("user:")) continue;
    const user = await db.prepare("SELECT active, can_approve_documents FROM users WHERE id = ?").bind(r.who.slice(5)).first<{ active: number; can_approve_documents: number }>();
    if (!user || user.active !== 1) throw new AppError(400, "bad_recipient", "Someone in the default route can no longer sign in.");
    if (r.role === "approve" && user.can_approve_documents !== 1) throw new AppError(400, "not_an_approver", "Approvers need the Can approve documents permission.");
  }
  if (route.some((r) => r.role !== "approve" && r.who === "any_approver")) throw new AppError(400, "bad_route", "Any approver only fits an approve row.");
}

export const docTemplateRoutes = new Hono<AppEnv>()
  .use("*", requireUser)
  .get("/", async (c) => {
    const archived = c.req.query("archived") === "1";
    const { results } = await c.env.DB.prepare(`${SELECT}${archived ? "" : " WHERE t.archived_at IS NULL"} ORDER BY t.name`).all<TemplateRow>();
    return c.json({ templates: results.map(templateJson) });
  })
  /** Blank example skeletons, clearly marked as examples and not legal advice. Nothing is created. */
  .get("/skeletons", (c) => c.json({ skeletons: SKELETONS }))
  .get("/:id", async (c) => c.json({ template: templateJson(await loadTemplate(c.env.DB, c.req.param("id"))) }))
  .post("/", TEMPLATE_EDITORS, async (c) => {
    const body = await parseJson(c, TemplateBody, TEMPLATE_JSON_BYTES);
    await assertRouteUsers(c.env.DB, body.defaultRoute);
    const actor = c.get("user");
    const id = newId();
    const at = nowIso();
    await c.env.DB.batch([
      c.env.DB.prepare(
        "INSERT INTO doc_templates (id, name, type_label, current_version, options, default_route, created_at, updated_at, created_by, updated_by) VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?, ?)",
      ).bind(id, body.name, body.typeLabel, JSON.stringify(body.options), JSON.stringify(body.defaultRoute), at, at, actor.id, actor.id),
      c.env.DB.prepare("INSERT INTO doc_template_versions (id, template_id, version, body_markdown, created_at, created_by) VALUES (?, ?, 1, ?, ?, ?)").bind(newId(), id, body.body, at, actor.id),
      auditStatement(c.env.DB, { actorId: actor.id, action: "doc_template.created", objectType: "doc_template", objectId: id, detail: { name: body.name } }),
    ]);
    return c.json({ template: templateJson(await loadTemplate(c.env.DB, id)) }, 201);
  })
  .put("/:id", TEMPLATE_EDITORS, async (c) => {
    const body = await parseJson(c, TemplateBody.extend({ version: z.number().int().min(1) }), TEMPLATE_JSON_BYTES);
    await assertRouteUsers(c.env.DB, body.defaultRoute);
    const current = await loadTemplate(c.env.DB, c.req.param("id"));
    if (current.current_version !== body.version) throw new AppError(409, "stale", "This template changed since you opened it. Reload and try again.");
    const actor = c.get("user");
    const at = nowIso();
    const textChanged = current.body_markdown !== body.body;
    const next = textChanged ? current.current_version + 1 : current.current_version;
    const statements = [
      c.env.DB.prepare(
        "UPDATE doc_templates SET name = ?, type_label = ?, options = ?, default_route = ?, current_version = ?, updated_at = ?, updated_by = ? WHERE id = ? AND current_version = ?",
      ).bind(body.name, body.typeLabel, JSON.stringify(body.options), JSON.stringify(body.defaultRoute), next, at, actor.id, current.id, current.current_version),
    ];
    if (textChanged) {
      // Unique (template_id, version) also stops two editors who both passed the check above.
      statements.push(
        c.env.DB.prepare(
          "INSERT INTO doc_template_versions (id, template_id, version, body_markdown, created_at, created_by) SELECT ?, ?, ?, ?, ?, ? WHERE changes() = 1",
        ).bind(newId(), current.id, next, body.body, at, actor.id),
      );
    }
    const [update] = await c.env.DB.batch(statements);
    if (update!.meta.changes !== 1) throw new AppError(409, "stale", "This template changed since you opened it. Reload and try again.");
    await auditStatement(c.env.DB, { actorId: actor.id, action: "doc_template.updated", objectType: "doc_template", objectId: current.id, detail: { version: next } }).run();
    return c.json({ template: templateJson(await loadTemplate(c.env.DB, current.id)) });
  })
  .delete("/:id", TEMPLATE_EDITORS, async (c) => {
    const id = c.req.param("id");
    const at = nowIso();
    const actor = c.get("user");
    const update = await c.env.DB.prepare("UPDATE doc_templates SET archived_at = ?, updated_at = ?, updated_by = ? WHERE id = ? AND archived_at IS NULL").bind(at, at, actor.id, id).run();
    if (update.meta.changes !== 1) throw notFound();
    await auditStatement(c.env.DB, { actorId: actor.id, action: "doc_template.archived", objectType: "doc_template", objectId: id }).run();
    return c.json({ ok: true });
  });
