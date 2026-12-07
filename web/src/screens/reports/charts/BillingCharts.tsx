import { useState } from "react";
import { GRID, niceMax } from "./common";
import { slotAt, Tip } from "./Tip";

const W = 1160;
const H = 200;
const PAD = 52;

export interface BalanceMarker {
  index: number;
  label: string;
  overdue: boolean;
}

/**
 * Unpaid money each day. Up to today the line is drawn, red over any stretch that includes overdue money; after
 * today it is a dashed projection over a light band. A dashed red line marks the 90-day average.
 */
export function BalanceTimeline(props: {
  days: string[];
  unpaid: number[];
  overdue: number[];
  todayIndex: number;
  average: number;
  averageText: string;
  markers: BalanceMarker[];
  labels: { index: number; text: string }[];
  money: (minor: number) => string;
  dayLabel: (ymd: string) => string;
}) {
  const { days, unpaid, overdue, todayIndex, average, markers, labels, money } = props;
  const [hover, setHover] = useState<number | null>(null);
  const n = days.length;
  const max = niceMax(Math.max(average, ...unpaid));
  const X = (d: number) => PAD + (d / Math.max(n - 1, 1)) * (W - PAD - 12);
  const Y = (v: number) => H - 20 - (v / max) * (H - 36);
  const pastEnd = Math.min(todayIndex, n - 1);
  const futureFrom = Math.max(todayIndex, 0);
  const showFuture = todayIndex < n - 1;
  const showToday = todayIndex >= 0 && todayIndex <= n - 1;
  const isOver = (d: number) => overdue[d]! > 0 && overdue[d + 1]! > 0;
  const toIndex = (x: number) => Math.max(0, Math.min(n - 1, Math.round(((x - PAD) / (W - PAD - 12)) * (n - 1))));
  const future = unpaid.slice(futureFrom);
  // The projection note sits just above the baseline at the right; an average near zero would print over it.
  const averageLabelY = Math.min(Y(average) - 6, showFuture ? Y(0) - 24 : Infinity);
  // With small or zero balances the three ticks can round to the same text ("$0" three times): show each once.
  const ticks = [0, max / 2, max].filter((v, i, all) => all.findIndex((w) => money(w) === money(v)) === i);
  return (
    <div className="chart-wrap">
      <svg className="chart" viewBox={`0 0 ${W} 230`} role="img" aria-label={`Unpaid balance from ${props.dayLabel(days[0]!)} to ${props.dayLabel(days[n - 1]!)}`} onPointerMove={(e) => setHover(slotAt(e, W, toIndex))} onPointerLeave={() => setHover(null)}>
        {ticks.map((v) => (
          <g key={v}>
            <line x1={PAD} x2={W - 12} y1={Y(v)} y2={Y(v)} stroke={GRID} />
            <text x={PAD - 8} y={Y(v) + 4} textAnchor="end">
              {money(v)}
            </text>
          </g>
        ))}
        {Array.from({ length: Math.max(pastEnd, 0) }, (_, d) =>
          isOver(d) ? <path key={`o${d}`} d={`M${X(d)},${Y(unpaid[d]!)} L${X(d + 1)},${Y(unpaid[d + 1]!)} L${X(d + 1)},${Y(0)} L${X(d)},${Y(0)}Z`} fill="var(--bad)" fillOpacity={0.1} /> : null,
        )}
        {showFuture && future.length > 1 && (
          <path d={`M${X(futureFrom)},${Y(0)} ${future.map((v, i) => `L${X(futureFrom + i)},${Y(v)}`).join(" ")} L${X(n - 1)},${Y(0)}Z`} fill="var(--c1)" fillOpacity={0.08} />
        )}
        <line x1={PAD} x2={W - 12} y1={Y(average)} y2={Y(average)} stroke="var(--bad)" strokeOpacity={0.5} strokeDasharray="5 4" />
        <text x={W - 14} y={averageLabelY} textAnchor="end" style={{ fill: "var(--bad)" }}>
          {props.averageText}
        </text>
        {Array.from({ length: Math.max(pastEnd, 0) }, (_, d) => (
          <line key={`l${d}`} x1={X(d)} y1={Y(unpaid[d]!)} x2={X(d + 1)} y2={Y(unpaid[d + 1]!)} stroke={isOver(d) ? "var(--bad)" : "var(--c1)"} strokeWidth={2} strokeLinecap="round" />
        ))}
        {showFuture && future.length > 1 && <path d={future.map((v, i) => `${i ? "L" : "M"}${X(futureFrom + i)},${Y(v)}`).join("")} fill="none" stroke="var(--c1)" strokeWidth={2} strokeDasharray="4 4" />}
        {showToday && (
          <g>
            <line x1={X(todayIndex)} x2={X(todayIndex)} y1={6} y2={Y(0)} stroke="var(--ok)" strokeWidth={2} />
            <path d={`M${X(todayIndex) - 6},2 h12 l-6,8z`} fill="var(--ok)" />
            <text x={X(todayIndex) + 10} y={12} style={{ fill: "var(--ok)", fontWeight: 600 }}>
              Today
            </text>
          </g>
        )}
        {showFuture && (
          <text x={W - 14} y={Y(0) - 8} textAnchor="end">
            From due dates; payments can come early or late
          </text>
        )}
        {markers.map((m) => (
          <g key={m.label}>
            <circle cx={X(m.index)} cy={Y(unpaid[m.index]!)} r={9} fill="#fff" stroke={m.overdue ? "var(--bad)" : "var(--c1)"} strokeWidth={2} />
            <text x={X(m.index)} y={Y(unpaid[m.index]!) + 4} textAnchor="middle" style={{ fill: m.overdue ? "var(--bad)" : "var(--c1)", fontWeight: 700 }}>
              $
            </text>
            <text x={X(m.index)} y={Y(unpaid[m.index]!) - 16} textAnchor="middle" className="lbl">
              {m.label}
            </text>
          </g>
        ))}
        {labels.map((l) => (
          <text key={l.index} x={X(l.index)} y={H + 2} textAnchor="middle" style={l.index === todayIndex ? { fill: "var(--ok)", fontWeight: 600 } : undefined}>
            {l.text}
          </text>
        ))}
        {hover !== null && <line x1={X(hover)} x2={X(hover)} y1={10} y2={Y(0)} stroke="rgba(14,23,38,.25)" strokeDasharray="3 3" />}
      </svg>
      {hover !== null && (
        <Tip
          at={X(hover) / W}
          title={props.dayLabel(days[hover]!)}
          aside={hover > todayIndex ? "Projected" : undefined}
          rows={[
            { label: "Unpaid", value: money(unpaid[hover]!), color: "var(--c1)" },
            { label: "Overdue", value: money(overdue[hover]!), color: "var(--bad)" },
          ]}
        />
      )}
    </div>
  );
}

