import PostalMime, { type Address, type Email } from "postal-mime";
import { newId } from "../lib/ids";
import { nowIso } from "../lib/time";
import { CHANNELS } from "./channel";
import { getEmailIntake } from "./email-settings";
import { mapFields } from "./fields";
import { intakeLead } from "./pipeline";

/** Bigger messages are refused while the sender's server is still connected, so they get a bounce. */
export const MAX_EMAIL_BYTES = 10 * 1024 * 1024;
const MAX_BODY_CHARS = 20_000;

export interface EmailReceivedJob {
  type: "email.received";
  /** R2 key of the raw message. */
  key: string;
  /** The intake address it was sent to (already checked against the allowlist). */
  to: string;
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
  const { success } = await env.INTAKE_LIMITER.limit({ key: `mail:${message.from.trim().toLowerCase()}` });
  if (!success) return message.setReject("Too many messages from this sender. Try again later.");

  // The raw stream can be read once; buffer it (≤ 10 MB) so R2 gets a body of known length.
  const raw = await new Response(message.raw).arrayBuffer();
  const now = new Date();
  const key = `mail/${now.toISOString().slice(0, 7)}/${newId(now)}.eml`;
  await env.FILES.put(key, raw, { httpMetadata: { contentType: "message/rfc822" } });
  await env.JOBS.send({ type: "email.received", key, to } satisfies EmailReceivedJob);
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
  const html = email.html ?? "";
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
    .trim()
    .slice(0, MAX_BODY_CHARS);
}

/**
 * The first "From:" line inside a forwarded message's body: "From: Omar Haddad <omar@haddad.example>".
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
}

async function activeUserByEmail(db: D1Database, email: string): Promise<UserRow | null> {
  return db.prepare("SELECT id, email FROM users WHERE email = ? AND active = 1").bind(email).first<UserRow>();
}

async function userEmails(db: D1Database): Promise<Set<string>> {
  const { results } = await db.prepare("SELECT LOWER(email) AS email FROM users").all<{ email: string }>();
  return new Set(results.map((r) => r.email));
}

export type EmailOutcome =
  | { kind: "lead"; leadId: string; deduped: boolean }
  | { kind: "activity"; on: "contact" | "lead"; recordId: string }
  | { kind: "ignored"; reason: string };

/**
 * Turns one stored message into CRM data:
 * - from a stranger → a lead (dedupe applies, like every source);
 * - from one of our users (forward or BCC) → an email activity on the other party's contact or open lead,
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
  const user = await activeUserByEmail(env.DB, from.address);

  if (!user) {
    const mapped = mapFields({ name: from.name, email: from.address, message: [subject, text].filter(Boolean).join("\n\n") });
    const result = await intakeLead(env, mapped, { site: "Email", form: job.to, defaultOwnerId: null, ref: `email:${job.to}`, channel: CHANNELS.email }, raw);
    return { kind: "lead", ...result };
  }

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
    const at = nowIso();
    await env.DB.prepare(
      `INSERT INTO activities (id, type, subject, body, done_at, owner_id, contact_id, lead_id, created_at, updated_at, created_by, updated_by)
       VALUES (?, 'email', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(newId(), subject || "Email", text, at, user.id, contact?.id ?? null, contact ? null : lead!.id, at, at, user.id, user.id)
      .run();
    return { kind: "activity", on: contact ? "contact" : "lead", recordId: (contact ?? lead)!.id };
  }

  // Added in Plan 5: forwarding a prospect's email to the leads address is the quickest way to log a new one.
  const mapped = mapFields({ name: other.name, email: other.address, message: [subject, text].filter(Boolean).join("\n\n") });
  const result = await intakeLead(env, mapped, { site: "Email", form: "forwarded", defaultOwnerId: user.id, actorId: user.id, ref: `email:${job.to}`, channel: CHANNELS.email }, raw);
  return { kind: "lead", ...result };
}
