import PostalMime, { type Address, type Email } from "postal-mime";
import { effectiveRoles, isLimitedSalesperson, worksDeals } from "../auth/roles";
import type { Role } from "../types";
import { OWN_RECORDS_KEY, canSeeRecord } from "../crm/visibility";
import { newId } from "../lib/ids";
import { nowIso } from "../lib/time";
import { CHANNELS } from "./channel";
import { getEmailIntake } from "./email-settings";
import { mapFields } from "./fields";
import type { CreateLeadResult } from "../crm/leads";
import { intakeLead } from "./pipeline";
import { getSetting } from "../settings-repo";

/** Thrown when an inbound limit is reached; Cloudflare answers the sender with a temporary 4xx so it retries later. */
export class InboundLimitReached extends Error {
  constructor() {
    super("Too many messages from this sender. Try again later.");
    this.name = "InboundLimitReached";
  }
}

/** Bigger messages are refused while the sender's server is still connected, so they get a bounce. */
export const MAX_EMAIL_BYTES = 10 * 1024 * 1024;
const MAX_BODY_CHARS = 20_000;

export interface EmailReceivedJob {
  type: "email.received";
  /** R2 key of the raw message. */
  key: string;
  /** The intake address it was sent to (already checked against the allowlist). */
  to: string;
  /**
   * SMTP envelope sender (MAIL FROM), lowercased. Optional only because jobs queued before this field existed
   * lack it; such jobs are never trusted as a user's mail.
   */
  envelopeFrom?: string;
  /**
   * True when Cloudflare's Authentication-Results reported DMARC pass for the envelope sender's domain.
   * Missing (older jobs) means false.
   */
  senderAuthenticated?: boolean;
}

/**
 * Same binding, separate keys. A stranger gets one key per sender, one per sending domain and one shared by every
 * stranger: the envelope sender is chosen by whoever connects, so a per-address key alone is bypassed by rotating
 * mailboxes, the domain key catches rotation within one domain and the shared key caps a many-domain flood.
 * A teammate's DMARC-authenticated mail is counted only on a key of its own, so no stranger (even one claiming the
 * team's domain, or one at the same mail provider) can use up the budget the team's forwarded mail needs.
 */
function inboundLimitKeys(envelopeFrom: string, teammate: boolean): string[] {
  if (teammate) return [`mail-team:${envelopeFrom}`];
  const domain = envelopeFrom.split("@").at(-1) ?? "";
  return [`mail:${envelopeFrom}`, `mail-domain:${domain}`, "email:all"];
}

async function withinInboundLimits(limiter: RateLimit, envelopeFrom: string, teammate: boolean): Promise<boolean> {
  for (const key of inboundLimitKeys(envelopeFrom, teammate)) {
    const { success } = await limiter.limit({ key });
    if (!success) return false;
  }
  return true;
}


/** The authserv-id Cloudflare Email Routing writes at the start of the Authentication-Results header it adds. */
export const CLOUDFLARE_AUTHSERV_ID = "mx.cloudflare.net";

/** The most header bytes read from the raw message to find Cloudflare's Authentication-Results field. */
const MAX_HEADER_BLOCK_CHARS = 256 * 1024;

/**
 * Reads a raw message's header block: everything before the first blank line, or the whole message when it has no
 * body. Null when the block runs past MAX_HEADER_BLOCK_CHARS, since a cut-off field can't be trusted.
 */
async function readHeaderBlock(raw: ReadableStream<Uint8Array>): Promise<string | null> {
  const reader = raw.getReader();
  const decoder = new TextDecoder();
  let text = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return text.length <= MAX_HEADER_BLOCK_CHARS ? text : null;
      text += decoder.decode(value, { stream: true });
      const end = text.search(/\r?\n\r?\n/);
      if (end >= 0) return end <= MAX_HEADER_BLOCK_CHARS ? text.slice(0, end) : null;
      if (text.length > MAX_HEADER_BLOCK_CHARS) return null;
    }
  } finally {
    // Only this copy of the stream is cancelled; the copy stored in R2 reads on.
    await reader.cancel().catch(() => undefined);
  }
}

/** The value of the topmost header field called `name` in a raw header block, unfolded; null when there is none. */
export function firstHeaderField(headerBlock: string, name: string): string | null {
  const prefix = `${name.toLowerCase()}:`;
  const line = headerBlock.replace(/\r?\n(?=[ \t])/g, "").split(/\r?\n/).find((field) => field.toLowerCase().startsWith(prefix));
  return line === undefined ? null : line.slice(prefix.length).trim();
}

/**
 * One header value with its RFC 8601 comments removed and its quoted strings emptied, so a ";", "(" or "=" inside
 * either can't be read as structure. Null when a quote or comment is left open.
 */
