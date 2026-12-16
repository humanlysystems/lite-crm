import { runningRestore } from "../backups/read-only";
import { effectiveRoles, isLimitedSalesperson, worksDeals, worksDealsSql } from "../auth/roles";
import { OWN_RECORDS_KEY, type RecordTable, canSeeRecord } from "../crm/visibility";
import { sendMail } from "../email/send-mail";
import { sha256Hex } from "../lib/crypto";
import { newId } from "../lib/ids";
import { nowIso } from "../lib/time";
import { openSecret, sealSecret } from "../lib/secret-box";
import { getSetting } from "../settings-repo";
import type { Role } from "../types";
import { type ListedMessage, type MailReader, MailboxAccessEnded, MessageGone, type Provider, mailReader, refreshAccess } from "./providers";
import type { MailPerson } from "./text";

// One sync run for one mailbox: read the emails since the last run, keep those with a lead's or contact's address,
// and add each once to the timelines it belongs on (mock email-sync, frames 4 and 6).

/** secret-box purpose for refresh tokens, so they can never be opened as another sealed value. */
export const TOKEN_PURPOSE = "email-sync/refresh-token";
/** Settings › Email sync: the team's "Don't log mail with" list, a JSON array of addresses and domains. */
export const EXCLUDED_KEY = "email_sync_excluded";
/** A new mailbox is read from this long before it was connected. */
export const BACKFILL_MS = 30 * 24 * 60 * 60 * 1000;

export const PROVIDER_LABEL: Record<Provider, string> = { google: "Gmail", microsoft: "Outlook" };

export interface MailboxRow {
  id: string;
  user_id: string;
  provider: Provider;
  address: string;
  refresh_token: string;
  state: "on" | "paused" | "stopped";
  state_changed_at: string | null;
  synced_until: string;
  /** JSON array of provider ids: what is read so far of a busy second at synced_until (providers.ts MailListing). */
  synced_seen: string;
  last_synced_at: string | null;
  excluded: string;
  connected_at: string;
}

/** Job on the JOBS queue: one sync run for one mailbox. The cron queues one per mailbox that is on. */
export interface MailboxSyncJob {
  type: "email_sync.mailbox";
  mailboxId: string;
}

/** The domain of the CRM's own sending address: the team's domain, whose mail is never logged. */
export const workspaceDomain = (env: Pick<Env, "MAIL_FROM">): string => env.MAIL_FROM.split("@")[1]?.toLowerCase() ?? "";

/** A list entry as stored: lowercase, either a full address or a domain. Null for anything else. */
export function exclusionEntry(value: string): string | null {
  const entry = value.trim().toLowerCase().replace(/^@/, "");
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(entry) || /^(?:[a-z0-9-]+\.)+[a-z]{2,}$/.test(entry) ? entry : null;
}

/** A domain entry also covers its subdomains: "riverbendauto.example" covers "mail.riverbendauto.example". */
export function isExcluded(address: string, entries: readonly string[]): boolean {
  const domain = address.split("@")[1] ?? "";
  return entries.some((entry) => (entry.includes("@") ? entry === address : domain === entry || domain.endsWith(`.${entry}`)));
}

export const parseList = (json: string | null): string[] => {
  try {
    const value: unknown = JSON.parse(json ?? "[]");
    return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
  } catch {
    // A list that doesn't parse logs no exclusions rather than stopping every sync; saving it again repairs it.
    return [];
  }
};

export const teamExclusions = async (db: D1Database): Promise<string[]> => parseList(await getSetting(db, EXCLUDED_KEY));

interface Owner {
  id: string;
  name: string;
  email: string;
  role: Role;
  extra_roles: string | null;
  active: number;
}

/** Who the mailbox belongs to, and what they may open: their mail logs only onto records they can open in the app. */
/**
 * Only people who may write to the CRM log mail onto it. A person moved to Viewer or Accounts keeps their mailbox row,
 * but nothing is read from it, since dropping Sales would otherwise lift the own-records limit too.
 */
const ownerMayLog = (owner: Owner): boolean => Boolean(owner.active) && worksDeals(effectiveRoles(owner.role, owner.extra_roles));

