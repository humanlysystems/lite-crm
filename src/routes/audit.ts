import { Hono } from "hono";
import { z } from "zod";
import { requireRole, requireUser } from "../auth/require-user";
import { PAGE_SIZE, parseQuery } from "../crm/common";
import type { AppEnv } from "../types";

const AuditQuery = z.object({
  // Ids are ULIDs, so "older than this id" pages through newest-first without skipping same-millisecond rows.
  before: z.string().max(64).optional(),
  actor: z.string().max(64).optional(),
  // The part before the dot: "deal", "lead", "auth", "settings", "webhook", "import" …
  kind: z.string().regex(/^[a-z_]+$/).max(40).optional(),
});

interface AuditRow {
  id: string;
  at: string;
  actor_id: string | null;
  actor_name: string | null;
  actor_email: string | null;
  action: string;
  object_type: string | null;
  object_id: string | null;
  detail: string;
}

/** The audit log (design §4): Admin only, newest first. */
export const auditRoutes = new Hono<AppEnv>()
  .use("*", requireUser, requireRole("admin"))
  .get("/", async (c) => {
    const params = parseQuery(AuditQuery, c.req.query());
    const db = c.env.DB;
    const [entries, kinds] = await db.batch([
      db
        .prepare(
          `SELECT a.*, u.name AS actor_name, u.email AS actor_email FROM audit_log a LEFT JOIN users u ON u.id = a.actor_id
            WHERE (?1 IS NULL OR a.id < ?1) AND (?2 IS NULL OR a.actor_id = ?2) AND (?3 IS NULL OR substr(a.action, 1, length(?3) + 1) = ?3 || '.')
            ORDER BY a.id DESC LIMIT ${PAGE_SIZE + 1}`,
        )
        .bind(params.before ?? null, params.actor ?? null, params.kind ?? null),
      // For the filter menu: every kind that has ever been logged.
      db.prepare("SELECT DISTINCT substr(action, 1, instr(action, '.') - 1) AS kind FROM audit_log WHERE instr(action, '.') > 0 ORDER BY kind"),
    ]);
    const rows = entries!.results as unknown as AuditRow[];
    const page = rows.slice(0, PAGE_SIZE);
    return c.json({
      entries: page.map((r) => ({
        id: r.id,
        at: r.at,
        actor: r.actor_id ? { id: r.actor_id, name: r.actor_name || r.actor_email || "" } : null,
        action: r.action,
        objectType: r.object_type,
        objectId: r.object_id,
        detail: JSON.parse(r.detail) as Record<string, unknown>,
      })),
      kinds: (kinds!.results as { kind: string }[]).map((k) => k.kind),
      nextBefore: rows.length > PAGE_SIZE ? page.at(-1)!.id : null,
    });
  });
