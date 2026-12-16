import { auditStatement } from "../audit";
import type { Role } from "../types";
import { emitSafely } from "../events";
import { type RecordTable, peopleWhoCanSee, relatedScopeOfUser } from "../crm/visibility";
import { DEFAULT_PROFILE_ID_SQL } from "../invoices/billing-settings";
import { dataUrl } from "../invoices/images";
import { sha256Hex } from "../lib/crypto";
import { AfterCommitError, AppError } from "../lib/errors";
import { takeSend } from "../email/send-allowance";
import { newId } from "../lib/ids";
import { DAY, HOUR, nowIso } from "../lib/time";
import { embeddedFontCss, htmlToPdf } from "../pdf/browser";
import { compactSteps, openRows, routeState } from "../routing/engine";
import { COMPANY_NAME_KEY, getSetting } from "../settings-repo";
import { emailApprovalRequest, emailFinal, emailSender, emailSignRequest, signerToken } from "./emails";
import { fillMergeFields, remainingPlaceholders } from "./merge";
import { type CertificateEntry, type SignatureBlock, renderDocumentHtml } from "./render";
import {
  DOCUMENT_LIFETIME_DAYS,
  type DocRouteRow,
  type DocRouteSummaryRow,
  type DocumentRow,
  type RouteDraftRow,
  documentJson,
  loadDocRoute,
  loadDocRouteSummary,
  loadDocument,
  mergeValuesFor,
  parseOptions,
  parseRouteDraft,
  factsSeenBy,
  subjectFacts,
  profileForDocument,
} from "./repo";

// The life of a sent document (design §8): Send freezes the copy and writes the route; a job renders the
// original PDF and opens step 1; each approval or signature advances the route; the last one completes it and
// a second job renders the final PDF and mails it to everyone. Every step writes doc_events (append-only).

/** Queued after Send (render the original, open step 1) and on completion (render and mail the final). */
export interface DocumentJob {
  type: "document.sent" | "document.complete";
  documentId: string;
}

const LIVE = "('sent', 'partially_signed')";

async function queue(env: Env, job: DocumentJob): Promise<void> {
  await env.JOBS.send(job);
}

/**
 * The event row for the trail. Statement form, so callers can batch it with the change it records. With
 * `afterChange`, it is written only if the statement just before it in the batch changed a row: D1 has no IF
 * inside a batch, and changes() reports the previous statement.
 */
