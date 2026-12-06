import { visibleFilter } from "../crm/visibility";
import { DAY } from "../lib/time";
import type { ReportContext } from "./context";
import { sum } from "./stats";
import { iso, ymd } from "./window";

/** The balance line covers a year back and three months ahead, so the Week, Month and Year views all fit in it. */
export const BALANCE_DAYS_BACK = 365;
export const BALANCE_DAYS_AHEAD = 90;
const AVERAGE_DAYS = 90;
const NEXT_DUE_DAYS = 30;
/** Days-late buckets: upper bound in days (inclusive) and the key the page labels. */
export const LATE_BUCKETS = [
  { key: "1-30", upTo: 30 },
  { key: "31-60", upTo: 60 },
  { key: "61-90", upTo: 90 },
  { key: "over-90", upTo: Number.POSITIVE_INFINITY },
] as const;

interface InvoiceRow {
  number: string | null;
  total_minor: number;
  due_date: string;
  sent_day: string;
  paid_day: string | null;
  void_day: string | null;
}

const unpaidOn = (i: InvoiceRow, day: string) => i.sent_day <= day && !(i.paid_day && i.paid_day <= day) && !(i.void_day && i.void_day <= day);
const daysBetween = (from: string, to: string) => Math.round((Date.parse(to) - Date.parse(from)) / DAY);

/**
 * Reports › Billing, one currency at a time, invoices only (credit notes are left out). The balance is money
 * invoiced and not yet paid at the end of each day; after today it is projected from due dates, as if each invoice
 * not yet due is paid on its due date and overdue money stays unpaid.
 */
export async function billingReport(ctx: ReportContext) {
  const { db, currency, scope, now } = ctx;
  const dealScope = visibleFilter(scope, "deals", "d");
  const today = ymd(now);
  const start = ymd(now - (BALANCE_DAYS_BACK - 1) * DAY);
  const { results } = await db
    .prepare(
      `SELECT i.number, i.total_minor, i.due_date, substr(i.sent_at, 1, 10) AS sent_day, substr(i.paid_at, 1, 10) AS paid_day,
              substr(i.voided_at, 1, 10) AS void_day
         FROM invoices i LEFT JOIN deals d ON d.id = i.deal_id
        WHERE i.kind = 'invoice' AND i.currency = ? AND i.sent_at IS NOT NULL
          AND (i.paid_at IS NULL OR i.paid_at >= ?) AND (i.voided_at IS NULL OR i.voided_at >= ?)${dealScope.sql}`,
    )
    .bind(currency, start, start, ...dealScope.binds)
    .all<InvoiceRow>();
  const invoices = results;
  const unpaidNow = invoices.filter((i) => unpaidOn(i, today));
  const stillOverdue = unpaidNow.filter((i) => i.due_date < today);

  const days = Array.from({ length: BALANCE_DAYS_BACK + BALANCE_DAYS_AHEAD }, (_, k) => ymd(Date.parse(start) + k * DAY));
  // Past days count what was unpaid at the end of that day. Ahead, each invoice is assumed paid on its due day, so
  // it leaves the balance that day; overdue ones stay, since nothing says when they get paid.
  const unpaid = days.map((day) =>
    day <= today ? sum(invoices.filter((i) => unpaidOn(i, day)).map((i) => i.total_minor)) : sum(unpaidNow.filter((i) => i.due_date > day || i.due_date < today).map((i) => i.total_minor)),
  );
  const overdue = days.map((day) => (day <= today ? sum(invoices.filter((i) => unpaidOn(i, day) && i.due_date < day).map((i) => i.total_minor)) : sum(stillOverdue.map((i) => i.total_minor))));
  const todayIndex = BALANCE_DAYS_BACK - 1;
  const recent = unpaid.slice(todayIndex - AVERAGE_DAYS + 1, todayIndex + 1);

  const oldest = [...stillOverdue].sort((a, b) => a.due_date.localeCompare(b.due_date))[0];
  const dueSoonLimit = ymd(now + NEXT_DUE_DAYS * DAY);
  const nextDue = unpaidNow.filter((i) => i.due_date >= today && i.due_date <= dueSoonLimit).sort((a, b) => b.total_minor - a.total_minor)[0];
  const marker = (i: InvoiceRow | undefined) => (i ? { number: i.number, dueDate: i.due_date, amount: i.total_minor } : null);

  const thisMonth = new Date(now);
  const months = Array.from({ length: 12 }, (_, k) => iso(Date.UTC(thisMonth.getUTCFullYear(), thisMonth.getUTCMonth() - 11 + k, 1)).slice(0, 7));
  return {
    balance: { start, todayIndex, unpaid, overdue, average90: Math.round(sum(recent) / recent.length) },
    markers: { oldestOverdue: marker(oldest), nextDue: marker(nextDue) },
    monthly: months.map((month) => ({
      month,
      invoiced: sum(invoices.filter((i) => i.sent_day.startsWith(month)).map((i) => i.total_minor)),
      paid: sum(invoices.filter((i) => i.paid_day?.startsWith(month)).map((i) => i.total_minor)),
    })),
    aging: {
      notDue: sum(unpaidNow.filter((i) => i.due_date >= today).map((i) => i.total_minor)),
      late: LATE_BUCKETS.map(({ key, upTo }, k) => {
        const from = k === 0 ? 1 : LATE_BUCKETS[k - 1]!.upTo + 1;
        return { key, amount: sum(stillOverdue.filter((i) => daysBetween(i.due_date, today) >= from && daysBetween(i.due_date, today) <= upTo).map((i) => i.total_minor)) };
      }),
    },
  };
}
