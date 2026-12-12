import { randomToken, sha256Hex } from "../lib/crypto";
import { AppError } from "../lib/errors";
import { newId } from "../lib/ids";
import { MINUTE, HOUR, nowIso } from "../lib/time";
import { emitSafely } from "../events";
import { openRows } from "../routing/engine";
import { emailSignerCode } from "./emails";
import { advance, docEventStatement } from "./flow";
import { isSignatureImage } from "./render";
import { type DocRouteRow, type DocumentRow, documentJson, loadDocRouteSummary, loadDocument } from "./repo";

// The external signer (design §8): their own link, a 6-digit code emailed to the same address, then the
// document, then Sign or Decline. A forwarded link alone can't read or sign: both need the code session.

const CODE_LIFETIME = 10 * MINUTE;
const CODE_ATTEMPTS = 5;
/** A new code at most once a minute, so the link can't be used to flood someone's inbox. */
const CODE_RESEND_GAP = MINUTE;
const SESSION_LIFETIME = HOUR;
/**
 * Wrong codes allowed per link across all resends. CODE_ATTEMPTS alone resets with every new code, and a link
 * lives 30 days, so without this a guesser could keep asking for codes. Only the sender's Remind resets it.
 */
export const MAX_FAILED_CODES_PER_LINK = 15;

const lockedOut = () => new AppError(423, "too_many_codes", "Too many wrong codes. Ask the sender to send the document again.");

/** Refuses both code endpoints once the link has seen MAX_FAILED_CODES_PER_LINK wrong codes. */
async function assertNotLockedOut(db: D1Database, recipientId: string): Promise<void> {
  const row = await db.prepare("SELECT failed_total FROM signer_codes WHERE recipient_id = ?").bind(recipientId).first<{ failed_total: number }>();
  if (row && row.failed_total >= MAX_FAILED_CODES_PER_LINK) throw lockedOut();
}

export interface SignerContext {
  doc: DocumentRow;
  row: DocRouteRow;
  /** Why this link can't be used right now, for the page to say; null when the signer may go ahead. */
  blocked: string | null;
  /**
   * The row is from an earlier round: the document was sent again since. Its link still says what this person did
   * (signed or declined) but shows nothing of the new round, whose signers and fingerprint were never sent to them.
   */
  earlierRound: boolean;
}

export interface RequestFacts {
  ip: string;
  userAgent: string;
}

const codeHash = (recipientId: string, code: string) => sha256Hex(`${recipientId}:${code}`);

/** The signer behind a link token, or null (unknown, revoked or replaced: the page shows one plain message). */
export async function signerForToken(env: Env, token: string, now = new Date()): Promise<SignerContext | null> {
  const row = await env.DB.prepare(
    `SELECT id, step, role, user_id, email, name, status, acted_by, note, acted_at, token_hash, typed_name, signature_image, created_at, subject_id
       FROM route_recipients WHERE token_hash = ? AND subject_type = 'document' AND role = 'sign'`,
  )
    .bind(await sha256Hex(token))
    .first<DocRouteRow & { subject_id: string }>();
  if (!row) return null;
  // One of our people signing (a countersignature): their link stops working once they're deactivated or deleted.
  if (row.user_id && !(await env.DB.prepare("SELECT 1 AS yes FROM users WHERE id = ? AND active = 1").bind(row.user_id).first())) return null;
  const doc = await loadDocument(env.DB, row.subject_id);
  if (row.created_at < (doc.sent_at ?? "")) {
    return { doc, row, blocked: row.status === "signed" ? EARLIER_ROUND_SIGNED : "This document is no longer out for signing.", earlierRound: true };
  }
  return { doc, row, blocked: await blockedReason(env.DB, doc, row, now), earlierRound: false };
}

/** Shown on an earlier round's link (see SignerContext.earlierRound); a declined row shows its Declined page instead. */
export const EARLIER_ROUND_SIGNED = "You signed an earlier version of this document. The sender has sent it again since, so this link no longer shows where it stands.";

async function blockedReason(db: D1Database, doc: DocumentRow, row: DocRouteRow, now: Date): Promise<string | null> {
  if (row.status === "signed") return "You've signed this document. Everyone gets the signed PDF by email once all have signed.";
  if (row.status === "declined") return "You declined to sign this document.";
  if (doc.status === "completed") return "This document has been signed by everyone.";
  if (doc.status !== "sent" && doc.status !== "partially_signed") return "This document is no longer out for signing.";
  if (doc.expires_at && doc.expires_at <= now.toISOString()) return "This link has expired. Ask the sender for a new one.";
  if (!doc.original_sha256) return "This document is still being prepared. Try again in a minute.";
  const open = openRows(await loadDocRouteSummary(db, doc.id));
  if (!open.some((r) => r.id === row.id)) return "It isn't your turn to sign yet. We'll email you when it is.";
  return null;
}

function assertOpen(ctx: SignerContext): void {
  if (ctx.blocked) throw new AppError(409, "not_open", ctx.blocked);
}

