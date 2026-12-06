import { scopeFilter, visibleFilter } from "../crm/visibility";
import { DAY } from "../lib/time";
import { type ReportContext, rows } from "./context";
import { ACTIVITY_PERSON, visibleActivityRecords } from "./records";
import { change, groupBy, sum } from "./stats";
import { iso, SPARK_BUCKETS, sparkEnds, sparkIndex, ymd } from "./window";

/** The activity types the Overview's "Activity logged" chart draws, in its series order. */
export const LOGGED_TYPES = ["call", "meeting", "email"] as const;
type LoggedType = (typeof LOGGED_TYPES)[number];

interface DealRow {
  id: string;
  amount: number;
  outcome: "open" | "won" | "lost";
  created_at: string;
  closed_at: string | null;
  /** Earlier closes the deal was reopened from: it wasn't open between each close and its reopening. */
  reopened: { closedAt: number; reopenedAt: number }[];
}
interface InvoiceRow {
  total_minor: number;
  due_date: string;
  sent_at: string;
  paid_at: string | null;
  voided_at: string | null;
}

const openAt = (d: DealRow, t: number) =>
  Date.parse(d.created_at) <= t && (d.outcome === "open" || Date.parse(d.closed_at!) > t) && !d.reopened.some((s) => s.closedAt <= t && s.reopenedAt > t);
const openValueAt = (deals: DealRow[], t: number) => sum(deals.filter((d) => openAt(d, t)).map((d) => d.amount));

/** An invoice is overdue at `t` once its due day has passed, until it is paid or voided. */
const overdueAt = (i: InvoiceRow, t: number) =>
  Date.parse(i.sent_at) <= t && i.due_date < ymd(t) && !(i.paid_at && Date.parse(i.paid_at) <= t) && !(i.voided_at && Date.parse(i.voided_at) <= t);
const overdueValueAt = (invoices: InvoiceRow[], t: number) => sum(invoices.filter((i) => overdueAt(i, t)).map((i) => i.total_minor));

const counts = (times: string[], ctx: ReportContext) => {
  const bars = Array<number>(SPARK_BUCKETS).fill(0);
  for (const at of times) {
    const i = sparkIndex(at, ctx.window);
    if (i >= 0) bars[i]!++;
  }
  return bars;
};

