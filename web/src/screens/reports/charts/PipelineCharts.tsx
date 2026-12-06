import { useState } from "react";
import { slotAt, Tip } from "./Tip";

export interface Bubble {
  id: string;
  name: string;
  amount: string;
  amountMinor: number;
  stage: string;
  color: string;
  /** How far through the stages the deal is, 0–1. */
  progress: number;
}

const BW = 640;
const BH = 300;

/**
 * Places circles from the biggest out, each at the first free spot along a widening spiral from the middle, so the
 * largest deal sits centred and nothing overlaps.
 */
function pack(radii: number[]): { x: number; y: number }[] {
  const placed: { x: number; y: number; r: number }[] = [];
  for (const r of radii) {
    let spot = { x: BW / 2, y: BH / 2 };
    for (let step = 0; step < 4000; step++) {
      const angle = step * 0.37;
      const distance = step * 0.6;
      const x = BW / 2 + distance * Math.cos(angle) * 1.8;
      const y = BH / 2 + distance * Math.sin(angle);
      if (x - r < 4 || x + r > BW - 4 || y - r < 4 || y + r > BH - 4) continue;
      if (placed.every((p) => Math.hypot(p.x - x, p.y - y) >= p.r + r + 10)) {
        spot = { x, y };
        break;
      }
    }
    placed.push({ ...spot, r });
  }
  return placed;
}

/** The biggest open deals as circles: area by amount, the arc by progress through the stages. */
export function Bubbles({ deals }: { deals: Bubble[] }) {
  const max = Math.max(1, ...deals.map((d) => d.amountMinor));
  const radii = deals.map((d) => 18 + 28 * Math.sqrt(d.amountMinor / max));
  const spots = pack(radii);
  return (
    <svg className="chart" viewBox={`0 0 ${BW} ${BH}`} role="img" aria-label={deals.map((d) => `${d.name}, ${d.amount}, ${d.stage}`).join("; ")}>
      {deals.map((d, i) => {
        const r = radii[i]!;
        const { x, y } = spots[i]!;
        const ring = 2 * Math.PI * (r - 4);
        const big = r > 30;
        return (
          <g key={d.id}>
            <title>{`${d.name}: ${d.amount}, ${d.stage}`}</title>
            <circle cx={x} cy={y} r={r} fill={d.color} fillOpacity={0.1} stroke={d.color} strokeOpacity={0.25} />
            <circle cx={x} cy={y} r={r - 4} fill="none" stroke={d.color} strokeWidth={3.5} strokeLinecap="round" strokeDasharray={`${ring * d.progress} ${ring}`} transform={`rotate(-90 ${x} ${y})`} />
            <text x={x} y={y + (big ? 0 : 4)} textAnchor="middle" className="val" style={{ fontSize: big ? 14 : 11 }}>
              {d.amount}
            </text>
            {big && (
              <text x={x} y={y + 16} textAnchor="middle" style={{ fontSize: 10 }}>
                {d.name.length > 16 ? `${d.name.slice(0, 15)}…` : d.name}
              </text>
            )}
          </g>
        );
      })}
    </svg>
  );
}

export interface StackColumn {
  label: string;
  longLabel: string;
  /** Faded: the "Past due" and "No date" columns sit outside the months. */
  faded: boolean;
  parts: { label: string; color: string; value: number; text: string }[];
  total: string;
}

const SW = 640;
const SH = 190;
const COLUMN = 34;

/** Rounded stacked bars on a light track, one per column, with a hover card listing each part. */
export function StackedColumns({ columns }: { columns: StackColumn[] }) {
  const [hover, setHover] = useState<number | null>(null);
  const max = Math.max(1, ...columns.map((c) => c.parts.reduce((n, p) => n + p.value, 0))) * 1.1;
  const gap = (SW - 30 - columns.length * COLUMN) / Math.max(columns.length - 1, 1);
  const left = (i: number) => 20 + i * (COLUMN + gap);
  const toIndex = (x: number) => Math.max(0, Math.min(columns.length - 1, Math.floor((x - 20 + gap / 2) / (COLUMN + gap))));
  const hovered = hover === null ? null : columns[hover]!;
  return (
    <div className="chart-wrap">
      <svg className="chart" viewBox={`0 0 ${SW} 230`} role="img" aria-label={columns.map((c) => `${c.longLabel}: ${c.total}`).join("; ")} onPointerMove={(e) => setHover(slotAt(e, SW, toIndex))} onPointerLeave={() => setHover(null)}>
        {columns.map((c, i) => {
          let y = SH;
          return (
            <g key={c.label}>
              <rect x={left(i)} y={6} width={COLUMN} height={SH - 6} rx={8} fill="rgba(14,23,38,.04)" />
              {c.parts.map((p) => {
                if (!p.value) return null;
                const h = (p.value / max) * (SH - 10);
                y -= h;
                return <rect key={p.label} x={left(i)} y={y + 1} width={COLUMN} height={Math.max(h - 2, 1)} rx={6} fill={p.color} opacity={c.faded ? 0.45 : 1} />;
              })}
              <text x={left(i) + COLUMN / 2} y={SH + 20} textAnchor="middle" style={hover === i ? { fill: "var(--ink)", fontWeight: 600 } : undefined}>
                {c.label}
              </text>
            </g>
          );
        })}
      </svg>
      {hovered && (
        <Tip
          at={(left(hover!) + COLUMN / 2) / SW}
          top={30}
          title={hovered.longLabel}
          aside={hovered.total}
          rows={[...hovered.parts].reverse().filter((p) => p.value).map((p) => ({ label: p.label, value: p.text, color: p.color }))}
        />
      )}
    </div>
  );
}

/** One leaf per reason, its length by count, the count near the tip. Up to four leaves, a quarter turn apart. */
export function Petals({ values, colors, labels }: { values: number[]; colors: string[]; labels: string[] }) {
  const cx = 110;
  const cy = 110;
  const max = Math.max(1, ...values);
  return (
    <svg className="chart" viewBox="0 0 220 220" style={{ maxWidth: 270, margin: "0 auto 6px" }} role="img" aria-label={labels.map((l, i) => `${l}: ${values[i]}`).join("; ")}>
      <circle cx={cx} cy={cy} r={96} fill="none" stroke="rgba(14,23,38,.06)" strokeDasharray="2 4" />
      {values.map((v, i) => {
        const len = 52 + (v / max) * 50;
        const w = 36;
        const angle = -45 + i * 90;
        const a = (angle * Math.PI) / 180;
        const r = len * 0.62;
        return (
          <g key={labels[i]}>
            <title>{`${labels[i]}: ${v}`}</title>
            <g transform={`rotate(${angle} ${cx} ${cy})`}>
              <path
                d={`M${cx},${cy} C${cx + len * 0.35},${cy - w} ${cx + len * 0.95},${cy - w * 0.8} ${cx + len},${cy} C${cx + len * 0.95},${cy + w * 0.8} ${cx + len * 0.35},${cy + w} ${cx},${cy}Z`}
                fill={colors[i]}
                fillOpacity={0.88}
                stroke="#fff"
                strokeWidth={2}
              />
            </g>
            <text x={cx + r * Math.cos(a)} y={cy + r * Math.sin(a) + 4} textAnchor="middle" style={{ fill: "#fff", fontWeight: 600, fontSize: 13 }}>
              {v}
            </text>
          </g>
        );
      })}
      <circle cx={cx} cy={cy} r={7} fill="#fff" stroke="rgba(14,23,38,.12)" />
    </svg>
  );
}