async function ownerScope(db: D1Database, owner: Owner): Promise<string | null> {
  return isLimitedSalesperson({ roles: effectiveRoles(owner.role, owner.extra_roles) }) && (await getSetting(db, OWN_RECORDS_KEY)) === "1" ? owner.id : null;
}

interface Target {
  table: Extract<RecordTable, "leads" | "contacts" | "deals">;
  id: string;
  person: MailPerson;
}

/** The rows of `table` the scope can open, in the order given. */
async function visibleOnly<T extends { id: string }>(db: D1Database, scope: string | null, table: Target["table"], rows: T[]): Promise<T[]> {
  const visible = await Promise.all(rows.map((r) => canSeeRecord(db, scope, table, r.id)));
  return rows.filter((_, i) => visible[i]);
}

/**
 * The records an email goes on: the contact with each address, or else that address's newest open lead, and the open
 * deals of the contacts with those addresses. Archived records, converted leads and records the mailbox's owner can't
 * open are left out. Visibility is applied before a contact takes precedence over a lead, and before the newest lead
 * is picked, so a record the owner can't open never keeps the email off one they can.
 */
async function matchRecords(db: D1Database, people: MailPerson[], scope: string | null): Promise<Target[]> {
  const byAddress = new Map(people.map((p) => [p.address, p]));
  const addresses = [...byAddress.keys()];
  const marks = addresses.map(() => "?").join(", ");
  const { results: allContacts } = await db.prepare(`SELECT id, email FROM contacts WHERE email IN (${marks}) AND archived_at IS NULL`).bind(...addresses).all<{ id: string; email: string }>();
  const visibleContacts = await visibleOnly(db, scope, "contacts", allContacts);
  const withContact = new Set(visibleContacts.map((c) => c.email));
  const leftover = addresses.filter((a) => !withContact.has(a));
  const { results: openLeads } = leftover.length
    ? await db
        .prepare(`SELECT id, email FROM leads WHERE email IN (${leftover.map(() => "?").join(", ")}) AND archived_at IS NULL AND status != 'converted' ORDER BY created_at DESC, id`)
        .bind(...leftover)
        .all<{ id: string; email: string }>()
    : { results: [] };
  const newestLead = new Map<string, { id: string; email: string }>();
  for (const lead of await visibleOnly(db, scope, "leads", openLeads)) if (!newestLead.has(lead.email)) newestLead.set(lead.email, lead);
  const leads = [...newestLead.values()];
  const contacts = allContacts;
  const { results: deals } = contacts.length
    ? await db
        .prepare(
          `SELECT DISTINCT d.id, dc.contact_id FROM deal_contacts dc JOIN deals d ON d.id = dc.deal_id
            WHERE dc.contact_id IN (${contacts.map(() => "?").join(", ")}) AND d.outcome = 'open' AND d.archived_at IS NULL`,
        )
        .bind(...contacts.map((c) => c.id))
        .all<{ id: string; contact_id: string }>()
    : { results: [] };
  const contactEmail = new Map(contacts.map((c) => [c.id, c.email]));
  const seenDeals = new Set<string>();
  const dealTargets = deals.flatMap((d): Target[] => (seenDeals.has(d.id) ? [] : (seenDeals.add(d.id), [{ table: "deals", id: d.id, person: byAddress.get(contactEmail.get(d.contact_id)!)! }])));
  return [
    ...visibleContacts.map((c): Target => ({ table: "contacts", id: c.id, person: byAddress.get(c.email)! })),
    ...leads.map((l): Target => ({ table: "leads", id: l.id, person: byAddress.get(l.email)! })),
    ...(await visibleOnly(db, scope, "deals", dealTargets)),
  ];
}

interface RunContext {
  env: Env;
  mailbox: MailboxRow;
  owner: Owner;
  reader: MailReader;
  scope: string | null;
  /** Teammates and the workspace's own domain: never matched to a record, but an email with them is still logged. */
  isColleague: (address: string) => boolean;
  /** The team's and the person's "Don't log mail with" lists: an email with any of these anywhere is not logged. */
  isBlocked: (address: string) => boolean;
}