/**
 * Whether the code page should ask for a code by itself when it opens (the mock sends one straight away).
 * Read-only: the page's script then posts to the same /code endpoint as "Send a new code", so the resend gap,
 * the per-link lockout and the rate limit all still apply. False while a code is live, so reloading the page
 * never mails another one, and false once the link is locked out.
 */
export async function codeDueOnOpen(env: Env, ctx: SignerContext, now = new Date()): Promise<boolean> {
  if (ctx.blocked) return false;
  const existing = await env.DB.prepare("SELECT expires_at, created_at, failed_total FROM signer_codes WHERE recipient_id = ?")
    .bind(ctx.row.id)
    .first<{ expires_at: string; created_at: string; failed_total: number }>();
  if (!existing) return true;
  if (existing.failed_total >= MAX_FAILED_CODES_PER_LINK) return false;
  if (existing.expires_at > now.toISOString()) return false;
  return now.getTime() - Date.parse(existing.created_at) >= CODE_RESEND_GAP;
}

const codeRecentlySent = () => new AppError(429, "code_recently_sent", "We sent a code less than a minute ago. Check your inbox, or ask again in a minute.");

/**
 * Emails a fresh code and records `code_sent`. Not `viewed`: the code page asks for its first code by itself,
 * and link scanners that run scripts trigger that too, so a code request proves nothing about a person. The
 * first right code records `viewed` (verifyCode).
 */