export function docEventStatement(
  db: D1Database,
  event: { documentId: string; recipientId?: string | null; kind: string; email?: string; ip?: string; userAgent?: string; typedName?: string; documentSha256?: string | null; detail?: unknown; at?: string },
  { afterChange = false } = {},
): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO doc_events (id, document_id, recipient_id, kind, email, ip, user_agent, typed_name, document_sha256, detail, at)
       SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?${afterChange ? " WHERE changes() = 1" : ""}`,
    )
    .bind(
      newId(),
      event.documentId,
      event.recipientId ?? null,
      event.kind,
      event.email ?? "",
      event.ip ?? "",
      (event.userAgent ?? "").slice(0, 300),
      event.typedName ?? "",
      event.documentSha256 ?? "",
      JSON.stringify(event.detail ?? {}),
      event.at ?? nowIso(),
    );
}

/** An audit row written only if the statement before it changed a row (see docEventStatement). */
function auditAfterChange(db: D1Database, actorId: string | null, action: string, documentId: string, detail: Record<string, unknown> = {}): D1PreparedStatement {
  return db
    .prepare("INSERT INTO audit_log (id, at, actor_id, action, object_type, object_id, detail) SELECT ?, ?, ?, ?, 'document', ?, ? WHERE changes() = 1")
    .bind(newId(), nowIso(), actorId, action, documentId, JSON.stringify(detail));
}

const emitDocument = (env: Env, type: "document.sent" | "document.signed" | "document.completed" | "document.declined", id: string, extra: Record<string, unknown> = {}) =>
  emitSafely(env, type, async () => ({ document: documentJson(await loadDocument(env.DB, id)), ...extra }));

// --- Send ----------------------------------------------------------------------------------------------

interface UserFacts {
  id: string;
  email: string;
  name: string;
  active: number;
  can_approve_documents: number;
}

async function usersById(db: D1Database, ids: string[]): Promise<Map<string, UserFacts>> {
  if (ids.length === 0) return new Map();
  const { results } = await db
    .prepare(`SELECT id, email, name, active, can_approve_documents FROM users WHERE id IN (${ids.map(() => "?").join(", ")})`)
    .bind(...ids)
    .all<UserFacts>();
  return new Map(results.map((u) => [u.id, u]));
}

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * The approvals the document's template requires, which a sender who can't edit templates (Sales, Accounts)
 * must keep: the draft's route is theirs to edit, but dropping or moving an approval would undo the rule only
 * Admins and Managers may set. Checked at send, against the template's current route, one route row per
 * template approval (a row can't stand in for two):
 * - a named approver (user:<id>) or the record's owner must be in the route as an approver themself. When the one
 *   named is the sender, can no longer approve, or the record has no owner, any other approver stands in: the step
 *   is never dropped, so unassigning the record or naming oneself can't take the approval away.
 * - any_approver is met by any approve row not already used for another step.
 * - an approval the template places before its first signer must sit before the route's first signer, so the
 *   signer never gets the document ahead of it.
 */
interface RequiredApproval {
  userId: string | null; // null: any approver
  beforeSigning: boolean;
}

const firstSignStep = (rows: { role: string; step: number }[]) => Math.min(...rows.filter((r) => r.role === "sign").map((r) => r.step));

async function requiredApprovals(db: D1Database, doc: DocumentRow, defaultRoute: { role: string; step: number; who: string }[], actorId: string): Promise<RequiredApproval[]> {
  const templateFirstSign = firstSignStep(defaultRoute);
  const approveRows = defaultRoute.filter((r) => r.role === "approve");
  const ownerId = approveRows.some((r) => r.who === "record_owner") ? (await subjectFacts(db, doc.subject_type, doc.subject_id)).info.ownerId : null;
  const named = (who: string) => (who === "record_owner" ? ownerId : who.startsWith("user:") ? who.slice(5) : null);
  const ids = [...new Set(approveRows.map((r) => named(r.who)).filter((id): id is string => id !== null))];
  const able = ids.length ? await usersById(db, ids) : new Map<string, UserFacts>();
  const out: RequiredApproval[] = [];
  for (const r of approveRows) {
    const beforeSigning = r.step < templateFirstSign;
    if (r.who === "any_approver") {
      out.push({ userId: null, beforeSigning });
      continue;
    }
    const id = named(r.who);
    const user = id ? able.get(id) : undefined;
    const canStillApprove = user !== undefined && user.active === 1 && user.can_approve_documents === 1;
    out.push({ userId: canStillApprove && id !== actorId ? id : null, beforeSigning });
  }
  return out;
}

async function assertTemplateApprovals(db: D1Database, doc: DocumentRow, route: RouteDraftRow[], actorId: string): Promise<void> {
  if (!doc.template_version_id) return;
  const template = await db
    .prepare("SELECT t.default_route FROM doc_template_versions v JOIN doc_templates t ON t.id = v.template_id WHERE v.id = ?")
    .bind(doc.template_version_id)
    .first<{ default_route: string }>();
  const defaultRoute = JSON.parse(template?.default_route ?? "[]") as { role: string; step: number; who: string }[];
  const required = await requiredApprovals(db, doc, defaultRoute, actorId);
  if (required.length === 0) return;

  const routeFirstSign = firstSignStep(route);
  const rows = route.filter((r) => r.role === "approve");
  const fits = (need: RequiredApproval, row: RouteDraftRow) =>
    (need.userId === null || row.userId === need.userId) && (!need.beforeSigning || row.step < routeFirstSign);
  if (!everyNeedGetsItsOwnRow(required, rows, fits)) {
    throw new AppError(400, "approval_required", "This template needs its approval steps. Ask a Manager or Admin to change the template.");
  }
}

/**
 * Whether each requirement can be given a different row it fits (a bipartite matching, Kuhn's augmenting
 * paths). Greedy picking is not enough: with "any approver, then sign, then Ana" and a route of "Ana, sign,
 * Ana", taking the first Ana for the named step leaves nothing early for "any approver", though giving her
 * second row to the named step meets both. Routes are a handful of rows, so the O(n·m²) search is nothing.
 */
function everyNeedGetsItsOwnRow<N, R>(needs: N[], rows: R[], fits: (need: N, row: R) => boolean): boolean {
  const rowTakenBy: (number | null)[] = rows.map(() => null);
  const place = (needIndex: number, seen: boolean[]): boolean => {
    for (let r = 0; r < rows.length; r++) {
      if (seen[r] || !fits(needs[needIndex]!, rows[r]!)) continue;
      seen[r] = true;
      const holder = rowTakenBy[r] ?? null;
      if (holder === null || place(holder, seen)) {
        rowTakenBy[r] = needIndex;
        return true;
      }
    }
    return false;
  };
  return needs.every((_, i) => place(i, rows.map(() => false)));
}

/**
 * The draft's text with every field the record can fill filled in, the sender's name being the actor's. `now` is
 * the Send's own moment, so {{valid_until}} names the day the links it writes expire.
 */
async function bodyFilledForSend(db: D1Database, doc: DocumentRow, actorId: string, now: Date): Promise<string> {
  const [allFacts, actor] = await Promise.all([
    subjectFacts(db, doc.subject_type, doc.subject_id),
    db.prepare("SELECT id, name, email, role, extra_roles FROM users WHERE id = ?").bind(actorId).first<{ id: string; name: string; email: string; role: Role; extra_roles: string | null }>(),
  ]);
  // The sender fills only what they may see: a company hidden from them stays {{client.company}} for them to type.
  const facts = actor ? await factsSeenBy(db, allFacts, await relatedScopeOfUser(db, actor)) : allFacts;
  return fillMergeFields(doc.body_markdown, await mergeValuesFor(db, facts, actor ? actor.name || actor.email : "", now));
}

/**
 * Freezes the draft and writes its route, in one batch guarded by the draft version. Blocked while any
 * {{field}} is left, without a signer, when a named approver can't approve, or (for senders who can't edit
 * templates) when the template's approval steps were taken out.
 */
export async function sendDocument(env: Env, documentId: string, version: number, actorId: string, mayChangeApproval = false): Promise<DocumentRow> {
  const doc = await loadDocument(env.DB, documentId);
  if (doc.status !== "draft") throw new AppError(409, "not_draft", "This document has already been sent.");
  if (doc.version !== version) throw new AppError(409, "stale", "This document changed since you opened it. Reload and try again.");
  // The draft keeps its {{fields}} so the preview can show where each value comes from; Send fills them
  // with the record's values as they are now, and the filled text is what gets frozen and hashed.
  const issuer = await profileForDocument(env.DB, doc);
  const now = new Date();
  const body = await bodyFilledForSend(env.DB, doc, actorId, now);
  const missing = remainingPlaceholders(body);
  if (missing.length) throw new AppError(400, "missing_fields", `Fill in ${missing.map((m) => `{{${m}}}`).join(", ")} before sending.`);

  const route = compactSteps(parseRouteDraft(doc.route_draft));
  if (!route.some((r) => r.role === "sign")) throw new AppError(400, "no_signer", "Add at least one person who signs.");
  if (!mayChangeApproval) await assertTemplateApprovals(env.DB, doc, route, actorId);
  const users = await usersById(env.DB, [...new Set(route.map((r) => r.userId).filter((id): id is string => id !== null))]);
  for (const r of route) {
    const user = r.userId ? users.get(r.userId) : undefined;
    if (r.userId && (!user || user.active !== 1)) throw new AppError(400, "bad_recipient", "Someone in the route can no longer sign in.");
    if (r.role === "approve" && user && user.can_approve_documents !== 1) throw new AppError(400, "not_an_approver", `${user.name || user.email} can't approve documents.`);
    if (r.role === "approve" && r.userId === actorId) throw new AppError(400, "self_approval", "You can't approve a document you send.");
    if (r.role !== "approve" && !EMAIL.test(user?.email ?? r.email)) throw new AppError(400, "bad_email", `${r.name || "A recipient"} needs an email address.`);
  }

  const at = now.toISOString();
  const expires = new Date(now.getTime() + DOCUMENT_LIFETIME_DAYS * DAY).toISOString();
  const guard = "EXISTS (SELECT 1 FROM documents WHERE id = ? AND status = 'sent' AND sent_at = ? AND updated_by = ?)";
  const rows = await Promise.all(
    route.map(async (r) => {
      const id = newId();
      const user = r.userId ? users.get(r.userId) : undefined;
      // Only signers get a link. Its hash is stored now; the email goes out when their step opens.
      const tokenHash = r.role === "sign" ? await sha256Hex(await signerToken(env, id)) : null;
      return { id, ...r, email: user?.email ?? r.email.trim().toLowerCase(), name: user ? user.name || user.email : r.name.trim(), tokenHash };
    }),
  );
  const statements = [
    env.DB.prepare(
      `UPDATE documents SET status = 'sent', body_markdown = ?, sent_at = ?, expires_at = ?, sender_id = ?, business_id = ?, original_key = NULL, original_sha256 = NULL,
              final_key = NULL, final_sha256 = NULL, completed_at = NULL, last_reminded_at = NULL, version = version + 1, updated_at = ?, updated_by = ?
        WHERE id = ? AND status = 'draft' AND version = ?
          -- The entity frozen on it is still the deal's (or the default, for a contact or lead): a deal moved to
          -- another profile since the body was filled refuses the Send, rather than freeze a mismatch.
          AND ? = COALESCE((SELECT business_id FROM deals WHERE id = ? AND ? = 'deal'), ${DEFAULT_PROFILE_ID_SQL})`,
    ).bind(body, at, expires, actorId, issuer.id, at, actorId, documentId, version, issuer.id, doc.subject_id, doc.subject_type),
    // Rows of an earlier round (a returned send) stay for the record, cancelled.
    env.DB.prepare(`UPDATE route_recipients SET status = 'cancelled', token_hash = NULL WHERE subject_type = 'document' AND subject_id = ? AND status = 'waiting' AND ${guard}`).bind(
      documentId,
      documentId,
      at,
      actorId,
    ),
    ...rows.map((r) =>
      env.DB.prepare(
        // A named approver who lost the right to approve or was deactivated after the checks above becomes "any
        // approver", checked as the batch commits, so the step can't wait on someone who will never act.
        `INSERT INTO route_recipients (id, subject_type, subject_id, step, role, user_id, email, name, token_hash, created_at)
         SELECT ?, 'document', ?, ?, ?, CASE WHEN ? = 'approve' THEN (SELECT id FROM users WHERE id = ? AND active = 1 AND can_approve_documents = 1 AND id != ?) ELSE ? END,
                ?, ?, ?, ? WHERE ${guard}`,
      ).bind(r.id, documentId, r.step, r.role, r.role, r.userId, actorId, r.userId, r.email, r.name, r.tokenHash, at, documentId, at, actorId),
    ),
    env.DB.prepare(`INSERT INTO doc_events (id, document_id, kind, detail, at) SELECT ?, ?, 'sent', ?, ? WHERE ${guard}`).bind(
      newId(),
      documentId,
      JSON.stringify({ by: actorId, recipients: rows.length }),
      at,
      documentId,
      at,
      actorId,
    ),
    env.DB.prepare(`INSERT INTO audit_log (id, at, actor_id, action, object_type, object_id, detail) SELECT ?, ?, ?, 'document.sent', 'document', ?, ? WHERE ${guard}`).bind(
      newId(),
      at,
      actorId,
      documentId,
      JSON.stringify({ title: doc.title, recipients: rows.length }),
      documentId,
      at,
      actorId,
    ),
  ];
  const results = await env.DB.batch(statements);
  if (results[0]!.meta.changes !== 1) throw new AppError(409, "stale", "This document changed since you opened it. Reload and try again.");
  try {
    try {
      await queue(env, { type: "document.sent", documentId });
    } catch (error) {
      // Saved and sent in the app's eyes; the cron's reminder pass opens the step if the job never ran.
      console.error(JSON.stringify({ level: "error", job: "document.sent", message: error instanceof Error ? error.message : String(error) }));
    }
    await emitDocument(env, "document.sent", documentId);
    return await loadDocument(env.DB, documentId);
  } catch (error) {
    throw new AfterCommitError(error);
  }
}

