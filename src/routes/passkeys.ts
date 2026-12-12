import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from "@simplewebauthn/server";
import type { AuthenticationResponseJSON, RegistrationResponseJSON } from "@simplewebauthn/server";
import { type Context, Hono } from "hono";
import { z } from "zod";
import { auditStatement } from "../audit";
import { consumeChallenge, storeChallenge } from "../auth/challenges";
import { PASSKEY_ALGORITHM_IDS, installMlDsaWebCrypto } from "../auth/ml-dsa-webcrypto";
import { getPasskeyPolicy, passkeyCount, passkeyRequiredFor } from "../auth/passkey-policy";
import { requireRecentSignIn } from "../auth/recent-sign-in";
import { requireUser } from "../auth/require-user";
import { createSession, setSessionCookie } from "../auth/sessions";
import { BotCheckedEmailBody, appHostnames, verifyTurnstile } from "../auth/turnstile";
import { NO_USER_ID, findActiveUserByEmail, findActiveUserById } from "../auth/users-repo";
import { type PasskeyChange, sendPasskeyChangeEmail } from "../email/passkey-change-email";
import { base64url, hmacWithAuthSecret, requireAuthSecret } from "../lib/crypto";
import { AppError } from "../lib/errors";
import { newId } from "../lib/ids";
import { clientIp, enforceLimit } from "../lib/rate-limit";
import { nowIso } from "../lib/time";
import { parseJson } from "../lib/validate";
import type { AppEnv, SessionUser } from "../types";

// Before any ceremony: the library caches the WebCrypto it finds on first use (see ml-dsa-webcrypto.ts).
installMlDsaWebCrypto();

const isObject = (v: unknown) => typeof v === "object" && v !== null;
const VerifyAuthBody = z.object({ challengeId: z.string().max(40), response: z.custom<AuthenticationResponseJSON>(isObject) });
const VerifyRegisterBody = z.object({
  challengeId: z.string().max(40),
  response: z.custom<RegistrationResponseJSON>(isObject),
  name: z.string().trim().min(1).max(60).default("Passkey"),
});
const RenameBody = z.object({ name: z.string().trim().min(1).max(60) });

const passkeyFailed = () => new AppError(400, "passkey_failed", "That passkey didn't work. Try again or use Sign in.");

interface PasskeyRow {
  id: string;
  user_id: string;
  // D1 returns BLOB columns as an array of byte values.
  public_key: ArrayBuffer | number[];
  counter: number;
  transports: string;
}

// simplewebauthn v14 types transports as plain strings.
async function descriptors(db: D1Database, userId: string) {
  const { results } = await db.prepare("SELECT id, transports FROM passkeys WHERE user_id = ?").bind(userId).all<{ id: string; transports: string }>();
  return results.map((r) => ({ id: r.id, transports: JSON.parse(r.transports) as string[] }));
}

// Stable fake credential id for emails with no passkeys, so the options look the same as a real user's.
// 32 bytes (the HMAC's length) sits in the usual range of platform-authenticator credential ids.
async function fakeCredentialId(authSecret: string, email: string): Promise<string> {
  const hex = await hmacWithAuthSecret(authSecret, `fake-credential:${email.trim().toLowerCase()}`);
  const bytes = new Uint8Array(hex.match(/../g)!.map((h) => parseInt(h, 16)));
  return base64url(bytes);
}

// Real descriptors carry the transports stored at registration; a descriptor without any would mark the fake.
// These are what a phone or laptop passkey usually reports.
const FAKE_CREDENTIAL_TRANSPORTS = ["internal", "hybrid"];

async function fakeDescriptor(secret: string, email: string): Promise<{ id: string; transports: string[] }> {
  return { id: await fakeCredentialId(secret, email), transports: FAKE_CREDENTIAL_TRANSPORTS };
}

/**
 * Emails the account owner about an added or removed passkey after the response is sent. A failed email is
 * logged, never surfaced: the change itself is already saved and audited.
 */
function notifyPasskeyChangeInBackground(c: Context<AppEnv>, user: SessionUser, change: PasskeyChange, passkeyName: string): void {
  const sending = sendPasskeyChangeEmail(c.env, { to: user.email, change, passkeyName, at: new Date() }).catch((err: unknown) => {
    console.error(JSON.stringify({ level: "error", requestId: c.get("requestId"), message: "passkey change email failed", cause: String(err) }));
  });
  c.executionCtx.waitUntil(sending);
}

