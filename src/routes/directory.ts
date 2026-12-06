import { Hono } from "hono";
import { requireUser } from "../auth/require-user";
import { effectiveRoles, worksDeals } from "../auth/roles";
import { ROLE_LABEL } from "../invoices/approvals";
import type { AppEnv, Role } from "../types";

/**
 * Active people, for owner pickers, names and (Plan 10) the document route picker, which needs to know who
 * may approve documents. Every signed-in role needs this, unlike /api/users, which is the Admin's people list
 * with roles and passkey counts.
 */
export const directoryRoutes = new Hono<AppEnv>().use("*", requireUser).get("/users", async (c) => {
  const { results } = await c.env.DB.prepare("SELECT id, name, email, role, extra_roles, can_approve_documents FROM users WHERE active = 1 ORDER BY name COLLATE NOCASE, email").all<{
    id: string;
    name: string;
    email: string;
    role: Role;
    extra_roles: string | null;
    can_approve_documents: number;
  }>();
  // The main role's name, so a template's route can read "Legal approves" style: "Manager approves" (mock M:1745).
  // worksDeals: who a deal's "Add to team" picker offers (Admin, Manager or Sales among their roles).
  return c.json({
    users: results.map(({ can_approve_documents, role, extra_roles, ...u }) => ({
      ...u,
      role: ROLE_LABEL[role],
      canApproveDocuments: can_approve_documents === 1,
      worksDeals: worksDeals(effectiveRoles(role, extra_roles)),
    })),
  });
});
