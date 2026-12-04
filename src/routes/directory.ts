import { Hono } from "hono";
import { requireUser } from "../auth/require-user";
import type { AppEnv } from "../types";

/**
 * Active people, for owner pickers and names. Every signed-in role needs this, unlike /api/users,
 * which is the Admin's people list with roles and passkey counts.
 */
export const directoryRoutes = new Hono<AppEnv>().use("*", requireUser).get("/users", async (c) => {
  const { results } = await c.env.DB.prepare("SELECT id, name, email FROM users WHERE active = 1 ORDER BY name COLLATE NOCASE, email").all<{
    id: string;
    name: string;
    email: string;
  }>();
  return c.json({ users: results });
});
