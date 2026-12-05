import { describe, expect, it } from "vitest";
import { BOT_OK, call, seedUser, signIn, testEnv } from "./helpers";

interface OptionsBody {
  challengeId: string;
  options: { challenge: string; allowCredentials?: { id: string }[]; rp?: { id: string } };
}

describe("passkey sign-in options", () => {
  it("lists the user's credentials", async () => {
    const { env } = testEnv();
    const u = await seedUser(env);
    await env.DB.prepare("INSERT INTO passkeys (id, user_id, public_key, created_at) VALUES ('cred-real', ?, x'00', 'now')").bind(u.id).run();
    const body = await (await call(env, "POST", "/api/auth/passkey/options", { body: { email: u.email, ...BOT_OK } })).json<OptionsBody>();
    expect(body.challengeId).toBeTruthy();
    expect(body.options.allowCredentials?.map((c) => c.id)).toEqual(["cred-real"]);
  });

  it("gives an unknown email one stable fake credential, same shape as a real user", async () => {
    const { env } = testEnv();
    const a = await (await call(env, "POST", "/api/auth/passkey/options", { body: { email: "ghost@acme.example", ...BOT_OK } })).json<OptionsBody>();
    const b = await (await call(env, "POST", "/api/auth/passkey/options", { body: { email: "ghost@acme.example", ...BOT_OK } })).json<OptionsBody>();
    expect(a.options.allowCredentials).toHaveLength(1);
    expect(a.options.allowCredentials?.[0]?.id).toBe(b.options.allowCredentials?.[0]?.id);
  });

  it("rejects verify with an unknown challenge", async () => {
    const { env } = testEnv();
    const res = await call(env, "POST", "/api/auth/passkey/verify", { body: { challengeId: "nope", response: { id: "x" } } });
    expect(res.status).toBe(400);
  });

  it("a challenge can be used only once", async () => {
    const { env } = testEnv();
    const u = await seedUser(env);
    const { challengeId } = await (await call(env, "POST", "/api/auth/passkey/options", { body: { email: u.email, ...BOT_OK } })).json<OptionsBody>();
    await call(env, "POST", "/api/auth/passkey/verify", { body: { challengeId, response: { id: "x" } } });
    const left = await env.DB.prepare("SELECT COUNT(*) AS n FROM webauthn_challenges WHERE id = ?").bind(challengeId).first<{ n: number }>();
    expect(left!.n).toBe(0);
  });
});

describe("passkey management", () => {
  it("registration options need a session", async () => {
    const { env } = testEnv();
    expect((await call(env, "POST", "/api/passkeys/register/options")).status).toBe(401);
  });

  it("registration options exclude existing credentials and use the configured RP id", async () => {
    const { env, sent } = testEnv();
    const u = await seedUser(env);
    await env.DB.prepare("INSERT INTO passkeys (id, user_id, public_key, created_at) VALUES ('cred-old', ?, x'00', 'now')").bind(u.id).run();
    const cookie = await signIn(env, sent, u.email);
    const res = await call(env, "POST", "/api/passkeys/register/options", { cookie });
    const body = await res.json<{ options: { rp: { id: string }; excludeCredentials: { id: string }[] } }>();
    expect(body.options.rp.id).toBe("localhost");
    expect(body.options.excludeCredentials.map((c) => c.id)).toEqual(["cred-old"]);
  });

  it("lists, renames and removes only your own passkeys", async () => {
    const { env, sent } = testEnv();
    const me = await seedUser(env);
    const other = await seedUser(env);
    await env.DB.batch([
      env.DB.prepare("INSERT INTO passkeys (id, user_id, public_key, created_at) VALUES ('mine', ?, x'00', 'now')").bind(me.id),
      env.DB.prepare("INSERT INTO passkeys (id, user_id, public_key, created_at) VALUES ('theirs', ?, x'00', 'now')").bind(other.id),
    ]);
    const cookie = await signIn(env, sent, me.email);
    const list = await (await call(env, "GET", "/api/passkeys", { cookie })).json<{ passkeys: { id: string }[] }>();
    expect(list.passkeys.map((p) => p.id)).toEqual(["mine"]);
    expect((await call(env, "PATCH", "/api/passkeys/mine", { cookie, body: { name: "MacBook" } })).status).toBe(200);
    expect((await call(env, "PATCH", "/api/passkeys/theirs", { cookie, body: { name: "x" } })).status).toBe(404);
    expect((await call(env, "DELETE", "/api/passkeys/theirs", { cookie })).status).toBe(404);
    expect((await call(env, "DELETE", "/api/passkeys/mine", { cookie })).status).toBe(200);
  });
});

describe("passkey registration algorithms", () => {
  it("offers post-quantum ML-DSA first, then classical algorithms for authenticators without it", async () => {
    const { env, sent } = testEnv();
    const u = await seedUser(env);
    const cookie = await signIn(env, sent, u.email);
    const res = await call(env, "POST", "/api/passkeys/register/options", { cookie });
    const body = await res.json<{ options: { pubKeyCredParams: { alg: number }[] } }>();
    expect(body.options.pubKeyCredParams.map((p) => p.alg)).toEqual([-49, -48, -50, -8, -7, -257]);
  });
});
