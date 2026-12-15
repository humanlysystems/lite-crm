import { limitedSalespersonSql } from "../auth/roles";
export type TimelineObject = "lead" | "contact" | "company" | "deal";

const LINK_COLUMN: Record<TimelineObject, string> = { lead: "lead_id", contact: "contact_id", company: "company_id", deal: "deal_id" };

interface Actor {
  id: string;
  name: string;
}

export interface ActivityEntry {
  kind: "activity";
  id: string;
  at: string;
  actor: Actor | null;
  type: "note" | "task" | "call" | "meeting" | "email";
  subject: string;
  body: string;
  dueAt: string | null;
  doneAt: string | null;
  /** Logged by the email intake (BCC or forward), not typed in: the timeline says "logged by email". */
  loggedByEmail: boolean;
  /** Who an email sent from the CRM went to; null for anything logged by hand, by intake or by sync. */
  sentTo: { name: string; email: string } | null;
  /** An email from a connected Gmail or Outlook: which way it went, whose side it names, and its attachments. */
  synced: { direction: "in" | "out"; provider: "google" | "microsoft"; party: string; attachments: string[]; canRemove: boolean } | null;
}

/** A record's audit entries, shown as system lines ("Status changed to Working by Sam"). */
export interface EventEntry {
  kind: "event";
  id: string;
  at: string;
  actor: Actor | null;
  action: string;
  detail: Record<string, unknown>;
}

export type TimelineEntry = ActivityEntry | EventEntry;

interface ActivityRow {
  id: string;
  type: ActivityEntry["type"];
  subject: string;
  body: string;
  due_at: string | null;
  done_at: string | null;
  created_at: string;
  created_by: string | null;
  actor_name: string | null;
  logged_by_email: number;
  sent_to: string | null;
  sent_to_name: string | null;
  email_direction: "in" | "out" | null;
  synced_from: "google" | "microsoft" | null;
  email_party: string | null;
  attachment_names: string | null;
}

interface AuditRow {
  id: string;
  at: string;
  actor_id: string | null;
  actor_name: string | null;
  action: string;
  detail: string;
}

// activity.created rows are not shown: the activity itself is already on the timeline.
// Costs have their own box on the deal, so their audit rows stay out of the timeline too.
const HIDDEN_ACTIONS = ["activity.created", "deal.cost_added", "deal.cost_removed", "deal.contact_added", "deal.contact_removed"];
const TIMELINE_LIMIT = 200;

/**
 * Activities and audit events for one record, newest first. Owner ids inside event detail are
 * resolved to names here, so the client never needs the full user list to read a timeline.
 * `activityOwner` (relatedScope) leaves out activities that belong to other Sales reps: their tasks, and the notes,
 * calls, meetings and emails they wrote (those have no owner, so their author counts). A Manager's or Admin's note
 * on the rep's record stays (it is usually meant for the rep), and so do entries with neither (intake notes).
 * `workers` are people whose entries always show whatever `activityOwner` says: a deal's owner and team, who work
 * it together.
 */
