import { useEffect, useState } from "react";
import { api } from "../lib/api";
import { days } from "../lib/deals";
import { errorMessage } from "../lib/errors";
import { formatMoney } from "../lib/money";

type Period = "30" | "90" | "365" | "all";
// phone: false hides the period on phones, so the toolbar fits like the mock's phone toolbars (M:486, 724-737).
const PERIODS: { period: Period; label: string; phone: boolean }[] = [
  { period: "30", label: "30 days", phone: false },
  { period: "90", label: "90 days", phone: true },
  { period: "365", label: "12 months", phone: true },
  { period: "all", label: "All time", phone: false },
];

interface Figures {
  won: number;
  lost: number;
  winRate: number | null;
  wonAmount: number;
  medianDaysToWin: number | null;
  medianDaysToLose: number | null;
  costPerWon: number | null;
  costPerLost: number | null;
}

interface Report {
  currency: string;
  currencies: string[];
  summary: Figures;
  byChannel: (Figures & { channel: string })[];
  byOwner: (Figures & { owner: { id: string; name: string } | null })[];
  pipeline: { stage: { id: string; name: string }; count: number; amount: number }[];
}

const percent = (rate: number | null) => (rate === null ? "–" : `${Math.round(rate * 100)}%`);
const dayCount = (n: number | null) => (n === null ? "–" : days(n));

/** Reports (design §3): how deals end, how long they take, what they cost. One currency at a time, never summed. */
export function ReportsView() {
  const [period, setPeriod] = useState<Period>("90");
  const [currency, setCurrency] = useState<string | null>(null);
  const [report, setReport] = useState<Report | null>(null);
  const [error, setError] = useState("");

  useEffect(() => {
    setError("");
    api<Report>("GET", `/api/reports?period=${period}${currency ? `&currency=${currency}` : ""}`).then(setReport, (e) => setError(errorMessage(e)));
  }, [period, currency]);

  const money = (minor: number | null) => (minor === null ? "–" : formatMoney(minor, report!.currency));
  const s = report?.summary;

  return (
    <>
      <div className="toolbar">
        <h2>Reports</h2>
        <div className="seg" role="group" aria-label="Period">
          {PERIODS.map((p) => (
            <button key={p.period} type="button" className={p.phone ? undefined : "hide-m"} aria-pressed={period === p.period} onClick={() => setPeriod(p.period)}>
              {p.label}
            </button>
          ))}
        </div>
        <div className="spacer" />
        {report && report.currencies.length > 1 && (
          <select className="inline" aria-label="Currency" value={report.currency} onChange={(e) => setCurrency(e.target.value)}>
            {report.currencies.map((c) => (
              <option key={c} value={c}>
                {c}
              </option>
            ))}
          </select>
        )}
      </div>
      <div className="content" style={{ padding: "0 20px 24px" }}>
        {error && (
          <p className="err" role="alert">
            {error}
          </p>
        )}
        {s && (
          <>
            <div className="report-figures" aria-label="Summary">
              <Figure label="Win rate" value={percent(s.winRate)} note={`${s.won} won, ${s.lost} lost`} />
              <Figure label="Won" value={money(s.wonAmount)} note={`Deals in ${report!.currency}`} />
              <Figure label="Days to win" value={dayCount(s.medianDaysToWin)} note="Median, created to closed" />
              <Figure label="Days to lose" value={dayCount(s.medianDaysToLose)} note="Median, created to closed" />
              <Figure label="Cost per won deal" value={money(s.costPerWon)} note={`Costs in ${report!.currency}`} />
              <Figure label="Cost per lost deal" value={money(s.costPerLost)} note={`Costs in ${report!.currency}`} />
            </div>

            <Breakdown
              title="By channel"
              rows={report!.byChannel.map((r) => ({ key: r.channel || "none", name: r.channel || "No source", figures: r }))}
              money={money}
              withCosts
            />
            <Breakdown
              title="By owner"
              rows={report!.byOwner.map((r) => ({ key: r.owner?.id ?? "none", name: r.owner?.name || "No owner", figures: r }))}
              money={money}
            />

            <p className="section-title">Open pipeline in {report!.currency}</p>
            <table className="report-table" aria-label="Open pipeline">
              <thead>
                <tr>
                  <th>Stage</th>
                  <th className="num">Deals</th>
                  <th className="num">Amount</th>
                </tr>
              </thead>
              <tbody>
                {report!.pipeline.map((p) => (
                  <tr key={p.stage.id}>
                    <td>{p.stage.name}</td>
                    <td className="num">{p.count}</td>
                    <td className="num">{formatMoney(p.amount, report!.currency)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </>
        )}
      </div>
    </>
  );
}

function Figure({ label, value, note }: { label: string; value: string; note: string }) {
  return (
    <div className="report-figure">
      <span className="muted">{label}</span>
      <b className="num">{value}</b>
      <span className="faint">{note}</span>
    </div>
  );
}

function Breakdown({
  title,
  rows,
  money,
  withCosts = false,
}: {
  title: string;
  rows: { key: string; name: string; figures: Figures }[];
  money: (minor: number | null) => string;
  withCosts?: boolean;
}) {
  return (
    <>
      <p className="section-title">{title}</p>
      {rows.length === 0 ? (
        <p className="muted">No deals closed in this period.</p>
      ) : (
        <div style={{ overflowX: "auto" }}>
          <table className="report-table" aria-label={title}>
            <thead>
              <tr>
                <th>{title.replace("By ", "").replace(/^./, (c) => c.toUpperCase())}</th>
                <th className="num">Won</th>
                <th className="num">Lost</th>
                <th className="num">Win rate</th>
                <th className="num hide-m">Days to win</th>
                <th className="num hide-m">Days to lose</th>
                {withCosts && <th className="num hide-m">Cost per won</th>}
                {withCosts && <th className="num hide-m">Cost per lost</th>}
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.key}>
                  <td>{r.name}</td>
                  <td className="num">{r.figures.won}</td>
                  <td className="num">{r.figures.lost}</td>
                  <td className="num">{percent(r.figures.winRate)}</td>
                  <td className="num hide-m">{dayCount(r.figures.medianDaysToWin)}</td>
                  <td className="num hide-m">{dayCount(r.figures.medianDaysToLose)}</td>
                  {withCosts && <td className="num hide-m">{money(r.figures.costPerWon)}</td>}
                  {withCosts && <td className="num hide-m">{money(r.figures.costPerLost)}</td>}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}