// --- After Send: original PDF, then open the step ------------------------------------------------------

async function companyName(env: Env, doc: DocumentRow): Promise<string> {
  const profile = await profileForDocument(env.DB, doc);
  return profile.legalName || profile.tradingName || (await getSetting(env.DB, COMPANY_NAME_KEY)) || env.APP_NAME;
}

/** The view every render of this document uses. */
export async function documentView(env: Env, doc: DocumentRow) {
  return { title: doc.title, typeLabel: doc.type_label, companyName: await companyName(env, doc), bodyMarkdown: doc.body_markdown };
}

/** The job after Send. Idempotent: a retry skips the render if it's done and emails nobody twice. */
export async function prepareSentDocument(env: Env, documentId: string): Promise<void> {
  let doc = await loadDocument(env.DB, documentId);
  if (doc.status !== "sent" && doc.status !== "partially_signed") return;
  if (!doc.original_sha256) {
    const [view, fontCss] = await Promise.all([documentView(env, doc), embeddedFontCss(env)]);
    const bytes = await htmlToPdf(env, renderDocumentHtml(view, { fontCss }));
    const key = `documents/${doc.id}/original-v${doc.version}.pdf`;
    const hash = await sha256Hex(bytes);
    await env.FILES.put(key, bytes, { httpMetadata: { contentType: "application/pdf" }, customMetadata: { sha256: hash } });
    await env.DB.prepare("UPDATE documents SET original_key = ?, original_sha256 = ? WHERE id = ? AND version = ? AND original_key IS NULL").bind(key, hash, doc.id, doc.version).run();
    doc = await loadDocument(env.DB, documentId);
  }
  await openCurrentStep(env, doc);
}

const SUBJECT_TABLES: Record<DocumentRow["subject_type"], RecordTable> = { lead: "leads", contact: "contacts", deal: "deals" };

/**
 * Who gets the "please approve" email for an approve row: the named person (the rule chose them, so they may open
 * it), or every document approver who can see the document's record.
 */
