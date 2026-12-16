import { hasAnyRole, worksDeals } from "../auth/roles";
import type { Context } from "hono";
import { Hono } from "hono";
import { z } from "zod";
import { auditStatement } from "../audit";
import { requireRole, requireUser } from "../auth/require-user";
import { type RecordTable, canSeeRecord, ownerScope, relatedScope } from "../crm/visibility";
import {
  type OnCompleteDetail,
  actionableApproval,
  approveDocument,
  colleaguesWithoutAccess,
  completionTaskSubject,
  documentView,
  outsideMailCount,
  remindDocument,
  reopenDeclinedDocument,
  returnDocument,
  sendDocument,
  voidDocument,
} from "../documents/flow";
import { fillMergeFields, remainingPlaceholders } from "../documents/merge";
import { paperBodyHtml, renderDocumentHtml } from "../documents/render";
import {
  type DocRouteSummaryRow,
  type DocumentRow,
  type RouteDraftRow,
  type SubjectType,
  documentJson,
  documentPhase,
  loadDocRouteSummaries,
  loadDocRouteSummary,
  loadDocument,
  mergeValuesFor,
  parseOptions,
  parseRouteDraft,
  signerJobTitles,
  factsSeenBy,
  subjectFacts,
} from "../documents/repo";
import { dataUrl } from "../invoices/images";
import { giveBackUnlessCommitted, takeSend } from "../email/send-allowance";
import { AppError } from "../lib/errors";
import { newId } from "../lib/ids";
import { nowIso } from "../lib/time";
import { currentStep, openRows } from "../routing/engine";
import { jsonCapForText, parseJson } from "../lib/validate";
import type { AppEnv, Role } from "../types";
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

/**
 * This copy's own settings, from the draft's side panel: the seal, reminders and what happens once everyone
 * has signed. They start as the template's (copied at creation) and the sender may change them per copy.
 */
const DraftOptionsSchema = z.object({
  remindEveryDays: z.number().int().min(0).max(30),
  needsSeal: z.boolean(),
  onComplete: z.object({ stageId: z.string().max(64).nullable().optional(), createTask: z.boolean().optional(), offerInvoice: z.boolean().optional() }),
});

const DraftBody = z.object({
  version: z.number().int().min(1),
  title: z.string().trim().min(1).max(200),
  body: z.string().max(100_000),
  route: z.array(RouteRowSchema).max(20),
  // Optional so older clients (and tests) that only save text and route keep working.
  options: DraftOptionsSchema.optional(),
});

type SubjectFacts = Awaited<ReturnType<typeof subjectFacts>>;

const SUBJECT_TABLE: Record<SubjectType, RecordTable> = { lead: "leads", contact: "contacts", deal: "deals" };

async function assertSubjectVisible(c: Context<AppEnv>, type: SubjectType, id: string): Promise<SubjectFacts> {
  const facts = await subjectFacts(c.env.DB, type, id);
  // Deals, contacts and companies also count deal teams (src/crm/visibility.ts); a missing subject already threw.
  if (!(await canSeeRecord(c.env.DB, await ownerScope(c), SUBJECT_TABLE[type], id))) throw new AppError(404, "not_found", "Not found.");
  return factsSeenBy(c.env.DB, facts, await relatedScope(c));
}

/**
 * The document and its record's facts, or 404 when the record is hidden from the reader. With `allowNamedApprover`,
 * an approver the open step names may open it all the same (to read, approve or return it): the rule chose them.
 */
async function visibleDocument(c: Context<AppEnv>, allowNamedApprover = false): Promise<{ doc: DocumentRow; subjectName: string; facts: SubjectFacts }> {
  const doc = await loadDocument(c.env.DB, c.req.param("id")!);
  const userId = c.get("user").id;
  const named = allowNamedApprover && (await actionableApproval(c.env.DB, doc, userId))?.user_id === userId;
  const facts = named ? await factsSeenBy(c.env.DB, await subjectFacts(c.env.DB, doc.subject_type, doc.subject_id), await relatedScope(c)) : await assertSubjectVisible(c, doc.subject_type, doc.subject_id);
  return { doc, subjectName: facts.info.name, facts };
}

