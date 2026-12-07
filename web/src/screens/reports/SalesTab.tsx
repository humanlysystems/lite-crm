import { api } from "../../lib/api";
import { days } from "../../lib/deals";
import { formatMoney } from "../../lib/money";
import { useLoad } from "../../lib/use-load";
import type { Period } from "./ReportsView";
import { SideScroll } from "./charts/SideScroll";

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

/** Reports › Sales (design §3): how deals end, how long they take, what they cost. One currency at a time, never summed. */
export function SalesTab({ period, currency }: { period: Period; currency: string }) {
  const { data: report, error } = useLoad(() => api<Report>("GET", `/api/reports?period=${period}&currency=${currency}`), [period, currency]);
  const money = (minor: number | null) => (minor === null ? "–" : formatMoney(minor, report!.currency));
  const s = report?.summary;

  return (
    <>
      <div className="content" style={{ padding: "0 20px 24px" }}>
        {error && (
          <p className="err" role="alert">
            {error}
          </p>
        )}
        {s && !error && (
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
            <SideScroll label="Open pipeline">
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
            </SideScroll>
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
          <SideScroll label={title}>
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
          </SideScroll>
        </div>
      )}
    </>
  );
}