const LINK_COLUMN: Record<Target["table"], string> = { leads: "lead_id", contacts: "contact_id", deals: "deal_id" };

/** True while the mailbox row exists and is on; binds the mailbox id. */
const MAILBOX_ON = "EXISTS (SELECT 1 FROM mailboxes WHERE id = ? AND state = 'on')";
/** True unless the email was removed for everyone or by this owner; binds the key twice and the owner id. */
const NOT_REMOVED =
  "NOT EXISTS (SELECT 1 FROM synced_emails WHERE message_key = ? AND removed_at IS NOT NULL) AND NOT EXISTS (SELECT 1 FROM synced_email_removals WHERE message_key = ? AND user_id = ?)";

async function removedFor(db: D1Database, key: string, userId: string): Promise<boolean> {
  return (await db.prepare("SELECT 1 FROM synced_email_removals WHERE message_key = ? AND user_id = ?").bind(key, userId).first()) !== null;
}

/** Logs one email on its records. Returns 1 when it was added, 0 when it had no records or was logged already. */
async function logMessage(run: RunContext, message: ListedMessage): Promise<number> {
  const { env, mailbox, owner } = run;
  const db = env.DB;
  const everyone = [message.from, ...message.to, ...message.cc].filter((p): p is MailPerson => p !== null);
  if (everyone.some((p) => run.isBlocked(p.address))) return 0;
  const others = [...new Map(everyone.filter((p) => p.address !== mailbox.address && !run.isColleague(p.address)).map((p) => [p.address, p])).values()];
  if (others.length === 0) return 0;
  const targets = await matchRecords(db, others, run.scope);
  if (targets.length === 0) return 0;

  // Claimed before its text is read, and only while the mailbox is still on. A removed email keeps its claim with
  // removed_at set and is never logged again; one this owner took off their timelines is never logged by their
  // mailbox again. When another mailbox claimed it first, this one still adds it to the records only its owner can
  // open: each record's row has its own source_ref, so a record that already has the email is skipped.
  const key = await sha256Hex(message.messageId.trim().toLowerCase());
  if (await removedFor(db, key, owner.id)) return 0;
  const claim = await db
    .prepare(`INSERT INTO synced_emails (message_key, mailbox_id, created_at) SELECT ?, ?, ? WHERE ${MAILBOX_ON} ON CONFLICT (message_key) DO NOTHING`)
    .bind(key, mailbox.id, nowIso(), mailbox.id)
    .run();
  const claimedHere = Boolean(claim.meta.changes);
  if (!claimedHere) {
    const existing = await db.prepare("SELECT removed_at FROM synced_emails WHERE message_key = ?").bind(key).first<{ removed_at: string | null }>();
    if (!existing || existing.removed_at) return 0;
    const refs = targets.map((t) => `sync:${key}:${t.table}:${t.id}`);
    const { results: present } = await db.prepare(`SELECT source_ref FROM activities WHERE source_ref IN (${refs.map(() => "?").join(", ")})`).bind(...refs).all<{ source_ref: string }>();
    if (present.length === refs.length) return 0;
  }
  // Until the rows are in, a claim made here is let go on any failure, so a later run can log the email. Never a
  // claim someone removed in the meantime: that row is the record that the email must not come back.
  const release = async () => {
    if (claimedHere) await db.prepare("DELETE FROM synced_emails WHERE message_key = ? AND mailbox_id = ? AND removed_at IS NULL").bind(key, mailbox.id).run();
  };
  let content;
  try {
    content = await run.reader.content(message);
  } catch (error) {
    await release();
    // Deleted or moved since it was listed: skipped, so one such email can't hold the mailbox back.
    if (error instanceof MessageGone) return 0;
    throw error;
  }

  const outgoing = message.from?.address === mailbox.address;
  const now = nowIso();
  const sender = message.from ? message.from.name || message.from.address : "";
  const inserts = targets.map((t) =>
      db
        .prepare(
          // Checked again as the rows go in: the owner may have disconnected or removed this email while its text
          // was being read, and a run that started before must not put it back.
          `INSERT INTO activities (id, type, subject, body, done_at, owner_id, ${LINK_COLUMN[t.table]}, sent_to, sent_to_name, created_at, updated_at, created_by, updated_by,
                                   source_ref, email_direction, synced_from, email_party, attachment_names)
           SELECT ?, 'email', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
            WHERE ${MAILBOX_ON} AND ${NOT_REMOVED}
           ON CONFLICT (source_ref) WHERE source_ref IS NOT NULL DO NOTHING`,
        )
        .bind(
          newId(),
          message.subject || "Email",
          content.text,
          message.at,
          owner.id,
          t.id,
          t.person.address,
          t.person.name,
          message.at,
          now,
          owner.id,
          owner.id,
          `sync:${key}:${t.table}:${t.id}`,
          outgoing ? "out" : "in",
          mailbox.provider,
          outgoing ? t.person.name || t.person.address : sender,
          content.attachments.length ? JSON.stringify(content.attachments) : null,
          mailbox.id,
          key,
          key,
          owner.id,
        ),
  );
  let added = 0;
  try {
    added = (await db.batch(inserts)).reduce((n, r) => n + (r.meta.changes ?? 0), 0);
  } catch (error) {
    await release();
    throw error;
  }
  // Nothing went in: the mailbox was disconnected or paused, or the email removed, while its text was read.
  if (added === 0) await release();
  return added > 0 ? 1 : 0;
}

