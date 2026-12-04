import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";

const db = () => env.DB;
const NOW = "2026-12-04T10:00:00.000Z";

describe("0002_crm schema", () => {
  it("creates the CRM tables", async () => {
    const { results } = await db().prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all<{ name: string }>();
    const names = results.map((r) => r.name);
    for (const t of ["companies", "contacts", "leads", "activities"]) expect(names).toContain(t);
  });

  it("keeps live company domains unique but lets an archived one be reused", async () => {
    const insert = (id: string, archived: string | null) =>
      db()
        .prepare("INSERT INTO companies (id, name, domain, created_at, updated_at, archived_at) VALUES (?, 'Acme', 'acme.example', ?, ?, ?)")
        .bind(id, NOW, NOW, archived)
        .run();
    await insert("c-old", NOW);
    await insert("c-live", null);
    await expect(insert("c-dup", null)).rejects.toThrow();
  });

  it("keeps live contact emails unique", async () => {
    const insert = (id: string) =>
      db().prepare("INSERT INTO contacts (id, email, created_at, updated_at) VALUES (?, 'sam@acme.example', ?, ?)").bind(id, NOW, NOW).run();
    await insert("p1");
    await expect(insert("p2")).rejects.toThrow();
  });

  it("refuses a lead with neither name nor email, and an unknown status", async () => {
    await expect(db().prepare("INSERT INTO leads (id, created_at, updated_at) VALUES ('l0', ?, ?)").bind(NOW, NOW).run()).rejects.toThrow();
    await expect(
      db().prepare("INSERT INTO leads (id, name, status, created_at, updated_at) VALUES ('l1', 'A', 'hot', ?, ?)").bind(NOW, NOW).run(),
    ).rejects.toThrow();
  });

  it("refuses an activity linked to nothing", async () => {
    await expect(
      db().prepare("INSERT INTO activities (id, type, created_at, updated_at) VALUES ('a1', 'note', ?, ?)").bind(NOW, NOW).run(),
    ).rejects.toThrow();
  });
});