/** Public: sign in with a passkey. */
export const passkeySignInRoutes = new Hono<AppEnv>()
  .post("/options", async (c) => {
    const { email, turnstileToken } = await parseJson(c, BotCheckedEmailBody);
    await enforceLimit(c.env.AUTH_LIMITER, `pk-options:ip:${clientIp(c)}`);
    await verifyTurnstile(c.env.TURNSTILE_SECRET, turnstileToken, clientIp(c), appHostnames(c.env));
    // Checked for every email, not just the decoy branch: a 500 for unknown emails only would reveal accounts.
    requireAuthSecret(c.env.AUTH_SECRET);
    const user = await findActiveUserByEmail(c.env.DB, email);
    // The descriptor query and the decoy run for every email, so known and unknown ones take the same work.
    const [real, fake] = await Promise.all([descriptors(c.env.DB, user?.id ?? NO_USER_ID), fakeDescriptor(c.env.AUTH_SECRET, email)]);
    const allowCredentials = real.length > 0 ? real : [fake];
    const options = await generateAuthenticationOptions({ rpID: c.env.RP_ID, allowCredentials, userVerification: "preferred" });
    const challengeId = await storeChallenge(c.env.DB, options.challenge, user?.id ?? null, "authenticate");
    return c.json({ challengeId, options });
  })

  .post("/verify", async (c) => {
    const { challengeId, response } = await parseJson(c, VerifyAuthBody);
    await enforceLimit(c.env.AUTH_LIMITER, `pk-verify:ip:${clientIp(c)}`);
    const challenge = await consumeChallenge(c.env.DB, challengeId, "authenticate");
    if (!challenge || typeof response.id !== "string") throw passkeyFailed();

    const key = await c.env.DB.prepare(
      "SELECT p.id, p.user_id, p.public_key, p.counter, p.transports FROM passkeys p JOIN users u ON u.id = p.user_id WHERE p.id = ? AND u.active = 1",
    )
      .bind(response.id)
      .first<PasskeyRow>();
    // The challenge was issued for a specific email; the passkey must belong to that person.
    if (!key || key.user_id !== challenge.user_id) throw passkeyFailed();

    const result = await verifyAuthenticationResponse({
      response,
      expectedChallenge: challenge.challenge,
      expectedOrigin: c.env.APP_ORIGIN,
      expectedRPID: c.env.RP_ID,
      credential: {
        id: key.id,
        publicKey: new Uint8Array(key.public_key),
        counter: key.counter,
        transports: JSON.parse(key.transports) as string[],
      },
    }).catch(() => null);
    if (!result?.verified) throw passkeyFailed();

    // Null when an Admin reset removed this passkey while the signature was being checked.
    const raw = await createSession(c.env.DB, key.user_id, "passkey", key.id);
    if (!raw) throw passkeyFailed();
    await c.env.DB.batch([
      c.env.DB.prepare("UPDATE passkeys SET counter = ?, last_used_at = ? WHERE id = ?").bind(result.authenticationInfo.newCounter, nowIso(), key.id),
      auditStatement(c.env.DB, { actorId: key.user_id, action: "auth.sign_in", objectType: "user", objectId: key.user_id, detail: { method: "passkey" } }),
    ]);
    setSessionCookie(c, raw);
    return c.json({ user: await findActiveUserById(c.env.DB, key.user_id) });
  });

