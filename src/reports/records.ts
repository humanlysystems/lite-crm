import { visibleFilter } from "../crm/visibility";

/**
 * Who an activity belongs to: the task's owner, or whoever logged a call, meeting, email or note (those have no
 * owner). Matches who may edit it in routes/activities.ts.
 */
export const ACTIVITY_PERSON = "COALESCE(a.owner_id, a.created_by)";

/**
 * LEFT JOINs from activity `a` to its deal (dd), lead (ll), contact (cc) and company (co), each joined only when the
 * reader may see that record. A record the reader can't open then reads as NULL, so its name never reaches them:
 * a rep's own task can sit on a lead that has since moved to someone else.
 */
export function visibleActivityRecords(scope: string | null): { sql: string; binds: string[] } {
  const joins = [
    ["deals", "dd", "a.deal_id"],
    ["leads", "ll", "a.lead_id"],
    ["contacts", "cc", "a.contact_id"],
    ["companies", "co", "a.company_id"],
  ] as const;
  const parts = joins.map(([table, alias, key]) => ({ ...visibleFilter(scope, table, alias), table, alias, key }));
  return {
    sql: parts.map((p) => ` LEFT JOIN ${p.table} ${p.alias} ON ${p.alias}.id = ${p.key}${p.sql}`).join(""),
    binds: parts.flatMap((p) => p.binds),
  };
}