async function approverEmails(db: D1Database, doc: DocumentRow, row: DocRouteRow, senderId: string | null): Promise<string[]> {
  type Approver = { id: string; email: string; notify_email: number; role: Role; extra_roles: string | null };
  const columns = "id, email, notify_email, role, extra_roles";
  const query = row.user_id
    ? db.prepare(`SELECT ${columns} FROM users WHERE id = ? AND active = 1 AND can_approve_documents = 1`).bind(row.user_id)
    : db.prepare(`SELECT ${columns} FROM users WHERE can_approve_documents = 1 AND active = 1`);
  const results = (await query.all<Approver>()).results.filter((u) => u.id !== senderId && u.notify_email === 1);
  const allowed = new Set(row.user_id ? results.map((u) => u.id) : await peopleWhoCanSee(db, results, SUBJECT_TABLES[doc.subject_type], doc.subject_id));
  return results.filter((u) => allowed.has(u.id)).map((u) => u.email);
}

/**
 * Emails everyone whose step is open and hasn't been told yet. "Told" is the per-recipient `sent` event,
 * written before the email, so a retried job never mails anyone twice (a failed email is fixed by Remind).
 */
export async function openCurrentStep(env: Env, doc: DocumentRow): Promise<void> {
  if (!doc.original_sha256) return; // the job opens the step once the original exists
  for (const row of openRows(await loadDocRoute(env.DB, doc.id))) {
    const told = await env.DB.prepare(
      `INSERT INTO doc_events (id, document_id, recipient_id, kind, email, document_sha256, at)
       SELECT ?, ?, ?, 'sent', ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM doc_events WHERE recipient_id = ? AND kind = 'sent')`,
    )
      .bind(newId(), doc.id, row.id, row.email, doc.original_sha256, nowIso(), row.id)
      .run();
    if (told.meta.changes !== 1) continue;
    await tell(env, doc, row, false);
  }
}

async function tell(env: Env, doc: DocumentRow, row: DocRouteRow, reminder: boolean): Promise<void> {
  try {
    if (row.role === "sign") await emailSignRequest(env, { email: row.email, name: row.name, recipientId: row.id }, doc.title, reminder);
    else if (row.role === "approve") for (const to of await approverEmails(env.DB, doc, row, doc.sender_id)) await emailApprovalRequest(env, to, doc.title, doc.id, reminder);
  } catch (error) {
    console.error(JSON.stringify({ level: "error", job: "document.tell", message: error instanceof Error ? error.message : String(error) }));
  }
}

// --- Approve and Return (our users, in the app) --------------------------------------------------------

async function canApproveDocuments(db: D1Database, userId: string): Promise<boolean> {
  const row = await db.prepare("SELECT can_approve_documents FROM users WHERE id = ? AND active = 1").bind(userId).first<{ can_approve_documents: number }>();
  return row?.can_approve_documents === 1;
}

/**
 * The open approve row this person may act on, or null, from a route (this round's rows) and approver flag already
 * read: lists that check many documents for one person (the Approvals page) read both once. The sender never
 * approves their own. Someone who already approved in this round, or is named on another row of it, takes no "any
 * approver" row: two such rows, or a named row and an "any" row, need two people in either order. A row naming them
 * stays theirs, since the sender chose that.
 */
export function actionableApprovalIn<Row extends DocRouteSummaryRow>(doc: DocumentRow, route: readonly Row[], userId: string, userCanApprove: boolean): Row | null {
  if (doc.status !== "sent" && doc.status !== "partially_signed") return null;
  if (doc.sender_id === userId || !userCanApprove) return null;
  const open = openRows(route).filter((r) => r.role === "approve");
  const named = open.find((r) => r.user_id === userId);
  if (named) return named;
  // Named on a later row of this round: their own approval is coming there, so the "any" row needs someone else.
  const alreadyApproved = route.some((r) => r.role === "approve" && (r.acted_by === userId || (r.user_id === userId && r.status === "waiting")));
  return alreadyApproved ? null : (open.find((r) => r.user_id === null) ?? null);
}

/** The open approve row this person may act on, or null. The sender never approves their own document. */
export async function actionableApproval(db: D1Database, doc: DocumentRow, userId: string): Promise<DocRouteSummaryRow | null> {
  if (doc.status !== "sent" && doc.status !== "partially_signed") return null;
  if (doc.sender_id === userId || !(await canApproveDocuments(db, userId))) return null;
  return actionableApprovalIn(doc, await loadDocRouteSummary(db, doc.id), userId, true);
}

export async function approveDocument(env: Env, documentId: string, actor: { id: string; email: string }, note: string): Promise<DocumentRow> {
  const doc = await loadDocument(env.DB, documentId);
  const row = await actionableApproval(env.DB, doc, actor.id);
  if (!row) throw new AppError(403, "not_your_step", "This document isn't waiting for your approval.");
  const at = nowIso();
  const [update] = await env.DB.batch([
    // The check above read the route before this write: two "any approver" approvals sent at once by one person must
    // not both land.
    env.DB.prepare(
      `UPDATE route_recipients SET status = 'approved', acted_by = ?1, note = ?2, acted_at = ?3 WHERE id = ?4 AND status = 'waiting'
          AND (user_id IS NOT NULL OR NOT EXISTS (SELECT 1 FROM route_recipients o WHERE o.subject_type = 'document' AND o.subject_id = ?5
                                                    AND o.role = 'approve' AND o.created_at >= ?6
                                                    AND (o.acted_by = ?1 OR (o.user_id = ?1 AND o.status = 'waiting'))))`,
    ).bind(actor.id, note, at, row.id, documentId, doc.sent_at ?? ""),
    docEventStatement(env.DB, { documentId, recipientId: row.id, kind: "approved", email: actor.email, documentSha256: doc.original_sha256, detail: { note }, at }, { afterChange: true }),
    auditAfterChange(env.DB, actor.id, "document.approved", documentId, { step: row.step }),
  ]);
  // Only a lost race lands here (someone else took the "any approver" row, or this person's other approval went in
  // first); nothing else was written.
  if (update!.meta.changes !== 1) throw new AppError(409, "already_done", "Someone approved this step a moment ago.");
  await advance(env, documentId, actor.email);
  return loadDocument(env.DB, documentId);
}

