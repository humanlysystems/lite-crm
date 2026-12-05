import { AppError } from "../lib/errors";
import type { SessionUser } from "../types";
import { hasAnyRole } from "../auth/roles";

/**
 * Who may change a record's owner (design §4: reassigning owners is Admin and Manager).
 * Sales get the two moves a salesperson needs without being able to take someone else's record:
 * claim an unassigned record for themselves, and hand their own record back to unassigned.
 */
export function assertOwnerChangeAllowed(actor: SessionUser, currentOwnerId: string | null, nextOwnerId: string | null): void {
  if (currentOwnerId === nextOwnerId) return;
  if (hasAnyRole(actor, "admin", "manager")) return;
  const claimsUnassigned = currentOwnerId === null && nextOwnerId === actor.id;
  const releasesOwn = currentOwnerId === actor.id && nextOwnerId === null;
  if (claimsUnassigned || releasesOwn) return;
  throw new AppError(403, "owner_change_forbidden", "Only an Admin or Manager can give this record to someone else.");
}

/** A record's owner must be someone who can sign in today. */
export async function assertActiveOwner(db: D1Database, ownerId: string | null): Promise<void> {
  if (ownerId === null) return;
  const row = await db.prepare("SELECT 1 AS yes FROM users WHERE id = ? AND active = 1").bind(ownerId).first();
  if (!row) throw new AppError(400, "invalid_owner", "Pick an active person as the owner.");
}
