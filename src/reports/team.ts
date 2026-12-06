import { scopeFilter } from "../crm/visibility";
import { DAY, HOUR } from "../lib/time";
import { type ReportContext, rows } from "./context";
import { ACTIVITY_PERSON, visibleActivityRecords } from "./records";

/** Roles whose people appear on the Team tab even before they log anything. */
const SELLING_ROLES = "('admin', 'manager', 'sales')";
/** The calendar shows at most this many days at once (a month view with its edge weeks). */
export const CALENDAR_MAX_DAYS = 42;
const CALENDAR_MAX_ENTRIES = 500;

type CountedType = "call" | "meeting" | "email" | "note";

/**
 * Reports › Team: each person's calls, meetings, emails and notes logged in the period, tasks done and how many of
 * the dated ones were done by their due time, and deals won and lost. A limited Sales rep sees only their own row.
 */
export async function teamReport(ctx: ReportContext) {
  const { db, window, scope } = ctx;
  const own = scopeFilter(scope, ACTIVITY_PERSON);
  const ownDeals = scopeFilter(scope, "d.owner_id");
  const ownPerson = scopeFilter(scope, "u.id");
  const [people, logged, tasks, decided] = await db.batch([
    db
      .prepare(
        `SELECT u.id, u.name, u.email FROM users u
          WHERE u.deleted_at IS NULL AND ((u.active = 1 AND u.role IN ${SELLING_ROLES})
             OR EXISTS (SELECT 1 FROM activities a WHERE ${ACTIVITY_PERSON} = u.id AND a.archived_at IS NULL AND a.created_at >= ?))${ownPerson.sql}
          ORDER BY u.name COLLATE NOCASE, u.email`,
      )
      .bind(window.since, ...ownPerson.binds),
    db
      .prepare(
        `SELECT ${ACTIVITY_PERSON} AS owner_id, a.type, COUNT(*) AS n FROM activities a
          WHERE a.archived_at IS NULL AND a.type IN ('call', 'meeting', 'email', 'note') AND a.created_at >= ?${own.sql}
          GROUP BY 1, a.type`,
      )
      .bind(window.since, ...own.binds),
    db
      .prepare(
        `SELECT a.owner_id, COUNT(*) AS done, SUM(a.due_at IS NOT NULL) AS dated, SUM(a.due_at IS NOT NULL AND a.done_at <= a.due_at) AS on_time
           FROM activities a WHERE a.archived_at IS NULL AND a.type = 'task' AND a.done_at >= ?${own.sql}
          GROUP BY a.owner_id`,
      )
      .bind(window.since, ...own.binds),
    db
      .prepare(
        `SELECT d.owner_id, d.outcome, COUNT(*) AS n FROM deals d
          WHERE d.archived_at IS NULL AND d.outcome IN ('won', 'lost') AND d.closed_at >= ?${ownDeals.sql}
          GROUP BY d.owner_id, d.outcome`,
      )
      .bind(window.since, ...ownDeals.binds),
  ]);
  const loggedRows = rows<{ owner_id: string; type: CountedType; n: number }>(logged);
  const taskRows = rows<{ owner_id: string; done: number; dated: number; on_time: number }>(tasks);
  const decidedRows = rows<{ owner_id: string; outcome: "won" | "lost"; n: number }>(decided);
  const countOf = (id: string, type: CountedType) => loggedRows.find((r) => r.owner_id === id && r.type === type)?.n ?? 0;
  const dealsOf = (id: string, outcome: "won" | "lost") => decidedRows.find((r) => r.owner_id === id && r.outcome === outcome)?.n ?? 0;

  return {
    people: rows<{ id: string; name: string; email: string }>(people).map((u) => {
      const task = taskRows.find((r) => r.owner_id === u.id);
      return {
        id: u.id,
        name: u.name || u.email,
        calls: countOf(u.id, "call"),
        meetings: countOf(u.id, "meeting"),
        emails: countOf(u.id, "email"),
        notes: countOf(u.id, "note"),
        tasksDone: task?.done ?? 0,
        tasksOnTime: task?.dated ? task.on_time / task.dated : null,
        won: dealsOf(u.id, "won"),
        lost: dealsOf(u.id, "lost"),
      };
    }),
  };
}

export type CalendarRecordType = "deal" | "lead" | "contact" | "company";

/**
 * Meetings and tasks due between two instants (from inclusive, to exclusive), with the record each one opens. The
 * browser sends its own local midnights, so a week matches the days its grid draws.
 */
export async function teamCalendar(db: D1Database, scope: string | null, from: string, to: string) {
  const own = scopeFilter(scope, ACTIVITY_PERSON);
  const records = visibleActivityRecords(scope);
  const { results } = await db
    .prepare(
      `SELECT a.id, a.type, a.subject, a.due_at, a.done_at, u.id AS owner_id, u.name AS owner_name, u.email AS owner_email,
              dd.id AS deal_id, dd.name AS deal_name, ll.id AS lead_id, ll.name AS lead_name,
              cc.id AS contact_id, TRIM(cc.first_name || ' ' || cc.last_name) AS contact_name, co.id AS company_id, co.name AS company_name
         FROM activities a LEFT JOIN users u ON u.id = ${ACTIVITY_PERSON}${records.sql}
        WHERE a.archived_at IS NULL AND a.type IN ('meeting', 'task') AND a.due_at >= ? AND a.due_at < ?${own.sql}
        ORDER BY a.due_at LIMIT ${CALENDAR_MAX_ENTRIES}`,
    )
    .bind(...records.binds, from, to, ...own.binds)
    .all<CalendarRow>();
  return { entries: results.map(calendarEntry) };
}

interface CalendarRow {
  id: string;
  type: "meeting" | "task";
  subject: string;
  due_at: string;
  done_at: string | null;
  owner_id: string | null;
  owner_name: string | null;
  owner_email: string | null;
  deal_id: string | null;
  deal_name: string | null;
  lead_id: string | null;
  lead_name: string | null;
  contact_id: string | null;
  contact_name: string | null;
  company_id: string | null;
  company_name: string | null;
}

/** The record an entry opens: the deal first, as the most specific, then the lead, contact or company. */
function calendarEntry(r: CalendarRow) {
  const links: [CalendarRecordType, string | null, string | null][] = [
    ["deal", r.deal_id, r.deal_name],
    ["lead", r.lead_id, r.lead_name],
    ["contact", r.contact_id, r.contact_name],
    ["company", r.company_id, r.company_name],
  ];
  const record = links.find(([, id]) => id);
  return {
    id: r.id,
    type: r.type,
    subject: r.subject,
    dueAt: r.due_at,
    done: r.done_at !== null,
    owner: r.owner_id ? { id: r.owner_id, name: r.owner_name || r.owner_email || "" } : null,
    record: record ? { type: record[0], id: record[1]!, name: record[2] || "" } : null,
  };
}

/**
 * Whether a calendar range is two instants, in order, at most CALENDAR_MAX_DAYS apart. Local midnights across a
 * daylight-saving change can be an hour longer than whole days, so an hour of slack is allowed.
 */
export const validCalendarRange = (from: string, to: string) => {
  const span = Date.parse(to) - Date.parse(from);
  return span > 0 && span <= CALENDAR_MAX_DAYS * DAY + HOUR;
};
