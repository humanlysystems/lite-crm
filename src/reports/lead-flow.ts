import { visibleFilter } from "../crm/visibility";
import { DAY } from "../lib/time";
import { type ReportContext, rows } from "./context";
import { groupBy, sum, topWithOther } from "./stats";
import { periodStart, ymd } from "./window";

/** Where a lead ended up, in the order the flow chart stacks them. */
export const LEAD_OUTCOMES = ["deal", "open", "converted", "disqualified"] as const;
export type LeadOutcome = (typeof LEAD_OUTCOMES)[number];
/** The flow chart names this many sources and folds the rest into "Other". */
export const FLOW_SOURCES = 4;
/** "Lead to deal, by source" lists at most this many site and form pairs. */
export const RATE_SOURCES = 8;
export const HAND_ADDED = "Added by hand";

interface LeadRow {
  source_site: string;
  source_form: string;
  status: string;
  has_deal: number;
  created_at: string;
}

const outcomeOf = (l: LeadRow): LeadOutcome =>
  l.has_deal ? "deal" : l.status === "converted" ? "converted" : l.status === "disqualified" ? "disqualified" : "open";
const outcomeCounts = (list: LeadRow[]) => Object.fromEntries(LEAD_OUTCOMES.map((o) => [o, list.filter((l) => outcomeOf(l) === o).length])) as Record<LeadOutcome, number>;

/**
 * Reports › Lead flow: new leads from source to outcome, new leads per day (per week past 90 days), and each
 * source's rate from lead to deal. A lead "turned into a deal" when converting it made a deal.
 */
export async function leadFlowReport(ctx: ReportContext) {
  const { db, window, scope, now } = ctx;
  const leadScope = visibleFilter(scope, "leads", "l");
  const result = await db
    .prepare(
      `SELECT l.source_site, l.source_form, l.status, EXISTS (SELECT 1 FROM deals cd WHERE cd.source_lead_id = l.id) AS has_deal, l.created_at
         FROM leads l WHERE l.archived_at IS NULL AND l.created_at >= ?${leadScope.sql}`,
    )
    .bind(window.since, ...leadScope.binds)
    .all<LeadRow>();
  const leads = result.results;

  const bySite = [...groupBy(leads, (l) => l.source_site.trim() || HAND_ADDED)].map(([label, list]) => ({ label, count: list.length, outcomes: outcomeCounts(list) }));
  const sources = topWithOther(bySite, FLOW_SOURCES - 1, (rest) => ({
    label: "Other",
    count: sum(rest.map((r) => r.count)),
    outcomes: Object.fromEntries(LEAD_OUTCOMES.map((o) => [o, sum(rest.map((r) => r.outcomes[o]))])) as Record<LeadOutcome, number>,
  }));

  const pairLabel = (l: LeadRow) => [l.source_site.trim(), l.source_form.trim()].filter(Boolean).join(" · ") || HAND_ADDED;
  const rates = [...groupBy(leads, pairLabel)]
    .map(([label, list]) => ({ label, leads: list.length, deals: list.filter((l) => l.has_deal).length }))
    .sort((a, b) => b.deals / b.leads - a.deals / a.leads || b.leads - a.leads)
    .slice(0, RATE_SOURCES);

  return { total: leads.length, outcomes: outcomeCounts(leads), sources, rates, perDay: leadsPerBucket(leads, ctx.period, now) };
}

/**
 * New leads per day for 30 or 90 days; per week over the last 365 days for longer periods, so bars stay readable.
 * The first bar starts where the period starts, so the bars add up to the total (the last week can be partial).
 */
function leadsPerBucket(leads: LeadRow[], period: ReportContext["period"], now: number) {
  const weekly = period === "365" || period === "all";
  const unit = weekly ? 7 : 1;
  const days = weekly ? 365 : Number(period);
  const count = Math.ceil(days / unit);
  const firstStart = periodStart(days, now);
  const buckets = Array.from({ length: count }, (_, i) => ({ start: ymd(firstStart + i * unit * DAY), leads: 0, deals: 0 }));
  for (const l of leads) {
    const i = Math.floor((Date.parse(l.created_at.slice(0, 10)) - firstStart) / (unit * DAY));
    if (i < 0 || i >= count) continue;
    buckets[i]!.leads++;
    if (l.has_deal) buckets[i]!.deals++;
  }
  return { unit: weekly ? "week" : "day", buckets };
}
