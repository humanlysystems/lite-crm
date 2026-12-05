import { describe, expect, it } from "vitest";
import { BOT_OK, ORIGIN, call, seedUser, sessionCookie, signIn, testEnv } from "./helpers";
import { type SoftAlgorithm, createSoftAuthenticator } from "./support/soft-authenticator";

interface ChallengeBody {
  challengeId: string;
  options: { challenge: string };
}

/** Signs a user in by link, registers a software passkey, and returns everything a test needs. */
async function userWithPasskey(algorithm: SoftAlgorithm = "ES256") {
  const { env, sent } = testEnv();
  const user = await seedUser(env, { name: "Pat" });
  const cookie = await signIn(env, sent, user.email);
  const authenticator = await createSoftAuthenticator("localhost", ORIGIN, algorithm);
  const reg = await (await call(env, "POST", "/api/passkeys/register/options", { cookie })).json<ChallengeBody>();
  const registered = await call(env, "POST", "/api/passkeys/register/verify", {
    cookie,
    body: { challengeId: reg.challengeId, response: await authenticator.register(reg.options), name: "Test key" },
  });
  return { env, user, cookie, authenticator, registered };
}

async function passkeyOptions(env: Env, email: string) {
  return (await call(env, "POST", "/api/auth/passkey/options", { body: { email, ...BOT_OK } })).json<ChallengeBody>();
}

describe("full passkey ceremony (software authenticator)", () => {
  it("registers a passkey and stores it", async () => {
    const { env, user, authenticator, registered } = await userWithPasskey();
    expect(registered.status).toBe(201);
    const row = await env.DB.prepare("SELECT user_id, name, transports FROM passkeys WHERE id = ?").bind(authenticator.credentialId).first();
    expect(row).toEqual({ user_id: user.id, name: "Test key", transports: '["internal"]' });
  });

  it("after registering, the sign-in hint offers the passkey", async () => {
    const { env, user } = await userWithPasskey();
    expect(await (await call(env, "POST", "/api/auth/start", { body: { email: user.email, ...BOT_OK } })).json()).toEqual({ passkey: true });
  });

  it("signs in with the passkey, sets a session and updates the counter", async () => {
    const { env, user, authenticator } = await userWithPasskey();
    const opts = await passkeyOptions(env, user.email);
    const res = await call(env, "POST", "/api/auth/passkey/verify", {
      body: { challengeId: opts.challengeId, response: await authenticator.authenticate(opts.options) },
    });
    expect(res.status).toBe(200);
    const cookie = sessionCookie(res);
    expect((await call(env, "GET", "/api/me", { cookie })).status).toBe(200);
    const row = await env.DB.prepare("SELECT counter, last_used_at FROM passkeys WHERE id = ?")
      .bind(authenticator.credentialId)
      .first<{ counter: number; last_used_at: string | null }>();
    expect(row!.counter).toBe(2);
    expect(row!.last_used_at).not.toBeNull();
  });

  it("rejects an assertion made for another origin", async () => {
    const { env, user, authenticator } = await userWithPasskey();
    const opts = await passkeyOptions(env, user.email);
    const res = await call(env, "POST", "/api/auth/passkey/verify", {
      body: { challengeId: opts.challengeId, response: await authenticator.authenticate(opts.options, { origin: "https://evil.example" }) },
    });
    expect(res.status).toBe(400);
  });

  it("rejects a passkey used against a challenge issued for someone else", async () => {
    const { env, authenticator } = await userWithPasskey();
    const other = await seedUser(env);
    const opts = await passkeyOptions(env, other.email);
    const res = await call(env, "POST", "/api/auth/passkey/verify", {
      body: { challengeId: opts.challengeId, response: await authenticator.authenticate(opts.options) },
    });
    expect(res.status).toBe(400);
  });

  it("rejects a passkey of a deactivated user", async () => {
    const { env, user, authenticator } = await userWithPasskey();
    const opts = await passkeyOptions(env, user.email);
    await env.DB.prepare("UPDATE users SET active = 0 WHERE id = ?").bind(user.id).run();
    const res = await call(env, "POST", "/api/auth/passkey/verify", {
      body: { challengeId: opts.challengeId, response: await authenticator.authenticate(opts.options) },
    });
    expect(res.status).toBe(400);
  });
});

describe("post-quantum passkey (ML-DSA-65)", () => {
  it("registers an ML-DSA passkey and signs in with it", async () => {
    const { env, user, authenticator, registered } = await userWithPasskey("ML-DSA-65");
    expect(registered.status).toBe(201);
    const opts = await passkeyOptions(env, user.email);
    const res = await call(env, "POST", "/api/auth/passkey/verify", {
      body: { challengeId: opts.challengeId, response: await authenticator.authenticate(opts.options) },
    });
    expect(res.status).toBe(200);
    expect((await call(env, "GET", "/api/me", { cookie: sessionCookie(res) })).status).toBe(200);
  });

  it("rejects an ML-DSA assertion whose signature was altered", async () => {
    const { env, user, authenticator } = await userWithPasskey("ML-DSA-65");
    const opts = await passkeyOptions(env, user.email);
    const assertion = (await authenticator.authenticate(opts.options)) as { response: { signature: string } };
    const sig = assertion.response.signature;
    assertion.response.signature = (sig[10] === "A" ? "B" : "A") + sig.slice(1);
    const res = await call(env, "POST", "/api/auth/passkey/verify", { body: { challengeId: opts.challengeId, response: assertion } });
    expect(res.status).toBe(400);
  });

  it("rejects an ML-DSA assertion made for another origin", async () => {
    const { env, user, authenticator } = await userWithPasskey("ML-DSA-65");
    const opts = await passkeyOptions(env, user.email);
    const res = await call(env, "POST", "/api/auth/passkey/verify", {
      body: { challengeId: opts.challengeId, response: await authenticator.authenticate(opts.options, { origin: "https://evil.example" }) },
    });
    expect(res.status).toBe(400);
  });
});
