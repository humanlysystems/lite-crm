import { hmacWithAuthSecret, requireAuthSecret } from "../lib/crypto";
import { findActiveUserByEmail, userHasPasskey } from "./users-repo";

/**
 * Whether the email-first screen shows "Sign in with passkey".
 * Unknown emails get a fake but stable answer derived from a server secret, so the screen
 * cannot be used to discover which addresses have accounts.
 */
export async function passkeyHint(db: D1Database, authSecret: string, email: string): Promise<boolean> {
  // Checked up front, not only on the unknown-email branch: failing for unknown emails alone would itself
  // reveal which addresses have accounts.
  requireAuthSecret(authSecret);
  const user = await findActiveUserByEmail(db, email);
  if (user) return userHasPasskey(db, user.id);
  const mac = await hmacWithAuthSecret(authSecret, `passkey-hint:${email.trim().toLowerCase()}`);
  return parseInt(mac.slice(0, 2), 16) < 128;
}
