import { useState } from "react";
import { api } from "../../lib/api";
import { compactMoney, wholeMoney } from "../../lib/money";
import { useLoad } from "../../lib/use-load";
import { monthName, seriesColor, tint } from "./charts/common";
import { Bubbles, Petals, StackedColumns } from "./charts/PipelineCharts";
import type { Period } from "./ReportsView";
import { ReportState } from "./ReportState";
import { SideScroll } from "./charts/SideScroll";

interface Pipeline {
  currency: string;
  stages: { id: string; name: string; count: number; amount: number; change: number | null }[];
  biggest: { id: string; name: string; amount: number; stageId: string; progress: number }[];
  closes: { key: string; byStage: number[] }[];
  lostReasons: { total: number; reasons: { label: string; count: number }[] };
  attention: { open: number; taskOverdue: number; stalled: number; closePassed: number; onTrack: number };
}

/** The bubbles chart shows this many deals. */
const BUBBLES = 7;

/** Reports › Pipeline: biggest open deals, value by stage, expected closes, why deals were lost, and attention. */
export function PipelineTab({ period, currency }: { period: Period; currency: string }) {
  const { data, error } = useLoad(() => api<Pipeline>("GET", `/api/reports/pipeline?period=${period}&currency=${currency}`), [period, currency]);
  if (!data || error) return <ReportState error={error} />;
  const stageColor = new Map(data.stages.map((s, i) => [s.id, seriesColor(i)]));
  return (
    <div className="dash">
      <BiggestDeals data={data} stageColor={stageColor} />
      <StageValue data={data} />
      <ExpectedCloses data={data} stageColor={stageColor} />
      <LostReasons data={data} />
      <DealsNeedingAttention attention={data.attention} />
    </div>
  );
}

function StageLegend({ stages, stageColor }: { stages: Pipeline["stages"]; stageColor: Map<string, string> }) {
  return (
    <>
      {stages.map((s) => (
        <span key={s.id} style={tint(stageColor.get(s.id)!)}>
          {s.name}
        </span>
      ))}
    </>
  );
}