export async function returnDocument(env: Env, documentId: string, actor: { id: string; email: string }, note: string): Promise<DocumentRow> {
  const doc = await loadDocument(env.DB, documentId);
  const row = await actionableApproval(env.DB, doc, actor.id);
  if (!row) throw new AppError(403, "not_your_step", "This document isn't waiting for your approval.");
  const at = nowIso();
  const [update] = await env.DB.batch([
    env.DB.prepare("UPDATE route_recipients SET status = 'returned', acted_by = ?, note = ?, acted_at = ? WHERE id = ? AND status = 'waiting'").bind(actor.id, note, at, row.id),
    docEventStatement(env.DB, { documentId, recipientId: row.id, kind: "returned", email: actor.email, documentSha256: doc.original_sha256, detail: { note }, at }, { afterChange: true }),
    auditAfterChange(env.DB, actor.id, "document.returned", documentId, { step: row.step }),
  ]);
  if (update!.meta.changes !== 1) throw new AppError(409, "already_done", "Someone acted on this step a moment ago.");
  await advance(env, documentId, actor.email);
  return loadDocument(env.DB, documentId);
}

// --- Advancing the route --------------------------------------------------------------------------------

/** The sender's address for notices about this document, while they are active and can still see its record. */
async function senderEmail(db: D1Database, doc: Pick<DocumentRow, "sender_id" | "subject_type" | "subject_id">): Promise<string | null> {
  if (!doc.sender_id) return null;
  const row = await db.prepare("SELECT id, email, role, extra_roles FROM users WHERE id = ? AND active = 1").bind(doc.sender_id).first<{ id: string; email: string; role: Role; extra_roles: string | null }>();
  if (!row) return null;
  return (await peopleWhoCanSee(db, [row], SUBJECT_TABLES[doc.subject_type], doc.subject_id)).length ? row.email : null;
}

const cancelWaiting = (db: D1Database, documentId: string) =>
  db.prepare("UPDATE route_recipients SET status = 'cancelled', token_hash = NULL WHERE subject_type = 'document' AND subject_id = ? AND status = 'waiting'").bind(documentId);

/**
 * After any approval, signature, Return or Decline: stop, finish, or open the next step. Each document status
 * change is guarded on the status it leaves, so two people acting at once can't both move it.
 */
export async function advance(env: Env, documentId: string, actorEmail: string): Promise<void> {
  const doc = await loadDocument(env.DB, documentId);
  const route = await loadDocRoute(env.DB, documentId);
  const state = routeState(route);
  const at = nowIso();
  // Every change below is tied to the round this call read (its sent_at): an action from a round that has since been
  // stopped, reopened and sent again must not move or cancel the new round.
  const round = doc.sent_at ?? "";

  if (state === "stopped") {
    const stopper = route.find((r) => r.status === "declined" || r.status === "returned")!;
    const declined = stopper.status === "declined";
    // Return: a draft again, a new version; sending again starts over from step 1 with a new original.
    const [update] = await env.DB.batch([
      env.DB.prepare(
        declined
          ? `UPDATE documents SET status = 'declined', version = version + 1, updated_at = ? WHERE id = ? AND status IN ${LIVE} AND sent_at = ?`
          : `UPDATE documents SET status = 'draft', version = version + 1, updated_at = ? WHERE id = ? AND status IN ${LIVE} AND sent_at = ?`,
      ).bind(at, documentId, round),
      // Only when the stop above happened, and only this round's rows.
      env.DB.prepare(
        "UPDATE route_recipients SET status = 'cancelled', token_hash = NULL WHERE subject_type = 'document' AND subject_id = ? AND status = 'waiting' AND created_at >= ? AND changes() = 1",
      ).bind(documentId, round),
    ]);
    if (update!.meta.changes !== 1) return;
    const to = await senderEmail(env.DB, doc);
    if (to) await emailSender(env, to, doc.title, documentId, declined ? "declined" : "returned", stopper.note, stopper.name || actorEmail).catch(logEmail);
    if (declined) await emitDocument(env, "document.declined", documentId, { reason: stopper.note });
    return;
  }

  if (state === "complete") {
    const [update] = await env.DB.batch([
      env.DB.prepare(`UPDATE documents SET status = 'completed', completed_at = ?, updated_at = ? WHERE id = ? AND status IN ${LIVE} AND sent_at = ?`).bind(at, at, documentId, round),
      env.DB.prepare(`INSERT INTO doc_events (id, document_id, kind, document_sha256, at) SELECT ?, ?, 'completed', ?, ? WHERE changes() = 1`).bind(newId(), documentId, doc.original_sha256 ?? "", at),
    ]);
    if (update!.meta.changes === 1) await queue(env, { type: "document.complete", documentId });
    return;
  }

  if (doc.status === "sent" && route.some((r) => r.status === "signed")) {
    await env.DB.prepare("UPDATE documents SET status = 'partially_signed', updated_at = ? WHERE id = ? AND status = 'sent' AND sent_at = ?").bind(at, documentId, round).run();
  }
  await openCurrentStep(env, await loadDocument(env.DB, documentId));
}

const logEmail = (error: unknown) => console.error(JSON.stringify({ level: "error", job: "document.email", message: error instanceof Error ? error.message : String(error) }));

// --- Completion ------------------------------------------------------------------------------------------

/** The company seal as it is now: its R2 key (recorded with the completion) and the image for the paper. */
interface SealImage {
  key: string;
  image: string;
}

async function currentSeal(env: Env, doc: DocumentRow): Promise<SealImage | null> {
  const { sealKey } = await profileForDocument(env.DB, doc);
  const object = sealKey ? await env.FILES.get(sealKey) : null;
  return sealKey && object ? { key: sealKey, image: dataUrl("image/png", await object.arrayBuffer()) } : null;
}

async function sealFor(env: Env, doc: DocumentRow, row: DocRouteRow, seal: SealImage | null): Promise<string | null> {
  if (!seal || !parseOptions(doc.options).needsSeal || !row.user_id) return null;
  const user = await env.DB.prepare("SELECT can_apply_seal FROM users WHERE id = ? AND active = 1").bind(row.user_id).first<{ can_apply_seal: number }>();
  return user?.can_apply_seal === 1 ? seal.image : null;
}

