import { hasAnyRole } from "../auth/roles";
import type { Context } from "hono";
import { Hono } from "hono";
import { z } from "zod";
import { auditStatement } from "../audit";
import { requireRole, requireUser } from "../auth/require-user";
import { canSee, ownerScope } from "../crm/visibility";
import { actionableApproval, approveDocument, documentView, remindDocument, returnDocument, sendDocument, voidDocument } from "../documents/flow";
import { fillMergeFields } from "../documents/merge";
import { renderDocumentHtml } from "../documents/render";
import {
  type DocumentRow,
  type RouteDraftRow,
  type SubjectType,
  documentJson,
  loadDocRoute,
  loadDocument,
  mergeValuesFor,
  subjectFacts,
} from "../documents/repo";
import { AppError } from "../lib/errors";
import { newId } from "../lib/ids";
import { nowIso } from "../lib/time";
import { currentStep, openRows } from "../routing/engine";
import { jsonCapForText, parseJson } from "../lib/validate";
import type { AppEnv } from "../types";
import { loadTemplate } from "./doc-templates";
import { INVOICE_HTML_HEADERS } from "./invoices";

// Documents (design §8). Admin, Manager, Sales and Accounts make and send them; Viewer reads. A document is
// seen by whoever can see the record it's about ("Sales see only own records" applies through the record).
const DOCUMENT_SENDERS = requireRole("admin", "manager", "sales", "accounts");

const SubjectTypeSchema = z.enum(["lead", "contact", "deal"]);
const RouteRowSchema = z.object({
  role: z.enum(["approve", "sign", "copy"]),
  step: z.number().int().min(1).max(20),
  userId: z.string().max(64).nullable(),
  email: z.string().trim().max(254),
  name: z.string().trim().max(120),
});
/** A draft carries the whole document body (up to 100k characters), past the default 64 KB JSON cap. */
const DRAFT_JSON_BYTES = jsonCapForText(100_000);

const DraftBody = z.object({
  version: z.number().int().min(1),
  title: z.string().trim().min(1).max(200),
  body: z.string().max(100_000),
  route: z.array(RouteRowSchema).max(20),
});

async function assertSubjectVisible(c: Context<AppEnv>, type: SubjectType, id: string) {
  const facts = await subjectFacts(c.env.DB, type, id);
  if (!canSee(await ownerScope(c), facts.info.ownerId)) throw new AppError(404, "not_found", "Not found.");
  return facts;
}

async function visibleDocument(c: Context<AppEnv>): Promise<{ doc: DocumentRow; subjectName: string }> {
  const doc = await loadDocument(c.env.DB, c.req.param("id")!);
  const facts = await assertSubjectVisible(c, doc.subject_type, doc.subject_id);
  return { doc, subjectName: facts.info.name };
}

/** The default route of a template, filled from the record: the client signer, the record's owner, named people. */
async function routeFromTemplate(db: D1Database, raw: string, signer: { name: string; email: string } | null, ownerId: string | null): Promise<RouteDraftRow[]> {
  const rows = JSON.parse(raw) as { role: RouteDraftRow["role"]; step: number; who: string }[];
  const out: RouteDraftRow[] = [];
  for (const r of rows) {
    if (r.who === "primary_contact") out.push({ role: r.role, step: r.step, userId: null, email: signer?.email ?? "", name: signer?.name ?? "" });
    else if (r.who === "any_approver") out.push({ role: r.role, step: r.step, userId: null, email: "", name: "" });
    else {
      const userId = r.who === "record_owner" ? ownerId : r.who.slice(5);
      const user = userId ? await db.prepare("SELECT id, email, name FROM users WHERE id = ? AND active = 1").bind(userId).first<{ id: string; email: string; name: string }>() : null;
      if (user) out.push({ role: r.role, step: r.step, userId: user.id, email: user.email, name: user.name || user.email });
    }
  }
  return out;
}

/** The live route for the tracker: each row with when it was emailed, opened and acted on. */
async function trackerJson(db: D1Database, doc: DocumentRow) {
  const [route, events] = await Promise.all([
    loadDocRoute(db, doc.id),
    db.prepare("SELECT recipient_id, kind, at FROM doc_events WHERE document_id = ? AND recipient_id IS NOT NULL AND at >= ?").bind(doc.id, doc.sent_at ?? "").all<{ recipient_id: string; kind: string; at: string }>(),
  ]);
  const first = (id: string, kind: string) => events.results.find((e) => e.recipient_id === id && e.kind === kind)?.at ?? null;
  return route.map((r) => ({
    id: r.id,
    step: r.step,
    role: r.role,
    name: r.name,
    email: r.email,
    userId: r.user_id,
    status: r.status,
    note: r.note,
    actedAt: r.acted_at,
    notifiedAt: first(r.id, "sent"),
    viewedAt: first(r.id, "viewed"),
  }));
}

