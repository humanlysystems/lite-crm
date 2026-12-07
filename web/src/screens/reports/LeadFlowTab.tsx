import { api } from "../../lib/api";
import { useLoad } from "../../lib/use-load";
import { seriesColor, tint } from "./charts/common";
import { DenseBars, Sankey } from "./charts/FlowCharts";
import type { Period } from "./ReportsView";
import { ReportState } from "./ReportState";
import { SideScroll } from "./charts/SideScroll";

type Outcome = "deal" | "open" | "converted" | "disqualified";

interface LeadFlow {
  total: number;
  outcomes: Record<Outcome, number>;
  sources: { label: string; count: number; outcomes: Record<Outcome, number> }[];
  rates: { label: string; leads: number; deals: number }[];
  perDay: { unit: "day" | "week"; buckets: { start: string; leads: number; deals: number }[] };
}

/** Outcome boxes in the mock's order and colors; "Converted without a deal" shows only when some leads ended there. */
const OUTCOMES: { key: Outcome; label: string; color: string }[] = [
  { key: "deal", label: "Turned into a deal", color: "var(--ok)" },
  { key: "open", label: "Still open", color: "var(--c1)" },
  { key: "converted", label: "Converted, no deal", color: "var(--ink-3)" },
  { key: "disqualified", label: "Disqualified", color: "var(--bad)" },
];

/** Reports › Lead flow: from source to outcome, new leads per day, and each source's rate from lead to deal. */
export function LeadFlowTab({ period }: { period: Period }) {
  const { data, error } = useLoad(() => api<LeadFlow>("GET", `/api/reports/leads?period=${period}`), [period]);
  if (!data || error) return <ReportState error={error} />;
  const outcomes = OUTCOMES.filter((o) => o.key !== "converted" || data.outcomes.converted > 0);
  const deals = data.perDay.buckets.reduce((n, b) => n + b.deals, 0);
  const leads = data.perDay.buckets.reduce((n, b) => n + b.leads, 0);
  return (
    <div className="dash">
      <div className="tile s12">
        <h4>
          From source to outcome <span className="right">{data.total} leads</span>
        </h4>
        <p className="sub">Band width is the number of leads.</p>
        {data.total === 0 ? (
          <p className="none">No new leads in this period.</p>
        ) : (
          <SideScroll label="From source to outcome" minWidth={720}>
            <Sankey
              total={data.total}
              totalLabel="New leads"
              sources={data.sources.map((s, i) => ({ label: s.label, count: s.count, color: seriesColor(i) }))}
              outcomes={outcomes.map((o) => ({ label: o.label, count: data.outcomes[o.key], color: o.color }))}
              flows={data.sources.map((s) => outcomes.map((o) => s.outcomes[o.key]))}
            />
          </SideScroll>
        )}
      </div>
      <div className="tile s5">
        <h4>New leads per {data.perDay.unit}</h4>
        <DenseBars buckets={data.perDay.buckets} unit={data.perDay.unit} />
        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "6px 20px", marginTop: 12, fontSize: ".8125rem" }}>
          <div className="legend">
            <span style={tint("var(--c1)")}>Still a lead</span>
          </div>
          <b className="num" style={{ textAlign: "right", fontWeight: 600 }}>
            {leads - deals}
          </b>
          <div className="legend">
            <span style={tint("var(--c2)")}>Turned into a deal</span>
          </div>
          <b className="num" style={{ textAlign: "right", fontWeight: 600 }}>
            {deals}
          </b>
        </div>
      </div>
      <div className="tile s7">
        <h4>
          Lead to deal, by source
          <span className="right">
            <select className="mini-select" aria-label="Measure" defaultValue="rate">
              <option value="rate">Rate</option>
            </select>
          </span>
        </h4>
        <p className="sub">Leads from each source that became deals.</p>
        {data.rates.length === 0 ? (
          <p className="none">No new leads in this period.</p>
        ) : (
          <div className="pbars">
            {data.rates.map((r) => {
              const pct = Math.round((r.deals / r.leads) * 100);
              return [
                <span key={`${r.label}-name`} title={`${r.label}: ${r.deals} of ${r.leads}`}>
                  {r.label}
                </span>,
                <span key={`${r.label}-bar`} className="bar" style={tint("var(--c3)")}>
                  <i style={{ width: `${pct}%` }} />
                  <em style={{ left: `${pct}%` }}>{pct}%</em>
                </span>,
              ];
            })}
            <span className="axis">
              <span>0%</span>
              <span>25%</span>
              <span>50%</span>
              <span>75%</span>
              <span>100%</span>
            </span>
          </div>
        )}
      </div>
    </div>
  );
}