/** Marks the mailbox stopped and tells its owner once, when the provider ended the access. */
async function stopMailbox(env: Env, mailbox: MailboxRow, owner: Owner): Promise<void> {
  const changed = await env.DB.prepare("UPDATE mailboxes SET state = 'stopped', state_changed_at = ? WHERE id = ? AND state = 'on'").bind(nowIso(), mailbox.id).run();
  if (!changed.meta.changes) return;
  const label = PROVIDER_LABEL[mailbox.provider];
  const company = mailbox.provider === "google" ? "Google" : "Microsoft";
  await sendMail(env, {
    from: { email: env.MAIL_FROM, name: env.APP_NAME },
    to: owner.email,
    subject: `${env.APP_NAME} stopped reading your ${label}`,
    text: [
      `${company} ended ${env.APP_NAME}'s access to ${mailbox.address}, so new emails are no longer added to timelines. The emails already logged stay.`,
      "",
      `To start again, choose Connect again in Your profile › Email: ${env.APP_ORIGIN}/settings/profile/email`,
    ].join("\n"),
  });
}

const OWNER_SELECT = "SELECT id, name, email, role, extra_roles, active FROM users WHERE id = ?";

/**
 * A stored token that no longer opens (AUTH_SECRET was replaced) is as good as revoked: the person connects again,
 * rather than the mailbox failing quietly every 5 minutes.
 */
async function openRefreshToken(env: Env, mailbox: MailboxRow): Promise<string> {
  try {
    return await openSecret(env.AUTH_SECRET, TOKEN_PURPOSE, mailbox.refresh_token);
  } catch {
    throw new MailboxAccessEnded(mailbox.provider);
  }
}

/**
 * Microsoft gives a new refresh token on every use. A run that overlapped another may hold the one that run already
 * used up, so before calling the access ended it tries once more with the token stored now.
 */
async function refreshLatest(env: Env, mailbox: MailboxRow) {
  try {
    return await refreshAccess(env, mailbox.provider, await openRefreshToken(env, mailbox));
  } catch (error) {
    if (!(error instanceof MailboxAccessEnded)) throw error;
    const stored = await env.DB.prepare("SELECT refresh_token FROM mailboxes WHERE id = ?").bind(mailbox.id).first<{ refresh_token: string }>();
    if (!stored || stored.refresh_token === mailbox.refresh_token) throw error;
    return refreshAccess(env, mailbox.provider, await openRefreshToken(env, { ...mailbox, refresh_token: stored.refresh_token }));
  }
}

/**
 * One run for one mailbox. Does nothing for a mailbox that is paused, stopped or gone, or whose owner was deactivated
 * or no longer has Admin, Manager or Sales. Returns how many emails it logged.
 */