/**
 * Whether a copy's signature carries the company seal is the template's rule, set by Admins and Managers (the
 * template editors, doc-templates.ts). Only they may change it on one copy; for anyone else the copy keeps the
 * value it has, which is the template's unless an Admin or Manager changed it here.
 */
function keepSealUnlessTemplateEditor<T extends { needsSeal: boolean }>(actor: { roles: readonly Role[] }, requested: T, doc: DocumentRow): T {
  if (hasAnyRole(actor, "admin", "manager")) return requested;
  return { ...requested, needsSeal: parseOptions(doc.options).needsSeal };
}

/**
 * "Move the deal to" on completion moves a deal as POST /api/deals/:id/stage would, which only people who work deals
 * may do (requireWriter). Anyone else keeps the stage the copy has, from its template or a deal worker's edit.
 */
function assertStageMoveAllowed(actor: { roles: readonly Role[] }, requestedStageId: string | null | undefined, doc: DocumentRow): void {
  const current = parseOptions(doc.options).onComplete.stageId ?? null;
  if ((requestedStageId ?? null) !== current && !worksDeals(actor.roles)) {
    throw new AppError(403, "forbidden", "Only people who work deals can change the stage a document moves its deal to.");
  }
}

/** A stage picked for "Move the deal to" must be a live stage; completion checks again before moving. */
async function assertLiveStage(db: D1Database, stageId: string | null | undefined): Promise<void> {
  if (!stageId) return;
  const stage = await db.prepare("SELECT 1 FROM stages WHERE id = ? AND archived_at IS NULL").bind(stageId).first();
  if (!stage) throw new AppError(400, "bad_stage", "That stage no longer exists. Pick another.");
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

/** Role names as the app shows them, for the tracker's second line. */
const ROLE_WORD: Record<Role, string> = { admin: "Admin", manager: "Manager", sales: "Sales", accounts: "Accounts", viewer: "Viewer" };

/** The live route for the tracker: each row with when it was emailed, opened and acted on. */
async function trackerJson(db: D1Database, doc: DocumentRow, route: DocRouteSummaryRow[]) {
  const events = await db
    .prepare("SELECT recipient_id, kind, at FROM doc_events WHERE document_id = ? AND recipient_id IS NOT NULL AND at >= ?")
    .bind(doc.id, doc.sent_at ?? "")
    .all<{ recipient_id: string; kind: string; at: string }>();
  const first = (id: string, kind: string) => events.results.find((e) => e.recipient_id === id && e.kind === kind)?.at ?? null;
  const userIds = [...new Set(route.map((r) => r.user_id).filter((id): id is string => id !== null))];
  const roles = new Map<string, string>();
  if (userIds.length) {
    const { results } = await db
      .prepare(`SELECT id, role FROM users WHERE id IN (${userIds.map(() => "?").join(", ")})`)
      .bind(...userIds)
      .all<{ id: string; role: Role }>();
    for (const u of results) roles.set(u.id, ROLE_WORD[u.role]);
  }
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
    // The name they typed, for the paper's signature block (the drawn image stays in the PDF only).
    typedName: r.typed_name,
    // About this person, for the route card's second line (the mock's "Legal, Acme Labs"): our people's role.
    roleLabel: r.user_id ? (roles.get(r.user_id) ?? null) : null,
    notifiedAt: first(r.id, "sent"),
    viewedAt: first(r.id, "viewed"),
  }));
}

const userName = async (db: D1Database, id: string | null) => {
  if (!id) return null;
  const user = await db.prepare("SELECT name, email FROM users WHERE id = ?").bind(id).first<{ name: string; email: string }>();
  return user ? user.name || user.email : null;
};

/** The template a copy was made from, so the draft's Template picker can show it. */
async function templateIdOf(db: D1Database, doc: DocumentRow): Promise<string | null> {
  if (!doc.template_version_id) return null;
  const row = await db.prepare("SELECT template_id FROM doc_template_versions WHERE id = ?").bind(doc.template_version_id).first<{ template_id: string }>();
  return row?.template_id ?? null;
}

