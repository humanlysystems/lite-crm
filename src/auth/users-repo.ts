import type { Role, SessionUser } from "../types";
import { effectiveRoles } from "./roles";

interface UserRow {
  id: string;
  email: string;
  name: string;
  role: Role;
  extra_roles: string;
}

const toSessionUser = (row: UserRow | null): SessionUser | null =>
  row && { id: row.id, email: row.email, name: row.name, role: row.role, roles: effectiveRoles(row.role, row.extra_roles) };

export async function findActiveUserByEmail(db: D1Database, email: string): Promise<SessionUser | null> {
  return toSessionUser(
    await db.prepare("SELECT id, email, name, role, extra_roles FROM users WHERE email = ? AND active = 1").bind(email.trim()).first<UserRow>(),
  );
}

export async function findActiveUserById(db: D1Database, id: string): Promise<SessionUser | null> {
  return toSessionUser(await db.prepare("SELECT id, email, name, role, extra_roles FROM users WHERE id = ? AND active = 1").bind(id).first<UserRow>());
}

/** An id no user has (ids are never empty): stands in for an unknown email so its lookups do the same work. */
export const NO_USER_ID = "";

export async function userHasPasskey(db: D1Database, userId: string): Promise<boolean> {
  const row = await db.prepare("SELECT 1 AS yes FROM passkeys WHERE user_id = ? LIMIT 1").bind(userId).first();
  return row !== null;
}