/** Two rounded bars per month on a light track: invoiced, then paid. */
export function PairedBars({ months, money }: { months: { label: string; longLabel: string; invoiced: number; paid: number }[]; money: (minor: number) => string }) {
  const BH = 190;
  const max = niceMax(Math.max(1, ...months.flatMap((m) => [m.invoiced, m.paid])));
  const slot = 620 / Math.max(months.length, 1);
  return (
    <svg className="chart" viewBox="0 0 640 220" style={{ marginTop: 14 }} role="img" aria-label={months.map((m) => `${m.longLabel}: invoiced ${money(m.invoiced)}, paid ${money(m.paid)}`).join("; ")}>
      {months.map((m, i) => {
        const x = 14 + i * slot;
        return (
          <g key={m.longLabel}>
            <title>{`${m.longLabel}: invoiced ${money(m.invoiced)}, paid ${money(m.paid)}`}</title>
            <rect x={x} y={4} width={34} height={BH - 4} rx={9} fill="rgba(14,23,38,.035)" />
            {(
              [
                [m.invoiced, "var(--c1)", 0],
                [m.paid, "var(--c3)", 18],
              ] as const
            ).map(([v, color, dx]) => {
              const h = (v / max) * (BH - 10);
              return v > 0 ? <rect key={color} x={x + dx} y={BH - h} width={16} height={h} rx={Math.min(6, h / 2)} fill={color} /> : null;
            })}
            <text x={x + 17} y={BH + 18} textAnchor="middle">
              {m.label}
            </text>
          </g>
        );
      })}
    </svg>
  );
}