async function fullJson(c: Context<AppEnv>, doc: DocumentRow, subjectName: string) {
  const sender = doc.sender_id ? await c.env.DB.prepare("SELECT name, email FROM users WHERE id = ?").bind(doc.sender_id).first<{ name: string; email: string }>() : null;
  return {
    document: documentJson(doc, { subjectName, senderName: sender ? sender.name || sender.email : null }),
    tracker: doc.status === "draft" ? [] : await trackerJson(c.env.DB, doc),
    canApprove: (await actionableApproval(c.env.DB, doc, c.get("user").id)) !== null,
  };
}

/**
 * Where a document out for signing stands, for the one-line summary on a record ("Waiting for Hank Scorpio,
 * step 2 of 3"). Null for drafts and finished documents. Steps are counted by position, so the numbers read
 * 1..N even if stored steps ever had gaps.
 */
async function routeProgress(db: D1Database, doc: DocumentRow): Promise<{ waitingFor: string[]; step: number; steps: number } | null> {
  if (doc.status !== "sent" && doc.status !== "partially_signed") return null;
  const route = await loadDocRoute(db, doc.id);
  const current = currentStep(route);
  if (current === null) return null;
  const actingSteps = [...new Set(route.filter((r) => r.role !== "copy").map((r) => r.step))].sort((a, b) => a - b);
  // An "any approver" row has no name or email until someone acts; the client words that case itself.
  const waitingFor = openRows(route)
    .map((r) => r.name || r.email)
    .filter(Boolean);
  return { waitingFor, step: actingSteps.indexOf(current) + 1, steps: actingSteps.length };
}

/** The preview shares the invoice preview's headers: sandboxed, no scripts, framed only by the app. */
const PREVIEW_HEADERS = { ...INVOICE_HTML_HEADERS, "Content-Security-Policy": INVOICE_HTML_HEADERS["Content-Security-Policy"].replace("frame-ancestors 'none'", "frame-ancestors 'self'") };

