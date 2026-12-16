import { type Context, Hono } from "hono";
import { z } from "zod";
import { auditStatement } from "../audit";
import { requireRole, requireUser } from "../auth/require-user";
import {
  CUSTOM_RECORD_TYPES,
  type CustomField,
  FIELD_TYPES,
  MAX_CHOICES,
  MAX_CHOICE_LENGTH,
  MAX_FIELDS_PER_TYPE,
  MAX_FIELD_NAME,
  choiceChanges,
  loadAllCustomFields,
  loadCustomFields,
  valuePath,
} from "../crm/custom-fields";
import type { RecordTable } from "../crm/versioned-write";
import { isBuiltInLeadKey } from "../intake/fields";
import { AppError } from "../lib/errors";
import { newId } from "../lib/ids";
import { nowIso } from "../lib/time";
import { parseJson } from "../lib/validate";
import type { AppEnv } from "../types";

const Name = z.string().trim().min(1, "Give the field a name.").max(MAX_FIELD_NAME);
const Choices = z.array(z.string().trim().max(MAX_CHOICE_LENGTH)).max(MAX_CHOICES);
const CreateBody = z.object({ name: Name, type: z.enum(FIELD_TYPES), choices: Choices.optional() });
// renames: [from, to] pairs for choices renamed in this edit; their records keep the value under the new name.
const Renames = z.array(z.tuple([z.string().max(MAX_CHOICE_LENGTH), z.string().max(MAX_CHOICE_LENGTH)])).max(MAX_CHOICES);
const UpdateBody = z.object({ name: Name.optional(), choices: Choices.optional(), renames: Renames.optional() });
const OrderBody = z.object({ ids: z.array(z.string().max(64)).max(MAX_FIELDS_PER_TYPE) });

/**
 * A lead submission's key that names a built-in field (email, company, phone…) fills that field before custom fields
 * are matched, so a lead custom field with such a name could never be filled from a form, API or webhook.
 */
function assertNameUsable(recordType: RecordTable, name: string): void {
  if (recordType === "leads" && isBuiltInLeadKey(name)) throw new AppError(400, "invalid_input", `“${name}” is a built-in lead field. Choose another name.`);
}

const nameTaken = () => new AppError(409, "name_taken", "Another field on this record type already has that name.");

function recordTypeParam(c: Context<AppEnv>): RecordTable {
  const value = c.req.param("recordType");
  if (!(CUSTOM_RECORD_TYPES as readonly string[]).includes(value ?? "")) throw new AppError(404, "not_found", "Not found.");
  return value as RecordTable;
}

/** A dropdown's choices: blank lines dropped, each once. Other types have none. */
function cleanChoices(type: string, choices: string[] | undefined): string[] {
  if (type !== "dropdown") return [];
  const list = (choices ?? []).filter((c) => c !== "");
  if (list.length === 0) throw new AppError(400, "invalid_input", "Add at least one choice, one per line.");
  if (new Set(list.map((c) => c.toLowerCase())).size !== list.length) throw new AppError(400, "invalid_input", "Each choice can appear only once.");
  return list;
}

/** Runs a batch, turning the unique-name index into a 409 people understand. */
async function batchMappingNameTaken(db: D1Database, statements: D1PreparedStatement[]): Promise<void> {
  try {
    await db.batch(statements);
  } catch (error) {
    if (String(error instanceof Error ? error.message : error).includes("UNIQUE constraint failed")) throw nameTaken();
    throw error;
  }
}

async function loadField(db: D1Database, id: string): Promise<CustomField> {
  const field = (await loadAllCustomFields(db)).find((f) => f.id === id);
  if (!field) throw new AppError(404, "not_found", "Not found.");
  return field;
}

interface FieldUsage {
  used: number;
  choiceCounts: Record<string, number>;
}

