import { getSessionLimits } from "../auth/session-limits";
import { DAY, MINUTE, iso } from "../lib/time";

export const IDEMPOTENCY_KEEP_MS = DAY;
export const DELIVERY_KEEP_MS = 30 * DAY;

/**
 * Deletes short-lived rows nobody can use any more (design §5). Each rule matches only rows that are
 * already dead to the code that reads them, so a cleanup run can never end a live session or a usable link.
 */
export async function cleanUp(db: D1Database, now = new Date()): Promise<Record<string, number>> {
  const at = iso(now);
  // Read each run: an idle session is dead to readSession under the limit set today.
  const { idleMinutes } = await getSessionLimits(db);
  const rules: Array<[string, D1PreparedStatement]> = [
    ["loginTokens", db.prepare("DELETE FROM login_tokens WHERE expires_at <= ? OR used_at IS NOT NULL").bind(at)],
    [
      "sessions",
      db
        .prepare("DELETE FROM sessions WHERE expires_at <= ? OR revoked_at IS NOT NULL OR last_seen_at <= ?")
        .bind(at, iso(new Date(now.getTime() - idleMinutes * MINUTE))),
    ],
    ["challenges", db.prepare("DELETE FROM webauthn_challenges WHERE expires_at <= ?").bind(at)],
    ["idempotencyKeys", db.prepare("DELETE FROM idempotency_keys WHERE created_at <= ?").bind(iso(new Date(now.getTime() - IDEMPOTENCY_KEEP_MS)))],
    [
      "webhookDeliveries",
      // A delivery still waiting on a retry is kept, however old, until it settles.
      db
        .prepare("DELETE FROM webhook_deliveries WHERE created_at <= ? AND status IN ('delivered', 'dead')")
        .bind(iso(new Date(now.getTime() - DELIVERY_KEEP_MS))),
    ],
  ];
  const results = await db.batch(rules.map(([, statement]) => statement));
  return Object.fromEntries(rules.map(([name], i) => [name, results[i]?.meta.changes ?? 0]));
}