function withoutCommentsAndQuotes(value: string): string | null {
  let out = "";
  let depth = 0;
  let quoted = false;
  for (let i = 0; i < value.length; i++) {
    const char = value[i]!;
    if (char === "\\" && (quoted || depth > 0)) i++;
    else if (quoted) quoted = char !== '"';
    else if (depth > 0) depth += char === "(" ? 1 : char === ")" ? -1 : 0;
    else if (char === '"') { quoted = true; out += '""'; }
    else if (char === "(") { depth = 1; out += " "; }
    else if (char === ")") return null;
    else out += char;
  }
  return quoted || depth > 0 ? null : out;
}

/**
 * True only when Cloudflare's Authentication-Results field reports DMARC pass for exactly `domain`.
 *
 * Email Routing prepends its field before it runs the Worker, so `topmostField` must be the first Authentication-Results
 * field of the raw message. A sender can write fields of their own below it, with any authserv-id, so later fields are
 * never read: when the first one isn't Cloudflare's or doesn't parse, Cloudflare's result counts as unavailable.
 */
export function dmarcPassedFor(topmostField: string | null, domain: string): boolean {
  if (!topmostField || !domain) return false;
  const text = withoutCommentsAndQuotes(topmostField.toLowerCase());
  if (text === null) return false;
  const [authservId = "", ...results] = text.split(";").map((part) => part.trim());
  if (authservId.split(/\s+/)[0] !== CLOUDFLARE_AUTHSERV_ID) return false;
  const expectedDomain = domain.toLowerCase();
  const passes = (result: string) => result.match(/^dmarc\s*=\s*([a-z]+)/)?.[1] === "pass" && result.match(/\bheader\.from\s*=\s*([^\s;]+)/)?.[1] === expectedDomain;
  const dmarc = results.filter((result) => /^dmarc\s*=/.test(result));
  return dmarc.length > 0 && dmarc.every(passes);
}

/**
 * The Worker's email() entry (design §5). Fast and dumb on purpose: check, store, queue. Parsing happens in the
 * queue consumer so a slow or malformed message can retry without the sender's server waiting.
 */
export async function receiveEmail(message: ForwardableEmailMessage, env: Env): Promise<void> {
  const to = message.to.trim().toLowerCase();
  const { addresses } = await getEmailIntake(env.DB);
  if (!addresses.includes(to)) return message.setReject("Unknown recipient");
  if (message.rawSize > MAX_EMAIL_BYTES) return message.setReject("Message too large");
  const envelopeFrom = message.from.trim().toLowerCase();
  // Recorded now because only the email() event sees Cloudflare's verdict; processEmail decides with it.
  const senderDomain = envelopeFrom.split("@").at(-1) ?? "";
  // Headers.get joins repeated fields, so Cloudflare's field is read from the raw message, from a copy of its stream.
  const [rawForHeaders, rawForStorage] = message.raw.tee();
  const headerBlock = await readHeaderBlock(rawForHeaders);
  const topmostAuthResults = headerBlock === null ? null : firstHeaderField(headerBlock, "Authentication-Results");
  const senderAuthenticated = dmarcPassedFor(topmostAuthResults, senderDomain);
  const teammate = senderAuthenticated && (await activeUserByEmail(env.DB, envelopeFrom)) !== null;
  if (!(await withinInboundLimits(env.INTAKE_LIMITER, envelopeFrom, teammate))) {
    // Thrown, not setReject(): setReject is a permanent 5xx and the sender would never retry. An uncaught error
    // gives a temporary 4xx, so mail delayed by a flood (ours to a stranger's limit, or the global one) still arrives.
    await rawForStorage.cancel().catch(() => undefined);
    throw new InboundLimitReached();
  }

  // The raw stream can be read once; buffer it (≤ 10 MB) so R2 gets a body of known length.
  const raw = await new Response(rawForStorage).arrayBuffer();
  const now = new Date();
  const key = `mail/${now.toISOString().slice(0, 7)}/${newId(now)}.eml`;
  await env.FILES.put(key, raw, { httpMetadata: { contentType: "message/rfc822" } });
  await env.JOBS.send({ type: "email.received", key, to, envelopeFrom, senderAuthenticated } satisfies EmailReceivedJob);
}

// ---------- parsing (queue consumer) ----------

const ADDRESS_PATTERN = /[^\s<>"'(),;:[\]]+@[^\s<>"'(),;:[\]]+\.[^\s<>"'(),;:[\]]+/;