/** How many records of each field's type hold a value, archived ones included: removing a field clears them all. */
async function usageOf(db: D1Database, fields: CustomField[]): Promise<Map<string, FieldUsage>> {
  if (fields.length === 0) return new Map();
  const results = await db.batch(
    fields.map((f) =>
      db
        .prepare(`SELECT json_extract(custom_values, ?) AS value, COUNT(*) AS n FROM ${f.recordType} WHERE json_extract(custom_values, ?) IS NOT NULL GROUP BY value`)
        .bind(valuePath(f.id), valuePath(f.id)),
    ),
  );
  return new Map(
    fields.map((f, i) => {
      const rows = results[i]!.results as { value: unknown; n: number }[];
      const choiceCounts = f.type === "dropdown" ? Object.fromEntries(rows.map((r) => [String(r.value), r.n])) : {};
      return [f.id, { used: rows.reduce((sum, r) => sum + r.n, 0), choiceCounts }];
    }),
  );
}

const fieldJson = (f: CustomField, usage?: FieldUsage) => ({
  id: f.id,
  name: f.name,
  type: f.type,
  choices: f.choices,
  ...(usage ? { used: usage.used, choiceCounts: usage.choiceCounts } : {}),
});

/**
 * Everyone signed in reads the fields, since every record form and panel draws them. How many records use each is
 * for Admins only: under "own records only" a count over all records says more than a rep may see.
 */
async function listJson(c: Context<AppEnv>) {
  const db = c.env.DB;
  const fields = await loadAllCustomFields(db);
  const usage = c.get("user").role === "admin" ? await usageOf(db, fields) : null;
  return Object.fromEntries(CUSTOM_RECORD_TYPES.map((t) => [t, fields.filter((f) => f.recordType === t).map((f) => fieldJson(f, usage?.get(f.id)))]));
}

/**
 * Statements that rename or clear a dropdown's choices in every record that holds them. Each bumps the record's
 * version: a form opened before this change then gets "someone else changed this record" instead of writing the
 * old value back.
 */
function choiceStatements(db: D1Database, field: CustomField, changes: { renamed: [string, string][]; removed: string[] }, actorId: string): D1PreparedStatement[] {
  const path = valuePath(field.id);
  const at = nowIso();
  return [
    ...changes.renamed.map(([from, to]) =>
      db
        .prepare(`UPDATE ${field.recordType} SET custom_values = json_set(custom_values, ?, ?), ${RECORD_CHANGED} WHERE json_extract(custom_values, ?) = ?`)
        .bind(path, to, at, actorId, path, from),
    ),
    ...changes.removed.map((choice) =>
      db
        .prepare(`UPDATE ${field.recordType} SET custom_values = json_remove(custom_values, ?), ${RECORD_CHANGED} WHERE json_extract(custom_values, ?) = ?`)
        .bind(path, at, actorId, path, choice),
    ),
  ];
}

/**
 * A renamed field: records holding a value show it under the new name (the records API keys values by name), so
 * each is marked changed for a sync that asks for records changed since its last run.
 */
function renameStatement(db: D1Database, field: CustomField, actorId: string): D1PreparedStatement {
  const path = valuePath(field.id);
  return db.prepare(`UPDATE ${field.recordType} SET ${RECORD_CHANGED} WHERE json_type(custom_values, ?) IS NOT NULL`).bind(nowIso(), actorId, path);
}

/**
 * What every value change made here sets on the record, binding the time and the Admin: a sync that asks for records
 * changed since its last run (the records API's updated_since) then sees them.
 */
const RECORD_CHANGED = "version = version + 1, updated_at = ?, updated_by = ?";

/**
 * Settings › CRM › Custom fields. Changes to values made here (a removed field, a renamed or removed choice) bump
 * the version of each record they touch, so a stale form can't write a cleared value back.
 */
