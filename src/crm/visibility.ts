import { effectiveRoles, isLimitedSalesperson } from "../auth/roles";
import type { Context, MiddlewareHandler } from "hono";
import { getSetting } from "../settings-repo";
import type { AppEnv, Role } from "../types";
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

/**
 * SQL that is true when the person bound to its `?` placeholders may see a row of each record table (by table
 * alias). Leads and deals add their team (lead_team, deal_team) to the owner; a company or contact is also seen by
 * whoever works a deal it's on (its owner or team), so the people on a deal can open its company and contacts.
 * VISIBLE_BIND_COUNT says how many times each needs the person bound.
 */
const WORKS_DEAL = (deal: string) => `(${deal}.owner_id = ? OR EXISTS (SELECT 1 FROM deal_team vt WHERE vt.deal_id = ${deal}.id AND vt.user_id = ?))`;
const VISIBLE_SQL: Record<RecordTable, (alias: string) => string> = {
  leads: (a) => `(${a}.owner_id = ? OR EXISTS (SELECT 1 FROM lead_team vl WHERE vl.lead_id = ${a}.id AND vl.user_id = ?))`,
  deals: (a) => WORKS_DEAL(a),
  companies: (a) => `(${a}.owner_id = ? OR EXISTS (SELECT 1 FROM deals vd WHERE vd.company_id = ${a}.id AND ${WORKS_DEAL("vd")}))`,
  contacts: (a) =>
    `(${a}.owner_id = ? OR EXISTS (SELECT 1 FROM deal_contacts vc JOIN deals vd ON vd.id = vc.deal_id WHERE vc.contact_id = ${a}.id AND ${WORKS_DEAL("vd")})` +
    ` OR EXISTS (SELECT 1 FROM deals vd WHERE vd.primary_contact_id = ${a}.id AND ${WORKS_DEAL("vd")}))`,
};
const VISIBLE_BIND_COUNT: Record<RecordTable, number> = { leads: 2, deals: 2, companies: 3, contacts: 5 };

/** " AND <the row is visible>" for one record table and alias, plus its binds; nothing when `scope` is null. */
export function visibleFilter(scope: string | null, table: RecordTable, alias: string): { sql: string; binds: string[] } {
  if (!scope) return { sql: "", binds: [] };
  return { sql: ` AND ${VISIBLE_SQL[table](alias)}`, binds: Array<string>(VISIBLE_BIND_COUNT[table]).fill(scope) };
}

/**
 * The same visibility test with every placeholder written as `param` (such as "?2"), for queries that number
 * their binds. Bind the person once, at that number.
 */
export function visibleSqlWithParam(table: RecordTable, alias: string, param: `?${number}`): string {
  return VISIBLE_SQL[table](alias).replaceAll("?", param);
}

/** A SELECT expression that is 1 when `scope` may see the row (always 1 with no scope), plus its binds. */
export function visibleColumn(scope: string | null, table: RecordTable, alias: string): { sql: string; binds: string[] } {
  if (!scope) return { sql: "1", binds: [] };
  return { sql: `COALESCE(${VISIBLE_SQL[table](alias)}, 0)`, binds: Array<string>(VISIBLE_BIND_COUNT[table]).fill(scope) };
}

/** Whether `scope` may see the row with this id. A missing row answers true: the caller decides what that means. */
export async function canSeeRecord(db: D1Database, scope: string | null, table: RecordTable, id: string): Promise<boolean> {
  if (!scope) return true;
  const row = await db
    .prepare(`SELECT ${VISIBLE_SQL[table]("x")} AS visible FROM ${table} x WHERE x.id = ?`)
    .bind(...Array<string>(VISIBLE_BIND_COUNT[table]).fill(scope), id)
    .first<{ visible: number | null }>();
  // A NULL owner compares as NULL, never 1: an unassigned record stays hidden from a limited rep, as before.
  return !row || row.visible === 1;
}

/**
 * What a limited rep may link to their own records (a deal's company and contacts, a converted lead's targets, an
 * imported row's company): their own book only, meaning records they own or that sit on a deal they own. Visibility
 * through someone else's deal team is left out: it ends when they leave that team, but a link from a deal of their
 * own would keep the record visible after that.
 */