/** The stored ids read of a busy second; anything unreadable starts the second over (read again, never logged twice). */
function parseSeen(stored: string): string[] {
  try {
    const parsed: unknown = JSON.parse(stored);
    return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === "string") : [];
  } catch {
    return [];
  }
}

export async function syncMailbox(env: Env, mailboxId: string, now = new Date()): Promise<number> {
  const db = env.DB;
  const mailbox = await db.prepare("SELECT * FROM mailboxes WHERE id = ?").bind(mailboxId).first<MailboxRow>();
  if (!mailbox || mailbox.state !== "on") return 0;
  const owner = await db.prepare(OWNER_SELECT).bind(mailbox.user_id).first<Owner>();
  if (!owner || !ownerMayLog(owner)) return 0;

  let logged = 0;
  let readUntil = mailbox.synced_until;
  let seen: string[] = [];
  try {
    const tokens = await refreshLatest(env, mailbox);
    if (tokens.refreshToken) {
      await db.prepare("UPDATE mailboxes SET refresh_token = ? WHERE id = ?").bind(await sealSecret(env.AUTH_SECRET, TOKEN_PURPOSE, tokens.refreshToken), mailbox.id).run();
    }
    const reader = mailReader(mailbox.provider, tokens.accessToken);
    const { results } = await db.prepare("SELECT lower(email) AS email FROM users").all<{ email: string }>();
    const teammates = new Set(results.map((r) => r.email));
    const colleagues = [workspaceDomain(env)].filter(Boolean);
    const blocked = [...(await teamExclusions(db)), ...parseList(mailbox.excluded)];
    const run: RunContext = {
      env,
      mailbox,
      owner,
      reader,
      scope: await ownerScope(db, owner),
      isColleague: (address) => teammates.has(address) || isExcluded(address, colleagues),
      isBlocked: (address) => isExcluded(address, blocked),
    };
    const read = await reader.list(mailbox.synced_until, now, parseSeen(mailbox.synced_seen));
    for (const message of read.messages) logged += await logMessage(run, message);
    readUntil = read.readUntil;
    seen = read.seen;
  } catch (error) {
    if (error instanceof MailboxAccessEnded) {
      await stopMailbox(env, mailbox, owner);
      return logged;
    }
    throw error;
  }
  // Never moves back: a slow run that overlapped a newer one can't make the next run read everything again. Every
  // expression reads the row as it was, so the ids read follow the second they belong to. Two runs in the same
  // second keep the last one's: at worst some emails are read again, and none is logged twice.
  const seenJson = JSON.stringify(seen);
  await db
    .prepare(
      `UPDATE mailboxes SET synced_seen = CASE WHEN ? >= synced_until THEN ? ELSE synced_seen END,
              synced_until = max(synced_until, ?), last_synced_at = ? WHERE id = ?`,
    )
    .bind(readUntil, seenJson, readUntil, now.toISOString(), mailbox.id)
    .run();
  return logged;
}

/** The cron's part: one sync job per mailbox that is on. */
/**
 * The 5-minute cron. While a restore holds the CRM no runs are queued: each would only wait out the pause, and the
 * next tick after it queues a fresh one. If the check fails, runs are queued and wait as any job does.
 */
export async function queueMailboxSyncsUnlessRestoring(env: Env): Promise<number> {
  const restoring = await runningRestore(env.DB).then((r) => r !== null, () => false);
  return restoring ? 0 : queueMailboxSyncs(env);
}

export async function queueMailboxSyncs(env: Env): Promise<number> {
  const { results } = await env.DB.prepare(`SELECT m.id FROM mailboxes m JOIN users u ON u.id = m.user_id WHERE m.state = 'on' AND u.active = 1 AND ${worksDealsSql("u")}`).all<{ id: string }>();
  // sendBatch takes at most 100 messages.
  for (let i = 0; i < results.length; i += 100) {
    await env.JOBS.sendBatch(results.slice(i, i + 100).map((r) => ({ body: { type: "email_sync.mailbox", mailboxId: r.id } satisfies MailboxSyncJob })));
  }
  return results.length;
}