/** Flattens postal-mime's address shape (an address, or a group with members) into lowercased mailboxes. */
function mailboxes(list: Address[] | undefined): { address: string; name: string }[] {
  const out: { address: string; name: string }[] = [];
  for (const entry of list ?? []) {
    if ("group" in entry && Array.isArray(entry.group)) out.push(...mailboxes(entry.group));
    else if (entry.address) out.push({ address: entry.address.toLowerCase(), name: entry.name ?? "" });
  }
  return out;
}

/** Plain text of the message: the text part, else the HTML part with tags stripped. */
export function bodyText(email: Email): string {
  if (email.text?.trim()) return email.text.trim().slice(0, MAX_BODY_CHARS);
  return htmlToText(email.html ?? "").slice(0, MAX_BODY_CHARS);
}

/** Readable text from an HTML email: scripts and styles dropped, block ends as line breaks, common entities decoded. */
export function htmlToText(html: string): string {
  return html
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, "")
    .replace(/<br\s*\/?>|<\/p>|<\/div>|<\/li>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/**
 * The first "From:" line inside a forwarded message's body: "From: Sam Rivera <sam@rivera.example>".
 * Mail clients write the forwarded header block in the body, so this is where the original sender is.
 */
export function forwardedSender(text: string, ignore: Set<string>): { address: string; name: string } | null {
  for (const line of text.split("\n")) {
    const match = line.match(/^\s*(?:\*\*)?From:(?:\*\*)?\s*(.*)$/i);
    if (!match) continue;
    const address = match[1]!.match(ADDRESS_PATTERN)?.[0]?.toLowerCase();
    if (!address || ignore.has(address)) continue;
    const name = match[1]!.replace(/<[^>]*>|\[[^\]]*\]/g, "").replace(ADDRESS_PATTERN, "").replace(/["']/g, "").trim();
    return { address, name };
  }
  return null;
}

interface UserRow {
  id: string;
  email: string;
  role: Role;
  extra_roles: string | null;
}

async function activeUserByEmail(db: D1Database, email: string): Promise<UserRow | null> {
  return db.prepare("SELECT id, email, role, extra_roles FROM users WHERE email = ? AND active = 1").bind(email).first<UserRow>();
}

/**
 * The owner scope the sender has in the app (see ownerScope): their id when own-records mode limits them, else null.
 * Mail is one more way to write onto records, so it is held to the same rule as POST /api/activities.
 */
async function senderScope(db: D1Database, user: UserRow): Promise<string | null> {
  const limited = isLimitedSalesperson({ roles: effectiveRoles(user.role, user.extra_roles) });
  return limited && (await getSetting(db, OWN_RECORDS_KEY)) === "1" ? user.id : null;
}

async function userEmails(db: D1Database): Promise<Set<string>> {
  const { results } = await db.prepare("SELECT LOWER(email) AS email FROM users").all<{ email: string }>();
  return new Set(results.map((r) => r.email));
}

/**
 * True when the message may be treated as sent by the address in its header From: Cloudflare saw DMARC pass
 * for the envelope sender's domain, and the envelope sender is that same address. Jobs queued before these
 * fields existed have neither, so they are never trusted.
 */
function senderIsVerified(job: EmailReceivedJob, headerFromAddress: string): boolean {
  if (job.senderAuthenticated !== true || !job.envelopeFrom) return false;
  return job.envelopeFrom.toLowerCase() === headerFromAddress.toLowerCase();
}

/** activities.source_ref for an email logged from a stored message. */
function emailSourceRef(job: EmailReceivedJob): string {
  return `email:${job.key}`;
}

/**
 * Claims one stored message for lead intake; false when an earlier delivery of the same job already did.
 * If intake then fails, the claim is released so the queue's retry can try again. A Worker killed between
 * claim and intake (CPU or memory limit) leaves the claim behind and that one email is skipped; that is
 * preferred to a lead that collects a duplicate note on every redelivery.
 */
async function intakeOnce(env: Env, job: EmailReceivedJob, run: () => Promise<CreateLeadResult>): Promise<EmailOutcome> {
  const sourceRef = emailSourceRef(job);
  const claim = await env.DB.prepare("INSERT INTO email_receipts (source_ref, created_at) VALUES (?, ?) ON CONFLICT (source_ref) DO NOTHING")
    .bind(sourceRef, nowIso())
    .run();
  if (claim.meta.changes === 0) return { kind: "ignored", reason: "already processed" };
  try {
    return { kind: "lead", ...(await run()) };
  } catch (error) {
    await env.DB.prepare("DELETE FROM email_receipts WHERE source_ref = ?").bind(sourceRef).run();
    throw error;
  }
}

export type EmailOutcome =
  | { kind: "lead"; leadId: string; deduped: boolean }
  | { kind: "activity"; on: "contact" | "lead"; recordId: string }
  | { kind: "ignored"; reason: string };

/**
 * Turns one stored message into CRM data:
 * - from a stranger → a lead (dedupe applies, like every source);
 * - from one of our users (forward or BCC; verified by DMARC and the envelope, see senderIsVerified) → an email activity on the other party's contact or open lead,
 *   or a new lead owned by that user if the other party is unknown.
 */
export async function processEmail(env: Env, job: EmailReceivedJob): Promise<EmailOutcome> {
  const object = await env.FILES.get(job.key);
  if (!object) return { kind: "ignored", reason: "raw message missing" };
  const email = await PostalMime.parse(await object.arrayBuffer());
  const from = mailboxes(email.from ? [email.from] : [])[0];
  if (!from) return { kind: "ignored", reason: "no sender" };

  const subject = (email.subject ?? "").trim().slice(0, 300);
  const text = bodyText(email);
  const raw = { r2Key: job.key, subject, from: from.address, to: job.to, date: email.date ?? null, messageId: email.messageId ?? null };
  // The header From is whatever the sender typed; it only names one of our users when it is also the
  // DMARC-authenticated envelope sender. Anything else goes down the stranger path and becomes a lead.
  const user = senderIsVerified(job, from.address) ? await activeUserByEmail(env.DB, from.address) : null;

  if (!user) {
    const mapped = mapFields({ name: from.name, email: from.address, message: [subject, text].filter(Boolean).join("\n\n") });
    return intakeOnce(env, job, () => intakeLead(env, mapped, { site: "Email", form: job.to, defaultOwnerId: null, ref: `email:${job.to}`, channel: CHANNELS.email }, raw));
  }

  // Viewer and Accounts read the CRM but don't write it (requireWriter); their mail logs nothing.
  if (!worksDeals(effectiveRoles(user.role, user.extra_roles))) return { kind: "ignored", reason: "sender can't add to records" };

  const { addresses: intake } = await getEmailIntake(env.DB);
  const ours = new Set([...intake, ...(await userEmails(env.DB))]);
  // BCC: the client is in To/Cc. Forward: To is only us, and the client is in the forwarded header block.
  const recipients = mailboxes([...(email.to ?? []), ...(email.cc ?? [])]).filter((m) => !ours.has(m.address));
  const other = recipients[0] ?? forwardedSender(text, ours);
  if (!other) return { kind: "ignored", reason: "no other party" };

  const contact = await env.DB.prepare("SELECT id FROM contacts WHERE email = ? AND archived_at IS NULL").bind(other.address).first<{ id: string }>();
  const lead = contact
    ? null
    : await env.DB.prepare(
        "SELECT id FROM leads WHERE email = ? AND archived_at IS NULL AND status != 'converted' ORDER BY created_at DESC LIMIT 1",
      )
        .bind(other.address)
        .first<{ id: string }>();

  if (contact || lead) {
    // A record the sender can't open in the app gets nothing from their mail either; nor does it become a new lead,
    // which would show them that the address is already in the CRM.
    const scope = await senderScope(env.DB, user);
    if (!(await canSeeRecord(env.DB, scope, contact ? "contacts" : "leads", (contact ?? lead)!.id))) return { kind: "ignored", reason: "record not visible to sender" };
    const at = nowIso();
    // Queues deliver at least once: a redelivered job must not log the same email twice. The stored message's
    // R2 key identifies it (one key per received message, not chosen by the sender, unlike Message-ID), and the
    // partial unique index on activities.source_ref (migration 0010) turns the second insert into a no-op.
    await env.DB.prepare(
      `INSERT INTO activities (id, type, subject, body, done_at, owner_id, contact_id, lead_id, created_at, updated_at, created_by, updated_by, source_ref)
       VALUES (?, 'email', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (source_ref) WHERE source_ref IS NOT NULL DO NOTHING`,
    )
      .bind(newId(), subject || "Email", text, at, user.id, contact?.id ?? null, contact ? null : lead!.id, at, at, user.id, user.id, emailSourceRef(job))
      .run();
    return { kind: "activity", on: contact ? "contact" : "lead", recordId: (contact ?? lead)!.id };
  }

  // Added in Plan 5: forwarding a prospect's email to the leads address is the quickest way to log a new one.
  const mapped = mapFields({ name: other.name, email: other.address, message: [subject, text].filter(Boolean).join("\n\n") });
  return intakeOnce(env, job, () =>
    intakeLead(env, mapped, { site: "Email", form: "forwarded", defaultOwnerId: user.id, actorId: user.id, ref: `email:${job.to}`, channel: CHANNELS.email }, raw),
  );
}
