import type { Role } from "../types";

/**
 * A person has one main role and may have extra ones (migration 0012). Admin is never an extra (it already
 * allows everything and is guarded as the last-Admin role) and Viewer adds nothing, so extras are these three.
 */
export const EXTRA_ROLES = ["manager", "sales", "accounts"] as const;
export type ExtraRole = (typeof EXTRA_ROLES)[number];

/** Main role first, then valid extras other than it. Bad stored data reads as no extras. */
export function effectiveRoles(mainRole: Role, extraRolesJson: string | null | undefined): Role[] {
  let extras: unknown = [];
  try {
    extras = JSON.parse(extraRolesJson ?? "[]");
  } catch {
    extras = [];
  }
  const valid = Array.isArray(extras) ? extras.filter((r): r is ExtraRole => (EXTRA_ROLES as readonly unknown[]).includes(r)) : [];
  return [mainRole, ...EXTRA_ROLES.filter((r) => r !== mainRole && valid.includes(r))];
}

/** The extras to store for a main role: Admin keeps none; otherwise the given ones minus the main role. */
export function normalizeExtraRoles(mainRole: Role, extras: readonly ExtraRole[]): ExtraRole[] {
  if (mainRole === "admin") return [];
  return EXTRA_ROLES.filter((r) => r !== mainRole && extras.includes(r));
}

export const hasAnyRole = (user: { roles: readonly Role[] }, ...allowed: Role[]): boolean => user.roles.some((r) => allowed.includes(r));

/**
 * Own-records mode limits salespeople. Someone with Sales among their roles stays limited unless one of them is
 * Admin or Manager (who see and assign everything); Accounts or Viewer on top doesn't lift the limit on CRM records.
 */
export const isLimitedSalesperson = (user: { roles: readonly Role[] }): boolean =>
  hasAnyRole(user, "sales") && !hasAnyRole(user, "admin", "manager");

/** isLimitedSalesperson as SQL over a `users` row alias. */
export function limitedSalespersonSql(alias: string): string {
  const extra = (role: string) => `EXISTS (SELECT 1 FROM json_each(${alias}.extra_roles) WHERE value = '${role}')`;
  return `((${alias}.role = 'sales' OR ${extra("sales")}) AND ${alias}.role NOT IN ('admin', 'manager') AND NOT ${extra("manager")})`;
}

/** Roles that work deals: own them, or join a deal's team. Accounts and Viewer read deals but don't work them. */
const DEAL_ROLES: readonly Role[] = ["admin", "manager", "sales"];
export const worksDeals = (roles: readonly Role[]): boolean => roles.some((r) => DEAL_ROLES.includes(r));

/** worksDeals as SQL over a `users` row alias. */
export function worksDealsSql(alias: string): string {
  return `(${alias}.role IN ('admin', 'manager', 'sales') OR EXISTS (SELECT 1 FROM json_each(${alias}.extra_roles) WHERE value IN ('manager', 'sales')))`;
}