function BiggestDeals({ data, stageColor }: { data: Pipeline; stageColor: Map<string, string> }) {
  const [stageId, setStageId] = useState("");
  const stageName = new Map(data.stages.map((s) => [s.id, s.name]));
  const deals = data.biggest.filter((d) => !stageId || d.stageId === stageId).slice(0, BUBBLES);
  return (
    <div className="tile s7">
      <h4>
        Biggest open deals
        <span className="right">
          <select className="mini-select" aria-label="Stage" value={stageId} onChange={(e) => setStageId(e.target.value)}>
            <option value="">All stages</option>
            {data.stages.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
          </select>
        </span>
      </h4>
      {deals.length === 0 ? (
        <p className="none">No open deals in {data.currency}.</p>
      ) : (
        <SideScroll label="Biggest open deals" minWidth={520}>
          <Bubbles
            deals={deals.map((d) => ({
              id: d.id,
              name: d.name,
              amount: compactMoney(d.amount, data.currency),
              amountMinor: d.amount,
              stage: stageName.get(d.stageId) ?? "",
              color: stageColor.get(d.stageId) ?? "var(--ink-3)",
              progress: d.progress,
            }))}
          />
        </SideScroll>
      )}
      <div className="legend" style={{ justifyContent: "center", marginTop: 6 }}>
        <StageLegend stages={data.stages} stageColor={stageColor} />
      </div>
    </div>
  );
}

function StageValue({ data }: { data: Pipeline }) {
  const total = data.stages.reduce((n, s) => n + s.amount, 0);
  const max = Math.max(1, ...data.stages.map((s) => s.amount));
  const hasChange = data.stages.some((s) => s.change !== null);
  return (
    <div className="tile s5">
      <h4>
        Open value by stage <span className="right num">{wholeMoney(total, data.currency)}</span>
      </h4>
      <p className="sub">{hasChange ? "Pill: change since the period started." : "Open deals in each stage now."}</p>
      <div className="sev">
        {data.stages.map((s, i) => (
          <div key={s.id} className="row">
            <span>
              {s.name}{" "}
              {s.change !== null && s.change !== 0 && (
                <span className={`delta ${s.change > 0 ? "up" : "down"}`}>
                  {s.change > 0 ? "+" : "−"}
                  {compactMoney(Math.abs(s.change), data.currency)}
                </span>
              )}
            </span>
            <span className="v num">{wholeMoney(s.amount, data.currency)}</span>
            <div className="track" style={tint(seriesColor(i))}>
              <i style={{ width: `${(s.amount / max) * 100}%` }} />
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

function ExpectedCloses({ data, stageColor }: { data: Pipeline; stageColor: Map<string, string> }) {
  const label = (key: string, long: boolean) => (key === "past" ? "Past due" : key === "none" ? "No date" : monthName(key, long));
  return (
    <div className="tile s7">
      <h4>
        Expected closes
        <span className="right">
          <select className="mini-select" aria-label="Range" defaultValue="6">
            <option value="6">Next 6 months</option>
          </select>
        </span>
      </h4>
      <div className="legend" style={{ margin: "8px 0 4px" }}>
        <StageLegend stages={data.stages} stageColor={stageColor} />
      </div>
      <SideScroll label="Expected closes" minWidth={520}>
        <StackedColumns
          columns={data.closes.map((c) => ({
            label: label(c.key, false),
            longLabel: label(c.key, true),
            faded: c.key === "past" || c.key === "none",
            total: wholeMoney(
              c.byStage.reduce((n, v) => n + v, 0),
              data.currency,
            ),
            parts: data.stages.map((s, i) => ({ label: s.name, color: stageColor.get(s.id)!, value: c.byStage[i] ?? 0, text: wholeMoney(c.byStage[i] ?? 0, data.currency) })),
          }))}
        />
      </SideScroll>
    </div>
  );
}

function LostReasons({ data }: { data: Pipeline }) {
  const { total, reasons } = data.lostReasons;
  const name = (label: string) => label || "No reason given";
  return (
    <div className="tile s5">
      <h4>
        Why deals were lost <span className="right">{total} lost</span>
      </h4>
      {total === 0 ? (
        <p className="none">No deals lost in this period.</p>
      ) : (
        <>
          <Petals values={reasons.map((r) => r.count)} colors={reasons.map((_, i) => seriesColor(i))} labels={reasons.map((r) => name(r.label))} />
          <div className="legend" style={{ justifyContent: "center" }}>
            {reasons.map((r, i) => (
              <span key={r.label} style={tint(seriesColor(i))}>
                {name(r.label)} {Math.round((r.count / total) * 100)}%
              </span>
            ))}
          </div>
        </>
      )}
    </div>
  );
}

function DealsNeedingAttention({ attention }: { attention: Pipeline["attention"] }) {
  const parts = [
    { key: "overdue", label: "Task overdue", count: attention.taskOverdue, color: "var(--bad)" },
    { key: "stalled", label: "No next step, or past the stage's usual days", count: attention.stalled, color: "var(--warn)" },
    { key: "close", label: "Expected close date passed", count: attention.closePassed, color: "var(--c4)" },
    { key: "fine", label: "On track", count: attention.onTrack, color: "rgba(14,23,38,.18)" },
  ];
  const needing = attention.open - attention.onTrack;
  const pct = (n: number) => (attention.open ? Math.round((n / attention.open) * 100) : 0);
  return (
    <div className="tile s12">
      <h4>
        Deals needing attention{" "}
        <span className="right">
          {needing} of {attention.open} open deals
        </span>
      </h4>
      <div className="segbar">
        {parts
          .filter((p) => p.count)
          .map((p) => (
            <i key={p.key} style={{ ...tint(p.color), flex: p.count }} />
          ))}
      </div>
      <ul className="seglist">
        {parts.map((p) => (
          <li key={p.key} style={tint(p.color)}>
            <span>{p.label}</span>
            <span>
              {p.count} · {pct(p.count)}%
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}
