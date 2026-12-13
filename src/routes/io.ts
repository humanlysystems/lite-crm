import { Hono } from "hono";
import { z } from "zod";
import { auditStatement } from "../audit";
import { requireRole, requireUser } from "../auth/require-user";
import { requireWriter } from "../crm/common";
import { ownerScope } from "../crm/visibility";
import { EXPORT_KINDS, type ExportKind, exportCsv } from "../io/export";
import { ImportFileError, MAX_IMPORT_BYTES, analyseImport, runImport } from "../io/import";
import { loadAllCustomFields } from "../crm/custom-fields";
import { IMPORT_KINDS, type ImportKind, importFieldsOf } from "../io/import-fields";
import { AppError } from "../lib/errors";
import { DEFAULT_JSON_BODY_BYTES } from "../lib/body";
import { parseJson } from "../lib/validate";
import type { AppEnv } from "../types";

/**
 * The CSV rides inside JSON. 3 bytes per character covers non-Latin text in UTF-8 and the 2-byte escapes
 * for quotes, newlines and tabs; the 6x worst case (control characters) is not a real CSV, and would mean
 * a ~30 MB buffer, so it is deliberately refused with 413.
 */
const IMPORT_JSON_BYTES = MAX_IMPORT_BYTES * 3 + DEFAULT_JSON_BODY_BYTES;

const ImportBody = z.object({
  // Characters, not bytes; the byte cap is checked on the raw body below.
  csv: z.string().min(1).max(MAX_IMPORT_BYTES),
  mapping: z.record(z.string().max(200), z.string().max(40)).optional(),
  fileName: z.string().trim().max(200).default(""),
});

function importKind(value: string): ImportKind {
  if (!(IMPORT_KINDS as readonly string[]).includes(value)) throw new AppError(404, "not_found", "Not found.");
  return value as ImportKind;
}

/** A file problem (too big, no rows, unknown field) is the person's to fix: 400 with the reason. */
async function withFileErrors<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof ImportFileError) throw new AppError(400, "invalid_file", error.message);
    throw error;
  }
}

/** Import and export are for people who work the records (design §4): Admin, Manager, Sales. */
export const importRoutes = new Hono<AppEnv>()
  .use("*", requireUser, requireWriter)

  .get("/fields", async (c) => {
    const customFields = await loadAllCustomFields(c.env.DB);
    return c.json(Object.fromEntries(IMPORT_KINDS.map((kind) => [kind, importFieldsOf(kind, customFields.filter((f) => f.recordType === kind))])));
  })

  /** The dry run. With no mapping, the columns are matched automatically and the result says how. */
  .post("/:kind/preview", async (c) => {
    const kind = importKind(c.req.param("kind"));
    const body = await parseJson(c, ImportBody, IMPORT_JSON_BYTES);
    return c.json(await withFileErrors(() => analyseImport(c.env.DB, c.get("user"), kind, body.csv, body.mapping, body.fileName)));
  })

  .post("/:kind", async (c) => {
    const kind = importKind(c.req.param("kind"));
    const body = await parseJson(c, ImportBody, IMPORT_JSON_BYTES);
    return c.json(await withFileErrors(() => runImport(c.env.DB, c.get("user"), kind, body.csv, body.mapping, body.fileName)));
  });

export const exportRoutes = new Hono<AppEnv>()
  .use("*", requireUser, requireRole("admin", "manager", "sales"))

  .get("/:kind", async (c) => {
    const kind = c.req.param("kind").replace(/\.csv$/, "");
    if (!(EXPORT_KINDS as readonly string[]).includes(kind)) throw new AppError(404, "not_found", "Not found.");
    const actor = c.get("user");
    const { csv, rows } = await exportCsv(c.env.DB, kind as ExportKind, await ownerScope(c));
    // Who took which records out, and how many; never the data itself.
    await auditStatement(c.env.DB, { actorId: actor.id, action: "export.downloaded", objectType: kind, detail: { rows } }).run();
    const day = new Date().toISOString().slice(0, 10);
    return c.body(csv, 200, {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="${kind}-${day}.csv"`,
      "Cache-Control": "no-store",
    });
  });
