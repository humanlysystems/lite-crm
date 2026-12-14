import { type Context, Hono } from "hono";
import { AppError } from "../lib/errors";
import { nowIso } from "../lib/time";
import { parseJson } from "../lib/validate";
import type { AppEnv } from "../types";
import { VersionBody, notFound, requireWriter } from "./common";
import { type RecordTable, versionedUpdate } from "./versioned-write";

export interface ArchiveConfig {
  table: RecordTable;
  objectType: "lead" | "contact" | "company" | "deal";
  /** Extra state that blocks archiving, checked in SQL too. Leads: a converted lead stays as it is. */
  lockedWhere?: string;
}

/** Each record type's archive rules, for the routes below and for bulk actions. */
export const ARCHIVE_CONFIG = {
  leads: { table: "leads", objectType: "lead", lockedWhere: "status = 'converted'" },
  contacts: { table: "contacts", objectType: "contact" },
  companies: { table: "companies", objectType: "company" },
  deals: { table: "deals", objectType: "deal" },
} as const satisfies Record<string, ArchiveConfig>;

async function loadArchiveState(db: D1Database, config: ArchiveConfig, id: string) {
  const row = await db
    .prepare(`SELECT archived_at, ${config.lockedWhere ? `(${config.lockedWhere})` : "0"} AS locked FROM ${config.table} WHERE id = ?`)
    .bind(id)
    .first<{ archived_at: string | null; locked: number }>();
  if (!row) throw notFound();
  if (row.locked) throw new AppError(409, "locked", "This record can no longer be changed.");
  return row;
}

/**
 * Archives or restores one record. Both are versioned writes, so they 409 when the record changed since the
 * client loaded it. Restore can also 409 when the email or domain has been taken by a live record in the
 * meantime (the partial unique index decides). Returns the new version.
 */
export async function setArchived(c: Context<AppEnv>, config: ArchiveConfig, id: string, version: number, archive: boolean): Promise<number> {
  const row = await loadArchiveState(c.env.DB, config, id);
  if (archive && row.archived_at) throw new AppError(409, "already_archived", "This record is already archived.");
  if (!archive && !row.archived_at) throw new AppError(409, "not_archived", "This record isn't archived.");
  const lockedSql = config.lockedWhere ? ` AND NOT (${config.lockedWhere})` : "";
  return versionedUpdate(c.env.DB, {
    table: config.table,
    id,
    expectedVersion: version,
    set: { archived_at: archive ? nowIso() : null },
    actorId: c.get("user").id,
    audit: { action: `${config.objectType}.${archive ? "archived" : "restored"}`, objectType: config.objectType, detail: {} },
    extraWhere: archive ? `archived_at IS NULL${lockedSql}` : "archived_at IS NOT NULL",
  });
}

/** POST /:id/archive and /:id/restore for one record type. */
export function archiveRoutes(config: ArchiveConfig) {
  return new Hono<AppEnv>()
    .post("/:id/archive", requireWriter, async (c) => {
      const { version } = await parseJson(c, VersionBody);
      return c.json({ version: await setArchived(c, config, c.req.param("id"), version, true) });
    })
    .post("/:id/restore", requireWriter, async (c) => {
      const { version } = await parseJson(c, VersionBody);
      return c.json({ version: await setArchived(c, config, c.req.param("id"), version, false) });
    });
}
