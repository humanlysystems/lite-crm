import { seriesColor, shortDay } from "./common";

export const EVENT_KINDS = ["sent", "viewed", "signed", "declined"] as const;
export type EventKind = (typeof EVENT_KINDS)[number];
export const EVENT_LABEL: Record<EventKind, string> = { sent: "Sent", viewed: "Opened", signed: "Signed", declined: "Declined" };
export const EVENT_SHAPE: Record<EventKind, string> = { sent: "◆", viewed: "●", signed: "■", declined: "⬟" };

/** A stem shows at most this many markers; a busier day shows its total above the stem. */
const MAX_MARKERS = 7;
const W = 1160;
const H = 220;
const PAD = 30;

/** One marker shape per event kind, so the timeline reads without color. */
export function Marker({ x, y, kind }: { x: number; y: number; kind: EventKind }) {
  const c = seriesColor(EVENT_KINDS.indexOf(kind));
  const edge = { stroke: "#fff", strokeWidth: 1.5 };
  if (kind === "sent") return <path d={`M${x},${y - 7} L${x + 7},${y} L${x},${y + 7} L${x - 7},${y}Z`} fill={c} {...edge} />;
  if (kind === "viewed") return <circle cx={x} cy={y} r={6} fill={c} {...edge} />;
  if (kind === "signed") return <rect x={x - 6} y={y - 6} width={12} height={12} rx={2} fill={c} {...edge} />;
  return <path d={`M${x},${y - 7} L${x + 7},${y - 2} L${x + 4.5},${y + 6} L${x - 4.5},${y + 6} L${x - 7},${y - 2}Z`} fill={c} {...edge} />;
}

/**
 * Markers for one day, in event order. A day with more events than fit keeps each kind's share of the stem, at
 * least one marker per kind that happened.
 */
function dayMarkers(day: Record<EventKind, number>): EventKind[] {
  const total = EVENT_KINDS.reduce((n, k) => n + day[k], 0);
  if (total <= MAX_MARKERS) return EVENT_KINDS.flatMap((k) => Array<EventKind>(day[k]).fill(k));
  return EVENT_KINDS.flatMap((k) => Array<EventKind>(day[k] ? Math.max(1, Math.round((day[k] / total) * MAX_MARKERS)) : 0).fill(k)).slice(0, MAX_MARKERS);
}

/** Signing events per day as stems with stacked markers. */
export function Lollipop({ days }: { days: ({ day: string } & Record<EventKind, number>)[] }) {
  const X = (d: number) => PAD + (d / Math.max(days.length - 1, 1)) * (W - PAD * 2);
  const labelEvery = days.length > 16 ? 3 : 1;
  return (
    <svg className="chart" viewBox={`0 0 ${W} 250`} role="img" aria-label={days.map((d) => `${shortDay(d.day)}: ${EVENT_KINDS.map((k) => `${d[k]} ${EVENT_LABEL[k].toLowerCase()}`).join(", ")}`).join("; ")}>
      <line x1={PAD} x2={W - PAD} y1={H - 10} y2={H - 10} stroke="rgba(14,23,38,.14)" />
      {days.map((d, i) => {
        const x = X(i);
        const marks = dayMarkers(d);
        const total = EVENT_KINDS.reduce((n, k) => n + d[k], 0);
        return (
          <g key={d.day}>
            <title>{`${shortDay(d.day)}: ${EVENT_KINDS.map((k) => `${d[k]} ${EVENT_LABEL[k].toLowerCase()}`).join(", ")}`}</title>
            {marks.length > 0 && <line x1={x} x2={x} y1={H - 10} y2={H - 10 - marks.length * 24 - 6} stroke="rgba(14,23,38,.15)" />}
            {marks.map((kind, j) => (
              <Marker key={`${kind}${j}`} x={x} y={H - 26 - j * 24} kind={kind} />
            ))}
            {total > MAX_MARKERS && (
              <text x={x} y={H - 26 - MAX_MARKERS * 24} textAnchor="middle" className="lbl">
                {total}
              </text>
            )}
            {i % labelEvery === 0 && (
              <text x={x} y={H + 8} textAnchor="middle">
                {shortDay(d.day)}
              </text>
            )}
          </g>
        );
      })}
    </svg>
  );
}

/** A document card's own timeline on the axis all cards share: sent marker, then where it ended or stands today. */
export function DocLine({ from, to, color, startLabel, endLabel }: { from: number; to: number; color: string; startLabel: string; endLabel: string }) {
  const a = 10 + from * 280;
  const b = 10 + to * 280;
  return (
    <svg className="chart" viewBox="0 0 300 50" aria-hidden="true">
      <line x1={10} x2={290} y1={25} y2={25} stroke="rgba(14,23,38,.14)" strokeWidth={2} />
      <line x1={a} x2={b} y1={25} y2={25} stroke={color} strokeWidth={3} strokeLinecap="round" />
      <path d={`M${a},18 L${a + 7},25 L${a},32 L${a - 7},25Z`} fill="var(--c1)" stroke="#fff" strokeWidth={1.5} />
      <circle cx={b} cy={25} r={6} fill={color} stroke="#fff" strokeWidth={1.5} />
      <text x={10} y={48}>
        {startLabel}
      </text>
      <text x={290} y={48} textAnchor="end">
        {endLabel}
      </text>
    </svg>
  );
}