export const customFieldRoutes = new Hono<AppEnv>()
  .use("*", requireUser)

  .get("/", async (c) => c.json(await listJson(c)))

  .post("/:recordType", requireRole("admin"), async (c) => {
    const recordType = recordTypeParam(c);
    const body = await parseJson(c, CreateBody);
    const db = c.env.DB;
    const existing = await loadCustomFields(db, recordType);
    if (existing.length >= MAX_FIELDS_PER_TYPE) throw new AppError(409, "too_many_fields", `A record type holds up to ${MAX_FIELDS_PER_TYPE} fields.`);
    assertNameUsable(recordType, body.name);
    const choices = cleanChoices(body.type, body.choices);
    const id = newId();
    const at = nowIso();
    const actor = c.get("user");
    await batchMappingNameTaken(db, [
      db
        .prepare("INSERT INTO custom_fields (id, record_type, name, type, choices, position, created_at, created_by, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
        .bind(id, recordType, body.name, body.type, JSON.stringify(choices), (existing.at(-1)?.position ?? 0) + 1, at, actor.id, at),
      auditStatement(db, { actorId: actor.id, action: "custom_field.created", objectType: "custom_field", objectId: id, detail: { recordType, name: body.name, type: body.type } }),
    ]);
    return c.json(await listJson(c), 201);
  })

  // Before the /:id routes, so "order" is never read as a field id.
  .put("/:recordType/order", requireRole("admin"), async (c) => {
    const recordType = recordTypeParam(c);
    const { ids } = await parseJson(c, OrderBody);
    const db = c.env.DB;
    const current = await loadCustomFields(db, recordType);
    const same = ids.length === current.length && new Set(ids).size === ids.length && current.every((f) => ids.includes(f.id));
    if (!same) throw new AppError(409, "stale", "The fields changed while you were editing. Reload and try again.");
    const at = nowIso();
    await db.batch([
      ...ids.map((id, index) => db.prepare("UPDATE custom_fields SET position = ?, updated_at = ? WHERE id = ?").bind(index + 1, at, id)),
      auditStatement(db, {
        actorId: c.get("user").id,
        action: "custom_field.reordered",
        objectType: "custom_field",
        detail: { recordType, names: ids.map((id) => current.find((f) => f.id === id)!.name) },
      }),
    ]);
    return c.json(await listJson(c));
  })

  .patch("/:id", requireRole("admin"), async (c) => {
    const body = await parseJson(c, UpdateBody);
    const db = c.env.DB;
    const field = await loadField(db, c.req.param("id"));
    if (body.choices !== undefined && field.type !== "dropdown") throw new AppError(400, "invalid_input", "Only a dropdown has choices.");
    const name = body.name ?? field.name;
    if (name !== field.name) assertNameUsable(field.recordType, name);
    const choices = body.choices === undefined ? field.choices : cleanChoices(field.type, body.choices);
    const changes = choiceChanges(field.choices, choices, body.renames);
    if (!changes) throw new AppError(400, "invalid_input", "A renamed choice must replace one that was removed.");
    const { renamed, removed } = changes;
    await batchMappingNameTaken(db, [
      db.prepare("UPDATE custom_fields SET name = ?, choices = ?, updated_at = ? WHERE id = ?").bind(name, JSON.stringify(choices), nowIso(), field.id),
      ...choiceStatements(db, field, changes, c.get("user").id),
      ...(name !== field.name ? [renameStatement(db, field, c.get("user").id)] : []),
      auditStatement(db, {
        actorId: c.get("user").id,
        action: "custom_field.updated",
        objectType: "custom_field",
        objectId: field.id,
        detail: {
          recordType: field.recordType,
          ...(name !== field.name ? { name: { from: field.name, to: name } } : { name }),
          ...(renamed.length ? { choicesRenamed: renamed } : {}),
          ...(removed.length ? { choicesRemoved: removed } : {}),
        },
      }),
    ]);
    return c.json(await listJson(c));
  })

  .delete("/:id", requireRole("admin"), async (c) => {
    const db = c.env.DB;
    const field = await loadField(db, c.req.param("id"));
    const path = valuePath(field.id);
    const used = (await usageOf(db, [field])).get(field.id)!.used;
    await db.batch([
      db
        .prepare(`UPDATE ${field.recordType} SET custom_values = json_remove(custom_values, ?), ${RECORD_CHANGED} WHERE json_extract(custom_values, ?) IS NOT NULL`)
        .bind(path, nowIso(), c.get("user").id, path),
      db.prepare("DELETE FROM custom_fields WHERE id = ?").bind(field.id),
      auditStatement(db, {
        actorId: c.get("user").id,
        action: "custom_field.removed",
        objectType: "custom_field",
        objectId: field.id,
        // How many values went with it; never the values themselves.
        detail: { recordType: field.recordType, name: field.name, valuesDeleted: used },
      }),
    ]);
    return c.json(await listJson(c));
  });
