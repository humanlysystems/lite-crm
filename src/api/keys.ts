import type { Context } from "hono";
import { effectiveRoles } from "../auth/roles";
import { sha256Hex } from "../lib/crypto";
import { AppError } from "../lib/errors";
import type { AppEnv, Role, SessionUser } from "../types";
import { type KeyAccess, parseAccess } from "./access";

export interface ApiKeyRecord {
  id: string;
  name: string;
  access: KeyAccess;
  defaultOwnerId: string | null;
  actsAsUserId: string | null;
}

const invalidKey = () => new AppError(401, "invalid_key", "Send a valid API key as `Authorization: Bearer <key>`.");

function bearer(c: Context<AppEnv>): string | null {
  const match = (c.req.header("authorization") ?? "").match(/^Bearer\s+(\S+)$/i);
  return match?.[1] ?? null;
}

/** The live key the request carries, or 401. Keys are stored as SHA-256 hashes, so the lookup is by hash. */
export async function authenticateApiKey(c: Context<AppEnv>): Promise<ApiKeyRecord> {
  const key = bearer(c);
  if (!key || !key.startsWith("lcrm_") || key.length > 100) throw invalidKey();
  const row = await c.env.DB.prepare(
    "SELECT id, name, access, default_owner_id, acts_as_user_id FROM api_keys WHERE key_hash = ? AND archived_at IS NULL",
  )
    .bind(await sha256Hex(key))
    .first<{ id: string; name: string; access: string; default_owner_id: string | null; acts_as_user_id: string | null }>();
  if (!row) throw invalidKey();
  return { id: row.id, name: row.name, access: parseAccess(row.access), defaultOwnerId: row.default_owner_id, actsAsUserId: row.acts_as_user_id };
}

/**
 * The person a key acts as, with their roles as of now. Someone removed or deactivated since the key was made takes
 * the key's access with them: the key gets 403 until an Admin makes a new one.
 */
export async function keyPerson(db: D1Database, key: ApiKeyRecord): Promise<SessionUser> {
  const row = key.actsAsUserId
    ? await db
        .prepare("SELECT id, email, name, role, extra_roles FROM users WHERE id = ? AND active = 1")
        .bind(key.actsAsUserId)
        .first<{ id: string; email: string; name: string; role: Role; extra_roles: string | null }>()
    : null;
  if (!row) throw new AppError(403, "key_person_inactive", "The person this key acts as no longer has access. Make a new key.");
  return { id: row.id, email: row.email, name: row.name, role: row.role, roles: effectiveRoles(row.role, row.extra_roles) };
}
