import type { CSSProperties } from "react";

/**
 * Series colors in their fixed order (blue, orange, teal, violet), checked together for color blindness. A fifth
 * series is never given a new hue: it is drawn in the neutral ink instead.
 */
export const SERIES = ["var(--c1)", "var(--c2)", "var(--c3)", "var(--c4)"] as const;
export const NEUTRAL = "var(--ink-3)";
export const seriesColor = (index: number) => SERIES[index] ?? NEUTRAL;

/** Inline style that sets the --c custom property the dashboard CSS reads for a mark's color. */
export const tint = (color: string): CSSProperties => ({ "--c": color }) as CSSProperties;

/** The quiet grey used for tracks, grid lines and empty ticks in every chart. */
export const TRACK = "rgba(14,23,38,.1)";
export const GRID = "rgba(14,23,38,.07)";

/** "Dec 6" from YYYY-MM-DD, read as a calendar day (no time zone shift). */
export const shortDay = (ymd: string) => new Date(`${ymd}T00:00:00Z`).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });

/** "Dec" or "December" from YYYY-MM. */
export const monthName = (ym: string, long = false) => new Date(`${ym}-01T00:00:00Z`).toLocaleDateString("en-US", { month: long ? "long" : "short", timeZone: "UTC" });

/** A rounded axis top a little above the largest value, so the tallest mark never touches the frame. */
export function niceMax(value: number): number {
  if (value <= 0) return 1;
  const raised = value * 1.1;
  const magnitude = 10 ** Math.floor(Math.log10(raised));
  return Math.ceil(raised / magnitude) * magnitude;
}
