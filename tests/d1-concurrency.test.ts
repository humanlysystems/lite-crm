import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { newId } from "../src/lib/ids";

const db = () => env.DB;

beforeEach(async () => {
  await db().batch([
    db().prepare("CREATE TABLE IF NOT EXISTS probe_items (id TEXT PRIMARY KEY, version INTEGER NOT NULL, value TEXT NOT NULL, last_write_id TEXT)"),
    db().prepare("CREATE TABLE IF NOT EXISTS probe_history (write_id TEXT PRIMARY KEY, item_id TEXT NOT NULL, value TEXT NOT NULL)"),
    db().prepare("DELETE FROM probe_items"),
    db().prepare("DELETE FROM probe_history"),
    db().prepare("INSERT INTO probe_items (id, version, value) VALUES ('a', 1, 'start')"),
  ]);
});

// Guarded update + dependent insert, as every versioned CRM write will do.
function write(expectedVersion: number, value: string) {
  const writeId = newId();
  return db().batch([
    db()
      .prepare("UPDATE probe_items SET value = ?, version = version + 1, last_write_id = ? WHERE id = 'a' AND version = ?")
      .bind(value, writeId, expectedVersion),
    db()
      .prepare("INSERT INTO probe_history (write_id, item_id, value) SELECT ?, id, value FROM probe_items WHERE id = 'a' AND last_write_id = ?")
      .bind(writeId, writeId),
  ]);
}

async function historyCount() {
  return (await db().prepare("SELECT COUNT(*) AS n FROM probe_history").first<{ n: number }>())!.n;
}

describe("D1 batch with write-id guard", () => {
  it("a fresh write updates the row and records history", async () => {
    const [update] = await write(1, "A");
    expect(update!.meta.changes).toBe(1);
    expect(await historyCount()).toBe(1);
  });

  it("a stale write changes nothing, even when the row is now at expected+1", async () => {
    await write(1, "A"); // row is now version 2
    const [update] = await write(1, "B"); // stale: expected 1
    expect(update!.meta.changes).toBe(0);
    const row = await db().prepare("SELECT value, version FROM probe_items WHERE id = 'a'").first<{ value: string; version: number }>();
    expect(row).toEqual({ value: "A", version: 2 });
    expect(await historyCount()).toBe(1);
  });

  it("a failing statement rolls back the whole batch", async () => {
    await db().prepare("INSERT INTO probe_history (write_id, item_id, value) VALUES ('dup', 'a', 'x')").run();
    await expect(
      db().batch([
        db().prepare("UPDATE probe_items SET value = 'C', version = version + 1 WHERE id = 'a'"),
        db().prepare("INSERT INTO probe_history (write_id, item_id, value) VALUES ('dup', 'a', 'y')"),
      ]),
    ).rejects.toThrow();
    const row = await db().prepare("SELECT value FROM probe_items WHERE id = 'a'").first<{ value: string }>();
    expect(row!.value).toBe("start");
  });
});
