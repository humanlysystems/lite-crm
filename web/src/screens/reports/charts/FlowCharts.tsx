import { useId } from "react";
import { shortDay } from "./common";

export interface FlowNode {
  label: string;
  count: number;
  color: string;
}

const W = 1160;
const H = 270;
const X0 = 20;
const W0 = 130;
const X1 = 470;
const W1 = 150;
const X2 = 990;
const W2 = 150;
const SOURCE_GAP = 14;
const OUTCOME_GAP = 28;
/** Bands start and end this far under their boxes, so a box's rounded corners never leave a gap. */
const TUCK = 10;

/**
 * Labeled boxes joined by bands: all new leads, then each source, then each outcome. `flows[s][o]` is how many
 * leads from source s ended at outcome o. Band width is the number of leads.
 */
export function Sankey({ total, totalLabel, sources, outcomes, flows }: { total: number; totalLabel: string; sources: FlowNode[]; outcomes: FlowNode[]; flows: number[][] }) {
  const uid = useId().replace(/:/g, "");
  const room = H - 20;
  const k = Math.min((room - (sources.length - 1) * SOURCE_GAP) / Math.max(total, 1), (room - (outcomes.length - 1) * OUTCOME_GAP) / Math.max(total, 1));
  const stack = (nodes: FlowNode[], gap: number) => {
    const height = nodes.reduce((n, x) => n + x.count * k, 0) + (nodes.length - 1) * gap;
    let y = (H - height) / 2;
    return nodes.map((n) => {
      const top = y;
      y += n.count * k + gap;
      return top;
    });
  };
  const srcY = stack(sources, SOURCE_GAP);
  const outY = stack(outcomes, OUTCOME_GAP);
  const totalY = (H - total * k) / 2;
  const band = (x1: number, a1: number, a2: number, x2: number, b1: number, b2: number) => {
    const s = x1 - TUCK;
    const e = x2 + TUCK;
    const m = (s + e) / 2;
    return `M${s},${a1} C${m},${a1} ${m},${b1} ${e},${b1} L${e},${b2} C${m},${b2} ${m},${a2} ${s},${a2}Z`;
  };
  const outOffset = outcomes.map(() => 0);
  let totalOffset = 0;
  return (
    <svg className="chart" viewBox={`0 0 ${W} ${H}`} role="img" aria-label={`${total} leads. ${sources.map((s) => `${s.label} ${s.count}`).join(", ")}. ${outcomes.map((o) => `${o.label} ${o.count}`).join(", ")}.`}>
      <defs>
        {sources.map((s, i) => (
          <linearGradient key={`a${i}`} id={`${uid}a${i}`} x1="0" x2="1">
            <stop offset="0" stopColor="var(--ink-3)" stopOpacity={0.35} />
            <stop offset="1" stopColor={s.color} stopOpacity={0.35} />
          </linearGradient>
        ))}
        {sources.flatMap((s, i) =>
          outcomes.map((o, j) => (
            <linearGradient key={`b${i}-${j}`} id={`${uid}b${i}-${j}`} x1="0" x2="1">
              <stop offset="0" stopColor={s.color} stopOpacity={0.35} />
              <stop offset="1" stopColor={o.color} stopOpacity={0.35} />
            </linearGradient>
          )),
        )}
      </defs>
      {sources.map((s, i) => {
        const from = totalY + totalOffset;
        totalOffset += s.count * k;
        return <path key={`ta${i}`} d={band(X0 + W0, from, from + s.count * k, X1, srcY[i]!, srcY[i]! + s.count * k)} fill={`url(#${uid}a${i})`} />;
      })}
      {sources.map((s, i) => {
        let offset = 0;
        return outcomes.map((o, j) => {
          const f = flows[i]?.[j] ?? 0;
          if (!f) return null;
          const path = band(X1 + W1, srcY[i]! + offset, srcY[i]! + offset + f * k, X2, outY[j]! + outOffset[j]!, outY[j]! + outOffset[j]! + f * k);
          offset += f * k;
          outOffset[j]! += f * k;
          return (
            <path key={`tb${i}-${j}`} d={path} fill={`url(#${uid}b${i}-${j})`}>
              <title>{`${s.label} → ${o.label}: ${f}`}</title>
            </path>
          );
        });
      })}
      <FlowBox x={X0} y={totalY} w={W0} h={total * k} color="var(--ink-2)" label={totalLabel} count={total} />
      {sources.map((s, i) => (
        <FlowBox key={s.label} x={X1} y={srcY[i]!} w={W1} h={s.count * k} color={s.color} label={s.label} count={s.count} />
      ))}
      {outcomes.map((o, i) => (
        <FlowBox key={o.label} x={X2} y={outY[i]!} w={W2} h={o.count * k} color={o.color} label={o.label} count={o.count} />
      ))}
    </svg>
  );
}

