import { median } from "../reports/stats";
import { DAY } from "../lib/time";

/**
 * Why an open deal needs attention, most urgent first. The Pipeline board edges a card with the first two (red,
 * amber) and Reports › Pipeline counts all three, so both read this one rule.
 */
export type DealAttention = "task_overdue" | "stalled" | "close_passed";

export interface AttentionFacts {
  stage_id: string;
  stage_entered_at: string;
  next_step: string | null;
  expected_close: string | null;
  next_task_subject?: string | null;
  next_task_due?: string | null;
}

/** A stage needs this many finished stays before "longer than usual" means anything. */
export const MIN_STAYS_FOR_USUAL_DAYS = 3;

/** Stage id → median whole days a deal spent there before moving on, from the stage history. */
export type UsualStageDays = Map<string, number>;

/**
 * Each stay ends at the next history row of the same deal (a move or a close), so LEAD finds it. Open stays have
 * no end and don't count: they are what the median is compared against.
 */
const STAYS_SQL = `SELECT stage_id, days FROM (
    SELECT h.to_stage_id AS stage_id,
           julianday(LEAD(h.at) OVER (PARTITION BY h.deal_id ORDER BY h.at)) - julianday(h.at) AS days
      FROM deal_stage_history h WHERE h.to_stage_id IS NOT NULL)
  WHERE days IS NOT NULL`;

export async function usualStageDays(db: D1Database): Promise<UsualStageDays> {
  const { results } = await db.prepare(STAYS_SQL).all<{ stage_id: string; days: number }>();
  const byStage = new Map<string, number[]>();
  for (const row of results) byStage.set(row.stage_id, [...(byStage.get(row.stage_id) ?? []), Math.floor(row.days)]);
  const usual: UsualStageDays = new Map();
  for (const [stage, stays] of byStage) if (stays.length >= MIN_STAYS_FOR_USUAL_DAYS) usual.set(stage, median(stays)!);
  return usual;
}

export function dealAttention(deal: AttentionFacts, usual: UsualStageDays, now = Date.now()): DealAttention | null {
  if (deal.next_task_due && Date.parse(deal.next_task_due) < now) return "task_overdue";
  const noNextStep = !deal.next_task_subject && !deal.next_step?.trim();
  const usualDays = usual.get(deal.stage_id);
  const daysInStage = Math.floor((now - Date.parse(deal.stage_entered_at)) / DAY);
  if (noNextStep || (usualDays !== undefined && daysInStage > usualDays)) return "stalled";
  if (deal.expected_close && deal.expected_close < new Date(now).toISOString().slice(0, 10)) return "close_passed";
  return null;
}
