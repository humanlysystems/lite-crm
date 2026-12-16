import { Hono } from "hono";
import { z } from "zod";
import { auditStatement } from "../audit";
import { requireRecentSignIn } from "../auth/recent-sign-in";
import { requireRole, requireUser } from "../auth/require-user";
import { readSession, readSessionCookie } from "../auth/sessions";
import { BUSY_SQL, STALE_AFTER_MS, claimBackup } from "../backups/create";
import { runningRestore } from "../backups/read-only";
import { NOT_RESTORED, type RestoreDetail, failStaleRuns, finish } from "../backups/restore";
import { KEEP_DAYS_CHOICES, NIGHTLY_HOUR, keepDays } from "../backups/schedule";
import { KEEP_DAYS_KEY, KEPT_AS_NOW, backedUpTables, quoteName } from "../backups/tables";
import { newId } from "../lib/ids";
import { AppError } from "../lib/errors";
import { iso, nowIso } from "../lib/time";
import { parseJson } from "../lib/validate";
import { COMPANY_NAME_KEY, getSetting, getTimeZone, putSettingStatement } from "../settings-repo";
import type { AppEnv } from "../types";

interface BackupRow {
  id: string;
  kind: "nightly" | "manual" | "before_restore";
  status: "running" | "done" | "failed";
  createdAt: string;
  byName: string | null;
  sizeBytes: number | null;
  records: number | null;
}

const SettingsBody = z.object({ keepDays: z.union(KEEP_DAYS_CHOICES.map((d) => z.literal(d)) as [z.ZodLiteral<7>, z.ZodLiteral<30>, z.ZodLiteral<90>]) });
const RestoreBody = z.object({ confirm: z.string().max(40) });

const BY_NAME = "coalesce(nullif(u.name, ''), u.email)";
const busyCutoff = () => iso(new Date(Date.now() - STALE_AFTER_MS));

async function isBusy(db: D1Database): Promise<boolean> {
  return (await db.prepare(BUSY_SQL).bind(busyCutoff(), busyCutoff()).first()) !== null;
}

/**
 * The last restore's result line (mock backups, frame 5). It stays until a backup other than the restore's own
 * "Before restore" copy is made, or another restore starts.
 */
async function lastRestore(db: D1Database) {
  const row = await db
    .prepare(
      `SELECT r.status, r.finished_at AS finishedAt, r.detail, b.created_at AS backupCreatedAt, ${BY_NAME} AS byName
       FROM backup_restores r LEFT JOIN backups b ON b.id = r.backup_id LEFT JOIN users u ON u.id = r.started_by
       WHERE r.status IN ('done', 'failed')
         AND NOT EXISTS (SELECT 1 FROM backups n WHERE n.created_at > r.started_at AND n.id IS NOT r.before_backup_id)
         AND NOT EXISTS (SELECT 1 FROM backup_restores n WHERE n.started_at > r.started_at)
       ORDER BY r.started_at DESC LIMIT 1`,
    )
    .first<{ status: "done" | "failed"; finishedAt: string; detail: string; backupCreatedAt: string | null; byName: string | null }>();
  return row ? { ...row, detail: JSON.parse(row.detail) as RestoreDetail } : null;
}

/** Records new or changed since `at`, on the tables a restore puts back: the count the restore sheet warns about. */
async function changedSince(db: D1Database, at: string): Promise<number> {
  const counts = (await backedUpTables(db))
    .filter((t) => !KEPT_AS_NOW.has(t.name))
    .flatMap((t) => {
      const column = t.columns.includes("updated_at") ? "updated_at" : t.columns.includes("created_at") ? "created_at" : null;
      return column ? [db.prepare(`SELECT COUNT(*) AS n FROM ${quoteName(t.name)} WHERE ${column} > ?`).bind(at)] : [];
    });
  // One batch of separate counts: D1 limits how many SELECTs one UNION may join.
  const results = await db.batch<{ n: number }>(counts);
  return results.reduce((sum, r) => sum + (r.results[0]?.n ?? 0), 0);
}

/** "acme-crm-2026-12-15-0300.json.gz": the workspace and the moment in its own time zone. */
function fileName(company: string | null, createdAt: string, timeZone: string): string {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", { timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" })
      .formatToParts(new Date(createdAt))
      .map((p) => [p.type, p.value]),
  );
  const slug = (company ?? "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40);
  return `${slug ? `${slug}-crm` : "lite-crm"}-${parts.year}-${parts.month}-${parts.day}-${parts.hour}${parts.minute}.json.gz`;
}

