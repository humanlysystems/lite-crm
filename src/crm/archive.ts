import { Hono } from "hono";
import { AppError } from "../lib/errors";
import { nowIso } from "../lib/time";
import { parseJson } from "../lib/validate";
import type { AppEnv } from "../types";
import { VersionBody, notFound, requireWriter } from "./common";
import { type RecordTable, versionedUpdate } from "./versioned-write";

interface ArchiveConfig {
  table: RecordTable;
  objectType: "lead" | "contact" | "company" | "deal";
  /** Extra state that blocks archiving, checked in SQL too. Leads: a converted lead stays as it is. */
  lockedWhere?: string;
}

/**
 * POST /:id/archive and /:id/restore for one record type. Both are versioned writes, so they 409 when
 * the record changed since the client loaded it. Restore can also 409 when the email or domain has
 * been taken by a live record in the meantime (the partial unique index decides).
 */
export function archiveRoutes(config: ArchiveConfig) {
  const { table, objectType } = config;
  const lockedSql = config.lockedWhere ? ` AND NOT (${config.lockedWhere})` : "";

  async function load(db: D1Database, id: string) {
    const row = await db
      .prepare(`SELECT archived_at, ${config.lockedWhere ? `(${config.lockedWhere})` : "0"} AS locked FROM ${table} WHERE id = ?`)
      .bind(id)
      .first<{ archived_at: string | null; locked: number }>();
    if (!row) throw notFound();
    if (row.locked) throw new AppError(409, "locked", "This record can no longer be changed.");
    return row;
  }

  return new Hono<AppEnv>()
    .post("/:id/archive", requireWriter, async (c) => {
      const { version } = await parseJson(c, VersionBody);
      const id = c.req.param("id");
      const row = await load(c.env.DB, id);
      if (row.archived_at) throw new AppError(409, "already_archived", "This record is already archived.");
      const next = await versionedUpdate(c.env.DB, {
        table,
        id,
        expectedVersion: version,
        set: { archived_at: nowIso() },
        actorId: c.get("user").id,
        audit: { action: `${objectType}.archived`, objectType, detail: {} },
        extraWhere: `archived_at IS NULL${lockedSql}`,
      });
      return c.json({ version: next });
    })

    .post("/:id/restore", requireWriter, async (c) => {
      const { version } = await parseJson(c, VersionBody);
      const id = c.req.param("id");
      const row = await load(c.env.DB, id);
      if (!row.archived_at) throw new AppError(409, "not_archived", "This record isn't archived.");
      const next = await versionedUpdate(c.env.DB, {
        table,
        id,
        expectedVersion: version,
        set: { archived_at: null },
        actorId: c.get("user").id,
        audit: { action: `${objectType}.restored`, objectType, detail: {} },
        extraWhere: "archived_at IS NOT NULL",
      });
      return c.json({ version: next });
    });
}
