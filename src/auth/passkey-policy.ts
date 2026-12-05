import type { Role } from "../types";

/**
 * Who must sign in with a passkey (Settings → General → Signing in). Two settings rows:
 *   require_passkey_admins   "0" turns it off; no row or anything else means on (the default for new installs).
 *   require_passkey_everyone "1" turns it on; no row or anything else means off. On, it covers Admins too, so
 *                            the Admin setting is then shown on and can't be changed.
 *
 * Someone it covers who already has a passkey can't use an emailed sign-in link. Someone it covers with no
 * passkey yet (just invited, or reset by an Admin after losing a device) still signs in by link, but can do
 * nothing except add a passkey until they have one. That keeps the requirement from ever locking anyone out.
 */
export const REQUIRE_PASSKEY_ADMINS_KEY = "require_passkey_admins";
export const REQUIRE_PASSKEY_EVERYONE_KEY = "require_passkey_everyone";

export interface PasskeyPolicy {
  /** Effective: true whenever `everyone` is. */
  admins: boolean;
  everyone: boolean;
}

/** Turns the two raw settings values (null when there is no row) into the effective policy. */
export function passkeyPolicyFrom(adminsValue: string | null, everyoneValue: string | null): PasskeyPolicy {
  const everyone = everyoneValue === "1";
  return { everyone, admins: everyone || adminsValue !== "0" };
}

export const passkeyRequiredFor = (policy: PasskeyPolicy, role: Role) => policy.everyone || (policy.admins && role === "admin");

export async function getPasskeyPolicy(db: D1Database): Promise<PasskeyPolicy> {
  const { results } = await db
    .prepare("SELECT key, value FROM settings WHERE key IN (?, ?)")
    .bind(REQUIRE_PASSKEY_ADMINS_KEY, REQUIRE_PASSKEY_EVERYONE_KEY)
    .all<{ key: string; value: string }>();
  const value = (key: string) => results.find((r) => r.key === key)?.value ?? null;
  return passkeyPolicyFrom(value(REQUIRE_PASSKEY_ADMINS_KEY), value(REQUIRE_PASSKEY_EVERYONE_KEY));
}

export async function passkeyCount(db: D1Database, userId: string): Promise<number> {
  const row = await db.prepare("SELECT COUNT(*) AS n FROM passkeys WHERE user_id = ?").bind(userId).first<{ n: number }>();
  return row?.n ?? 0;
}

/** True when this person may not use an emailed sign-in link: the policy covers them and they have a passkey. */
export async function mustUsePasskey(db: D1Database, user: { id: string; role: Role }): Promise<boolean> {
  return passkeyRequiredFor(await getPasskeyPolicy(db), user.role) && (await passkeyCount(db, user.id)) > 0;
}

export const PASSKEY_REQUIRED_CODE = "passkey_required";

/**
 * What a session that still has to add a passkey may reach: who am I, the passkey list and adding one, and
 * signing out everywhere. Everything else answers 403 passkey_required until a passkey exists.
 */
const ENROLMENT_ROUTES: { method: string; path: RegExp }[] = [
  { method: "GET", path: /^\/api\/me\/?$/ },
  { method: "GET", path: /^\/api\/passkeys\/?$/ },
  { method: "POST", path: /^\/api\/passkeys\/register\/(options|verify)$/ },
  { method: "POST", path: /^\/api\/auth\/logout-all$/ },
];

export const allowedWhileEnrolling = (method: string, path: string) => ENROLMENT_ROUTES.some((r) => r.method === method && r.path.test(path));