const LINKABLE_SQL: Record<"companies" | "contacts", (alias: string) => string> = {
  companies: (a) => `(${a}.owner_id = ? OR EXISTS (SELECT 1 FROM deals ld WHERE ld.company_id = ${a}.id AND ld.owner_id = ?))`,
  contacts: (a) =>
    `(${a}.owner_id = ? OR EXISTS (SELECT 1 FROM deal_contacts lc JOIN deals ld ON ld.id = lc.deal_id WHERE lc.contact_id = ${a}.id AND ld.owner_id = ?)` +
    ` OR EXISTS (SELECT 1 FROM deals ld WHERE ld.primary_contact_id = ${a}.id AND ld.owner_id = ?))`,
};
const LINKABLE_BIND_COUNT = { companies: 2, contacts: 3 } as const;

/** A SELECT expression that is 1 when `scope` may link the row (always 1 with no scope), plus its binds. */
export function linkableColumn(scope: string | null, table: "companies" | "contacts", alias: string): { sql: string; binds: string[] } {
  if (!scope) return { sql: "1", binds: [] };
  return { sql: `COALESCE(${LINKABLE_SQL[table](alias)}, 0)`, binds: Array<string>(LINKABLE_BIND_COUNT[table]).fill(scope) };
}

/** Whether `scope` may link the row with this id. A missing row answers true: the caller checks that it's live. */
export async function canLinkRecord(db: D1Database, scope: string | null, table: "companies" | "contacts", id: string): Promise<boolean> {
  if (!scope) return true;
  const row = await db
    .prepare(`SELECT ${LINKABLE_SQL[table]("x")} AS linkable FROM ${table} x WHERE x.id = ?`)
    .bind(...Array<string>(LINKABLE_BIND_COUNT[table]).fill(scope), id)
    .first<{ linkable: number | null }>();
  return !row || row.linkable === 1;
}

/** For a company or contact a request links to one of the person's records: 404 when they may not (see LINKABLE_SQL). */
export async function assertLinkable(c: Context<AppEnv>, table: "companies" | "contacts", id: string | null | undefined): Promise<void> {
  if (!id) return;
  if (!(await canLinkRecord(c.env.DB, await ownerScope(c), table, id))) throw notFound();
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
    if (scope && !(await canSeeRecord(c.env.DB, scope, table, c.req.param("id")!))) throw notFound();
    await next();
  };
}

/** For records reached by a foreign key (an activity's lead, a deal's company): 404 if outside the scope. */
export async function assertVisible(c: Context<AppEnv>, table: RecordTable, id: string | null | undefined): Promise<void> {
  if (!id) return;
  const scope = await ownerScope(c);
  if (scope && !(await canSeeRecord(c.env.DB, scope, table, id))) throw notFound();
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

/** relatedScope for a person outside a request (a background step acting for them), from their users row. */
export async function relatedScopeOfUser(db: D1Database, user: { id: string; role: Role; extra_roles: string | null }): Promise<string | null> {
  if (!isLimitedSalesperson({ roles: effectiveRoles(user.role, user.extra_roles) }) || (await getSetting(db, OWN_RECORDS_KEY)) !== "1") return null;
  return (await getRelatedRecords(db)) === "visible" ? null : user.id;
}

/**
 * Of these people, the ones who may see the record with this id. Own-records mode limits only salespeople, so
 * everyone else passes; with the mode off, everyone does. Used where the app reaches out to people (an "any
 * approver" request), so a request never names a record the person can't open.
 */
export async function peopleWhoCanSee(db: D1Database, people: readonly { id: string; role: Role; extra_roles: string | null }[], table: RecordTable, id: string | null): Promise<string[]> {
  if ((await getSetting(db, OWN_RECORDS_KEY)) !== "1") return people.map((p) => p.id);
  // No record, or one since gone, has no owner a limited rep could match (canSeeRecord answers true for a missing row).
  const exists = id !== null && (await db.prepare(`SELECT 1 FROM ${table} WHERE id = ?`).bind(id).first()) !== null;
  const visible = await Promise.all(
    people.map(async (p) => !isLimitedSalesperson({ roles: effectiveRoles(p.role, p.extra_roles) }) || (exists && (await canSeeRecord(db, p.id, table, id!)))),
  );
  return people.filter((_, i) => visible[i]).map((p) => p.id);
}
