// The first Admin's email check, kept apart from scripts/deploy-config.mjs because it needs zod: the deploy loads
// this only after dependencies are installed, so a fresh clone without node_modules still starts.
import { z } from "zod";

/**
 * An address the deploy may make the first Admin. The same check as the app's sign-in form (z.email, at most 254
 * characters), so the Admin can sign in; and no quotes, backslashes or whitespace, so it is safe inside the SQL
 * string literal that adds them.
 */
export function isAdminEmail(address) {
  const value = String(address);
  return !/[\s'"\\]/.test(value) && z.email().max(254).safeParse(value).success;
}
