import type { Context } from "hono";
import { parseQuery } from "../crm/common";
import { getCurrencies } from "../crm/currencies";
import { ownerScope } from "../crm/visibility";
import type { AppEnv } from "../types";
import { type Period, ReportQuery, type ReportWindow, reportWindow } from "./window";

/** What every report reads first: the period, the one currency amounts are shown in, and whose records count. */
export interface ReportContext {
  db: D1Database;
  period: Period;
  currency: string;
  currencies: string[];
  window: ReportWindow;
  /** The person a limited Sales rep is; null when the reader sees everything. */
  scope: string | null;
  now: number;
}

export async function reportContext(c: Context<AppEnv>): Promise<ReportContext> {
  const params = parseQuery(ReportQuery, c.req.query());
  const db = c.env.DB;
  const currencies = await getCurrencies(db);
  const currency = params.currency && currencies.enabled.includes(params.currency) ? params.currency : currencies.default;
  const now = Date.now();
  return { db, period: params.period, currency, currencies: currencies.enabled, window: reportWindow(params.period, now), scope: await ownerScope(c), now };
}

/** Rows of a statement result, typed. */
export const rows = <T>(result: D1Result | undefined) => (result?.results ?? []) as T[];