export const documentRoutes = new Hono<AppEnv>()
  .use("*", requireUser)
  .get("/", async (c) => {
    const type = SubjectTypeSchema.safeParse(c.req.query("subjectType"));
    const id = c.req.query("subjectId");
    if (!type.success || !id) throw new AppError(400, "invalid_input", "Say which record.");
    const facts = await assertSubjectVisible(c, type.data, id);
    const { results } = await c.env.DB.prepare("SELECT * FROM documents WHERE subject_type = ? AND subject_id = ? ORDER BY created_at DESC LIMIT 100").bind(type.data, id).all<DocumentRow>();
    const documents = await Promise.all(
      results.map(async (d) => ({ ...documentJson(d, { subjectName: facts.info.name }), progress: await routeProgress(c.env.DB, d) })),
    );
    return c.json({ documents });
  })

  .post("/", DOCUMENT_SENDERS, async (c) => {
    const body = await parseJson(c, z.object({ templateId: z.string().max(64), subjectType: SubjectTypeSchema, subjectId: z.string().max(64) }));
    const facts = await assertSubjectVisible(c, body.subjectType, body.subjectId);
    const template = await loadTemplate(c.env.DB, body.templateId);
    if (template.archived_at) throw new AppError(409, "archived", "That template has been archived.");
    const actor = c.get("user");
    const values = await mergeValuesFor(c.env.DB, facts, actor.name || actor.email);
    const route = await routeFromTemplate(c.env.DB, template.default_route, facts.signer, facts.info.ownerId);
    const id = newId();
    const at = nowIso();
    await c.env.DB.batch([
      c.env.DB.prepare(
        `INSERT INTO documents (id, template_version_id, subject_type, subject_id, title, type_label, body_markdown, route_draft, options, created_at, updated_at, created_by, updated_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).bind(
        id,
        template.version_id,
        body.subjectType,
        body.subjectId,
        `${template.name} for ${facts.info.name}`.slice(0, 200),
        template.type_label,
        fillMergeFields(template.body_markdown, values),
        JSON.stringify(route),
        template.options,
        at,
        at,
        actor.id,
        actor.id,
      ),
      auditStatement(c.env.DB, { actorId: actor.id, action: "document.created", objectType: "document", objectId: id, detail: { templateId: template.id, version: template.current_version } }),
    ]);
    return c.json(await fullJson(c, await loadDocument(c.env.DB, id), facts.info.name), 201);
  })

  .get("/:id", async (c) => {
    const { doc, subjectName } = await visibleDocument(c);
    return c.json(await fullJson(c, doc, subjectName));
  })

  .put("/:id", DOCUMENT_SENDERS, async (c) => {
    const body = await parseJson(c, DraftBody, DRAFT_JSON_BYTES);
    const { doc, subjectName } = await visibleDocument(c);
    if (doc.status !== "draft") throw new AppError(409, "not_draft", "Only a draft can be edited.");
    const actor = c.get("user");
    const update = await c.env.DB.prepare(
      "UPDATE documents SET title = ?, body_markdown = ?, route_draft = ?, version = version + 1, updated_at = ?, updated_by = ? WHERE id = ? AND status = 'draft' AND version = ?",
    )
      .bind(body.title, body.body, JSON.stringify(body.route), nowIso(), actor.id, doc.id, body.version)
      .run();
    if (update.meta.changes !== 1) throw new AppError(409, "stale", "This document changed since you opened it. Reload and try again.");
    return c.json(await fullJson(c, await loadDocument(c.env.DB, doc.id), subjectName));
  })

  .delete("/:id", DOCUMENT_SENDERS, async (c) => {
    const { doc } = await visibleDocument(c);
    // Only a draft that was never sent: anything with a trail is kept (void it instead).
    const sentBefore = await c.env.DB.prepare("SELECT 1 FROM doc_events WHERE document_id = ? LIMIT 1").bind(doc.id).first();
    if (doc.status !== "draft" || sentBefore) throw new AppError(409, "not_deletable", "Only a draft that was never sent can be deleted.");
    await c.env.DB.batch([
      c.env.DB.prepare("DELETE FROM documents WHERE id = ? AND status = 'draft'").bind(doc.id),
      auditStatement(c.env.DB, { actorId: c.get("user").id, action: "document.deleted", objectType: "document", objectId: doc.id, detail: { title: doc.title } }),
    ]);
    return c.json({ ok: true });
  })

  .get("/:id/preview", async (c) => {
    const { doc } = await visibleDocument(c);
    const html = renderDocumentHtml(await documentView(c.env, doc), { markMissing: doc.status === "draft" });
    return new Response(html, { headers: PREVIEW_HEADERS });
  })

  .post("/:id/send", DOCUMENT_SENDERS, async (c) => {
    const { version } = await parseJson(c, z.object({ version: z.number().int().min(1) }));
    const { subjectName } = await visibleDocument(c);
    // Admins and Managers set templates' approval steps, so they may also change them on one document.
    const user = c.get("user");
    const mayChangeApproval = hasAnyRole(user, "admin", "manager");
    return c.json(await fullJson(c, await sendDocument(c.env, c.req.param("id"), version, user.id, mayChangeApproval), subjectName));
  })

  // Approvers act on what's waiting for them whatever their role, like invoice approval.
  .post("/:id/approve", async (c) => {
    const { note } = await parseJson(c, z.object({ note: z.string().trim().max(1000).default("") }));
    const { subjectName } = await visibleDocument(c);
    const user = c.get("user");
    return c.json(await fullJson(c, await approveDocument(c.env, c.req.param("id"), user, note), subjectName));
  })
  .post("/:id/return", async (c) => {
    const { note } = await parseJson(c, z.object({ note: z.string().trim().min(1).max(1000) }));
    const { subjectName } = await visibleDocument(c);
    const user = c.get("user");
    return c.json(await fullJson(c, await returnDocument(c.env, c.req.param("id"), user, note), subjectName));
  })

  .post("/:id/remind", DOCUMENT_SENDERS, async (c) => {
    const { doc, subjectName } = await visibleDocument(c);
    const count = await remindDocument(c.env, doc, c.get("user").id);
    return c.json({ ...(await fullJson(c, await loadDocument(c.env.DB, doc.id), subjectName)), reminded: count });
  })
  .post("/:id/void", DOCUMENT_SENDERS, async (c) => {
    const { subjectName } = await visibleDocument(c);
    return c.json(await fullJson(c, await voidDocument(c.env, c.req.param("id"), c.get("user").id), subjectName));
  })

  /** The signed PDF once complete, else the original sent copy. Read from R2; never rendered here. */
  .get("/:id/pdf", async (c) => {
    const { doc } = await visibleDocument(c);
    const key = doc.final_key ?? doc.original_key;
    const object = key ? await c.env.FILES.get(key) : null;
    if (!object) throw new AppError(404, "no_pdf", "The PDF isn't ready yet.");
    const name = `${doc.title.replace(/[^A-Za-z0-9 ._-]/g, "").trim().replace(/\s+/g, "-") || "document"}${doc.final_key ? "-signed" : ""}.pdf`;
    return new Response(object.body, {
      headers: { "Content-Type": "application/pdf", "Content-Disposition": `attachment; filename="${name}"`, "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" },
    });
  });
