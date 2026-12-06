import { type AttentionFacts, type DealAttention, dealAttention, usualStageDays } from "../crm/deal-attention";
import { NEXT_TASK_COLUMNS } from "../crm/deals";
import { visibleFilter } from "../crm/visibility";
import { type ReportContext, rows } from "./context";
import { groupBy, sum, topWithOther } from "./stats";
import { ymd } from "./window";

/**
 * The bubbles chart shows this many deals, of all stages or of one. Sending this many of each stage covers both:
 * the biggest seven overall are among them.
 */
export const BIGGEST_PER_STAGE = 7;
/** Expected closes covers the current month and the five after it, between "Past due" and "No date". */
export const CLOSE_MONTHS = 6;

interface OpenDeal extends AttentionFacts {
  id: string;
  name: string;
  amount: number;
  currency: string;
}

/** Month keys (YYYY-MM) from the current month on. */
function monthsFrom(now: number, count: number): string[] {
  const d = new Date(now);
  return Array.from({ length: count }, (_, i) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + i, 1)).toISOString().slice(0, 7));
}

/**
 * Reports › Pipeline: the biggest open deals, open value per stage with its change since the period started, expected
 * closes by month and stage, why deals were lost, and how many open deals need attention (the board's card rule).
 */
export async function pipelineReport(ctx: ReportContext) {
  const { db, window, currency, scope, now } = ctx;
  const dealScope = visibleFilter(scope, "deals", "d");
  const start = window.since;

  const [stagesResult, openResult, startResult, lostResult] = await db.batch([
    db.prepare("SELECT id, name FROM stages WHERE archived_at IS NULL ORDER BY position"),
    db
      .prepare(
        `SELECT d.id, d.name, d.amount, d.currency, d.stage_id, d.stage_entered_at, d.expected_close, d.next_step, ${NEXT_TASK_COLUMNS}
           FROM deals d WHERE d.archived_at IS NULL AND d.outcome = 'open'${dealScope.sql}`,
      )
      .bind(...dealScope.binds),
    // Where each deal open at the start of the period stood then: its last stage move up to that instant. A deal
    // closed then is left out, including one reopened since (its closure row keeps when it was closed).
    db
      .prepare(
        `SELECT d.amount, COALESCE((SELECT h.to_stage_id FROM deal_stage_history h WHERE h.deal_id = d.id AND h.at <= ? ORDER BY h.at DESC LIMIT 1), d.stage_id) AS stage_id
           FROM deals d WHERE d.archived_at IS NULL AND d.currency = ? AND d.created_at <= ? AND (d.outcome = 'open' OR d.closed_at > ?)
            AND NOT EXISTS (SELECT 1 FROM deal_closures c WHERE c.deal_id = d.id AND c.closed_at <= ? AND c.reopened_at > ?)${dealScope.sql}`,
      )
      .bind(start, currency, start, start, start, start, ...dealScope.binds),
    db
      .prepare(
        `SELECT COALESCE(r.label, '') AS label, COUNT(*) AS count FROM deals d LEFT JOIN close_reasons r ON r.id = d.close_reason_id
          WHERE d.archived_at IS NULL AND d.outcome = 'lost' AND d.closed_at >= ?${dealScope.sql} GROUP BY label`,
      )
      .bind(start, ...dealScope.binds),
  ]);

  const stages = rows<{ id: string; name: string }>(stagesResult);
  const open = rows<OpenDeal>(openResult);
  const inCurrency = open.filter((d) => d.currency === currency);
  const valueByStage = (list: { stage_id: string; amount: number }[]) => groupBy(list, (d) => d.stage_id);
  const nowByStage = valueByStage(inCurrency);
  const startByStage = valueByStage(rows<{ stage_id: string; amount: number }>(startResult));
  const stageIndex = new Map(stages.map((s, i) => [s.id, i]));

  const usual = await usualStageDays(db, scope);
  const attention = open.map((d) => dealAttention(d, usual, now));
  const countOf = (kind: DealAttention | null) => attention.filter((a) => a === kind).length;

  const today = ymd(now);
  const months = monthsFrom(now, CLOSE_MONTHS);
  const bucketOf = (d: OpenDeal) => (!d.expected_close ? "none" : d.expected_close < today ? "past" : d.expected_close.slice(0, 7));
  const closeBuckets = groupBy(inCurrency, bucketOf);
  const lost = rows<{ label: string; count: number }>(lostResult);

  return {
    stages: stages.map((s) => {
      const amount = sum((nowByStage.get(s.id) ?? []).map((d) => d.amount));
      return {
        id: s.id,
        name: s.name,
        count: nowByStage.get(s.id)?.length ?? 0,
        amount,
        change: start ? amount - sum((startByStage.get(s.id) ?? []).map((d) => d.amount)) : null,
      };
    }),
    biggest: [...groupBy(inCurrency, (d) => d.stage_id).values()]
      .flatMap((list) => list.filter((d) => d.amount > 0).sort((a, b) => b.amount - a.amount).slice(0, BIGGEST_PER_STAGE))
      .sort((a, b) => b.amount - a.amount)
      .map((d) => ({ id: d.id, name: d.name, amount: d.amount, stageId: d.stage_id, progress: ((stageIndex.get(d.stage_id) ?? 0) + 1) / Math.max(stages.length, 1) })),
    closes: ["past", ...months, "none"].map((key) => ({
      key,
      byStage: stages.map((s) => sum((closeBuckets.get(key) ?? []).filter((d) => d.stage_id === s.id).map((d) => d.amount))),
    })),
    lostReasons: {
      total: sum(lost.map((r) => r.count)),
      reasons: topWithOther(lost, 3, (rest) => ({ label: "Other", count: sum(rest.map((r) => r.count)) })),
    },
    attention: {
      open: open.length,
      taskOverdue: countOf("task_overdue"),
      stalled: countOf("stalled"),
      closePassed: countOf("close_passed"),
      onTrack: countOf(null),
    },
  };
}
