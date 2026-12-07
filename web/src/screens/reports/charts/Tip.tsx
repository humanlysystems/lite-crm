import { type CSSProperties, type ReactNode, useLayoutEffect, useRef, useState } from "react";
import { tint } from "./common";

export interface TipRow {
  label: string;
  value: string;
  color: string;
}

/**
 * The hover card over a chart, placed beside the hovered mark. `at` is the mark's x as a fraction of the chart's
 * width; past the middle of what is visible the card sits to the mark's left so it never runs off the tile.
 */
export function Tip({ at, top = 10, title, aside, rows }: { at: number; top?: number; title: string; aside?: ReactNode; rows: TipRow[] }) {
  const ref = useRef<HTMLDivElement>(null);
  const [toLeft, setToLeft] = useState(at > 0.5);
  // Inside a sideways scroller (phones) only part of the chart shows: judge "past the middle" on that part.
  useLayoutEffect(() => {
    const chart = ref.current?.parentElement;
    const scroller = chart?.closest<HTMLElement>(".side-scroll");
    const scrolls = chart && scroller && scroller.scrollWidth > scroller.clientWidth + 1;
    setToLeft(scrolls ? at * chart.offsetWidth - scroller.scrollLeft > scroller.clientWidth / 2 : at > 0.5);
  }, [at]);
  // A narrow visible part may still be too small for the card on either side: nudge it back inside.
  useLayoutEffect(() => {
    const tip = ref.current;
    const scroller = tip?.closest<HTMLElement>(".side-scroll");
    if (!tip) return;
    tip.style.transform = "";
    if (!scroller || scroller.scrollWidth <= scroller.clientWidth + 1) return;
    const card = tip.getBoundingClientRect();
    const view = scroller.getBoundingClientRect();
    const shift = card.left < view.left ? view.left - card.left + 4 : card.right > view.right ? view.right - card.right - 4 : 0;
    if (shift) tip.style.transform = `translateX(${shift}px)`;
  });
  const side: CSSProperties = toLeft ? { right: `calc(${(1 - at) * 100}% + 14px)` } : { left: `calc(${at * 100}% + 14px)` };
  return (
    <div ref={ref} className="tip" style={{ ...side, top }} role="status">
      <div className="t">
        <span>{title}</span>
        {aside && <span>{aside}</span>}
      </div>
      {rows.map((r) => (
        <div key={r.label} className="r" style={tint(r.color)}>
          {r.label}
          <b>{r.value}</b>
        </div>
      ))}
    </div>
  );
}

/** Index of the slot under the pointer, for a chart drawn in `width` viewBox units across `count` evenly spaced slots. */
export function slotAt(event: React.PointerEvent<SVGSVGElement>, width: number, toIndex: (x: number) => number): number {
  const box = event.currentTarget.getBoundingClientRect();
  return toIndex(((event.clientX - box.left) / box.width) * width);
}
