import { isLimitedSalesperson } from "../auth/roles";
import type { Context, MiddlewareHandler } from "hono";
import { getSetting } from "../settings-repo";
import type { AppEnv } from "../types";
import { notFound } from "./common";

/** Settings key for "Sales see only own records" (design §4). "1" = on; anything else, or no row, = off. */
export const OWN_RECORDS_KEY = "own_records_only";

/**
 * Settings key for what a limited Sales rep sees of other reps' records linked to their own (a company's other
 * contacts, a contact's other leads, other reps' activities). "visible" shows them read-only; anything else, or no
 * row, hides them. Hidden is the default because "own records only" is usually chosen to keep reps' books apart.
 */
export const RELATED_RECORDS_KEY = "related_records_of_others";
export type RelatedRecords = "hidden" | "visible";

export async function getRelatedRecords(db: D1Database): Promise<RelatedRecords> {
  return (await getSetting(db, RELATED_RECORDS_KEY)) === "visible" ? "visible" : "hidden";
}

export type RecordTable = "leads" | "contacts" | "companies" | "deals";

/**
 * The owner every record this request reads must have, or null when the person may see everything.
 * Only Sales is ever limited: Admin and Manager always see all, and Viewer reads everything (design §4).
 * Read once per request and kept on the context.
 */
export async function ownerScope(c: Context<AppEnv>): Promise<string | null> {
  const cached = c.get("ownerScope");
  if (cached !== undefined) return cached;
  const user = c.get("user");
  const scope = isLimitedSalesperson(user) && (await getSetting(c.env.DB, OWN_RECORDS_KEY)) === "1" ? user.id : null;
  c.set("ownerScope", scope);
  return scope;
}

/** " AND <column> = ?" plus its bind, or nothing. Append to a WHERE clause that uses plain `?` binds. */
export function scopeFilter(scope: string | null, column: string): { sql: string; binds: string[] } {
  return scope ? { sql: ` AND ${column} = ?`, binds: [scope] } : { sql: "", binds: [] };
}

/** True when the scope allows a record with this owner. */
export const canSee = (scope: string | null, ownerId: string | null) => scope === null || ownerId === scope;

/**
 * Middleware for "/:id" routes of one record table: a record outside the person's scope answers 404, as if it
 * didn't exist. An id with no row (or a fixed path like "/board" matched as an id) passes through untouched,
 * so the route itself decides what to answer.
 */
export function guardRecord(table: RecordTable): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const scope = await ownerScope(c);
    if (scope) {
      const row = await c.env.DB.prepare(`SELECT owner_id FROM ${table} WHERE id = ?`).bind(c.req.param("id")).first<{ owner_id: string | null }>();
      if (row && !canSee(scope, row.owner_id)) throw notFound();
    }
    await next();
  };
}

/** For records reached by a foreign key (an activity's lead, a deal's company): 404 if outside the scope. */
export async function assertVisible(c: Context<AppEnv>, table: RecordTable, id: string | null | undefined): Promise<void> {
  if (!id) return;
  const scope = await ownerScope(c);
  if (!scope) return;
  const row = await c.env.DB.prepare(`SELECT owner_id FROM ${table} WHERE id = ?`).bind(id).first<{ owner_id: string | null }>();
  if (row && !canSee(scope, row.owner_id)) throw notFound();
}

/**
 * The owner that linked lists on a record page are limited to, or null for no limit. Same as ownerScope, except
 * that the Admin's "visible" choice lifts it: the rep then sees other reps' linked records, but cannot open them
 * (guardRecord still answers 404), so each item also says whether the reader may open it.
 */
export async function relatedScope(c: Context<AppEnv>): Promise<string | null> {
  const scope = await ownerScope(c);
  if (!scope) return null;
  return (await getRelatedRecords(c.env.DB)) === "visible" ? null : scope;
}
