import { z } from "zod";
import { DAY } from "../lib/time";

export const ReportQuery = z.object({
  period: z.enum(["30", "90", "365", "all"]).default("90"),
  currency: z.string().regex(/^[A-Z]{3}$/).optional(),
});
export type Period = z.infer<typeof ReportQuery>["period"];

/** Figure tiles draw this many bars in their small trend. */
export const SPARK_BUCKETS = 12;

/**
 * The time a report covers. `since` is "" for all time, so `col >= since` keeps every row. The trend bars always
 * cover a bounded window: the period itself, or the last 12 months for all time. `previousSince` starts the period
 * before, for the change pill; all time has none.
 */
export interface ReportWindow {
  since: string;
  previousSince: string | null;
  sparkStart: number;
  sparkEnd: number;
}

export function reportWindow(period: Period, now = Date.now()): ReportWindow {
  if (period === "all") return { since: "", previousSince: null, sparkStart: now - 365 * DAY, sparkEnd: now };
  const span = Number(period) * DAY;
  return { since: iso(now - span), previousSince: iso(now - 2 * span), sparkStart: now - span, sparkEnd: now };
}

/** Which trend bar a timestamp falls in, or -1 outside the window. */
export function sparkIndex(at: string, window: Pick<ReportWindow, "sparkStart" | "sparkEnd">): number {
  const t = Date.parse(at);
  if (!(t >= window.sparkStart && t <= window.sparkEnd)) return -1;
  return Math.min(SPARK_BUCKETS - 1, Math.floor(((t - window.sparkStart) / (window.sparkEnd - window.sparkStart)) * SPARK_BUCKETS));
}

/** The end of each trend bar, oldest first: the instants a "value at a point in time" trend is sampled at. */
export function sparkEnds(window: Pick<ReportWindow, "sparkStart" | "sparkEnd">): number[] {
  const step = (window.sparkEnd - window.sparkStart) / SPARK_BUCKETS;
  return Array.from({ length: SPARK_BUCKETS }, (_, i) => window.sparkStart + step * (i + 1));
}

export const iso = (ms: number) => new Date(ms).toISOString();
export const ymd = (ms: number) => iso(ms).slice(0, 10);
