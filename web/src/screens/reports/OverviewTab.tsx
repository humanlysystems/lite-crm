import { useState } from "react";
import { Icon, type IconName } from "../../components/Icon";
import { api } from "../../lib/api";
import { shortWhen } from "../../lib/format";
import { compactMoney, wholeMoney } from "../../lib/money";
import { Link } from "../../lib/router";
import { useLoad } from "../../lib/use-load";
import { monthName, shortDay, tint } from "./charts/common";
import { Delta, FigureTile, Gauge, Ring } from "./charts/Figures";
import { LineChart } from "./charts/LineChart";
import { PERIOD_LABEL, type Period } from "./ReportsView";
import { ReportState } from "./ReportState";
import { SideScroll } from "./charts/SideScroll";

interface Figure {
  count: number;
  amount: number;
  change: number | null;
  spark: number[];
}
type ActivityPoint = { start: string; call: number; meeting: number; email: number };

interface Overview {
  currency: string;
  newLeads: Omit<Figure, "amount">;
  openPipeline: Figure & { otherCurrencyCount: number };
  won: Figure;
  overdueInvoices: Figure;
  winRate: { won: number; lost: number };
  stages: { id: string; name: string; count: number; amount: number }[];
  attention: {
    overdueTasks: { count: number; oldest: { subject: string; record: string | null; dueAt: string } | null };
    invoices: { overdue: number; awaitingApproval: number; unpaid: number; oldest: { number: string | null; dueDate: string } | null };
    unownedLeads: { count: number; oldestAt: string | null; oldestSource: string | null };
  };
  activity: { monthly: ActivityPoint[]; weekly: ActivityPoint[] };
}

const DAY_MS = 86_400_000;
const daysLate = (since: string) => Math.max(1, Math.floor((Date.now() - Date.parse(since)) / DAY_MS));
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const periodPhrase = (period: Period) => (period === "all" ? "all time" : PERIOD_LABEL[period].toLowerCase());

/** Reports › Overview: four figures, win rate, open deals by stage, what needs attention, and activity logged. */
export function OverviewTab({ period, currency }: { period: Period; currency: string }) {
  const { data, error } = useLoad(() => api<Overview>("GET", `/api/reports/overview?period=${period}&currency=${currency}`), [period, currency]);
  if (!data || error) return <ReportState error={error} />;
  const money = (minor: number) => compactMoney(minor, data.currency);
  const decided = data.winRate.won + data.winRate.lost;
  const openTotal = data.stages.reduce((n, s) => n + s.amount, 0);
  const openCount = data.stages.reduce((n, s) => n + s.count, 0);

  return (
    <div className="dash">
      <FigureTile
        icon="inbox"
        label="New leads"
        value={String(data.newLeads.count)}
        foot={
          <>
            for {periodPhrase(period)} <Delta change={data.newLeads.change} />
          </>
        }
        spark={data.newLeads.spark}
        color="var(--c1)"
      />
      <FigureTile
        icon="board"
        label="Open pipeline"
        value={money(data.openPipeline.amount)}
        foot={
          <>
            {plural(data.openPipeline.count, "deal")} <Delta change={data.openPipeline.change} />
          </>
        }
        spark={data.openPipeline.spark}
        color="var(--c1)"
      />
      <FigureTile
        icon="check"
        label="Won"
        value={money(data.won.amount)}
        foot={
          <>
            {plural(data.won.count, "deal")} <Delta change={data.won.change} />
          </>
        }
        spark={data.won.spark}
        color="var(--ok)"
      />
      <FigureTile
        icon="receipt"
        label="Overdue invoices"
        value={money(data.overdueInvoices.amount)}
        foot={
          <>
            {plural(data.overdueInvoices.count, "invoice")} <Delta change={data.overdueInvoices.change} goodWhenUp={false} />
          </>
        }
        spark={data.overdueInvoices.spark}
        color="var(--bad)"
      />

      <div className="tile s4">
        <h4>
          Win rate <span className="right">{decided} decided</span>
        </h4>
        <p className="sub">Won out of won and lost, {periodPhrase(period)}.</p>
        <Gauge rate={decided ? data.winRate.won / decided : null} />
      </div>
      <div className="tile s8">
        <h4>
          Open deals by stage{" "}
          <span className="right">
            {plural(openCount, "deal")} · {money(openTotal)}
          </span>
        </h4>
        <p className="sub">Ring fill: the stage's share of open value. Number: deals in the stage.</p>
        <div className="rings">
          {data.stages.map((s) => (
            <Ring key={s.id} share={openTotal ? s.amount / openTotal : 0} count={s.count} color="var(--c1)" caption={`${s.name} · ${money(s.amount)}`} />
          ))}
        </div>
      </div>

      <NeedsAttention attention={data.attention} currency={data.currency} />
      <ActivityTile activity={data.activity} />
    </div>
  );
}