/** On a draft an approver returned: who returned it and their note, for the side panel's notice. */
async function returnedNote(db: D1Database, route: DocRouteSummaryRow[]): Promise<{ by: string; note: string } | null> {
  const row = route.find((r) => r.status === "returned");
  if (!row) return null;
  return { by: (await userName(db, row.acted_by)) ?? (row.name || "An approver"), note: row.note };
}

/** On a declined document sent again: who declined it and their reason, for the side panel's notice. */
function declinedNote(route: DocRouteSummaryRow[]): { by: string; note: string } | null {
  const row = route.find((r) => r.status === "declined");
  return row ? { by: row.name || row.email, note: row.note } : null;
}

/**
 * The seal on a completed copy's paper, only when completion actually applied it (audited then), and the very
 * seal it applied: the audit row records its key, so replacing the seal later doesn't change old papers.
 * Staff who can open the document can already download the signed PDF that carries it.
 */
async function appliedSealImage(env: Env, doc: DocumentRow): Promise<string | null> {
  if (doc.status !== "completed") return null;
  const applied = await env.DB.prepare("SELECT at, detail FROM audit_log WHERE object_type = 'document' AND object_id = ? AND action = 'document.seal_applied' LIMIT 1")
    .bind(doc.id)
    .first<{ at: string; detail: string }>();
  if (!applied) return null;
  const recordedKey = (JSON.parse(applied.detail || "{}") as { sealKey?: string }).sealKey;
  const sealKey = recordedKey ?? (await sealKeyInEffectAt(env.DB, applied.at));
  const object = sealKey ? await env.FILES.get(sealKey) : null;
  return object ? dataUrl("image/png", await object.arrayBuffer()) : null;
}

/**
 * For copies sealed before `document.seal_applied` recorded the key: the seal that was current when the seal was
 * applied, from the latest seal upload or removal audited up to then (billing.ts writes both, and uploads record
 * the R2 key; replaced seal files are never deleted from R2). Null when no upload is on record by then, or the
 * seal had been removed: the paper then shows no seal rather than today's, and the signed PDF stays the record.
 */
async function sealKeyInEffectAt(db: D1Database, at: string): Promise<string | null> {
  const latest = await db
    .prepare(
      `SELECT action, detail FROM audit_log
        WHERE object_type = 'settings' AND action IN ('billing.seal_uploaded', 'billing.seal_removed') AND at <= ?
        ORDER BY at DESC, id DESC LIMIT 1`,
    )
    .bind(at)
    .first<{ action: string; detail: string }>();
  if (latest?.action !== "billing.seal_uploaded") return null;
  return (JSON.parse(latest.detail || "{}") as { key?: string }).key ?? null;
}

type AfterCompletionItem =
  | { kind: "emailed"; names: string[]; at: string }
  | { kind: "stage"; from: string | null; to: string; at: string }
  | { kind: "task"; owner: string | null; subject: string; at: string };

/**
 * "What happened next" on a completed copy: the final email, and what completion did to the deal, read from the
 * document's own `document.on_complete` audit rows (flow.ts runOnComplete). Copies completed before those rows
 * were written fall back to the deal's and the task's own audit rows (legacyOnComplete).
 */
