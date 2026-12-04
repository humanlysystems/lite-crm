import { Hono } from "hono";
import { z } from "zod";
import { auditStatement } from "../audit";
import { INVITE_LINK_MINUTES, issueLoginToken } from "../auth/login-tokens";
import { requireRole, requireUser } from "../auth/require-user";
import { sendSignInEmail } from "../email/sign-in-email";
import { AppError } from "../lib/errors";
import { newId } from "../lib/ids";
import { nowIso } from "../lib/time";
import { parseJson } from "../lib/validate";
import type { AppEnv } from "../types";

const RoleSchema = z.enum(["admin", "manager", "sales", "viewer"]);
const InviteBody = z.object({ email: z.email().max(254), name: z.string().max(120), role: RoleSchema });
const UpdateBody = z
  .object({ role: RoleSchema.optional(), active: z.boolean().optional() })
  .refine((b) => b.role !== undefined || b.active !== undefined);

interface UserRow {
  id: string;
  email: string;
  name: string;
  role: string;
  active: number;
}

const lastAdminError = () => new AppError(409, "last_admin", "Keep at least one active Admin. Make someone else Admin first.");

/**
 * The UPDATE that changes a user's role/active flag. When the change removes an admin, the statement
 * itself re-checks that another active admin exists, so two admins demoting each other at the same
 * moment cannot leave zero admins (a separate read-then-write check would race).
 */
function updateUserStatement(db: D1Database, id: string, role: string, active: number, at: string, actorId: string, removesAdmin: boolean) {
  const guard = removesAdmin ? " AND EXISTS (SELECT 1 FROM users other WHERE other.role = 'admin' AND other.active = 1 AND other.id != ?5)" : "";
  return db
    .prepare(`UPDATE users SET role = ?1, active = ?2, updated_at = ?3, updated_by = ?4 WHERE id = ?5${guard}`)
    .bind(role, active, at, actorId, id);
}

// The follow-up writes below run in the same batch as the guarded UPDATE, but must only take effect if
// it applied. D1 has no IF inside a batch, so each one checks that the user row carries this write's
// stamp (updated_at + updated_by). Same write-id idea as design §3, using the existing columns.
const APPLIED = "EXISTS (SELECT 1 FROM users WHERE id = ? AND updated_at = ? AND updated_by = ?)";

function auditIfApplied(db: D1Database, id: string, at: string, actorId: string, detail: Record<string, unknown>) {
  return db
    .prepare(
      `INSERT INTO audit_log (id, at, actor_id, action, object_type, object_id, detail)
       SELECT ?, ?, ?, 'user.updated', 'user', ?, ? WHERE ${APPLIED}`,
    )
    .bind(newId(), at, actorId, id, JSON.stringify(detail), id, at, actorId);
}

function revokeSessionsIfApplied(db: D1Database, id: string, at: string, actorId: string) {
  return db
    .prepare(`UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL AND ${APPLIED}`)
    .bind(at, id, id, at, actorId);
}

export const userRoutes = new Hono<AppEnv>()
  .use("*", requireUser, requireRole("admin"))

  .get("/", async (c) => {
    const { results } = await c.env.DB.prepare(
      `SELECT u.id, u.email, u.name, u.role, u.active, COUNT(p.id) AS passkeys
         FROM users u LEFT JOIN passkeys p ON p.user_id = u.id
        GROUP BY u.id ORDER BY u.created_at`,
    ).all();
    return c.json({ users: results });
  })

  .post("/", async (c) => {
    const body = await parseJson(c, InviteBody);
    const actor = c.get("user");
    const email = body.email.trim();
    const exists = await c.env.DB.prepare("SELECT 1 AS yes FROM users WHERE email = ?").bind(email).first();
    if (exists) throw new AppError(409, "email_taken", "Someone with this email is already on the list.");
    const id = newId();
    const now = nowIso();
    await c.env.DB.batch([
      c.env.DB.prepare(
        "INSERT INTO users (id, email, name, role, active, created_at, updated_at, created_by, updated_by) VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?)",
      ).bind(id, email, body.name.trim(), body.role, now, now, actor.id, actor.id),
      auditStatement(c.env.DB, { actorId: actor.id, action: "user.invited", objectType: "user", objectId: id, detail: { role: body.role } }),
    ]);
    const rawToken = await issueLoginToken(c.env.DB, id, INVITE_LINK_MINUTES);
    // If sending fails the user still exists; the Admin can re-send from the people list (Plan 7). Surface it as 500 for now.
    await sendSignInEmail(c.env, { to: email, rawToken, purpose: "invite" });
    return c.json({ user: { id, email, name: body.name.trim(), role: body.role, active: 1 } }, 201);
  })

  .patch("/:id", async (c) => {
    const body = await parseJson(c, UpdateBody);
    const actor = c.get("user");
    const id = c.req.param("id");
    const target = await c.env.DB.prepare("SELECT id, email, name, role, active FROM users WHERE id = ?").bind(id).first<UserRow>();
    if (!target) throw new AppError(404, "not_found", "Not found.");

    const role = body.role ?? target.role;
    const active = body.active === undefined ? target.active : body.active ? 1 : 0;
    const removesAdmin = target.role === "admin" && target.active === 1 && (role !== "admin" || active === 0);
    const at = nowIso();

    const statements = [
      updateUserStatement(c.env.DB, id, role, active, at, actor.id, removesAdmin),
      auditIfApplied(c.env.DB, id, at, actor.id, { role, active: active === 1 }),
    ];
    if (active === 0) statements.push(revokeSessionsIfApplied(c.env.DB, id, at, actor.id));
    const [update] = await c.env.DB.batch(statements);
    if (update!.meta.changes === 0) throw removesAdmin ? lastAdminError() : new AppError(404, "not_found", "Not found.");
    return c.json({ user: { ...target, role, active } });
  });
