import { newId } from "../lib/ids";
import { MINUTE, addMs, iso, nowIso } from "../lib/time";

export type ChallengePurpose = "register" | "authenticate";

export async function storeChallenge(db: D1Database, challenge: string, userId: string | null, purpose: ChallengePurpose): Promise<string> {
  const id = newId();
  await db
    .prepare("INSERT INTO webauthn_challenges (id, challenge, user_id, purpose, expires_at) VALUES (?, ?, ?, ?, ?)")
    .bind(id, challenge, userId, purpose, iso(addMs(new Date(), 5 * MINUTE)))
    .run();
  return id;
}

/** Deletes and returns the challenge in one statement, so it can be used once at most. */
export async function consumeChallenge(db: D1Database, id: string, purpose: ChallengePurpose) {
  return db
    .prepare("DELETE FROM webauthn_challenges WHERE id = ? AND purpose = ? AND expires_at > ? RETURNING challenge, user_id")
    .bind(id, purpose, nowIso())
    .first<{ challenge: string; user_id: string | null }>();
}