async function afterCompletion(db: D1Database, doc: DocumentRow, route: DocRouteSummaryRow[]): Promise<AfterCompletionItem[]> {
  if (doc.status !== "completed" || !doc.final_sha256) return [];
  const emailed = await db
    .prepare("SELECT detail FROM audit_log WHERE object_type = 'document' AND object_id = ? AND action = 'document.final_emailed' ORDER BY at DESC, id DESC LIMIT 1")
    .bind(doc.id)
    .first<{ detail: string }>();
  // With no recorded list (completed before it was kept, or its write failed), show the signers and Copies the
  // completion would have chosen: never a colleague who is inactive or can't see the record.
  const rowIds = emailed ? new Set((JSON.parse(emailed.detail) as { rowIds?: string[] }).rowIds ?? []) : null;
  const gone = rowIds ? new Set<string>() : await colleaguesWithoutAccess(db, doc, route.map((r) => r.user_id));
  const chosen = (r: DocRouteSummaryRow) => (rowIds ? rowIds.has(r.id) : (r.role === "sign" || r.role === "copy") && !(r.user_id && gone.has(r.user_id)));
  const names = [...new Set(route.filter(chosen).map((r) => r.name || r.email))];
  const items: AfterCompletionItem[] = [{ kind: "emailed", names, at: doc.completed_at ?? doc.updated_at }];
  const { results } = await db
    .prepare("SELECT at, detail FROM audit_log WHERE object_type = 'document' AND object_id = ? AND action = 'document.on_complete' ORDER BY at, id")
    .bind(doc.id)
    .all<{ at: string; detail: string }>();
  const recorded = results.map((row) => ({ at: row.at, detail: JSON.parse(row.detail) as OnCompleteDetail }));
  const done = recorded.length > 0 ? recorded : await legacyOnComplete(db, doc);
  const stageIds = done.flatMap(({ detail }) => (detail.kind === "stage" ? [detail.fromStageId, detail.stageId] : []));
  const userIds = done.flatMap(({ detail }) => (detail.kind === "task" ? [detail.ownerId] : []));
  const [stages, users] = await Promise.all([namesById(db, "stages", stageIds), namesById(db, "users", userIds)]);
  for (const { at, detail } of done) {
    if (detail.kind === "stage") items.push({ kind: "stage", from: detail.fromStageId ? (stages.get(detail.fromStageId) ?? null) : null, to: stages.get(detail.stageId) ?? "", at });
    else items.push({ kind: "task", owner: detail.ownerId ? (users.get(detail.ownerId) ?? null) : null, subject: detail.subject, at });
  }
  return items;
}

/** Completion does at most one stage move and one task, so a handful of rows is plenty. */
const LEGACY_ON_COMPLETE_LIMIT = 10;

/**
 * What completion did, for copies completed before `document.on_complete` rows existed: the deal's
 * `deal.stage_changed` row and the task's `activity.created` row that name this document. Read through the
 * (object_type, object_id) index on the deal and on the deal's tasks (activities are never deleted), not by
 * searching every audit row's detail. Only deals get these (runOnComplete).
 */
async function legacyOnComplete(db: D1Database, doc: DocumentRow): Promise<{ at: string; detail: OnCompleteDetail }[]> {
  if (doc.subject_type !== "deal") return [];
  const { results } = await db
    .prepare(
      `SELECT action, at, detail FROM audit_log
        WHERE object_type = 'deal' AND object_id = ?1 AND action = 'deal.stage_changed' AND json_extract(detail, '$.documentId') = ?2
       UNION ALL
       SELECT action, at, detail FROM audit_log
        WHERE object_type = 'activity' AND object_id IN (SELECT id FROM activities WHERE deal_id = ?1 AND type = 'task')
          AND action = 'activity.created' AND json_extract(detail, '$.documentId') = ?2
       ORDER BY at LIMIT ${LEGACY_ON_COMPLETE_LIMIT}`,
    )
    .bind(doc.subject_id, doc.id)
    .all<{ action: string; at: string; detail: string }>();
  return results.map((row) => {
    const detail = JSON.parse(row.detail) as { stageId?: string; fromStageId?: string | null; ownerId?: string | null; subject?: string };
    const mapped: OnCompleteDetail =
      row.action === "deal.stage_changed"
        ? { kind: "stage", fromStageId: detail.fromStageId ?? null, stageId: detail.stageId ?? "" }
        : { kind: "task", ownerId: detail.ownerId ?? null, subject: detail.subject ?? "" };
    return { at: row.at, detail: mapped };
  });
}

/** Display names for a few stage or user ids in one query: a stage's name; a user's name, else their email. */
async function namesById(db: D1Database, table: "stages" | "users", ids: (string | null)[]): Promise<Map<string, string>> {
  const wanted = [...new Set(ids.filter((id): id is string => id !== null))];
  if (wanted.length === 0) return new Map();
  const nameSql = table === "users" ? "CASE WHEN name != '' THEN name ELSE email END" : "name";
  const { results } = await db
    .prepare(`SELECT id, ${nameSql} AS name FROM ${table} WHERE id IN (SELECT value FROM json_each(?))`)
    .bind(JSON.stringify(wanted))
    .all<{ id: string; name: string }>();
  return new Map(results.map((r) => [r.id, r.name]));
}