export async function loadTimeline(db: D1Database, object: TimelineObject, id: string, activityOwner: string | null = null, workers: string[] = []): Promise<TimelineEntry[]> {
  const [activities, events] = await db.batch([
    db
      .prepare(
        `SELECT a.id, a.type, a.subject, a.body, a.due_at, a.done_at, a.created_at, a.created_by, u.name AS actor_name, a.sent_to, a.sent_to_name, a.email_direction, a.synced_from, a.email_party, a.attachment_names,
                (a.source_ref IS NOT NULL AND a.source_ref LIKE 'email:%') AS logged_by_email
           FROM activities a LEFT JOIN users u ON u.id = a.created_by
          WHERE a.${LINK_COLUMN[object]} = ?1 AND a.archived_at IS NULL
            AND (?2 IS NULL OR COALESCE(a.owner_id, a.created_by) IS NULL OR COALESCE(a.owner_id, a.created_by) = ?2
                 OR COALESCE(a.owner_id, a.created_by) IN (SELECT value FROM json_each(?3))
                 OR NOT EXISTS (SELECT 1 FROM users o WHERE o.id = COALESCE(a.owner_id, a.created_by) AND ${limitedSalespersonSql("o")}))
          ORDER BY a.created_at DESC LIMIT ${TIMELINE_LIMIT}`,
      )
      .bind(id, activityOwner, JSON.stringify(workers)),
    db
      .prepare(
        `SELECT l.id, l.at, l.actor_id, u.name AS actor_name, l.action, l.detail
           FROM audit_log l LEFT JOIN users u ON u.id = l.actor_id
          WHERE l.object_type = ? AND l.object_id = ? AND l.action NOT IN (${HIDDEN_ACTIONS.map(() => "?").join(", ")})
          ORDER BY l.at DESC LIMIT ${TIMELINE_LIMIT}`,
      )
      .bind(object, id, ...HIDDEN_ACTIONS),
  ]);

  const activityEntries = (activities!.results as unknown as ActivityRow[]).map(
    (row): ActivityEntry => ({
      kind: "activity",
      id: row.id,
      at: row.created_at,
      actor: row.created_by ? { id: row.created_by, name: row.actor_name ?? "" } : null,
      type: row.type,
      subject: row.subject,
      body: row.body,
      dueAt: row.due_at,
      doneAt: row.done_at,
      loggedByEmail: row.logged_by_email === 1,
      sentTo: row.sent_to && !row.synced_from ? { name: row.sent_to_name ?? "", email: row.sent_to } : null,
      synced:
        row.synced_from && row.email_direction
          ? { direction: row.email_direction, provider: row.synced_from, party: row.email_party ?? "", attachments: row.attachment_names ? (JSON.parse(row.attachment_names) as string[]) : [], canRemove: false }
          : null,
    }),
  );
  const eventEntries = await withOwnerNames(
    db,
    (events!.results as unknown as AuditRow[]).map(
      (row): EventEntry => ({
        kind: "event",
        id: row.id,
        at: row.at,
        actor: row.actor_id ? { id: row.actor_id, name: row.actor_name ?? "" } : null,
        action: row.action,
        detail: JSON.parse(row.detail) as Record<string, unknown>,
      }),
    ),
  );
  return [...activityEntries, ...eventEntries].sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0)).slice(0, TIMELINE_LIMIT);
}

/** Owner changes ({ owner: { from, to } }) and team changes ({ member }) are stored as user ids; add the names for display. */
async function withOwnerNames(db: D1Database, events: EventEntry[]): Promise<EventEntry[]> {
  const ids = new Set<string>();
  for (const e of events) {
    const owner = e.detail.owner as { from?: string | null; to?: string | null } | undefined;
    if (owner?.from) ids.add(owner.from);
    if (owner?.to) ids.add(owner.to);
    if (typeof e.detail.member === "string") ids.add(e.detail.member);
  }
  if (ids.size === 0) return events;
  const list = [...ids];
  const { results } = await db
    .prepare(`SELECT id, name, email FROM users WHERE id IN (SELECT value FROM json_each(?))`)
    .bind(JSON.stringify(list))
    .all<{ id: string; name: string; email: string }>();
  const names = new Map(results.map((u) => [u.id, u.name || u.email]));
  return events.map((e) => {
    const owner = e.detail.owner as { from?: string | null; to?: string | null } | undefined;
    const member = typeof e.detail.member === "string" ? e.detail.member : null;
    if (!owner && !member) return e;
    return {
      ...e,
      detail: {
        ...e.detail,
        ...(owner ? { owner: { ...owner, fromName: owner.from ? (names.get(owner.from) ?? "") : null, toName: owner.to ? (names.get(owner.to) ?? "") : null } } : {}),
        ...(member ? { memberName: names.get(member) ?? "" } : {}),
      },
    };
  });
}

/**
 * Says on each synced email whether this reader may take it off the timeline: the person whose mailbox it came from,
 * or an Admin (the server checks again on removal).
 */
export function withRemoveRights(entries: TimelineEntry[], reader: { id: string; role: string }): TimelineEntry[] {
  return entries.map((e) => (e.kind === "activity" && e.synced ? { ...e, synced: { ...e.synced, canRemove: e.actor?.id === reader.id || reader.role === "admin" } } : e));
}
