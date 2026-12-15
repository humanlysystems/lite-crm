import { Hono } from "hono";
import { z } from "zod";
import { auditStatement } from "../audit";
import { requireUser } from "../auth/require-user";
import { requireWriter, text } from "../crm/common";
import { EMAIL_TEMPLATE_SELECT, type EmailTemplateRow, emailTemplateJson, loadEmailTemplate } from "../crm/emails";
import { AppError } from "../lib/errors";
import { newId } from "../lib/ids";
import { nowIso } from "../lib/time";
import { jsonCapForText, parseJson } from "../lib/validate";
import type { AppEnv } from "../types";

// Settings › Email templates (mock email-templates, frames 5 and 6). Everyone who can work records reads and adds
// them; the author or an Admin changes or deletes one.

const TemplateBody = z.object({ name: text(80).min(1), subject: text(200), body: text(10_000) });
const TemplatePatch = TemplateBody.partial();

/** A 10k-character text plus subject and name, escaped worst case, is past the default 64 KB cap. */
const TEMPLATE_JSON_BYTES = jsonCapForText(10_300);

function assertCanEdit(row: EmailTemplateRow, actor: { id: string; role: string }): void {
  if (row.created_by !== actor.id && actor.role !== "admin") throw new AppError(403, "forbidden", "Only the person who wrote this template, or an Admin, can change it.");
}

export const emailTemplateRoutes = new Hono<AppEnv>()
  .use("*", requireUser, requireWriter)

  .get("/", async (c) => {
    const { results } = await c.env.DB.prepare(`${EMAIL_TEMPLATE_SELECT} ORDER BY t.name COLLATE NOCASE, t.created_at`).all<EmailTemplateRow>();
    const viewer = c.get("user");
    return c.json({ templates: results.map((row) => emailTemplateJson(row, viewer)) });
  })

  .post("/", async (c) => {
    const body = await parseJson(c, TemplateBody, TEMPLATE_JSON_BYTES);
    const db = c.env.DB;
    const actor = c.get("user");
    const id = newId();
    const now = nowIso();
    await db.batch([
      db.prepare("INSERT INTO email_templates (id, name, subject, body, created_at, updated_at, created_by) VALUES (?, ?, ?, ?, ?, ?, ?)").bind(id, body.name, body.subject, body.body, now, now, actor.id),
      auditStatement(db, { actorId: actor.id, action: "email_template.added", objectType: "email_template", objectId: id, detail: { name: body.name } }),
    ]);
    return c.json({ template: emailTemplateJson(await loadEmailTemplate(db, id), actor) }, 201);
  })

  .patch("/:id", async (c) => {
    const body = await parseJson(c, TemplatePatch, TEMPLATE_JSON_BYTES);
    const db = c.env.DB;
    const actor = c.get("user");
    const row = await loadEmailTemplate(db, c.req.param("id"));
    assertCanEdit(row, actor);
    const name = body.name ?? row.name;
    await db.batch([
      db.prepare("UPDATE email_templates SET name = ?, subject = ?, body = ?, updated_at = ? WHERE id = ?").bind(name, body.subject ?? row.subject, body.body ?? row.body, nowIso(), row.id),
      auditStatement(db, { actorId: actor.id, action: "email_template.updated", objectType: "email_template", objectId: row.id, detail: { name } }),
    ]);
    return c.json({ template: emailTemplateJson(await loadEmailTemplate(db, row.id), actor) });
  })

  // Emails already sent keep their own copy of the text, so deleting a template changes none of them.
  .delete("/:id", async (c) => {
    const db = c.env.DB;
    const actor = c.get("user");
    const row = await loadEmailTemplate(db, c.req.param("id"));
    assertCanEdit(row, actor);
    await db.batch([
      db.prepare("DELETE FROM email_templates WHERE id = ?").bind(row.id),
      auditStatement(db, { actorId: actor.id, action: "email_template.deleted", objectType: "email_template", objectId: row.id, detail: { name: row.name } }),
    ]);
    return c.json({ ok: true });
  });
