import { Hono } from "hono";
import { requireUser } from "../auth/require-user";
import type { AppEnv } from "../types";

/**
 * Active people, for owner pickers, names and (Plan 10) the document route picker, which needs to know who
 * may approve documents. Every signed-in role needs this, unlike /api/users, which is the Admin's people list
 * with roles and passkey counts.
 */
export const directoryRoutes = new Hono<AppEnv>().use("*", requireUser).get("/users", async (c) => {
  const { results } = await c.env.DB.prepare("SELECT id, name, email, can_approve_documents FROM users WHERE active = 1 ORDER BY name COLLATE NOCASE, email").all<{
    id: string;
    name: string;
    email: string;
    can_approve_documents: number;
  }>();
  return c.json({ users: results.map(({ can_approve_documents, ...u }) => ({ ...u, canApproveDocuments: can_approve_documents === 1 })) });
});
