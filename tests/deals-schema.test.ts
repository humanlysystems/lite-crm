import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";

const db = () => env.DB;
const NOW = "2026-12-04T10:00:00.000Z";

describe("0003_deals schema", () => {
  it("accepts the Manager role and still refuses unknown roles", async () => {
    await db().prepare("INSERT INTO users (id, email, role, created_at, updated_at) VALUES ('m1', 'm@x.example', 'manager', ?, ?)").bind(NOW, NOW).run();
    await expect(
      db().prepare("INSERT INTO users (id, email, role, created_at, updated_at) VALUES ('o1', 'o@x.example', 'owner', ?, ?)").bind(NOW, NOW).run(),
    ).rejects.toThrow();
  });

  it("keeps foreign keys to users working after the rebuild", async () => {
    await expect(
      db().prepare("INSERT INTO sessions (id_hash, user_id, created_at, last_seen_at, expires_at) VALUES ('h', 'nobody', ?, ?, ?)").bind(NOW, NOW, NOW).run(),
    ).rejects.toThrow(/FOREIGN KEY/);
  });

  it("seeds five open stages and the close reasons", async () => {
    const stages = await db().prepare("SELECT name FROM stages ORDER BY position").all<{ name: string }>();
    expect(stages.results.map((s) => s.name)).toEqual(["Discovery", "Demo", "Evaluation", "Proposal", "Negotiation"]);
    const reasons = await db().prepare("SELECT kind, COUNT(*) AS n FROM close_reasons GROUP BY kind ORDER BY kind").all<{ kind: string; n: number }>();
    expect(reasons.results).toEqual([
      { kind: "lost", n: 7 },
      { kind: "won", n: 5 },
    ]);
  });

  it("lets an activity hang off a deal alone", async () => {
    await db()
      .prepare("INSERT INTO deals (id, name, stage_id, stage_entered_at, currency, created_at, updated_at) VALUES ('d1', 'Deal', 'stage-demo', ?, 'USD', ?, ?)")
      .bind(NOW, NOW, NOW)
      .run();
    await db().prepare("INSERT INTO activities (id, type, body, deal_id, created_at, updated_at) VALUES ('a1', 'note', 'x', 'd1', ?, ?)").bind(NOW, NOW).run();
  });

  it("ties closed_at to the outcome", async () => {
    await expect(
      db()
        .prepare("INSERT INTO deals (id, name, stage_id, stage_entered_at, currency, outcome, created_at, updated_at) VALUES ('d2', 'D', 'stage-demo', ?, 'USD', 'won', ?, ?)")
        .bind(NOW, NOW, NOW)
        .run(),
    ).rejects.toThrow();
  });
});
