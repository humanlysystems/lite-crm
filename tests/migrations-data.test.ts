import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { seedUser } from "./helpers";

// Data migrations re-run against rows a live install may have. Each file's database is already migrated
// (tests/setup/apply-migrations.ts); these run one migration's statements again on purpose-made rows.

async function runMigration(namePrefix: string): Promise<void> {
  const migration = env.TEST_MIGRATIONS.find((m) => m.name.startsWith(namePrefix));
  if (!migration) throw new Error(`no migration ${namePrefix}`);
  for (const query of migration.queries) await env.DB.prepare(query).run();
}

describe("migration data fixes", () => {
  it("0016 takes the first sign-in from the audit log for people with no session or link left", async () => {
    const linkOnly = await seedUser(env, { role: "sales" });
    const alreadySet = await seedUser(env, { role: "sales" });
    const neverSignedIn = await seedUser(env, { role: "sales" });
    await env.DB.prepare("UPDATE users SET first_signed_in_at = '2026-03-01T00:00:00.000Z' WHERE id = ?").bind(alreadySet.id).run();
    const signIn = (id: string, userId: string, at: string) =>
      env.DB.prepare("INSERT INTO audit_log (id, at, actor_id, action, object_type, object_id, detail) VALUES (?, ?, ?, 'auth.sign_in', 'user', ?, '{}')").bind(id, at, userId, userId);
    await env.DB.batch([
      signIn("a-1", linkOnly.id, "2026-02-10T09:00:00.000Z"),
      signIn("a-2", linkOnly.id, "2026-01-05T09:00:00.000Z"),
      signIn("a-3", alreadySet.id, "2026-01-01T09:00:00.000Z"),
    ]);

    await runMigration("0016_");

    const firstSignIn = async (id: string) => (await env.DB.prepare("SELECT first_signed_in_at AS at FROM users WHERE id = ?").bind(id).first<{ at: string | null }>())!.at;
    expect(await firstSignIn(linkOnly.id)).toBe("2026-01-05T09:00:00.000Z");
    // A value already there is never moved; nobody is marked signed in without an audited sign-in.
    expect(await firstSignIn(alreadySet.id)).toBe("2026-03-01T00:00:00.000Z");
    expect(await firstSignIn(neverSignedIn.id)).toBeNull();
  });

  it("0014 runs again without failing when its own template was archived", async () => {
    await env.DB.prepare("UPDATE invoice_templates SET archived_at = '2026-12-05T01:00:00.000Z' WHERE id IN ('template-modern', 'template-compact')").run();
    // No live modern/compact template now, so only the id guard keeps the insert from hitting the primary key.
    await runMigration("0014_");
    const { results } = await env.DB.prepare("SELECT id, archived_at FROM invoice_templates WHERE id IN ('template-modern', 'template-compact') ORDER BY id").all<{ id: string; archived_at: string | null }>();
    expect(results).toEqual([
      { id: "template-compact", archived_at: "2026-12-05T01:00:00.000Z" },
      { id: "template-modern", archived_at: "2026-12-05T01:00:00.000Z" },
    ]);
  });

  it("0015 indexes acted-on route rows for the Approvals Done tab", async () => {
    const index = await env.DB.prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'route_recipients_acted'").first<{ sql: string }>();
    expect(index?.sql).toContain("(subject_type, role, acted_at) WHERE acted_at IS NOT NULL");
  });
});
