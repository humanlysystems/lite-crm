import { Hono } from "hono";
import { z } from "zod";
import { auditStatement, auditStatementAfterChange } from "../audit";
import { INVITE_RESEND_COOLDOWN_MINUTES, issueInviteToken, issueResentInviteToken, voidUnsentInviteToken } from "../auth/login-tokens";
import { requireRecentSignIn } from "../auth/recent-sign-in";
import { revokeAllSessionsStatement } from "../auth/sessions";
import { sendPasskeysResetEmail } from "../email/passkey-policy-email";
import { requireRole, requireUser } from "../auth/require-user";
import { sendSignInEmail } from "../email/sign-in-email";
import { AppError } from "../lib/errors";
import { newId } from "../lib/ids";
import { nowIso } from "../lib/time";
import { parseJson } from "../lib/validate";
import type { AppEnv, Role } from "../types";
import { EXTRA_ROLES, type ExtraRole, effectiveRoles, normalizeExtraRoles, worksDeals } from "../auth/roles";
import { holdingsSentence, sendRecordsTransferredEmail } from "../email/records-transferred-email";
import { INVOICE_APPROVAL_KEY } from "../invoices/billing-settings";
import { getSetting } from "../settings-repo";
import {
  type DeleteStamp,
  approvalStepsStatement,
  cutAccessStatements,
  eraseStatements,
  holdingsOf,
  holdingsTotal,
  markDeletedStatement,
  transferStatements,
  ADMIN_MADE_CONNECTIONS,
} from "../people/delete-person";

const RoleSchema = z.enum(["admin", "manager", "sales", "accounts", "viewer"]);
// Roles held on top of the main one (src/auth/roles.ts). Normalized before storing: none for an Admin, never the main role.
const ExtraRolesSchema = z.array(z.enum(EXTRA_ROLES)).max(EXTRA_ROLES.length);
const InviteBody = z.object({ email: z.email().max(254), name: z.string().max(120), role: RoleSchema, extraRoles: ExtraRolesSchema.optional() });
// Permissions an Admin grants on top of any role (design §4). Approvals and the company seal are not tied to a
// role: an accountant may hold Viewer or Accounts and still approve invoices.
const PERMISSION_COLUMNS = {
  canApproveInvoices: "can_approve_invoices",
  canApproveDocuments: "can_approve_documents",
  canApplySeal: "can_apply_seal",
} as const;
type PermissionKey = keyof typeof PERMISSION_COLUMNS;

const UpdateBody = z
  .object({
    role: RoleSchema.optional(),
    extraRoles: ExtraRolesSchema.optional(),
    active: z.boolean().optional(),
    canApproveInvoices: z.boolean().optional(),
    canApproveDocuments: z.boolean().optional(),
    canApplySeal: z.boolean().optional(),
  })
  .refine((b) => Object.values(b).some((v) => v !== undefined));
// Who takes over the deleted person's live records. Needed only when they own some.
const DeleteBody = z.object({ recipientId: z.string().min(1).max(64).nullable() });

interface UserRow {
  id: string;
  email: string;
  name: string;
  role: Role;
  extra_roles: string;
  active: number;
  can_approve_invoices: number;
  can_approve_documents: number;
  can_apply_seal: number;
}

const lastAdminError = () => new AppError(409, "last_admin", "Keep at least one active Admin. Make someone else Admin first.");

/**
 * The UPDATE that changes a user's role/active flag. When the change removes an admin, the statement
 * itself re-checks that another active admin exists, so two admins demoting each other at the same
 * moment cannot leave zero admins (a separate read-then-write check would race).
 */
