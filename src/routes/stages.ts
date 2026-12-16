import { Hono } from "hono";
import { z } from "zod";
import { auditStatement } from "../audit";
import { requireRole, requireUser } from "../auth/require-user";
import { AppError } from "../lib/errors";
import { newId } from "../lib/ids";
import { nowIso } from "../lib/time";
import { parseJson } from "../lib/validate";
import { ownerScope, visibleFilter } from "../crm/visibility";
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

/**
 * The live stages with their open deals. A limited rep reading them counts only the deals they can see; the Admin's
 * check before removing a stage counts every deal.
 */
async function liveStages(db: D1Database, scope: string | null = null): Promise<StageRow[]> {
  const seen = visibleFilter(scope, "deals", "d");
  const { results } = await db
    .prepare(
      `SELECT s.id, s.name, s.position, s.probability,
              (SELECT COUNT(*) FROM deals d WHERE d.stage_id = s.id AND d.outcome = 'open' AND d.archived_at IS NULL${seen.sql}) AS open_deals
         FROM stages s WHERE s.archived_at IS NULL ORDER BY s.position`,
    )
    .bind(...seen.binds)
    .all<StageRow>();
  return results;
}

const stageJson = (s: StageRow) => ({ id: s.id, name: s.name, probability: s.probability, openDeals: s.open_deals });

export const stageRoutes = new Hono<AppEnv>()
  .use("*", requireUser)

  .get("/", async (c) => c.json({ stages: (await liveStages(c.env.DB, await ownerScope(c))).map(stageJson) }))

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

const ReasonList = z.array(z.object({ id: z.string().max(64).optional(), label: z.string().trim().min(1).max(60) })).max(30);
const CloseReasonsBody = z.object({ won: ReasonList, lost: ReasonList.min(1, "Keep at least one lost reason: Mark lost needs one.") });

async function liveReasons(db: D1Database) {
  const { results } = await db.prepare("SELECT id, label, kind FROM close_reasons WHERE active = 1 ORDER BY kind, position").all<{
    id: string;
    label: string;
    kind: "won" | "lost";
  }>();
  return { won: results.filter((r) => r.kind === "won"), lost: results.filter((r) => r.kind === "lost") };
}

export const closeReasonRoutes = new Hono<AppEnv>()
  .use("*", requireUser)
  .get("/", async (c) => c.json(await liveReasons(c.env.DB)))

  /**
   * Replaces both ordered lists, like stages. A reason left out is turned off, not deleted: deals closed with
   * it keep showing it, it just can't be chosen again. An id must stay with its own kind.
   */
  .put("/", requireRole("admin"), async (c) => {
    const body = await parseJson(c, CloseReasonsBody);
    const db = c.env.DB;
    const current = await liveReasons(db);
    const actor = c.get("user");
    const statements: D1PreparedStatement[] = [];
    for (const kind of ["won", "lost"] as const) {
      const live = new Set(current[kind].map((r) => r.id));
      for (const r of body[kind]) if (r.id && !live.has(r.id)) throw new AppError(400, "invalid_input", "One of the reasons no longer exists. Reload and try again.");
      const kept = new Set(body[kind].map((r) => r.id).filter(Boolean));
      for (const r of current[kind]) if (!kept.has(r.id)) statements.push(db.prepare("UPDATE close_reasons SET active = 0 WHERE id = ?").bind(r.id));
      body[kind].forEach((r, index) => {
        statements.push(
          r.id
            ? db.prepare("UPDATE close_reasons SET label = ?, position = ? WHERE id = ?").bind(r.label, index + 1, r.id)
            : db.prepare("INSERT INTO close_reasons (id, label, kind, position) VALUES (?, ?, ?, ?)").bind(newId(), r.label, kind, index + 1),
        );
      });
    }
    statements.push(
      auditStatement(db, {
        actorId: actor.id,
        action: "settings.updated",
        objectType: "setting",
        objectId: "close_reasons",
        detail: { won: body.won.map((r) => r.label), lost: body.lost.map((r) => r.label) },
      }),
    );
    await db.batch(statements);
    return c.json(await liveReasons(db));
  });