/** Signed in: add, list, rename and remove your own passkeys. */
export const passkeyManageRoutes = new Hono<AppEnv>()
  .use("*", requireUser)

  .get("/", async (c) => {
    const { results } = await c.env.DB.prepare("SELECT id, name, created_at, last_used_at FROM passkeys WHERE user_id = ? ORDER BY created_at")
      .bind(c.get("user").id)
      .all();
    return c.json({ passkeys: results });
  })

  // Adding a passkey needs a fresh sign-in: one added from a stolen session would outlive "Sign out everywhere".
  // The "Add a passkey?" offer right after sign-in is well inside the window.
  .post("/register/options", requireRecentSignIn(), async (c) => {
    const user = c.get("user");
    const options = await generateRegistrationOptions({
      rpName: c.env.APP_NAME,
      rpID: c.env.RP_ID,
      userName: user.email,
      userDisplayName: user.name || user.email,
      // Copied into a fresh Uint8Array: the library wants an ArrayBuffer-backed array and the runtime
      // types give TextEncoder output a wider ArrayBufferLike backing.
      userID: new Uint8Array(new TextEncoder().encode(user.id)),
      excludeCredentials: await descriptors(c.env.DB, user.id),
      authenticatorSelection: { residentKey: "preferred", userVerification: "preferred" },
      attestationType: "none",
      // Post-quantum first; authenticators that lack ML-DSA pick the first classical algorithm they support.
      supportedAlgorithmIDs: PASSKEY_ALGORITHM_IDS,
    });
    const challengeId = await storeChallenge(c.env.DB, options.challenge, user.id, "register");
    return c.json({ challengeId, options });
  })

  .post("/register/verify", requireRecentSignIn(), async (c) => {
    const user = c.get("user");
    const { challengeId, response, name } = await parseJson(c, VerifyRegisterBody);
    const challenge = await consumeChallenge(c.env.DB, challengeId, "register");
    if (!challenge || challenge.user_id !== user.id) throw passkeyFailed();
    const result = await verifyRegistrationResponse({
      response,
      expectedChallenge: challenge.challenge,
      expectedOrigin: c.env.APP_ORIGIN,
      expectedRPID: c.env.RP_ID,
      supportedAlgorithmIDs: PASSKEY_ALGORITHM_IDS,
    }).catch(() => null);
    if (!result?.verified) throw passkeyFailed();
    const { credential } = result.registrationInfo;
    const sessionHash = c.get("sessionHash");
    // Saved only while this session is still live, in the same statement: an Admin reset, Sign out everywhere or
    // a delete that lands while the ceremony runs must not leave a passkey behind.
    const inserted = await c.env.DB.prepare(
      `INSERT INTO passkeys (id, user_id, public_key, counter, transports, name, created_at)
       SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7 WHERE EXISTS (SELECT 1 FROM sessions WHERE id_hash = ?8 AND user_id = ?2 AND revoked_at IS NULL AND expires_at > ?7)`,
    )
      .bind(credential.id, user.id, credential.publicKey, credential.counter, JSON.stringify(credential.transports ?? []), name, nowIso(), sessionHash)
      .run();
    if (!inserted.meta.changes) throw new AppError(401, "signed_out", "Sign in to continue.");
    await c.env.DB.batch([
      // The session that adds a passkey counts as a passkey session from now on: this is the enrolment step a
      // link session exists for, inside the fresh sign-in window. Their other link sessions end at their next
      // request (readSession).
      c.env.DB.prepare("UPDATE sessions SET sign_in_method = 'passkey' WHERE id_hash = ? AND revoked_at IS NULL").bind(sessionHash),
      auditStatement(c.env.DB, { actorId: user.id, action: "passkey.added", objectType: "passkey", objectId: credential.id }),
    ]);
    notifyPasskeyChangeInBackground(c, user, "added", name);
    return c.json({ passkey: { id: credential.id, name } }, 201);
  })

  .patch("/:id", async (c) => {
    const { name } = await parseJson(c, RenameBody);
    const res = await c.env.DB.prepare("UPDATE passkeys SET name = ? WHERE id = ? AND user_id = ?").bind(name, c.req.param("id"), c.get("user").id).run();
    if (res.meta.changes === 0) throw new AppError(404, "not_found", "Not found.");
    return c.json({ ok: true });
  })

  // Credentials are security material, not CRM records, so removal is a real delete.
  // The audit row is written even when nothing matched: it records the attempt, and saves a second round trip.
  .delete("/:id", async (c) => {
    const user = c.get("user");
    const id = c.req.param("id");
    // Under the passkey requirement the last passkey stays: without one, the account would drop back to emailed
    // links. Losing a device is handled by an Admin's reset instead (users.ts). The "another one is left" check
    // sits inside the DELETE itself, so two removals at the same moment can't both see two passkeys and take both.
    const keepLast = passkeyRequiredFor(await getPasskeyPolicy(c.env.DB), user.role) ? 1 : 0;
    const [del] = await c.env.DB.batch<{ name: string }>([
      // RETURNING name: the notice email says which passkey went.
      c.env.DB.prepare(
        `DELETE FROM passkeys WHERE id = ?1 AND user_id = ?2
           AND (?3 = 0 OR (SELECT COUNT(*) FROM passkeys WHERE user_id = ?2) > 1)
         RETURNING name`,
      ).bind(id, user.id, keepLast),
      // Written unless the passkey is still there: a removal the keep-last rule refused isn't logged as done.
      // (An id that never existed is still logged, as before: it records the attempt.)
      c.env.DB.prepare(
        `INSERT INTO audit_log (id, at, actor_id, action, object_type, object_id, detail)
         SELECT ?1, ?2, ?3, 'passkey.removed', 'passkey', ?4, '{}' WHERE NOT EXISTS (SELECT 1 FROM passkeys WHERE id = ?4 AND user_id = ?3)`,
      ).bind(newId(), nowIso(), user.id, id),
    ]);
    const removedPasskey = del!.results[0];
    if (!removedPasskey) {
      // Nothing removed: either no such passkey, or it is the last one the requirement keeps.
      if (keepLast && (await passkeyCount(c.env.DB, user.id)) > 0) {
        throw new AppError(409, "last_passkey", "Your account needs a passkey. Add another one before removing this one.");
      }
      throw new AppError(404, "not_found", "Not found.");
    }
    notifyPasskeyChangeInBackground(c, user, "removed", removedPasskey.name);
    return c.json({ ok: true });
  });
