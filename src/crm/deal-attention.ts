import { median } from "../reports/stats";
import { DAY } from "../lib/time";
import { visibleFilter } from "./visibility";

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
 * Each stay ends at the deal's next event: a stage move, or a close. Closing and reopening write deal_closures, not
 * stage rows, so they join the history here: a close starts no stay (its row is dropped after LEAD), and a reopening
 * starts a new stay in the stage the deal held when it closed, since reopening keeps the stage. Open stays have no
 * end and don't count: they are what the median is compared against.
 */
const staysSql = (dealFilter: string) => `SELECT stage_id, days FROM (
    SELECT e.stage_id, julianday(LEAD(e.at) OVER (PARTITION BY e.deal_id ORDER BY e.at)) - julianday(e.at) AS days
      FROM (SELECT deal_id, to_stage_id AS stage_id, at FROM deal_stage_history
            UNION ALL SELECT deal_id, NULL, closed_at FROM deal_closures
            UNION ALL SELECT c.deal_id,
                             (SELECT h.to_stage_id FROM deal_stage_history h WHERE h.deal_id = c.deal_id AND h.at <= c.closed_at ORDER BY h.at DESC LIMIT 1),
                             c.reopened_at
                        FROM deal_closures c WHERE c.reopened_at IS NOT NULL) e
     WHERE e.deal_id IN (SELECT d.id FROM deals d WHERE d.archived_at IS NULL${dealFilter}))
  WHERE stage_id IS NOT NULL AND days IS NOT NULL`;

/**
 * The usual days per stage, from the live (not archived) deals the reader may see (`scope` as from ownerScope), so a limited rep's
 * board and counts never move because of deals outside their scope.
 */
export async function usualStageDays(db: D1Database, scope: string | null): Promise<UsualStageDays> {
  const visible = visibleFilter(scope, "deals", "d");
  const { results } = await db
    .prepare(staysSql(visible.sql))
    .bind(...visible.binds)
    .all<{ stage_id: string; days: number }>();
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