/** Settings › Backups (mock backups). Admins only, except the read-only status every signed-in screen asks for. */
export const backupRoutes = new Hono<AppEnv>()
  // For the line above every screen while a restore runs (frame 4). Every open tab asks now and then, so asking
  // must not count as use: like /api/auth/session, it leaves the session's idle clock alone.
  .get("/status", async (c) => {
    const raw = readSessionCookie(c);
    if (!raw || !(await readSession(c.env.DB, raw, { touch: false }))) throw new AppError(401, "signed_out", "Sign in to continue.");
    return c.json({ restoring: await runningRestore(c.env.DB), timeZone: await getTimeZone(c.env.DB) });
  })

  .use("*", requireUser, requireRole("admin"))

  .get("/", async (c) => {
    const db = c.env.DB;
    await failStaleRuns(db);
    const [rows, days, timeZone, busy, restore] = await Promise.all([
      db
        .prepare(
          `SELECT b.id, b.kind, b.status, b.created_at AS createdAt, ${BY_NAME} AS byName, b.size_bytes AS sizeBytes, b.record_count AS records
           FROM backups b LEFT JOIN users u ON u.id = b.created_by ORDER BY b.created_at DESC`,
        )
        .all<BackupRow>(),
      keepDays(db),
      getTimeZone(db),
      isBusy(db),
      lastRestore(db),
    ]);
    return c.json({ backups: rows.results, keepDays: days, timeZone, nightlyHour: NIGHTLY_HOUR, busy, lastRestore: restore });
  })

  .post("/", async (c) => {
    const actorId = c.get("user").id;
    const id = await claimBackup(c.env.DB, "manual", actorId, null);
    if (!id) throw new AppError(409, "busy", "A backup or restore is already running. Try again when it finishes.");
    await auditStatement(c.env.DB, { actorId, action: "backup.started", objectType: "backup", objectId: id }).run();
    try {
      await c.env.JOBS.send({ type: "backup.create", backupId: id });
    } catch (error) {
      // No job will run it: let go of the lock now rather than in 15 minutes.
      await c.env.DB.prepare("UPDATE backups SET status = 'failed', finished_at = ? WHERE id = ?").bind(nowIso(), id).run();
      throw error;
    }
    return c.json({ id }, 202);
  })

  // Fewer days deletes older backups at the next cron run, so a stolen session cookie mustn't be enough.
  .put("/settings", requireRecentSignIn(), async (c) => {
    const { keepDays: days } = await parseJson(c, SettingsBody);
    const actorId = c.get("user").id;
    await c.env.DB.batch([
      putSettingStatement(c.env.DB, KEEP_DAYS_KEY, String(days), actorId),
      auditStatement(c.env.DB, { actorId, action: "settings.updated", detail: { key: KEEP_DAYS_KEY, value: days } }),
    ]);
    return c.json({ keepDays: days });
  })

  // A full copy of the CRM: like restore and erase, a stolen session cookie mustn't be enough.
  .get("/:id/download", requireRecentSignIn(), async (c) => {
    const db = c.env.DB;
    const backup = await db.prepare("SELECT r2_key, created_at FROM backups WHERE id = ? AND status = 'done'").bind(c.req.param("id")).first<{ r2_key: string; created_at: string }>();
    const object = backup ? await c.env.FILES.get(backup.r2_key) : null;
    if (!backup || !object) throw new AppError(404, "not_found", "That backup is no longer kept.");
    const name = fileName(await getSetting(db, COMPANY_NAME_KEY), backup.created_at, await getTimeZone(db));
    await auditStatement(db, { actorId: c.get("user").id, action: "backup.downloaded", objectType: "backup", objectId: c.req.param("id") }).run();
    return c.body(object.body, 200, {
      "Content-Type": "application/gzip",
      "Content-Length": String(object.size),
      "Content-Disposition": `attachment; filename="${name}"`,
      "Cache-Control": "no-store",
    });
  })

  .get("/:id/preview", async (c) => {
    const backup = await c.env.DB.prepare("SELECT created_at FROM backups WHERE id = ? AND status = 'done'").bind(c.req.param("id")).first<{ created_at: string }>();
    if (!backup) throw new AppError(404, "not_found", "That backup is no longer kept.");
    return c.json({ changed: await changedSince(c.env.DB, backup.created_at) });
  })

  // Replacing every record can't be undone except by another restore, so a stolen session cookie mustn't be enough.
  .post("/:id/restore", requireRecentSignIn(), async (c) => {
    const { confirm } = await parseJson(c, RestoreBody);
    if (confirm.trim().toLowerCase() !== "restore") throw new AppError(400, "invalid_input", "Type restore to confirm.");
    const db = c.env.DB;
    const backupId = c.req.param("id");
    const backup = await db.prepare("SELECT id FROM backups WHERE id = ? AND status = 'done'").bind(backupId).first();
    if (!backup) throw new AppError(404, "not_found", "That backup is no longer kept.");
    const actorId = c.get("user").id;
    const id = newId();
    const claimed = await db
      .prepare(`INSERT INTO backup_restores (id, backup_id, status, started_by, started_at) SELECT ?, ?, 'running', ?, ? WHERE NOT EXISTS (${BUSY_SQL})`)
      .bind(id, backupId, actorId, nowIso(), busyCutoff(), busyCutoff())
      .run();
    if (claimed.meta.changes !== 1) throw new AppError(409, "busy", "A backup or restore is already running. Try again when it finishes.");
    await auditStatement(db, { actorId, action: "backup.restore_started", objectType: "backup", objectId: backupId }).run();
    try {
      await c.env.JOBS.send({ type: "backup.restore", restoreId: id });
    } catch (error) {
      // No job will run it: end the pause now rather than in 15 minutes.
      await finish(db, { id, backup_id: backupId, started_by: actorId }, "failed", { error: NOT_RESTORED });
      throw error;
    }
    return c.json({ id }, 202);
  });