/** For the draft's "Create a task for X: …" line: the deal owner gets the task, else the sender. */
async function completionTaskPreview(db: D1Database, doc: DocumentRow, facts: SubjectFacts, viewerName: string) {
  if (doc.subject_type !== "deal" || doc.status !== "draft") return null;
  return { owner: (await userName(db, facts.info.ownerId)) ?? viewerName, subject: completionTaskSubject(doc.title) };
}

async function fullJson(c: Context<AppEnv>, doc: DocumentRow, facts: SubjectFacts) {
  const db = c.env.DB;
  const viewer = c.get("user");
  const viewerName = viewer.name || viewer.email;
  const isDraft = doc.status === "draft";
  const [senderName, route, templateId, canApprove] = await Promise.all([
    userName(db, doc.sender_id),
    loadDocRouteSummary(db, doc.id),
    templateIdOf(db, doc),
    actionableApproval(db, doc, viewer.id).then((row) => row !== null),
  ]);
  // A draft's preview fills its fields the way Send will; the viewer stands in for {{sender.name}}.
  const fieldValues = isDraft ? await mergeValuesFor(db, facts, viewerName) : null;
  const missing = fieldValues ? remainingPlaceholders(fillMergeFields(doc.body_markdown, fieldValues)) : undefined;
  const signerEmails = (isDraft ? parseRouteDraft(doc.route_draft) : route).filter((r) => r.role === "sign").map((r) => r.email);
  return {
    document: documentJson(doc, { subjectName: facts.info.name, senderName, phase: documentPhase(doc.status, route), missing }),
    tracker: isDraft ? [] : await trackerJson(db, doc, route),
    canApprove,
    templateId,
    bodyHtml: paperBodyHtml(doc.title, doc.body_markdown, fieldValues),
    /** A draft's deal has products: an unfilled {{deal.products}} is then misplaced, not empty. */
    dealHasProducts: Boolean(fieldValues?.["deal.products"]),
    returned: isDraft ? await returnedNote(db, route) : null,
    declined: isDraft ? declinedNote(route) : null,
    completionTask: await completionTaskPreview(db, doc, facts, viewerName),
    sealImage: await appliedSealImage(c.env, doc),
    afterCompletion: await afterCompletion(db, doc, route),
    /** Signers' job titles by lowercase email, for the paper's signature block. */
    signerTitles: Object.fromEntries(await signerJobTitles(db, signerEmails, await ownerScope(c))),
  };
}

/**
 * Where a document out for signing stands, for the one-line summary on a record ("Waiting for Hank Scorpio,
 * step 2 of 3"). Null for drafts and finished documents. Steps are counted by position, so the numbers read
 * 1..N even if stored steps ever had gaps.
 */