/** Every event of this round (since the latest Send), oldest first: the certificate's rows. */
async function certificateEntries(db: D1Database, doc: DocumentRow): Promise<CertificateEntry[]> {
  const { results } = await db
    .prepare("SELECT at, kind, email, ip, user_agent, typed_name, document_sha256 FROM doc_events WHERE document_id = ? AND at >= ? ORDER BY at, id")
    .bind(doc.id, doc.sent_at ?? "")
    .all<{ at: string; kind: string; email: string; ip: string; user_agent: string; typed_name: string; document_sha256: string }>();
  return results.map((r) => ({ at: r.at.replace("T", " ").slice(0, 19), kind: r.kind, email: r.email, ip: r.ip, userAgent: r.user_agent, typedName: r.typed_name, documentSha256: r.document_sha256 }));
}

/**
 * The job after the last signature: final PDF = the frozen body + a signature page + the certificate of
 * completion, rendered once and stored with its hash; then emailed to every signer and Copy recipient.
 */
export async function completeDocument(env: Env, documentId: string): Promise<void> {
  const doc = await loadDocument(env.DB, documentId);
  if (doc.status !== "completed" || doc.final_key || !doc.original_sha256) return;
  const route = await loadDocRoute(env.DB, documentId);
  const signatures: SignatureBlock[] = [];
  // Read once: every sealed signature carries the same seal, and its key is recorded below.
  const seal = parseOptions(doc.options).needsSeal ? await currentSeal(env, doc) : null;
  for (const r of route.filter((x) => x.role === "sign" && x.status === "signed")) {
    signatures.push({ name: r.name, email: r.email, typedName: r.typed_name, signedAt: (r.acted_at ?? "").replace("T", " ").slice(0, 19), image: r.signature_image, seal: await sealFor(env, doc, r, seal) });
  }
  const [view, fontCss, certificate] = await Promise.all([documentView(env, doc), embeddedFontCss(env), certificateEntries(env.DB, doc)]);
  const html = renderDocumentHtml(view, {
    fontCss,
    final: { signatures, certificate, originalSha256: doc.original_sha256, completedAt: (doc.completed_at ?? "").replace("T", " ").slice(0, 19) },
  });
  const bytes = await htmlToPdf(env, html);
  const key = `documents/${doc.id}/final-v${doc.version}.pdf`;
  const hash = await sha256Hex(bytes);
  await env.FILES.put(key, bytes, { httpMetadata: { contentType: "application/pdf" }, customMetadata: { sha256: hash } });
  const saved = await env.DB.prepare("UPDATE documents SET final_key = ?, final_sha256 = ? WHERE id = ? AND final_key IS NULL").bind(key, hash, doc.id).run();
  if (saved.meta.changes !== 1) return; // another run finished first and did the rest
  if (seal && signatures.some((s) => s.seal)) {
    // The key of the seal on this PDF: the app's paper shows this one even after the seal is replaced.
    await auditStatement(env.DB, { actorId: null, action: "document.seal_applied", objectType: "document", objectId: doc.id, detail: { sealKey: seal.key } }).run();
  }

  // A colleague named on the route who was deactivated or deleted since, or who can no longer see the record,
  // doesn't get the signed PDF.
  const goneIds = await colleaguesWithoutAccess(env.DB, doc, route.map((r) => r.user_id));
  const receiving = route.filter((r) => (r.role === "sign" || r.role === "copy") && !(r.user_id && goneIds.has(r.user_id)) && r.email);
  // Colleague rows carry the address as the user typed it and outside rows a lowercased one, so one person can show up
  // in two cases: compare addresses with ASCII letters lowercased. Only A-Z is folded, so no Unicode case mapping
  // (the Kelvin sign to "k", say) can merge two different addresses. Each address is sent to once, spelled as first seen.
  const addressKey = (email: string) => email.replace(/[A-Z]/g, (letter) => letter.toLowerCase());
  const recipientsByKey = new Map<string, string>();
  for (const r of receiving) if (!recipientsByKey.has(addressKey(r.email))) recipientsByKey.set(addressKey(r.email), r.email);
  const recipients = [...recipientsByKey.values()];
  const delivered = new Set<string>();
  for (const to of recipients) {
    await emailFinal(env, to, doc.title, bytes).then(() => delivered.add(addressKey(to)), logEmail);
  }
  // Which route rows the signed PDF went to, for the document's "after completion" list: some rows are skipped and
  // a send can fail. Row ids, not addresses: the audit log keeps no email address in clear.
  const rowIds = receiving.filter((r) => delivered.has(addressKey(r.email))).map((r) => r.id);
  await auditStatement(env.DB, { actorId: null, action: "document.final_emailed", objectType: "document", objectId: doc.id, detail: { rowIds } }).run().catch(logEmail);
  const sender = await senderEmail(env.DB, doc);
  if (sender && !delivered.has(addressKey(sender))) await emailSender(env, sender, doc.title, doc.id, "completed", "", "").catch(logEmail);
  await emitDocument(env, "document.completed", doc.id);
  await runOnComplete(env, doc);
}

/** Of these colleagues, those who are no longer active (or no longer exist) or can no longer see the document's record. */
async function colleaguesWithoutAccess(db: D1Database, doc: Pick<DocumentRow, "subject_type" | "subject_id">, ids: (string | null)[]): Promise<Set<string>> {
  const named = [...new Set(ids.filter((id): id is string => id !== null))];
  if (named.length === 0) return new Set();
  const { results } = await db
    .prepare("SELECT id, role, extra_roles FROM users WHERE active = 1 AND id IN (SELECT value FROM json_each(?))")
    .bind(JSON.stringify(named))
    .all<{ id: string; role: Role; extra_roles: string | null }>();
  const seeing = new Set(await peopleWhoCanSee(db, results, SUBJECT_TABLES[doc.subject_type], doc.subject_id));
  return new Set(named.filter((id) => !seeing.has(id)));
}

/** The task "Create a task" makes once everyone has signed; the draft's checkbox shows the same words. */
export const completionTaskSubject = (title: string) => `Follow up: ${title} is signed`;

