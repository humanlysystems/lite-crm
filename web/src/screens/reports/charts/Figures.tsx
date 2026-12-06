import type { CSSProperties, ReactNode } from "react";
import { Icon, type IconName } from "../../../components/Icon";
import { tint } from "./common";

/** Twelve thin bars, the latest in full color: a figure tile's trend. */
export function Spark({ values, color }: { values: number[]; color: string }) {
  const max = Math.max(...values, 0) || 1;
  return (
    <svg className="spark" width="72" height="40" aria-hidden="true">
      {values.map((v, i) => {
        const h = Math.max(4, (v / max) * 38);
        return <rect key={i} x={i * 6} y={40 - h} width={3.6} height={h} rx={2.2} fill={color} opacity={i === values.length - 1 ? 1 : 0.35} />;
      })}
    </svg>
  );
}

/** The change pill. `goodWhenUp` is false for money owed, where growth is bad news. */
export function Delta({ change, goodWhenUp = true }: { change: number | null; goodWhenUp?: boolean }) {
  if (change === null || !Number.isFinite(change)) return null;
  const pct = Math.round(change * 100);
  if (pct === 0) return <span className="delta flat">0%</span>;
  const good = pct > 0 === goodWhenUp;
  return (
    <span className={`delta ${good ? "up" : "down"}`}>
      {pct > 0 ? "↑" : "↓"} {Math.abs(pct)}%
    </span>
  );
}

export function FigureTile(props: { icon: IconName; label: string; value: string; foot: ReactNode; spark: number[]; color: string }) {
  return (
    <div className="tile s3 fig">
      <div className="head">
        <span className="chip">
          <Icon name={props.icon} />
        </span>
        {props.label}
      </div>
      <div className="body">
        <div>
          <b className="num">{props.value}</b>
          <div className="foot">{props.foot}</div>
        </div>
        <Spark values={props.spark} color={props.color} />
      </div>
    </div>
  );
}

/** Half gauge with ticks and a needle; `rate` is 0–1, or null when nothing was decided. */
export function Gauge({ rate }: { rate: number | null }) {
  const cx = 130;
  const cy = 130;
  const r = 100;
  const p = rate ?? 0;
  const pt = (f: number, rr: number) => [cx - rr * Math.cos(Math.PI * f), cy - rr * Math.sin(Math.PI * f)] as const;
  const [ex, ey] = pt(p, r);
  const [nx, ny] = pt(p, r - 26);
  return (
    <svg className="chart" viewBox="0 0 260 178" style={{ maxWidth: 300, margin: "0 auto" }} role="img" aria-label={`Win rate ${rate === null ? "not available" : `${Math.round(p * 100)}%`}`}>
      {Array.from({ length: 41 }, (_, i) => {
        const [x1, y1] = pt(i / 40, r + 10);
        const [x2, y2] = pt(i / 40, r + 16);
        return <line key={i} x1={x1} y1={y1} x2={x2} y2={y2} stroke={rate !== null && i / 40 <= p ? "var(--ok)" : "rgba(14,23,38,.14)"} strokeWidth={2} strokeLinecap="round" />;
      })}
      <path d={`M${cx - r},${cy} A${r},${r} 0 0 1 ${cx + r},${cy}`} fill="none" stroke="rgba(14,23,38,.08)" strokeWidth={16} strokeLinecap="round" />
      {rate !== null && p > 0 && <path d={`M${cx - r},${cy} A${r},${r} 0 0 1 ${ex},${ey}`} fill="none" stroke="var(--ok)" strokeWidth={16} strokeLinecap="round" />}
      <line x1={cx} y1={cy} x2={nx} y2={ny} stroke="var(--ink)" strokeWidth={3} strokeLinecap="round" />
      <circle cx={cx} cy={cy} r={9} fill="var(--ok)" stroke="#fff" strokeWidth={3} />
      <text x={cx} y={cy + 40} textAnchor="middle" className="val" style={{ fontSize: 22 }}>
        {rate === null ? "–" : `${Math.round(p * 100)}%`}
      </text>
      <text x={cx - r} y={cy + 22} textAnchor="middle">
        0%
      </text>
      <text x={cx + r} y={cy + 22} textAnchor="middle">
        100%
      </text>
    </svg>
  );
}

/** A tick ring filled to `share` (0–1) around a count. */
export function Ring({ share, count, color, caption }: { share: number; count: number; color: string; caption: string }) {
  return (
    <div className="ring-wrap">
      <div className="ring" style={{ ...tint(color), "--p": Math.round(share * 100) } as CSSProperties}>
        <span>
          <b>{count}</b>
          <i>{count === 1 ? "deal" : "deals"}</i>
        </span>
      </div>
      {caption}
    </div>
  );
}