function routeProgress(doc: DocumentRow, route: readonly DocRouteSummaryRow[]): { waitingFor: string[]; step: number; steps: number } | null {
  if (doc.status !== "sent" && doc.status !== "partially_signed") return null;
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
    // Live copies need their route to tell "Waiting for approval" from "Signing" and to say whose turn it is:
    // every live copy's route in one query, each read once for both.
    const live = results.filter((d) => d.status === "sent" || d.status === "partially_signed");
    const routes = await loadDocRouteSummaries(c.env.DB, live.map((d) => d.id));
    const documents = results.map((d) => {
      const route = routes.get(d.id);
      const phase = route ? documentPhase(d.status, route) : null;
      return { ...documentJson(d, { subjectName: facts.info.name, phase }), progress: route ? routeProgress(d, route) : null };
    });
    return c.json({ documents });
  })

  .post("/", DOCUMENT_SENDERS, async (c) => {
    const body = await parseJson(c, z.object({ templateId: z.string().max(64), subjectType: SubjectTypeSchema, subjectId: z.string().max(64) }));
    const facts = await assertSubjectVisible(c, body.subjectType, body.subjectId);
    const template = await loadTemplate(c.env.DB, body.templateId);
    if (template.archived_at) throw new AppError(409, "archived", "That template has been archived.");
    const actor = c.get("user");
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
        // The template's text as it is, {{fields}} and all: the preview shows what each will be, and Send
        // fills them (flow.ts sendDocument). The mock's editor shows the fields, not the filled values.
        template.body_markdown,
        JSON.stringify(route),
        template.options,
        at,
        at,
        actor.id,
        actor.id,
      ),
      auditStatement(c.env.DB, { actorId: actor.id, action: "document.created", objectType: "document", objectId: id, detail: { templateId: template.id, version: template.current_version } }),
    ]);
    return c.json(await fullJson(c, await loadDocument(c.env.DB, id), facts), 201);
  })

  .get("/:id", async (c) => {
    const { doc, facts } = await visibleDocument(c, true);
    return c.json(await fullJson(c, doc, facts));
  })

  .put("/:id", DOCUMENT_SENDERS, async (c) => {
    const body = await parseJson(c, DraftBody, DRAFT_JSON_BYTES);
    const { doc, facts } = await visibleDocument(c);
    if (doc.status !== "draft") throw new AppError(409, "not_draft", "Only a draft can be edited.");
    await assertLiveStage(c.env.DB, body.options?.onComplete.stageId);
    const actor = c.get("user");
    if (body.options) assertStageMoveAllowed(actor, body.options.onComplete.stageId, doc);
    const options = body.options ? JSON.stringify(keepSealUnlessTemplateEditor(actor, body.options, doc)) : doc.options;
    const update = await c.env.DB.prepare(
      "UPDATE documents SET title = ?, body_markdown = ?, route_draft = ?, options = ?, version = version + 1, updated_at = ?, updated_by = ? WHERE id = ? AND status = 'draft' AND version = ?",
    )
      .bind(body.title, body.body, JSON.stringify(body.route), options, nowIso(), actor.id, doc.id, body.version)
      .run();
    if (update.meta.changes !== 1) throw new AppError(409, "stale", "This document changed since you opened it. Reload and try again.");
    return c.json(await fullJson(c, await loadDocument(c.env.DB, doc.id), facts));
  })

  /**
   * The draft's Template picker: starts this copy again from another template (its text, route and options,
   * except that only Admins and Managers take the template's seal choice, as on a save), keeping the copy's id. Guarded by version like a save, so it can't overwrite edits made meanwhile.
   */
  .post("/:id/template", DOCUMENT_SENDERS, async (c) => {
    const body = await parseJson(c, z.object({ version: z.number().int().min(1), templateId: z.string().max(64) }));
    const { doc, facts } = await visibleDocument(c);
    if (doc.status !== "draft") throw new AppError(409, "not_draft", "Only a draft can be edited.");
    const template = await loadTemplate(c.env.DB, body.templateId);
    if (template.archived_at) throw new AppError(409, "archived", "That template has been archived.");
    const route = await routeFromTemplate(c.env.DB, template.default_route, facts.signer, facts.info.ownerId);
    const actor = c.get("user");
    const at = nowIso();
    const [update] = await c.env.DB.batch([
      c.env.DB.prepare(
        `UPDATE documents SET template_version_id = ?, title = ?, type_label = ?, body_markdown = ?, route_draft = ?, options = ?, version = version + 1, updated_at = ?, updated_by = ?
          WHERE id = ? AND status = 'draft' AND version = ?`,
      ).bind(
        template.version_id,
        `${template.name} for ${facts.info.name}`.slice(0, 200),
        template.type_label,
        template.body_markdown,
        JSON.stringify(route),
        // Re-applying a template must not undo a Manager's seal choice on this copy (see keepSealUnlessTemplateEditor).
        JSON.stringify(keepSealUnlessTemplateEditor(actor, parseOptions(template.options), doc)),
        at,
        actor.id,
        doc.id,
        body.version,
      ),
      c.env.DB.prepare("INSERT INTO audit_log (id, at, actor_id, action, object_type, object_id, detail) SELECT ?, ?, ?, 'document.template_changed', 'document', ?, ? WHERE changes() = 1").bind(
        newId(),
        at,
        actor.id,
        doc.id,
        JSON.stringify({ templateId: template.id, version: template.current_version }),
      ),
    ]);
    if (update!.meta.changes !== 1) throw new AppError(409, "stale", "This document changed since you opened it. Reload and try again.");
    return c.json(await fullJson(c, await loadDocument(c.env.DB, doc.id), facts));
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
    const { doc, facts } = await visibleDocument(c, true);
    const view = await documentView(c.env, doc);
    if (doc.status === "draft") {
      // Filled as Send would fill it, so only what nothing fills stays marked.
      const viewer = c.get("user");
      view.bodyMarkdown = fillMergeFields(doc.body_markdown, await mergeValuesFor(c.env.DB, facts, viewer.name || viewer.email));
    }
    const html = renderDocumentHtml(view, { markMissing: doc.status === "draft" });
    return new Response(html, { headers: PREVIEW_HEADERS });
  })

  .post("/:id/send", DOCUMENT_SENDERS, async (c) => {
    const { version } = await parseJson(c, z.object({ version: z.number().int().min(1) }));
    const { doc, facts } = await visibleDocument(c);
    // Admins and Managers set templates' approval steps, so they may also change them on one document.
    const user = c.get("user");
    const mayChangeApproval = hasAnyRole(user, "admin", "manager");
    // One send per address that gets mail from this Send: each signer's request and each signed copy at the end.
    // The version is checked first, so the route counted is the route sendDocument sends (it checks it again).
    if (doc.version !== version) throw new AppError(409, "stale", "This document changed since you opened it. Reload and try again.");
    const giveBack = await takeSend(c.env.DB, user.id, "document", newId(), outsideMailCount(parseRouteDraft(doc.route_draft)));
    let sent;
    try {
      sent = await sendDocument(c.env, c.req.param("id"), version, user.id, mayChangeApproval);
    } catch (error) {
      // The Send bumps the version, so a draft still at the version read is one this Send never changed.
      await giveBackUnlessCommitted(error, giveBack, async () => {
        const now = await c.env.DB.prepare("SELECT status, version FROM documents WHERE id = ?").bind(doc.id).first<{ status: string; version: number }>();
        return now?.status === "draft" && now.version === version;
      });
      throw error;
    }
    return c.json(await fullJson(c, sent, facts));
  })

  // Approvers act on what's waiting for them whatever their role, like invoice approval.
  .post("/:id/approve", async (c) => {
    const { note } = await parseJson(c, z.object({ note: z.string().trim().max(1000).default("") }));
    const { facts } = await visibleDocument(c, true);
    const user = c.get("user");
    return c.json(await fullJson(c, await approveDocument(c.env, c.req.param("id"), user, note), facts));
  })
  .post("/:id/return", async (c) => {
    const { note } = await parseJson(c, z.object({ note: z.string().trim().min(1).max(1000) }));
    const { facts } = await visibleDocument(c, true);
    const user = c.get("user");
    return c.json(await fullJson(c, await returnDocument(c.env, c.req.param("id"), user, note), facts));
  })

  .post("/:id/remind", DOCUMENT_SENDERS, async (c) => {
    const { doc, facts } = await visibleDocument(c);
    const count = await remindDocument(c.env, doc, c.get("user").id, (n) => takeSend(c.env.DB, c.get("user").id, "document_reminder", newId(), n));
    return c.json({ ...(await fullJson(c, await loadDocument(c.env.DB, doc.id), facts)), reminded: count });
  })
  .post("/:id/send-again", DOCUMENT_SENDERS, async (c) => {
    const { facts } = await visibleDocument(c);
    return c.json(await fullJson(c, await reopenDeclinedDocument(c.env, c.req.param("id"), c.get("user").id), facts));
  })
  .post("/:id/void", DOCUMENT_SENDERS, async (c) => {
    const { facts } = await visibleDocument(c);
    return c.json(await fullJson(c, await voidDocument(c.env, c.req.param("id"), c.get("user").id), facts));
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