function updateUserStatement(
  db: D1Database,
  id: string,
  change: { role: string; extraRoles: ExtraRole[]; active: number; permissions: Record<PermissionKey, number> },
  at: string,
  actorId: string,
  removesAdmin: boolean,
) {
  const guard = removesAdmin ? " AND EXISTS (SELECT 1 FROM users other WHERE other.role = 'admin' AND other.active = 1 AND other.id != ?5)" : "";
  const p = change.permissions;
  return db
    .prepare(
      `UPDATE users SET role = ?1, active = ?2, updated_at = ?3, updated_by = ?4,
              can_approve_invoices = ?6, can_approve_documents = ?7, can_apply_seal = ?8, extra_roles = ?9
        WHERE id = ?5 AND deleted_at IS NULL${guard}`,
    )
    .bind(change.role, change.active, at, actorId, id, p.canApproveInvoices, p.canApproveDocuments, p.canApplySeal, JSON.stringify(change.extraRoles));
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

/**
 * Someone who may no longer approve invoices or documents (the permission taken away, or deactivated) leaves the
 * approval steps waiting on them by name open to any approver, as deleting them does: otherwise those wait for nobody.
 */
function openApprovalStepsIfApplied(db: D1Database, id: string, at: string, actorId: string, subjectType: "invoice" | "document") {
  return db
    .prepare(`UPDATE route_recipients SET user_id = NULL WHERE subject_type = ? AND role = 'approve' AND status = 'waiting' AND user_id = ? AND ${APPLIED}`)
    .bind(subjectType, id, id, at, actorId);
}

function revokeSessionsIfApplied(db: D1Database, id: string, at: string, actorId: string) {
  return db
    .prepare(`UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL AND ${APPLIED}`)
    .bind(at, id, id, at, actorId);
}

/** Their webhooks, API keys and inbound hooks stop when they stop being an Admin (see ADMIN_MADE_CONNECTIONS). */
function archiveConnectionsIfApplied(db: D1Database, id: string, at: string, actorId: string) {
  return ADMIN_MADE_CONNECTIONS.map((table) =>
    db.prepare(`UPDATE ${table} SET archived_at = ? WHERE created_by = ? AND archived_at IS NULL AND ${APPLIED}`).bind(at, id, id, at, actorId),
  );
}

/** Someone who no longer works records (deactivated, or moved to Accounts or Viewer) leaves every deal and lead team. */
function leaveTeamsIfApplied(db: D1Database, id: string, at: string, actorId: string) {
  return ["deal_team", "lead_team"].map((team) => db.prepare(`DELETE FROM ${team} WHERE user_id = ? AND ${APPLIED}`).bind(id, id, at, actorId));
}

/** The person who takes over a deleted person's records: active, not the one being deleted, and able to own deals. */
async function deleteRecipient(db: D1Database, recipientId: string | null, deletingId: string): Promise<{ id: string; email: string }> {
  if (!recipientId) throw new AppError(400, "recipient_required", "Pick who gets their records.");
  const row = await db
    .prepare("SELECT id, email, role, extra_roles FROM users WHERE id = ? AND id != ? AND active = 1 AND deleted_at IS NULL")
    .bind(recipientId, deletingId)
    .first<{ id: string; email: string; role: Role; extra_roles: string }>();
  if (!row || !worksDeals(effectiveRoles(row.role, row.extra_roles))) throw new AppError(400, "invalid_recipient", "Pick an active Admin, Manager or Sales person.");
  return { id: row.id, email: row.email };
}

/**
 * The invoice approval steps without the deleted person, as a statement for the delete batch (none if unnamed). A
 * step left empty stays, as "any approver": dropping it would take an approval step out of the rule.
 */
async function approvalStepsWithout(db: D1Database, stamp: DeleteStamp): Promise<D1PreparedStatement[]> {
  const raw = await getSetting(db, INVOICE_APPROVAL_KEY);
  if (!raw) return [];
  const rule = JSON.parse(raw) as { steps?: string[][] };
  if (!rule.steps?.some((step) => step.includes(stamp.userId))) return [];
  const steps = rule.steps.map((step) => step.filter((id) => id !== stamp.userId));
  return [approvalStepsStatement(db, stamp, INVOICE_APPROVAL_KEY, raw, JSON.stringify({ ...rule, steps }))];
}

/**
 * Someone who never signed in is removed for good. Anything still pointing at their row (an invoice step, a record
 * created in their name) makes SQLite refuse; the row then stays as deleted, which looks the same in People.
 */
async function eraseIfUnreferenced(db: D1Database, id: string): Promise<void> {
  try {
    await db.batch(eraseStatements(db, id));
  } catch (err) {
    if (!String(err).includes("FOREIGN KEY")) throw err;
  }
}

export const userRoutes = new Hono<AppEnv>()
  .use("*", requireUser, requireRole("admin"))

  .get("/", async (c) => {
    const { results } = await c.env.DB.prepare(
      `SELECT u.id, u.email, u.name, u.role, u.extra_roles AS extraRoles, u.active, COUNT(p.id) AS passkeys,
              u.can_approve_invoices AS canApproveInvoices, u.can_approve_documents AS canApproveDocuments, u.can_apply_seal AS canApplySeal,
              u.first_signed_in_at AS firstSignedInAt,
              (SELECT MAX(t.expires_at) FROM login_tokens t
                WHERE t.user_id = u.id AND t.purpose = 'invite' AND t.used_at IS NULL AND t.expires_at > ?1) AS inviteLinkUntil
         FROM users u LEFT JOIN passkeys p ON p.user_id = u.id
        WHERE u.deleted_at IS NULL
        GROUP BY u.id ORDER BY u.created_at`,
    )
      .bind(nowIso())
      .all<{ role: Role; extraRoles: string; firstSignedInAt: string | null; inviteLinkUntil: string | null }>();
    // hasSignedIn drives "Invited, not signed in yet" in Settings › People, and inviteLinkUntil (when the last
    // unused invite link runs out, null once all have) turns it into "Invite expired" (mock resend-invite).
    return c.json({
      users: results.map(({ firstSignedInAt, inviteLinkUntil, ...u }) => ({
        ...u,
        extraRoles: effectiveRoles(u.role, u.extraRoles).slice(1),
        hasSignedIn: firstSignedInAt !== null,
        inviteLinkUntil: firstSignedInAt === null ? inviteLinkUntil : null,
      })),
    });
  })

  // Inviting someone, or changing a role or permission, needs a fresh sign-in: from a stolen session an attacker
  // could invite their own address as an Admin, and that account would outlive "Sign out everywhere".
  .post("/", requireRecentSignIn(), async (c) => {
    const body = await parseJson(c, InviteBody);
    const actor = c.get("user");
    const email = body.email.trim();
    const existing = await c.env.DB.prepare("SELECT id, deleted_at FROM users WHERE email = ?").bind(email).first<{ id: string; deleted_at: string | null }>();
    if (existing && existing.deleted_at === null) throw new AppError(409, "email_taken", "Someone with this email is already on the list.");
    const now = nowIso();
    const extraRoles = normalizeExtraRoles(body.role, body.extraRoles ?? []);
    // A deleted person's row is kept for their history, and the email column is unique: inviting the address again
    // brings that row back with the new role and no permissions, so their past records show one person, not two.
    const id = existing?.id ?? newId();
    const write = existing
      ? c.env.DB.prepare(
          `UPDATE users SET name = ?2, role = ?3, extra_roles = ?4, active = 1, deleted_at = NULL, updated_at = ?5, updated_by = ?6,
                  can_approve_invoices = 0, can_approve_documents = 0, can_apply_seal = 0
            WHERE id = ?1 AND deleted_at IS NOT NULL`,
        ).bind(id, body.name.trim(), body.role, JSON.stringify(extraRoles), now, actor.id)
      : c.env.DB.prepare(
          "INSERT INTO users (id, email, name, role, extra_roles, active, created_at, updated_at, created_by, updated_by) VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?)",
        ).bind(id, email, body.name.trim(), body.role, JSON.stringify(extraRoles), now, now, actor.id, actor.id);
    const [written] = await c.env.DB.batch([
      write,
      auditStatementAfterChange(c.env.DB, { actorId: actor.id, action: "user.invited", objectType: "user", objectId: id, detail: { role: body.role, extraRoles } }),
    ]);
    // Another Admin brought the same row back a moment ago: theirs stands, and no second invite goes out.
    if (written!.meta.changes === 0) throw new AppError(409, "email_taken", "Someone with this email is already on the list.");
    const rawToken = await issueInviteToken(c.env.DB, id);
    // If sending fails the person still exists and the Admin sees a 500. The link that never went out is voided,
    // so Resend invite in their sheet works at once instead of waiting out its cooldown.
    try {
      await sendSignInEmail(c.env, { to: email, rawToken, purpose: "invite" });
    } catch (err) {
      await voidUnsentInviteToken(c.env.DB, rawToken);
      throw err;
    }
    return c.json({ user: { id, email, name: body.name.trim(), role: body.role, extraRoles, active: 1, hasSignedIn: false } }, 201);
  })

  // A new invite link for someone who hasn't signed in yet, usually because theirs ran out (mock resend-invite).
  // Earlier links keep working until they expire. A fresh sign-in is needed, like Invite: from a stolen session
  // this would otherwise mail working links at will.
  .post("/:id/resend-invite", requireRecentSignIn(), async (c) => {
    const actor = c.get("user");
    const id = c.req.param("id");
    const target = await c.env.DB.prepare("SELECT email, active, first_signed_in_at FROM users WHERE id = ? AND deleted_at IS NULL")
      .bind(id)
      .first<{ email: string; active: number; first_signed_in_at: string | null }>();
    if (!target) throw new AppError(404, "not_found", "Not found.");
    if (target.first_signed_in_at !== null) throw new AppError(409, "already_signed_in", "They've signed in already. They can ask for a sign-in link themselves.");
    // A deactivated person can't sign in, so a link would only fail on them.
    if (!target.active) throw new AppError(409, "deactivated", "Reactivate them first.");
    const rawToken = await issueResentInviteToken(c.env.DB, id);
    if (!rawToken) throw new AppError(429, "invite_just_sent", `An invite went to them in the last ${INVITE_RESEND_COOLDOWN_MINUTES} minutes. Try again later.`);
    try {
      await sendSignInEmail(c.env, { to: target.email, rawToken, purpose: "invite" });
    } catch (err) {
      await voidUnsentInviteToken(c.env.DB, rawToken);
      throw err;
    }
    await auditStatement(c.env.DB, { actorId: actor.id, action: "user.invite_resent", objectType: "user", objectId: id }).run();
    return c.json({ sentTo: target.email });
  })

  // For someone who lost the device their passkey is on: removes all their passkeys and ends their sessions, so
  // they sign in once by emailed link and add a new passkey. A fresh sign-in is needed, like the role change:
  // from a stolen session this would let an attacker take over anyone whose email they also control.
  .post("/:id/reset-passkeys", requireRecentSignIn(), async (c) => {
    const actor = c.get("user");
    const id = c.req.param("id");
    const target = await c.env.DB.prepare("SELECT id, email FROM users WHERE id = ? AND deleted_at IS NULL").bind(id).first<{ id: string; email: string }>();
    if (!target) throw new AppError(404, "not_found", "Not found.");
    // Your own passkeys are managed in Your profile, one at a time; this reset would also sign you out.
    if (id === actor.id) throw new AppError(400, "not_on_yourself", "Manage your own passkeys in Your profile.");
    const [removed] = await c.env.DB.batch([
      c.env.DB.prepare("DELETE FROM passkeys WHERE user_id = ?").bind(id),
      revokeAllSessionsStatement(c.env.DB, id),
      auditStatement(c.env.DB, { actorId: actor.id, action: "user.passkeys_reset", objectType: "user", objectId: id }),
    ]);
    // After the response, like the passkey-change notices: the reset is already saved and audited.
    const notice = sendPasskeysResetEmail(c.env, target.email, actor.name || actor.email).catch((err: unknown) => {
      console.error(JSON.stringify({ level: "error", requestId: c.get("requestId"), message: "passkey reset email failed", cause: String(err) }));
    });
    c.executionCtx.waitUntil(notice);
    return c.json({ removed: removed!.meta.changes });
  })

  // What the Delete sheet hands over: counts of the person's live records, open tasks and lead sources.
  .get("/:id/holdings", async (c) => {
    const id = c.req.param("id");
    const target = await c.env.DB.prepare("SELECT 1 AS yes FROM users WHERE id = ? AND deleted_at IS NULL").bind(id).first();
    if (!target) throw new AppError(404, "not_found", "Not found.");
    const holdings = await holdingsOf(c.env.DB, id);
    return c.json({ holdings, total: holdingsTotal(holdings), summary: holdingsSentence(holdings) });
  })

  // Deleting someone needs a fresh sign-in, like every other change to people. Nobody deletes themselves, so the
  // acting Admin always remains and the workspace can't lose its last Admin this way.
  .delete("/:id", requireRecentSignIn(), async (c) => {
    const { recipientId } = await parseJson(c, DeleteBody);
    const actor = c.get("user");
    const id = c.req.param("id");
    if (id === actor.id) throw new AppError(400, "not_on_yourself", "Another Admin has to delete you.");
    const target = await c.env.DB.prepare("SELECT id, email, name, first_signed_in_at FROM users WHERE id = ? AND deleted_at IS NULL")
      .bind(id)
      .first<{ id: string; email: string; name: string; first_signed_in_at: string | null }>();
    if (!target) throw new AppError(404, "not_found", "Not found.");
    const holdings = await holdingsOf(c.env.DB, id);
    const recipient = holdingsTotal(holdings) > 0 ? await deleteRecipient(c.env.DB, recipientId, id) : null;

    const stamp: DeleteStamp = { userId: id, actorId: actor.id, at: nowIso() };
    const [marked] = await c.env.DB.batch([
      markDeletedStatement(c.env.DB, stamp, recipient?.id ?? null),
      auditStatementAfterChange(c.env.DB, { actorId: actor.id, action: "user.deleted", objectType: "user", objectId: id, detail: { recipient: recipient?.id ?? null, holdings } }),
      ...cutAccessStatements(c.env.DB, stamp),
      ...transferStatements(c.env.DB, stamp, recipient?.id ?? null),
      ...(await approvalStepsWithout(c.env.DB, stamp)),
    ]);
    // The guard refused: they were deleted a moment ago, something new was given to them, the recipient can no
    // longer own records, or the acting Admin was removed meanwhile.
    if (marked!.meta.changes === 0) throw new AppError(409, "delete_conflict", "Something changed while you were deleting. Reload and try again.");

    if (target.first_signed_in_at === null) await eraseIfUnreferenced(c.env.DB, id);
    if (recipient) {
      const notice = sendRecordsTransferredEmail(c.env, recipient.email, { name: target.name || target.email, adminName: actor.name || actor.email, holdings }).catch((err: unknown) => {
        console.error(JSON.stringify({ level: "error", requestId: c.get("requestId"), message: "records transferred email failed", cause: String(err) }));
      });
      c.executionCtx.waitUntil(notice);
    }
    return c.json({ deleted: true, holdings });
  })

  .patch("/:id", requireRecentSignIn(), async (c) => {
    const body = await parseJson(c, UpdateBody);
    const actor = c.get("user");
    const id = c.req.param("id");
    const target = await c.env.DB.prepare(
      "SELECT id, email, name, role, extra_roles, active, can_approve_invoices, can_approve_documents, can_apply_seal FROM users WHERE id = ? AND deleted_at IS NULL",
    )
      .bind(id)
      .first<UserRow>();
    if (!target) throw new AppError(404, "not_found", "Not found.");
    // Nobody deactivates or re-roles themselves: one click would lock them out or drop their own access, with no
    // way back from the screen they're on. Another Admin makes that change. Own permission toggles are allowed.
    const role = body.role ?? target.role;
    const currentExtras = effectiveRoles(target.role, target.extra_roles).slice(1) as ExtraRole[];
    const extraRoles = normalizeExtraRoles(role, body.extraRoles ?? currentExtras);
    // Nobody deactivates or re-roles themselves: one click would lock them out or drop their own access, with no
    // way back from the screen they're on. Another Admin makes that change. Own permission toggles are allowed.
    const changesOwnRoles = role !== target.role || extraRoles.join() !== normalizeExtraRoles(target.role, currentExtras).join();
    if (id === actor.id && ((body.active !== undefined && !body.active) || changesOwnRoles)) {
      throw new AppError(400, "not_on_yourself", "Another Admin has to change your own role or deactivate you.");
    }
    const active = body.active === undefined ? target.active : body.active ? 1 : 0;
    const removesAdmin = target.role === "admin" && target.active === 1 && (role !== "admin" || active === 0);
    const at = nowIso();

    const permissions = Object.fromEntries(
      (Object.keys(PERMISSION_COLUMNS) as PermissionKey[]).map((key) => {
        const requested = body[key];
        return [key, requested === undefined ? target[PERMISSION_COLUMNS[key]] : requested ? 1 : 0];
      }),
    ) as Record<PermissionKey, number>;

    const statements = [
      updateUserStatement(c.env.DB, id, { role, extraRoles, active, permissions }, at, actor.id, removesAdmin),
      auditIfApplied(c.env.DB, id, at, actor.id, {
        role,
        extraRoles,
        active: active === 1,
        ...Object.fromEntries(Object.entries(permissions).map(([k, v]) => [k, v === 1])),
      }),
    ];
    if (active === 0) statements.push(revokeSessionsIfApplied(c.env.DB, id, at, actor.id));
    if (active === 0 || permissions.canApproveInvoices === 0) statements.push(openApprovalStepsIfApplied(c.env.DB, id, at, actor.id, "invoice"));
    if (active === 0 || permissions.canApproveDocuments === 0) statements.push(openApprovalStepsIfApplied(c.env.DB, id, at, actor.id, "document"));
    if (removesAdmin) statements.push(...archiveConnectionsIfApplied(c.env.DB, id, at, actor.id));
    if (active === 0 || !worksDeals([role, ...extraRoles])) statements.push(...leaveTeamsIfApplied(c.env.DB, id, at, actor.id));
    const [update] = await c.env.DB.batch(statements);
    if (update!.meta.changes === 0) throw removesAdmin ? lastAdminError() : new AppError(404, "not_found", "Not found.");
    return c.json({
      user: {
        id: target.id,
        email: target.email,
        name: target.name,
        role,
        extraRoles,
        active,
        canApproveInvoices: permissions.canApproveInvoices,
        canApproveDocuments: permissions.canApproveDocuments,
        canApplySeal: permissions.canApplySeal,
      },
    });
  });