export async function requestCode(env: Env, ctx: SignerContext, facts: RequestFacts, now = new Date()): Promise<void> {
  assertOpen(ctx);
  await assertNotLockedOut(env.DB, ctx.row.id);
  const existing = await env.DB.prepare("SELECT created_at FROM signer_codes WHERE recipient_id = ?").bind(ctx.row.id).first<{ created_at: string }>();
  if (existing && now.getTime() - Date.parse(existing.created_at) < CODE_RESEND_GAP) {
    throw codeRecentlySent();
  }
  const code = String(crypto.getRandomValues(new Uint32Array(1))[0]! % 1_000_000).padStart(6, "0");
  const at = now.toISOString();
  const event = { documentId: ctx.doc.id, recipientId: ctx.row.id, email: ctx.row.email, ip: facts.ip, userAgent: facts.userAgent, documentSha256: ctx.doc.original_sha256, at };
  // The gap is checked again in the write: parallel requests all pass the read above, and only one may replace the code.
  const resendAfter = new Date(now.getTime() - CODE_RESEND_GAP).toISOString();
  const [upsert] = await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO signer_codes (recipient_id, code_hash, expires_at, attempts, session_hash, session_expires_at, created_at) VALUES (?, ?, ?, 0, NULL, NULL, ?)
       ON CONFLICT (recipient_id) DO UPDATE SET code_hash = excluded.code_hash, expires_at = excluded.expires_at, attempts = 0, created_at = excluded.created_at
       WHERE signer_codes.created_at <= ?`,
    ).bind(ctx.row.id, await codeHash(ctx.row.id, code), new Date(now.getTime() + CODE_LIFETIME).toISOString(), at, resendAfter),
    docEventStatement(env.DB, { ...event, kind: "code_sent" }, { afterChange: true }),
  ]);
  if (upsert!.meta.changes !== 1) throw codeRecentlySent();
  await emailSignerCode(env, ctx.row.email, code, ctx.doc.title);
}

const encoder = new TextEncoder();
const sameHex = (a: string, b: string) => {
  const x = encoder.encode(a);
  const y = encoder.encode(b);
  return x.byteLength === y.byteLength && crypto.subtle.timingSafeEqual(x, y);
};

/**
 * Checks the code. Five tries per code and MAX_FAILED_CODES_PER_LINK per link; each try is counted against
 * both before the comparison, so parallel guesses can't get more. A right code takes its try back off the
 * link's total. Success uses the code up and returns a session value for a cookie (only its hash is kept).
 */
export async function verifyCode(env: Env, ctx: SignerContext, code: string, facts: RequestFacts, now = new Date()): Promise<string> {
  assertOpen(ctx);
  const at = now.toISOString();
  const counted = await env.DB.prepare(
    `UPDATE signer_codes SET attempts = attempts + 1, failed_total = failed_total + 1
      WHERE recipient_id = ? AND attempts < ? AND failed_total < ? AND expires_at > ? RETURNING code_hash`,
  )
    .bind(ctx.row.id, CODE_ATTEMPTS, MAX_FAILED_CODES_PER_LINK, at)
    .first<{ code_hash: string }>();
  if (!counted) {
    await assertNotLockedOut(env.DB, ctx.row.id);
    throw new AppError(400, "code_expired", "That code has expired or been tried too many times. Ask for a new one.");
  }
  if (!/^\d{6}$/.test(code.trim()) || !sameHex(counted.code_hash, await codeHash(ctx.row.id, code.trim()))) {
    throw new AppError(400, "wrong_code", "That code isn't right. Check the latest email and try again.");
  }
  const session = randomToken();
  await env.DB.batch([
    env.DB.prepare("UPDATE signer_codes SET failed_total = failed_total - 1, expires_at = ?, session_hash = ?, session_expires_at = ? WHERE recipient_id = ?").bind(
      at,
      await sha256Hex(session),
      new Date(now.getTime() + SESSION_LIFETIME).toISOString(),
      ctx.row.id,
    ),
    // The first right code is the first proof a person opened the link (a scanner can ask for a code, but it
    // can't read the email): that is when the document counts as viewed, once per recipient.
    env.DB.prepare(
      `INSERT INTO doc_events (id, document_id, recipient_id, kind, email, ip, user_agent, document_sha256, at)
       SELECT ?, ?, ?, 'viewed', ?, ?, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM doc_events WHERE recipient_id = ? AND kind = 'viewed')`,
    ).bind(newId(), ctx.doc.id, ctx.row.id, ctx.row.email, facts.ip, facts.userAgent.slice(0, 300), ctx.doc.original_sha256 ?? "", at, ctx.row.id),
    docEventStatement(env.DB, { documentId: ctx.doc.id, recipientId: ctx.row.id, kind: "code_verified", email: ctx.row.email, ip: facts.ip, userAgent: facts.userAgent, documentSha256: ctx.doc.original_sha256, at }),
  ]);
  return session;
}

/** True when the cookie's session is this signer's and still fresh. */
export async function hasSession(env: Env, ctx: SignerContext, session: string | undefined, now = new Date()): Promise<boolean> {
  if (!session) return false;
  const row = await env.DB.prepare("SELECT session_hash, session_expires_at FROM signer_codes WHERE recipient_id = ?").bind(ctx.row.id).first<{ session_hash: string | null; session_expires_at: string | null }>();
  if (!row?.session_hash || !row.session_expires_at || row.session_expires_at <= now.toISOString()) return false;
  return sameHex(row.session_hash, await sha256Hex(session));
}

async function requireSession(env: Env, ctx: SignerContext, session: string | undefined): Promise<void> {
  assertOpen(ctx);
  if (!(await hasSession(env, ctx, session))) throw new AppError(403, "code_needed", "Enter the code we emailed you first.");
}

export interface SignInput {
  typedName: string;
  consent: boolean;
  signatureImage: string;
}

export async function sign(env: Env, ctx: SignerContext, session: string | undefined, input: SignInput, facts: RequestFacts): Promise<void> {
  await requireSession(env, ctx, session);
  const typedName = input.typedName.trim().replace(/\s+/g, " ");
  if (typedName.length < 2 || typedName.length > 120) throw new AppError(400, "name_needed", "Type your full name to sign.");
  if (!input.consent) throw new AppError(400, "consent_needed", "Tick the box to agree to sign electronically.");
  const image = input.signatureImage.trim();
  if (image && !isSignatureImage(image)) throw new AppError(400, "bad_signature", "The drawn signature couldn't be read. Clear it and draw again, or leave it empty.");
  const at = nowIso();
  const [update] = await env.DB.batch([
    env.DB.prepare("UPDATE route_recipients SET status = 'signed', acted_at = ?, typed_name = ?, signature_image = ? WHERE id = ? AND status = 'waiting'").bind(at, typedName, image || null, ctx.row.id),
    docEventStatement(
      env.DB,
      { documentId: ctx.doc.id, recipientId: ctx.row.id, kind: "signed", email: ctx.row.email, ip: facts.ip, userAgent: facts.userAgent, typedName, documentSha256: ctx.doc.original_sha256, detail: { drawn: Boolean(image) }, at },
      { afterChange: true },
    ),
    // The session is used up: signing again needs a new code (and the row is no longer waiting anyway).
    env.DB.prepare("UPDATE signer_codes SET session_hash = NULL WHERE recipient_id = ?").bind(ctx.row.id),
  ]);
  if (update!.meta.changes !== 1) throw new AppError(409, "already_done", "This has already been signed.");
  await emitSafely(env, "document.signed", async () => ({ document: documentJson(await loadDocument(env.DB, ctx.doc.id)), signer: { email: ctx.row.email, name: typedName } }));
  await advance(env, ctx.doc.id, ctx.row.email);
}

export async function decline(env: Env, ctx: SignerContext, session: string | undefined, reason: string, facts: RequestFacts): Promise<void> {
  await requireSession(env, ctx, session);
  const note = reason.trim().slice(0, 1000);
  if (!note) throw new AppError(400, "reason_needed", "Say why you're declining, so the sender knows what to change.");
  const at = nowIso();
  const [update] = await env.DB.batch([
    env.DB.prepare("UPDATE route_recipients SET status = 'declined', note = ?, acted_at = ? WHERE id = ? AND status = 'waiting'").bind(note, at, ctx.row.id),
    docEventStatement(
      env.DB,
      { documentId: ctx.doc.id, recipientId: ctx.row.id, kind: "declined", email: ctx.row.email, ip: facts.ip, userAgent: facts.userAgent, documentSha256: ctx.doc.original_sha256, detail: { reason: note }, at },
      { afterChange: true },
    ),
    env.DB.prepare("UPDATE signer_codes SET session_hash = NULL WHERE recipient_id = ?").bind(ctx.row.id),
  ]);
  if (update!.meta.changes !== 1) throw new AppError(409, "already_done", "This has already been answered.");
  await advance(env, ctx.doc.id, ctx.row.email);
}
