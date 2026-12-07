import { useState } from "react";
import { api } from "../../lib/api";
import { compactMoney } from "../../lib/money";
import { useLoad } from "../../lib/use-load";
import { type BalanceMarker, BalanceTimeline, PairedBars } from "./charts/BillingCharts";
import { monthName, shortDay, tint } from "./charts/common";
import { ReportState } from "./ReportState";
import { SideScroll } from "./charts/SideScroll";

interface Billing {
  currency: string;
  balance: { start: string; todayIndex: number; unpaid: number[]; overdue: number[]; average90: number };
  markers: { oldestOverdue: Marker | null; nextDue: Marker | null };
  monthly: { month: string; invoiced: number; paid: number }[];
  aging: { notDue: number; late: { key: "1-30" | "31-60" | "61-90" | "over-90"; amount: number }[] };
}
interface Marker {
  number: string | null;
  dueDate: string;
  amount: number;
}

type View = "week" | "month" | "year";
const DAY_MS = 86_400_000;
const LATE_LABEL = { "1-30": "1–30 days", "31-60": "31–60 days", "61-90": "61–90 days", "over-90": "Over 90 days" } as const;
const addDays = (ymd: string, n: number) => new Date(Date.parse(`${ymd}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);

/** Reports › Billing: the unpaid balance over time, invoiced and paid per month, and unpaid money by days late. */
export function BillingTab({ currency }: { currency: string }) {
  const { data, error } = useLoad(() => api<Billing>("GET", `/api/reports/billing?currency=${currency}`), [currency]);
  if (!data || error) return <ReportState error={error} />;
  const money = (minor: number) => compactMoney(minor, data.currency);
  const unpaidTotal = data.aging.notDue + data.aging.late.reduce((n, b) => n + b.amount, 0);
  return (
    <div className="dash">
      <BalanceTile data={data} money={money} />
      <div className="tile s7">
        <h4>
          Invoiced and paid
          <span className="right">
            <span className="legend">
              <span style={tint("var(--c1)")}>Invoiced</span>
              <span style={tint("var(--c3)")}>Paid</span>
            </span>
          </span>
        </h4>
        <SideScroll label="Invoiced and paid" minWidth={520}>
          <PairedBars months={data.monthly.map((m) => ({ label: monthName(m.month).charAt(0), longLabel: monthName(m.month, true), invoiced: m.invoiced, paid: m.paid }))} money={money} />
        </SideScroll>
      </div>
      <div className="tile s5">
        <h4>
          Unpaid, by days late <span className="right num">{compactMoney(unpaidTotal, data.currency)}</span>
        </h4>
        <p className="sub">From each invoice's due date.</p>
        <div className="pbars" style={{ gridTemplateColumns: "110px 1fr" }}>
          {[
            { key: "not-due", label: "Not due yet", amount: data.aging.notDue, color: "var(--c1)" },
            ...data.aging.late.map((b) => ({ key: b.key, label: LATE_LABEL[b.key], amount: b.amount, color: b.key === "1-30" ? "var(--warn)" : "var(--bad)" })),
          ].map((b) => {
            const pct = unpaidTotal ? (b.amount / unpaidTotal) * 100 : 0;
            return [
              <span key={`${b.key}-name`}>{b.label}</span>,
              <span key={`${b.key}-bar`} className="bar" style={tint(b.color)}>
                <i style={{ width: `${pct}%` }} />
                {b.amount > 0 && <em style={{ left: `${pct}%` }}>{money(b.amount)}</em>}
              </span>,
            ];
          })}
        </div>
      </div>
    </div>
  );
}

/** The months the balance covers, newest first, for the Month view's picker. */
function monthsIn(start: string, length: number): string[] {
  const months = new Set<string>();
  for (let i = 0; i < length; i++) months.add(addDays(start, i).slice(0, 7));
  return [...months].reverse();
}

function BalanceTile({ data, money }: { data: Billing; money: (minor: number) => string }) {
  const { balance } = data;
  const today = addDays(balance.start, balance.todayIndex);
  const [view, setView] = useState<View>("month");
  const [month, setMonth] = useState(today.slice(0, 7));
  const all = balance.unpaid.length;
  const shown = visibleWindow(view, month, today, balance.start, all);
  const days = Array.from({ length: shown.length }, (_, i) => addDays(balance.start, shown.first + i));
  const indexOf = (ymd: string) => Math.round((Date.parse(ymd) - Date.parse(balance.start)) / DAY_MS) - shown.first;
  const inView = (i: number) => i >= 0 && i < shown.length;
  const markers: BalanceMarker[] = [];
  const { oldestOverdue, nextDue } = data.markers;
  if (oldestOverdue && inView(indexOf(oldestOverdue.dueDate))) markers.push({ index: indexOf(oldestOverdue.dueDate), label: `${oldestOverdue.number ?? "Invoice"} overdue`, overdue: true });
  if (nextDue && inView(indexOf(nextDue.dueDate))) markers.push({ index: indexOf(nextDue.dueDate), label: `${money(nextDue.amount)} due`, overdue: false });
  return (
    <div className="tile s12">
      <h4>
        Unpaid balance
        <span className="right">
          <span className="seg">
            {(["week", "month", "year"] as const).map((v) => (
              <button key={v} type="button" aria-pressed={view === v} onClick={() => setView(v)}>
                {v.charAt(0).toUpperCase() + v.slice(1)}
              </button>
            ))}
          </span>
          {view === "month" && (
            <select className="mini-select" aria-label="Month" value={month} onChange={(e) => setMonth(e.target.value)}>
              {monthsIn(balance.start, all).map((m) => (
                <option key={m} value={m}>
                  {monthName(m, true)} {m.slice(0, 4)}
                </option>
              ))}
            </select>
          )}
        </span>
      </h4>
      <p className="sub">Money invoiced and not yet paid, each day.</p>
      <SideScroll label="Unpaid balance" minWidth={720}>
        <BalanceTimeline
          days={days}
          unpaid={balance.unpaid.slice(shown.first, shown.first + shown.length)}
          overdue={balance.overdue.slice(shown.first, shown.first + shown.length)}
          todayIndex={balance.todayIndex - shown.first}
          average={balance.average90}
          averageText={`90-day average ${money(balance.average90)}`}
          markers={markers}
          labels={axisLabels(view, days)}
          money={money}
          dayLabel={shortDay}
        />
      </SideScroll>
      <div className="legend" style={{ marginTop: 8 }}>
        <span style={tint("var(--c1)")}>Unpaid</span>
        <span style={tint("var(--bad)")}>Includes overdue money</span>
        <span style={tint("color-mix(in srgb, var(--c1) 40%, transparent)")}>Due from invoices already sent</span>
      </div>
    </div>
  );
}

/** Which slice of the balance a view shows: this Monday-start week, the picked month, or the whole year and ahead. */
function visibleWindow(view: View, month: string, today: string, start: string, all: number): { first: number; length: number } {
  const offset = (ymd: string) => Math.round((Date.parse(ymd) - Date.parse(start)) / DAY_MS);
  if (view === "year") return { first: 0, length: all };
  if (view === "week") {
    const weekday = (new Date(`${today}T00:00:00Z`).getUTCDay() + 6) % 7;
    return { first: Math.max(0, offset(today) - weekday), length: 7 };
  }
  const first = Math.max(0, offset(`${month}-01`));
  const next = new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 1)).toISOString().slice(0, 10);
  return { first, length: Math.min(all, offset(next)) - first };
}

function axisLabels(view: View, days: string[]) {
  if (view === "month") return days.map((d, index) => ({ index, text: String(Number(d.slice(8, 10))) }));
  if (view === "week") return days.map((d, index) => ({ index, text: `${new Date(`${d}T00:00:00Z`).toLocaleDateString("en-US", { weekday: "short", timeZone: "UTC" })} ${Number(d.slice(8, 10))}` }));
  return days.flatMap((d, index) => (d.endsWith("-01") ? [{ index, text: monthName(d.slice(0, 7)) }] : []));
}