/** Reports › Overview: four figures with trends, win rate, open deals by stage, what needs attention, and activity. */
export async function overviewReport(ctx: ReportContext) {
  const { db, window, currency, scope, now } = ctx;
  const earliest = window.previousSince ?? iso(window.sparkStart);
  const leadScope = visibleFilter(scope, "leads", "l");
  const dealScope = visibleFilter(scope, "deals", "d");
  const ownScope = scopeFilter(scope, "a.owner_id");
  const authorScope = scopeFilter(scope, ACTIVITY_PERSON);
  const taskRecords = visibleActivityRecords(scope);
  const oldestUnowned = visibleFilter(scope, "leads", "o");

  const [leads, deals, reopenings, decided, otherCurrency, stages, invoices, awaiting, tasks, oldestTask, unowned, activity] = await db.batch([
    db.prepare(`SELECT l.created_at FROM leads l WHERE l.archived_at IS NULL AND l.created_at >= ?${leadScope.sql}`).bind(window.since && earliest, ...leadScope.binds),
    db
      .prepare(
        `SELECT d.id, d.amount, d.outcome, d.created_at, d.closed_at FROM deals d
          WHERE d.archived_at IS NULL AND d.currency = ? AND (d.outcome = 'open' OR d.closed_at >= ?)${dealScope.sql}`,
      )
      .bind(currency, window.since && earliest, ...dealScope.binds),
    db
      .prepare(
        `SELECT c.deal_id, c.closed_at, c.reopened_at FROM deal_closures c JOIN deals d ON d.id = c.deal_id
          WHERE c.reopened_at >= ? AND d.archived_at IS NULL AND d.currency = ?${dealScope.sql}`,
      )
      .bind(earliest, currency, ...dealScope.binds),
    db
      .prepare(
        `SELECT d.outcome, d.closed_at FROM deals d
          WHERE d.archived_at IS NULL AND d.outcome IN ('won', 'lost') AND d.closed_at >= ?${dealScope.sql}`,
      )
      .bind(window.since && earliest, ...dealScope.binds),
    db.prepare(`SELECT COUNT(*) AS n FROM deals d WHERE d.archived_at IS NULL AND d.outcome = 'open' AND d.currency != ?${dealScope.sql}`).bind(currency, ...dealScope.binds),
    db
      .prepare(
        `SELECT s.id, s.name, COUNT(d.id) AS count, COALESCE(SUM(d.amount), 0) AS amount
           FROM stages s LEFT JOIN deals d ON d.stage_id = s.id AND d.outcome = 'open' AND d.archived_at IS NULL AND d.currency = ?${dealScope.sql}
          WHERE s.archived_at IS NULL GROUP BY s.id ORDER BY s.position`,
      )
      .bind(currency, ...dealScope.binds),
    db
      .prepare(
        `SELECT i.total_minor, i.due_date, i.sent_at, i.paid_at, i.voided_at, i.number FROM invoices i LEFT JOIN deals d ON d.id = i.deal_id
          WHERE i.kind = 'invoice' AND i.currency = ? AND i.sent_at IS NOT NULL
            AND (i.paid_at IS NULL OR i.paid_at >= ?) AND (i.voided_at IS NULL OR i.voided_at >= ?)${dealScope.sql}`,
      )
      .bind(currency, earliest, earliest, ...dealScope.binds),
    db.prepare(`SELECT COUNT(*) AS n FROM invoices i LEFT JOIN deals d ON d.id = i.deal_id WHERE i.status = 'awaiting_approval'${dealScope.sql}`).bind(...dealScope.binds),
    db
      .prepare(`SELECT COUNT(*) AS n FROM activities a WHERE a.type = 'task' AND a.archived_at IS NULL AND a.done_at IS NULL AND a.due_at < ?${ownScope.sql}`)
      .bind(iso(now), ...ownScope.binds),
    db
      .prepare(
        `SELECT a.subject, a.due_at,
                COALESCE(dd.name, NULLIF(ll.name, ''), NULLIF(TRIM(cc.first_name || ' ' || cc.last_name), ''), co.name) AS record
           FROM activities a${taskRecords.sql}
          WHERE a.type = 'task' AND a.archived_at IS NULL AND a.done_at IS NULL AND a.due_at < ?${ownScope.sql}
          ORDER BY a.due_at LIMIT 1`,
      )
      .bind(...taskRecords.binds, iso(now), ...ownScope.binds),
    db
      .prepare(
        `SELECT COUNT(*) AS n, MIN(l.created_at) AS oldest_at,
                (SELECT NULLIF(TRIM(o.source_site || ' ' || o.source_form), '') FROM leads o
                  WHERE o.archived_at IS NULL AND o.status = 'new' AND o.owner_id IS NULL${oldestUnowned.sql} ORDER BY o.created_at LIMIT 1) AS oldest_source
           FROM leads l WHERE l.archived_at IS NULL AND l.status = 'new' AND l.owner_id IS NULL${leadScope.sql}`,
      )
      .bind(...oldestUnowned.binds, ...leadScope.binds),
    db
      .prepare(
        `SELECT a.type, substr(a.created_at, 1, 10) AS day, COUNT(*) AS n FROM activities a
          WHERE a.type IN ('call', 'meeting', 'email') AND a.archived_at IS NULL AND a.created_at >= ?${authorScope.sql}
          GROUP BY a.type, day`,
      )
      .bind(iso(now - 366 * DAY), ...authorScope.binds),
  ]);

  const leadTimes = rows<{ created_at: string }>(leads).map((l) => l.created_at);
  const reopenedSpans = groupBy(rows<{ deal_id: string; closed_at: string; reopened_at: string }>(reopenings), (r) => r.deal_id);
  const dealRows = rows<Omit<DealRow, "reopened">>(deals).map((d) => ({
    ...d,
    reopened: (reopenedSpans.get(d.id) ?? []).map((r) => ({ closedAt: Date.parse(r.closed_at), reopenedAt: Date.parse(r.reopened_at) })),
  }));
  const decidedRows = rows<{ outcome: "won" | "lost"; closed_at: string }>(decided);
  const invoiceRows = rows<InvoiceRow & { number: string | null }>(invoices);
  const inPeriod = (at: string) => at >= window.since;
  const inPrevious = (at: string) => window.previousSince !== null && at >= window.previousSince && at < window.since;
  const wonDeals = dealRows.filter((d) => d.outcome === "won");
  const wonAmount = (keep: (at: string) => boolean) => sum(wonDeals.filter((d) => keep(d.closed_at!)).map((d) => d.amount));
  const periodStart = Date.parse(window.since || iso(window.sparkStart));
  const overdueNow = invoiceRows.filter((i) => overdueAt(i, now));
  const oldestOverdue = [...overdueNow].sort((a, b) => a.due_date.localeCompare(b.due_date))[0];
  const openNow = openValueAt(dealRows, now);
  const overdueValueNow = overdueValueAt(invoiceRows, now);
  const ends = sparkEnds(window);
  const wonSpark = Array<number>(SPARK_BUCKETS).fill(0);
  for (const d of wonDeals) {
    const i = sparkIndex(d.closed_at!, window);
    if (i >= 0) wonSpark[i]! += d.amount;
  }
  const unownedRow = unowned!.results[0] as { n: number; oldest_at: string | null; oldest_source: string | null };
  const task = oldestTask!.results[0] as { subject: string; due_at: string; record: string | null } | undefined;

  return {
    newLeads: {
      count: leadTimes.filter(inPeriod).length,
      change: window.previousSince ? change(leadTimes.filter(inPeriod).length, leadTimes.filter(inPrevious).length) : null,
      spark: counts(leadTimes, ctx),
    },
    openPipeline: {
      amount: openNow,
      count: dealRows.filter((d) => d.outcome === "open").length,
      otherCurrencyCount: (otherCurrency!.results[0] as { n: number }).n,
      change: window.since ? change(openNow, openValueAt(dealRows, periodStart)) : null,
      spark: ends.map((t) => openValueAt(dealRows, t)),
    },
    won: {
      amount: wonAmount(inPeriod),
      count: decidedRows.filter((d) => d.outcome === "won" && inPeriod(d.closed_at)).length,
      change: window.previousSince ? change(wonAmount(inPeriod), wonAmount(inPrevious)) : null,
      spark: wonSpark,
    },
    overdueInvoices: {
      amount: overdueValueNow,
      count: overdueNow.length,
      change: window.since ? change(overdueValueNow, overdueValueAt(invoiceRows, periodStart)) : null,
      spark: ends.map((t) => overdueValueAt(invoiceRows, t)),
    },
    winRate: {
      won: decidedRows.filter((d) => d.outcome === "won" && inPeriod(d.closed_at)).length,
      lost: decidedRows.filter((d) => d.outcome === "lost" && inPeriod(d.closed_at)).length,
    },
    stages: rows<{ id: string; name: string; count: number; amount: number }>(stages),
    attention: {
      overdueTasks: { count: (tasks!.results[0] as { n: number }).n, oldest: task ? { subject: task.subject, record: task.record, dueAt: task.due_at } : null },
      invoices: {
        overdue: overdueNow.length,
        awaitingApproval: (awaiting!.results[0] as { n: number }).n,
        unpaid: overdueValueNow,
        oldest: oldestOverdue ? { number: oldestOverdue.number, dueDate: oldestOverdue.due_date } : null,
      },
      unownedLeads: { count: unownedRow.n, oldestAt: unownedRow.oldest_at, oldestSource: unownedRow.n ? unownedRow.oldest_source : null },
    },
    activity: activitySeries(rows<{ type: LoggedType; day: string; n: number }>(activity), now),
  };
}

/** Calls, meetings and emails per calendar month (last 12) and per Monday-start week (last 12). */
function activitySeries(perDay: { type: LoggedType; day: string; n: number }[], now: number) {
  const today = new Date(now);
  const months = Array.from({ length: 12 }, (_, i) => iso(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() - 11 + i, 1)).slice(0, 7));
  const monday = now - ((today.getUTCDay() + 6) % 7) * DAY;
  const weeks = Array.from({ length: 12 }, (_, i) => ymd(monday - (11 - i) * 7 * DAY));
  const empty = () => ({ call: 0, meeting: 0, email: 0 });
  const monthly = months.map((start) => ({ start, ...empty() }));
  const weekly = weeks.map((start) => ({ start, ...empty() }));
  for (const { type, day, n } of perDay) {
    const month = monthly.find((m) => m.start === day.slice(0, 7));
    if (month) month[type] += n;
    const week = [...weekly].reverse().find((w) => w.start <= day);
    if (week && day < ymd(Date.parse(week.start) + 7 * DAY)) week[type] += n;
  }
  return { monthly, weekly };
}