/** A flow box: the count and label inside, stacked when the box is tall, side by side when short, hidden when tiny. */
function FlowBox({ x, y, w, h, color, label, count }: { x: number; y: number; w: number; h: number; color: string; label: string; count: number }) {
  const mid = Math.min(h / 2, 22) + 4;
  const name = label.length > 18 ? `${label.slice(0, 17)}…` : label;
  return (
    <g>
      <title>{`${label}: ${count}`}</title>
      <rect x={x} y={y} width={w} height={Math.max(h, 2)} rx={6} fill={color} />
      {h >= 16 && (
        <text x={x + 12} y={y + mid} style={{ fill: "#fff", fontWeight: 600, fontSize: h > 30 ? 15 : 12 }}>
          {count}
        </text>
      )}
      {h > 44 ? (
        <text x={x + 12} y={y + mid + 16} style={{ fill: "#fff", opacity: 0.85, fontSize: 11 }}>
          {name}
        </text>
      ) : (
        h >= 16 && (
          <text x={x + 40} y={y + h / 2 + 4} style={{ fill: "#fff", opacity: 0.9, fontSize: 11 }}>
            {name}
          </text>
        )
      )}
    </g>
  );
}

/** Thin bars per day (or week), leads in the first color with the part already turned into deals in the second. */
export function DenseBars({ buckets, unit }: { buckets: { start: string; leads: number; deals: number }[]; unit: "day" | "week" }) {
  const step = (440 - 8) / Math.max(buckets.length, 1);
  const width = Math.min(Math.max(step * 0.55, 1.2), 8);
  const max = Math.max(1, ...buckets.map((b) => b.leads));
  const scale = 140 / max;
  return (
    <svg className="chart" viewBox="0 0 440 170" style={{ marginTop: 12 }} role="img" aria-label={`New leads per ${unit}, ${buckets[0] ? shortDay(buckets[0].start) : ""} to ${buckets.at(-1) ? shortDay(buckets.at(-1)!.start) : ""}`}>
      {buckets.map((b, i) => {
        const x = 4 + i * step;
        const hLead = b.leads * scale;
        const hDeal = b.deals * scale;
        return (
          <g key={b.start}>
            <title>{`${unit === "week" ? "Week of " : ""}${shortDay(b.start)}: ${b.leads} new, ${b.deals} turned into deals`}</title>
            <rect x={x - 1} y={0} width={step} height={150} fill="transparent" />
            {hLead - hDeal > 0 && <rect x={x} y={150 - hLead} width={width} height={Math.max(hLead - hDeal - 1, 0)} rx={width / 2} fill="var(--c1)" />}
            {b.deals > 0 && <rect x={x} y={150 - hDeal} width={width} height={hDeal} rx={width / 2} fill="var(--c2)" />}
          </g>
        );
      })}
      <line x1={0} x2={440} y1={151} y2={151} stroke="rgba(14,23,38,.12)" />
      {buckets[0] && (
        <text x={4} y={166}>
          {shortDay(buckets[0].start)}
        </text>
      )}
      {buckets.at(-1) && (
        <text x={436} y={166} textAnchor="end">
          {shortDay(buckets.at(-1)!.start)}
        </text>
      )}
    </svg>
  );
}
