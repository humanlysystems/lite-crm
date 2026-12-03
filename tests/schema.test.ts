import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";

describe("0001_auth schema", () => {
  it("creates the auth and system tables", async () => {
    const { results } = await env.DB.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all<{ name: string }>();
    const names = results.map((r) => r.name);
    for (const t of ["audit_log", "login_tokens", "passkeys", "sessions", "settings", "users", "webauthn_challenges"]) {
      expect(names).toContain(t);
    }
  });

  it("rejects an unknown role", async () => {
    await expect(
      env.DB.prepare("INSERT INTO users (id, email, role, created_at, updated_at) VALUES ('u1', 'a@x.example', 'owner', 'now', 'now')").run(),
    ).rejects.toThrow();
  });

  it("treats emails case-insensitively for uniqueness", async () => {
    await env.DB.prepare("INSERT INTO users (id, email, role, created_at, updated_at) VALUES ('u1', 'Sam@X.example', 'sales', 'now', 'now')").run();
    await expect(
      env.DB.prepare("INSERT INTO users (id, email, role, created_at, updated_at) VALUES ('u2', 'sam@x.example', 'sales', 'now', 'now')").run(),
    ).rejects.toThrow();
  });
});