function NeedsAttention({ attention, currency }: { attention: Overview["attention"]; currency: string }) {
  const { overdueTasks: tasks, invoices, unownedLeads: leads } = attention;
  const cards: { key: string; to: string; color: string; icon: IconName; title: string; detail: string }[] = [];
  if (tasks.count && tasks.oldest)
    cards.push({
      key: "tasks",
      to: "/tasks?view=overdue&owner=all",
      color: "var(--bad)",
      icon: "clock",
      title: `${plural(tasks.count, "overdue task")}`,
      detail: `Oldest is ${tasks.oldest.subject}${tasks.oldest.record ? ` on ${tasks.oldest.record}` : ""}, ${plural(daysLate(tasks.oldest.dueAt), "day")} late.`,
    });
  if (invoices.overdue || invoices.awaitingApproval)
    cards.push({
      key: "invoices",
      to: invoices.overdue ? "/invoices?status=overdue" : "/approvals",
      color: "var(--warn)",
      icon: "receipt",
      title: [invoices.overdue ? `${plural(invoices.overdue, "invoice")} overdue` : "", invoices.awaitingApproval ? `${invoices.awaitingApproval} waiting for approval` : ""].filter(Boolean).join(", "),
      detail: invoices.oldest
        ? `${wholeMoney(invoices.unpaid, currency)} unpaid; ${invoices.oldest.number ?? "the oldest"} is ${plural(daysLate(`${invoices.oldest.dueDate}T00:00:00Z`), "day")} late.`
        : "Nothing is overdue yet.",
    });
  if (leads.count)
    cards.push({
      key: "leads",
      to: "/leads?view=unassigned",
      color: "var(--c1)",
      icon: "inbox",
      title: `${plural(leads.count, "new lead")} nobody owns`,
      detail: `${leads.oldestSource ? `From ${leads.oldestSource}, ` : ""}oldest ${leads.oldestAt ? shortWhen(leads.oldestAt) : ""}.`,
    });
  const total = tasks.count + invoices.overdue + invoices.awaitingApproval + leads.count;
  return (
    <div className="tile s12">
      <h4>
        Needs attention ({total}) <span className="right">Oldest first</span>
      </h4>
      <p className="sub">Each card opens the filtered list.</p>
      {cards.length === 0 ? (
        <p className="none">Nothing needs attention.</p>
      ) : (
        <div className="insights">
          {cards.map((c) => (
            <Link key={c.key} to={c.to} className="insight" style={tint(c.color)}>
              <span className="ic">
                <Icon name={c.icon} />
              </span>
              <div>
                <b>{c.title}</b>
                <span>{c.detail}</span>
              </div>
              <span className="go">
                <Icon name="chev" />
              </span>
            </Link>
          ))}
        </div>
      )}
    </div>
  );
}

const ACTIVITY_SERIES = [
  { key: "call", label: "Calls", color: "var(--c1)" },
  { key: "meeting", label: "Meetings", color: "var(--c2)" },
  { key: "email", label: "Emails", color: "var(--c3)" },
] as const;

function ActivityTile({ activity }: { activity: Overview["activity"] }) {
  const [unit, setUnit] = useState<"weekly" | "monthly">("monthly");
  const points = activity[unit];
  const labels = points.map((p) => (unit === "monthly" ? monthName(p.start) : shortDay(p.start)));
  const longLabels = points.map((p) => (unit === "monthly" ? monthName(p.start, true) : `Week of ${shortDay(p.start)}`));
  return (
    <div className="tile s12">
      <h4>
        Activity logged
        <span className="right">
          <span className="legend">
            {ACTIVITY_SERIES.map((s) => (
              <span key={s.key} style={tint(s.color)}>
                {s.label}
              </span>
            ))}
          </span>
          <span className="seg" style={{ marginLeft: 8 }}>
            <button type="button" aria-pressed={unit === "weekly"} onClick={() => setUnit("weekly")}>
              Weekly
            </button>
            <button type="button" aria-pressed={unit === "monthly"} onClick={() => setUnit("monthly")}>
              Monthly
            </button>
          </span>
        </span>
      </h4>
      <p className="sub">Calls, meetings and emails logged on records, per {unit === "monthly" ? "month" : "week"}.</p>
      <SideScroll label="Activity logged" minWidth={640} startAtEnd>
        <LineChart series={ACTIVITY_SERIES.map((s) => ({ label: s.label, color: s.color, values: points.map((p) => p[s.key]) }))} labels={labels} longLabels={longLabels} aside="All people" />
      </SideScroll>
    </div>
  );
}