/** What completion did to the deal, as recorded on the document for its "What happened next" list. */
export type OnCompleteDetail = { kind: "stage"; fromStageId: string | null; stageId: string } | { kind: "task"; ownerId: string | null; subject: string };

/**
 * A `document.on_complete` audit row on the document itself, beside the deal's and the task's own rows, so the
 * document page reads it through the (object_type, object_id) index instead of searching every row's detail.
 */
function onCompleteAudit(db: D1Database, documentId: string, detail: OnCompleteDetail): D1PreparedStatement {
  return auditStatement(db, { actorId: null, action: "document.on_complete", objectType: "document", objectId: documentId, detail });
}

/** Per-template actions after completion (design §8). Deals only; each is best-effort and audited. */
async function runOnComplete(env: Env, doc: DocumentRow): Promise<void> {
  if (doc.subject_type !== "deal") return;
  const { onComplete } = parseOptions(doc.options);
  const at = nowIso();
  try {
    if (onComplete.stageId) {
      // Read before the move, so the document page can say "Deal moved from A to B".
      const before = await env.DB.prepare("SELECT stage_id FROM deals WHERE id = ?").bind(doc.subject_id).first<{ stage_id: string }>();
      const moved = await env.DB.prepare(
        `UPDATE deals SET stage_id = ?, stage_entered_at = ?, version = version + 1, updated_at = ?
          WHERE id = ? AND outcome = 'open' AND archived_at IS NULL AND stage_id != ? AND EXISTS (SELECT 1 FROM stages WHERE id = ? AND archived_at IS NULL)`,
      )
        .bind(onComplete.stageId, at, at, doc.subject_id, onComplete.stageId, onComplete.stageId)
        .run();
      if (moved.meta.changes === 1) {
        const fromStageId = before?.stage_id ?? null;
        await env.DB.batch([
          auditStatement(env.DB, {
            actorId: null,
            action: "deal.stage_changed",
            objectType: "deal",
            objectId: doc.subject_id,
            detail: { stageId: onComplete.stageId, fromStageId, by: "document", documentId: doc.id },
          }),
          onCompleteAudit(env.DB, doc.id, { kind: "stage", fromStageId, stageId: onComplete.stageId }),
        ]);
      }
    }
    if (onComplete.createTask) {
      const deal = await env.DB.prepare("SELECT owner_id FROM deals WHERE id = ?").bind(doc.subject_id).first<{ owner_id: string | null }>();
      const taskId = newId();
      // With no deal owner the sender follows up, but only while they can still see the deal.
      const ownerId = deal?.owner_id ?? ((await colleaguesWithoutAccess(env.DB, doc, [doc.sender_id])).size ? null : doc.sender_id);
      const subject = completionTaskSubject(doc.title);
      await env.DB.batch([
        env.DB.prepare("INSERT INTO activities (id, type, subject, body, due_at, owner_id, deal_id, created_at, updated_at) VALUES (?, 'task', ?, '', ?, ?, ?, ?, ?)").bind(
          taskId,
          subject,
          new Date(Date.now() + DAY).toISOString(),
          ownerId,
          doc.subject_id,
          at,
          at,
        ),
        auditStatement(env.DB, { actorId: null, action: "activity.created", objectType: "activity", objectId: taskId, detail: { by: "document", documentId: doc.id, ownerId, subject } }),
        onCompleteAudit(env.DB, doc.id, { kind: "task", ownerId, subject }),
      ]);
    }
  } catch (error) {
    console.error(JSON.stringify({ level: "error", job: "document.on_complete", message: error instanceof Error ? error.message : String(error) }));
  }
}

// --- Void, remind, expire ----------------------------------------------------------------------------------

export async function voidDocument(env: Env, documentId: string, actorId: string): Promise<DocumentRow> {
  const at = nowIso();
  const [update] = await env.DB.batch([
    env.DB.prepare(`UPDATE documents SET status = 'voided', version = version + 1, updated_at = ?, updated_by = ? WHERE id = ? AND status IN ${LIVE}`).bind(at, actorId, documentId),
    env.DB.prepare(
      "UPDATE route_recipients SET status = 'cancelled', token_hash = NULL WHERE subject_type = 'document' AND subject_id = ? AND status = 'waiting' AND EXISTS (SELECT 1 FROM documents WHERE id = ? AND status = 'voided' AND updated_at = ?)",
    ).bind(documentId, documentId, at),
    env.DB.prepare("INSERT INTO doc_events (id, document_id, kind, detail, at) SELECT ?, ?, 'voided', ?, ? WHERE EXISTS (SELECT 1 FROM documents WHERE id = ? AND status = 'voided' AND updated_at = ?)").bind(
      newId(),
      documentId,
      JSON.stringify({ by: actorId }),
      at,
      documentId,
      at,
    ),
  ]);
  if (update!.meta.changes !== 1) throw new AppError(409, "not_live", "Only a document out for signing can be voided.");
  await auditStatement(env.DB, { actorId, action: "document.voided", objectType: "document", objectId: documentId }).run();
  return loadDocument(env.DB, documentId);
}

/**
 * Makes a declined document a draft again, so the sender can change it and send it once more. The declined round
 * stays on record (its rows keep their status); Send then starts a new round from step 1 with a new original,
 * as it does after a Return.
 */
export async function reopenDeclinedDocument(env: Env, documentId: string, actorId: string): Promise<DocumentRow> {
  const at = nowIso();
  const [update] = await env.DB.batch([
    env.DB.prepare("UPDATE documents SET status = 'draft', version = version + 1, updated_at = ?, updated_by = ? WHERE id = ? AND status = 'declined'").bind(at, actorId, documentId),
    auditAfterChange(env.DB, actorId, "document.reopened", documentId),
  ]);
  if (update!.meta.changes !== 1) throw new AppError(409, "not_declined", "Only a declined document can be sent again.");
  return loadDocument(env.DB, documentId);
}

/**
 * How many sends from the daily allowance one Send takes: two per signer (the request, then the signed PDF) and one per
 * copy (the signed PDF), the mail that goes to addresses the sender types. Approval requests go to our own users and
 * aren't counted.
 */
export const outsideMailCount = (route: readonly { role: string }[]): number => route.reduce((n, r) => n + (r.role === "sign" ? 2 : r.role === "copy" ? 1 : 0), 0);

