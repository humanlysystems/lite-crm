import { Hono } from "hono";
import { z } from "zod";
import { requireUser } from "../auth/require-user";
import { parseQuery } from "../crm/common";
import { getCurrencies } from "../crm/currencies";
import { daysBetween } from "../crm/deals";
import { ownerScope, scopeFilter } from "../crm/visibility";
import { DAY } from "../lib/time";
import type { AppEnv } from "../types";

const ReportQuery = z.object({
  period: z.enum(["30", "90", "365", "all"]).default("90"),
  currency: z.string().regex(/^[A-Z]{3}$/).optional(),
});

/** A deal closed in the period, with the costs logged on it in the report currency. */
interface ClosedDeal {
  outcome: "won" | "lost";
  amount: number;
  currency: string;
  created_at: string;
  closed_at: string;
  owner_id: string | null;
  owner_name: string | null;
  owner_email: string | null;
  channel: string | null;
  costs: number;
}

export function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid]! : Math.round((sorted[mid - 1]! + sorted[mid]!) / 2);
}

/**
 * The figures for one group of closed deals (design §3). Counts and days don't depend on currency; amounts
 * only count deals in the report currency, and costs only costs in it, so nothing is ever summed across
 * currencies.
 */
function figures(deals: ClosedDeal[], currency: string) {
  const won = deals.filter((d) => d.outcome === "won");
  const lost = deals.filter((d) => d.outcome === "lost");
  const days = (list: ClosedDeal[]) => list.map((d) => daysBetween(d.created_at, d.closed_at));
  const perDeal = (list: ClosedDeal[]) => (list.length ? Math.round(list.reduce((sum, d) => sum + d.costs, 0) / list.length) : null);
  return {
    won: won.length,
    lost: lost.length,
    winRate: won.length + lost.length ? won.length / (won.length + lost.length) : null,
    wonAmount: won.filter((d) => d.currency === currency).reduce((sum, d) => sum + d.amount, 0),
    medianDaysToWin: median(days(won)),
    medianDaysToLose: median(days(lost)),
    costPerWon: perDeal(won),
    costPerLost: perDeal(lost),
  };
}

function groupBy<T>(items: T[], keyOf: (item: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const item of items) groups.set(keyOf(item), [...(groups.get(keyOf(item)) ?? []), item]);
  return groups;
}

/** Reports (design §3): how deals end, how long they take, and what they cost. Sales see their own under the switch. */
export const reportRoutes = new Hono<AppEnv>()
  .use("*", requireUser)
  .get("/", async (c) => {
    const params = parseQuery(ReportQuery, c.req.query());
    const db = c.env.DB;
    const currencies = await getCurrencies(db);
    const currency = params.currency && currencies.enabled.includes(params.currency) ? params.currency : currencies.default;
    const since = params.period === "all" ? "" : new Date(Date.now() - Number(params.period) * DAY).toISOString();
    const scope = scopeFilter(await ownerScope(c), "d.owner_id");

    const [closed, pipeline] = await db.batch([
      db
        .prepare(
          `SELECT d.outcome, d.amount, d.currency, d.created_at, d.closed_at, d.owner_id, o.name AS owner_name, o.email AS owner_email,
                  json_extract(d.source_json, '$.channel') AS channel,
                  COALESCE((SELECT SUM(k.amount) FROM deal_costs k WHERE k.deal_id = d.id AND k.archived_at IS NULL AND k.currency = ?), 0) AS costs
             FROM deals d LEFT JOIN users o ON o.id = d.owner_id
            WHERE d.archived_at IS NULL AND d.outcome IN ('won', 'lost') AND d.closed_at >= ?${scope.sql}`,
        )
        .bind(currency, since, ...scope.binds),
      db
        .prepare(
          `SELECT s.id, s.name, COUNT(d.id) AS count, COALESCE(SUM(d.amount), 0) AS amount
             FROM stages s LEFT JOIN deals d ON d.stage_id = s.id AND d.outcome = 'open' AND d.archived_at IS NULL AND d.currency = ?${scope.sql}
            WHERE s.archived_at IS NULL GROUP BY s.id ORDER BY s.position`,
        )
        .bind(currency, ...scope.binds),
    ]);
    const deals = closed!.results as unknown as ClosedDeal[];
    const byChannel = [...groupBy(deals, (d) => d.channel || "")].map(([channel, list]) => ({ channel, ...figures(list, currency) }));
    const byOwner = [...groupBy(deals, (d) => d.owner_id ?? "")].map(([, list]) => ({
      owner: list[0]!.owner_id ? { id: list[0]!.owner_id, name: list[0]!.owner_name || list[0]!.owner_email || "" } : null,
      ...figures(list, currency),
    }));
    const busiestFirst = (a: { won: number; lost: number }, b: { won: number; lost: number }) => b.won + b.lost - (a.won + a.lost);
    return c.json({
      period: params.period,
      currency,
      currencies: currencies.enabled,
      summary: figures(deals, currency),
      byChannel: byChannel.sort(busiestFirst),
      byOwner: byOwner.sort(busiestFirst),
      pipeline: (pipeline!.results as { id: string; name: string; count: number; amount: number }[]).map((s) => ({
        stage: { id: s.id, name: s.name },
        count: s.count,
        amount: s.amount,
      })),
    });
  });
