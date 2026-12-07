import { useState } from "react";
import { GRID } from "./common";
import { slotAt, Tip } from "./Tip";

export interface LineSeries {
  label: string;
  color: string;
  values: number[];
}

const W = 1150;
const H = 200;
const PAD = 40;

/** Several 2px lines on one axis, with a hover line and a card listing each series at that point. */
export function LineChart({ series, labels, longLabels, aside }: { series: LineSeries[]; labels: string[]; longLabels: string[]; aside: string }) {
  const [hover, setHover] = useState<number | null>(null);
  const max = Math.max(1, ...series.flatMap((s) => s.values)) * 1.1;
  const X = (i: number) => PAD + (i / Math.max(labels.length - 1, 1)) * (W - PAD - 10);
  const Y = (v: number) => H - 24 - (v / max) * (H - 40);
  // Whole counts only, each once: small or empty series would otherwise label two lines "1".
  const ticks = [...new Set([0, 0.5, 1].map((f) => Math.round((max * f) / 1.1)))];
  const toIndex = (x: number) => Math.max(0, Math.min(labels.length - 1, Math.round(((x - PAD) / (W - PAD - 10)) * (labels.length - 1))));
  const byValue = hover === null ? [] : [...series].sort((a, b) => b.values[hover]! - a.values[hover]!);
  return (
    <div className="chart-wrap">
      <svg
        className="chart"
        viewBox={`0 0 ${W} ${H}`}
        role="img"
        aria-label={series.map((s) => `${s.label}: ${s.values.join(", ")}`).join("; ")}
        onPointerMove={(e) => setHover(slotAt(e, W, toIndex))}
        onPointerLeave={() => setHover(null)}
      >
        {ticks.map((v) => {
          const y = Y(v);
          return (
            <g key={v}>
              <line x1={PAD} x2={W - 10} y1={y} y2={y} stroke={GRID} />
              <text x={PAD - 8} y={y + 4} textAnchor="end">
                {v}
              </text>
            </g>
          );
        })}
        {labels.map((l, i) => (
          <text key={`${l}-${i}`} x={X(i)} y={H - 4} textAnchor="middle">
            {l}
          </text>
        ))}
        {hover !== null && <line x1={X(hover)} x2={X(hover)} y1={10} y2={H - 24} stroke="rgba(14,23,38,.25)" strokeDasharray="3 3" />}
        {series.map((s) => (
          <g key={s.label}>
            <path d={s.values.map((n, i) => `${i ? "L" : "M"}${X(i)},${Y(n)}`).join("")} fill="none" stroke={s.color} strokeWidth={2} strokeLinejoin="round" />
            {hover !== null && <circle cx={X(hover)} cy={Y(s.values[hover]!)} r={4.5} fill={s.color} stroke="#fff" strokeWidth={2} />}
          </g>
        ))}
      </svg>
      {hover !== null && <Tip at={X(hover) / W} title={longLabels[hover]!} aside={aside} rows={byValue.map((s) => ({ label: s.label, value: String(s.values[hover]), color: s.color }))} />}
    </div>
  );
}
