import type { CSSProperties, ReactNode } from "react";
import { tint } from "./common";

export interface TipRow {
  label: string;
  value: string;
  color: string;
}

/**
 * The hover card over a chart, placed beside the hovered mark. `at` is the mark's x as a fraction of the chart's
 * width; past the middle the card sits to the mark's left so it never runs off the tile.
 */
export function Tip({ at, top = 10, title, aside, rows }: { at: number; top?: number; title: string; aside?: ReactNode; rows: TipRow[] }) {
  const side: CSSProperties = at > 0.5 ? { right: `calc(${(1 - at) * 100}% + 14px)` } : { left: `calc(${at * 100}% + 14px)` };
  return (
    <div className="tip" style={{ ...side, top }} role="status">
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