/** How many sends one reminder takes: one per signer still waiting. */
export const reminderMailCount = (route: readonly DocRouteRow[]): number => openRows(route).filter((r) => r.role === "sign").length;

/** How soon after a reminder (sent by hand or on schedule) a person may send another: each one emails every open signer. */
export const MANUAL_REMIND_GAP = HOUR;

/** Claims a manual reminder in one write, so parallel clicks can't each pass a read of last_reminded_at. */
async function claimManualReminder(db: D1Database, doc: DocumentRow, at: string): Promise<void> {
  const cutoff = new Date(Date.parse(at) - MANUAL_REMIND_GAP).toISOString();
  const claim = await db.prepare("UPDATE documents SET last_reminded_at = ? WHERE id = ? AND (last_reminded_at IS NULL OR last_reminded_at <= ?)").bind(at, doc.id, cutoff).run();
  if (claim.meta.changes !== 1) throw new AppError(429, "reminded_recently", "A reminder went out in the last hour. Send another after that.");
}

/** Takes `count` outside emails from someone's allowance and returns how to give them back. */
export type TakeSends = (count: number) => Promise<() => Promise<void>>;

/** Emails everyone whose step is open again. Signers get the same link as before. */
export async function remindDocument(env: Env, doc: DocumentRow, actorId: string | null, takeSends: TakeSends): Promise<number> {
  if (doc.status !== "sent" && doc.status !== "partially_signed") throw new AppError(409, "not_live", "Only a document out for signing can be reminded.");
  if (!doc.original_sha256) {
    // The job after Send never finished (Browser Run was down): try it again instead of reminding. It renders a PDF
    // and sends nothing, so it is not charged, but it takes the reminder's slot: at most one try an hour by hand,
    // and one per reminder interval on schedule.
    const at = nowIso();
    await claimManualReminder(env.DB, doc, at);
    try {
      await queue(env, { type: "document.sent", documentId: doc.id });
    } catch (error) {
      // Nothing was queued, so the slot goes back: the sender can try again at once.
      await env.DB.prepare("UPDATE documents SET last_reminded_at = ? WHERE id = ? AND last_reminded_at = ?").bind(doc.last_reminded_at, doc.id, at).run();
      throw error;
    }
    return 0;
  }
  const at = nowIso();
  const route = await loadDocRoute(env.DB, doc.id);
  const open = openRows(route);
  // Charged for the exact route these emails go to, read once above.
  const giveBack = await takeSends(reminderMailCount(route));
  try {
    if (actorId !== null) await claimManualReminder(env.DB, doc, at);
  } catch (error) {
    await giveBack();
    throw error;
  }
  try {
    // Unlock before the email goes out, so the signer can ask for a code as soon as it arrives.
    if (actorId !== null) await unlockSignerCodes(env.DB, open);
    for (const row of open) await tell(env, doc, row, true);
  } catch (error) {
    // Nothing went out, so give the claim and the sends back: the sender can try again at once rather than in an hour.
    if (actorId !== null) await env.DB.prepare("UPDATE documents SET last_reminded_at = ? WHERE id = ? AND last_reminded_at = ?").bind(doc.last_reminded_at, doc.id, at).run();
    await giveBack();
    throw error;
  }
  await env.DB.batch([
    env.DB.prepare("UPDATE documents SET last_reminded_at = ? WHERE id = ?").bind(at, doc.id),
    docEventStatement(env.DB, { documentId: doc.id, kind: "reminded", detail: { by: actorId ?? "schedule", recipients: open.length }, at }),
  ]);
  return open.length;
}

/**
 * Clears the per-link wrong-code total (signer.ts MAX_FAILED_CODES_PER_LINK) of the open signers. Only a person
 * sending the document again does this: the scheduled reminder must not, or the lock would lift on its own
 * every few days and guessing could carry on.
 */
async function unlockSignerCodes(db: D1Database, openRecipients: DocRouteRow[]): Promise<void> {
  const signerIds = openRecipients.filter((r) => r.role === "sign").map((r) => r.id);
  if (signerIds.length === 0) return;
  await db.batch(signerIds.map((id) => db.prepare("UPDATE signer_codes SET failed_total = 0 WHERE recipient_id = ?").bind(id)));
}

/**
 * The cron pass (every 15 minutes): expire documents past their 30 days, then remind open steps every N days
 * (the template's setting). Returns counts for the log.
 */
export async function remindAndExpireDocuments(env: Env, now = new Date()): Promise<{ expired: number; reminded: number }> {
  const at = now.toISOString();
  const { results: dueToExpire } = await env.DB.prepare(`SELECT id FROM documents WHERE status IN ${LIVE} AND expires_at <= ? LIMIT 100`).bind(at).all<{ id: string }>();
  for (const { id } of dueToExpire) {
    await env.DB.batch([
      env.DB.prepare(`UPDATE documents SET status = 'expired', version = version + 1, updated_at = ? WHERE id = ? AND status IN ${LIVE}`).bind(at, id),
      docEventStatement(env.DB, { documentId: id, kind: "expired", at }, { afterChange: true }),
      cancelWaiting(env.DB, id),
    ]);
  }
  const { results: live } = await env.DB.prepare(`SELECT * FROM documents WHERE status IN ${LIVE} AND expires_at > ? LIMIT 200`).bind(at).all<DocumentRow>();
  let reminded = 0;
  for (const doc of live) {
    const every = parseOptions(doc.options).remindEveryDays;
    const last = Date.parse(doc.last_reminded_at ?? doc.sent_at ?? at);
    if (every > 0 && now.getTime() - last >= every * DAY) {
      // Charged to the sender like a reminder sent by hand. With no sender left, or their allowance used up, the
      // reminder waits for a later pass instead of going out uncounted.
      const senderId = doc.sender_id;
      if (!senderId) continue;
      try {
        if ((await remindDocument(env, doc, null, (count) => takeSend(env.DB, senderId, "document_reminder", newId(), count))) > 0) reminded++;
      } catch (error) {
        if (!(error instanceof AppError && error.status === 429)) throw error;
      }
    }
  }
  return { expired: dueToExpire.length, reminded };
}
