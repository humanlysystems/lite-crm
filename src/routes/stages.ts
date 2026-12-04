import { Hono } from "hono";
import { z } from "zod";
import { auditStatement } from "../audit";
import { requireRole, requireUser } from "../auth/require-user";
import { AppError } from "../lib/errors";
import { newId } from "../lib/ids";
import { nowIso } from "../lib/time";
import { parseJson } from "../lib/validate";
import type { AppEnv } from "../types";

const StagesBody = z.object({
  stages: z
    .array(z.object({ id: z.string().max(64).optional(), name: z.string().trim().min(1).max(60), probability: z.number().int().min(0).max(100) }))
    .min(1)
    .max(20),
});

interface StageRow {
  id: string;
  name: string;
  position: number;
  probability: number;
  open_deals: number;
}

async function liveStages(db: D1Database): Promise<StageRow[]> {
  const { results } = await db
    .prepare(
      `SELECT s.id, s.name, s.position, s.probability,
              (SELECT COUNT(*) FROM deals d WHERE d.stage_id = s.id AND d.outcome = 'open' AND d.archived_at IS NULL) AS open_deals
         FROM stages s WHERE s.archived_at IS NULL ORDER BY s.position`,
    )
    .all<StageRow>();
  return results;
}

const stageJson = (s: StageRow) => ({ id: s.id, name: s.name, probability: s.probability, openDeals: s.open_deals });

export const stageRoutes = new Hono<AppEnv>()
  .use("*", requireUser)

  .get("/", async (c) => c.json({ stages: (await liveStages(c.env.DB)).map(stageJson) }))

  /**
   * Replaces the ordered list of stages. Rows with an id are renamed/reordered; rows without one are new;
   * live stages missing from the list are archived, but only if no open deal sits in them. Archived stages
   * stay in the table so stage history and closed deals keep their names.
   */
  .put("/", requireRole("admin"), async (c) => {
    const { stages } = await parseJson(c, StagesBody);
    const current = await liveStages(c.env.DB);
    const byId = new Map(current.map((s) => [s.id, s]));
    for (const s of stages) if (s.id && !byId.has(s.id)) throw new AppError(400, "invalid_input", "One of the stages no longer exists. Reload and try again.");
    const kept = new Set(stages.map((s) => s.id).filter(Boolean));
    const removed = current.filter((s) => !kept.has(s.id));
    const blocked = removed.filter((s) => s.open_deals > 0);
    if (blocked.length) {
      throw new AppError(409, "stage_in_use", `Move the open deals out of ${blocked.map((s) => s.name).join(", ")} before removing it.`);
    }

    const db = c.env.DB;
    const now = nowIso();
    const actor = c.get("user");
    const statements: D1PreparedStatement[] = removed.map((s) => db.prepare("UPDATE stages SET archived_at = ?, updated_at = ? WHERE id = ?").bind(now, now, s.id));
    stages.forEach((s, index) => {
      const position = index + 1;
      statements.push(
        s.id
          ? db.prepare("UPDATE stages SET name = ?, probability = ?, position = ?, updated_at = ? WHERE id = ?").bind(s.name, s.probability, position, now, s.id)
          : db.prepare("INSERT INTO stages (id, name, position, probability, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)").bind(newId(), s.name, position, s.probability, now, now),
      );
    });
    statements.push(
      auditStatement(db, { actorId: actor.id, action: "settings.updated", objectType: "setting", objectId: "stages", detail: { stages: stages.map((s) => s.name) } }),
    );
    await db.batch(statements);
    return c.json({ stages: (await liveStages(db)).map(stageJson) });
  });

// Plan 7: Admin editing of close reasons (Settings). The seeded list covers v1.
export const closeReasonRoutes = new Hono<AppEnv>().use("*", requireUser).get("/", async (c) => {
  const { results } = await c.env.DB.prepare("SELECT id, label, kind FROM close_reasons WHERE active = 1 ORDER BY kind, position").all<{
    id: string;
    label: string;
    kind: "won" | "lost";
  }>();
  return c.json({ won: results.filter((r) => r.kind === "won"), lost: results.filter((r) => r.kind === "lost") });
});
