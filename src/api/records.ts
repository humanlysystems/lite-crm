import { type Context, Hono } from "hono";
import { z } from "zod";
import { parseQuery } from "../crm/common";
import { type CustomField, MAX_FIELDS_PER_TYPE, MAX_FIELD_NAME, RECORD_JSON_BYTES, loadCustomFields } from "../crm/custom-fields";
import { readTextCapped } from "../lib/body";
import { hmacWithAuthSecret } from "../lib/crypto";
import { AppError, handleError, handleNotFound } from "../lib/errors";
import { nowIso } from "../lib/time";
import { companyRoutes } from "../routes/companies";
import { contactRoutes } from "../routes/contacts";
import { dealRoutes } from "../routes/deals";
import { leadRoutes } from "../routes/leads";
import type { AppEnv } from "../types";
import { type AccessLevel, type ApiRecordType, allows } from "./access";
import { type ApiCall, runAsApiCall } from "./call-context";
import { authenticateApiKey, keyPerson } from "./keys";

/**
 * The records API (docs/api.md): /v1/{leads,contacts,companies,deals}. Each call runs the app's own route handler
 * for the record type, as the key's person, so roles, visibility, validation, versioning, audit and webhooks are
 * exactly what the app does. This file only checks the key, translates custom fields between names (public) and ids
 * (internal), and adds paging limits and idempotency. POST /v1/leads is lead intake (src/intake/v1-routes.ts).
 */

interface RecordRoutes {
  /** The app's route handler for the type, wrapped so its errors become the usual JSON envelope. */
  app: Hono<AppEnv>;
  /** The key its single-record responses use: { contact: … }. */
  one: string;
  /** Leads and deals lists default to open records; the API lists every live record. */
  listView?: "all";
}

const wrap = (routes: Hono<AppEnv>) => new Hono<AppEnv>().onError(handleError).notFound(handleNotFound).route("/", routes);

const RECORD_ROUTES: Record<ApiRecordType, RecordRoutes> = {
  leads: { app: wrap(leadRoutes), one: "lead", listView: "all" },
  contacts: { app: wrap(contactRoutes), one: "contact" },
  companies: { app: wrap(companyRoutes), one: "company" },
  deals: { app: wrap(dealRoutes), one: "deal", listView: "all" },
};

const IdempotencyHeader = z.string().trim().min(1).max(200);
// Custom fields come by name here, so an escaped field name per value on top of what the app's own handler takes.
const MAX_BODY_BYTES = RECORD_JSON_BYTES + MAX_FIELDS_PER_TYPE * 2 * MAX_FIELD_NAME * 6;
const PublicListQuery = z.object({
  limit: z.string().max(4).optional(),
  cursor: z.string().max(64).optional(),
  updated_since: z.string().max(40).optional(),
});

type Json = Record<string, unknown>;

interface OpenCall {
  type: ApiRecordType;
  call: ApiCall;
}

/**
 * Checks the key, its access to the type, the rate limit and the key's person. 403 names what the key lacks;
 * a record the person can't see is a 404 from the record's own handler, the same as in the app.
 */
async function openCall(c: Context<AppEnv>, need: AccessLevel): Promise<OpenCall> {
  const type = c.req.param("type") as ApiRecordType;
  const key = await authenticateApiKey(c);
  const { success } = await c.env.API_LIMITER.limit({ key: `key:${key.id}` });
  if (!success) {
    c.header("Retry-After", "60");
    throw new AppError(429, "rate_limited", "Too many requests for this key. Wait a minute and try again.");
  }
  if (!allows(key.access, type, need)) {
    throw new AppError(403, "forbidden", `This key can't ${need === "read" ? "read" : "change"} ${type}.`);
  }
  const user = await keyPerson(c.env.DB, key);
  await c.env.DB.prepare("UPDATE api_keys SET last_used_at = ? WHERE id = ?").bind(nowIso(), key.id).run();
  return { type, call: { user, key: { id: key.id, name: key.name } } };
}

/** The Worker's ExecutionContext. Hono's getter throws when there is none, as in app.request() from tests. */
function executionContextOf(c: Context<AppEnv>): Context<AppEnv>["executionCtx"] | undefined {
  try {
    return c.executionCtx;
  } catch {
    return undefined;
  }
}

/** Runs one request through the type's own route handler as the key's person. */
async function runRecordRoute(c: Context<AppEnv>, open: OpenCall, method: string, path: string, body?: Json): Promise<{ status: number; data: Json }> {
  const request = new Request(`https://records.internal${path}`, {
    method,
    headers: body ? { "content-type": "application/json" } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  const response = await runAsApiCall(open.call, () => RECORD_ROUTES[open.type].app.fetch(request, c.env, executionContextOf(c)));
  return { status: response.status, data: (await response.json()) as Json };
}

const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);

/** A record as the API shows it: custom field values by field name under `fields`, not by internal id. */
function publicRecord(record: Json, fields: CustomField[]): Json {
  const { custom, ...rest } = record;
  const values = isObject(custom) ? custom : {};
  return { ...rest, fields: Object.fromEntries(fields.filter((f) => values[f.id] !== undefined).map((f) => [f.name, values[f.id]])) };
}

/** `fields` by name in a request body → `custom` by id, as the record's handler takes it. Unknown names are a 400. */
function internalBody(body: Json, fields: CustomField[], type: ApiRecordType): Json {
  const { fields: named, custom: _ignored, ...rest } = body;
  if (named === undefined) return rest;
  if (!isObject(named)) throw new AppError(400, "invalid_input", "`fields` must be an object of field name to value.");
  // Field names are unique per record type regardless of case (custom-fields.ts), so the lookup ignores case too.
  const byName = new Map(fields.map((f) => [f.name.toLowerCase(), f.id]));
  const custom: Json = {};
  for (const [name, value] of Object.entries(named)) {
    const id = byName.get(name.toLowerCase());
    if (!id) throw new AppError(400, "unknown_field", `There's no custom field named “${name.slice(0, 100)}” on ${type}.`);
    custom[id] = value;
  }
  return { ...rest, custom };
}

async function readBody(c: Context<AppEnv>): Promise<{ raw: string; body: Json }> {
  const raw = await readTextCapped(c.req.raw, MAX_BODY_BYTES);
  try {
    const value: unknown = JSON.parse(raw || "{}");
    if (isObject(value)) return { raw, body: value };
  } catch {
    // Falls through to the same 400 as a body that isn't an object.
  }
  throw new AppError(400, "invalid_input", "Send a JSON object.");
}

/** The record's version now, so a PATCH or DELETE without one applies to the latest. A missing row 404s later. */
async function currentVersion(db: D1Database, type: ApiRecordType, id: string): Promise<number> {
  const row = await db.prepare(`SELECT version FROM ${type} WHERE id = ?`).bind(id).first<{ version: number }>();
  return row?.version ?? 1;
}

// ---------- idempotency ----------

interface WriteResult {
  status: number;
  data: Json;
  recordId: string | null;
}

/**
 * Runs a write at most once per (key, Idempotency-Key). The claim row is inserted before any work, so a retry racing
 * the first request gets 409 in_progress instead of a second record. A failed write releases its claim, so a fixed
 * request can reuse the key. Once the write succeeds the claim is settled before `present` shapes the answer, so a
 * failure after that point can't free the key for a second write. A replay reads the record again rather than
 * storing the first response.
 */
async function idempotentWrite(
  c: Context<AppEnv>,
  open: OpenCall,
  raw: string,
  write: () => Promise<WriteResult>,
  present: (result: WriteResult) => Promise<WriteResult> = async (result) => result,
): Promise<Response> {
  const header = c.req.header("idempotency-key");
  if (header === undefined) {
    const result = await write();
    return answer(c, result.status >= 400 ? result : await present(result));
  }
  const parsed = IdempotencyHeader.safeParse(header);
  if (!parsed.success) throw new AppError(400, "invalid_input", "Idempotency-Key must be 1 to 200 characters.");
  const db = c.env.DB;
  const keyId = open.call.key.id;
  // Keyed by AUTH_SECRET: the body can carry an email address, and a plain hash of it could be tested against guesses.
  const requestHash = await hmacWithAuthSecret(c.env.AUTH_SECRET, `${c.req.method} ${c.req.path}\n${raw}`);

  const claim = await db
    .prepare("INSERT INTO api_idempotency (api_key_id, key, request_hash, created_at) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING")
    .bind(keyId, parsed.data, requestHash, nowIso())
    .run();
  if (!claim.meta.changes) {
    const row = await db
      .prepare("SELECT request_hash, status, record_id FROM api_idempotency WHERE api_key_id = ? AND key = ?")
      .bind(keyId, parsed.data)
      .first<{ request_hash: string; status: number | null; record_id: string | null }>();
    if (row) {
      if (row.request_hash !== requestHash) {
        throw new AppError(409, "idempotency_mismatch", "This Idempotency-Key was already used with a different request.");
      }
      if (row.status === null) throw new AppError(409, "in_progress", "A request with this Idempotency-Key is still running. Retry in a moment.");
      return replay(c, open, row.status, row.record_id);
    }
    // Released between the two statements by a failed first attempt: claim it again and run.
    return idempotentWrite(c, open, raw, write, present);
  }

  const release = () => db.prepare("DELETE FROM api_idempotency WHERE api_key_id = ? AND key = ? AND status IS NULL").bind(keyId, parsed.data).run();
  let result: WriteResult;
  try {
    result = await write();
  } catch (error) {
    await release();
    throw error;
  }
  if (result.status >= 400) {
    await release();
    return answer(c, result);
  }
  await db
    .prepare("UPDATE api_idempotency SET status = ?, record_id = ? WHERE api_key_id = ? AND key = ?")
    .bind(result.status, result.recordId, keyId, parsed.data)
    .run();
  return answer(c, await present(result));
}

/** The record as it is now, with the first answer's status. A record since archived away or hidden answers as GET does. */
async function replay(c: Context<AppEnv>, open: OpenCall, status: number, recordId: string | null): Promise<Response> {
  if (c.req.method === "DELETE" || !recordId) return c.json({ ok: true }, status as 200);
  const current = await readOne(c, open, recordId);
  return answer(c, current.status === 200 ? { ...current, status } : current);
}

const answer = (c: Context<AppEnv>, result: WriteResult) => c.json(result.data, result.status as 200);

// ---------- handlers ----------

async function readOne(c: Context<AppEnv>, open: OpenCall, id: string): Promise<WriteResult> {
  const { status, data } = await runRecordRoute(c, open, "GET", `/${encodeURIComponent(id)}`);
  if (status !== 200) return { status, data, recordId: null };
  const fields = await loadCustomFields(c.env.DB, open.type);
  const one = RECORD_ROUTES[open.type].one;
  return { status, data: { [one]: publicRecord(data[one] as Json, fields) }, recordId: id };
}

/** Runs a create or change. The answer is the handler's own; presentRecord turns it into the API's shape. */
async function writeOne(c: Context<AppEnv>, open: OpenCall, method: "POST" | "PATCH", path: string, body: Json): Promise<WriteResult> {
  const { status, data } = await runRecordRoute(c, open, method, path, body);
  if (status >= 300) return { status, data, recordId: null };
  return { status, data, recordId: String((data[RECORD_ROUTES[open.type].one] as Json).id) };
}

/** A successful write's record with custom fields by name, as GET shows it. */
async function presentRecord(c: Context<AppEnv>, open: OpenCall, result: WriteResult): Promise<WriteResult> {
  const one = RECORD_ROUTES[open.type].one;
  const fields = await loadCustomFields(c.env.DB, open.type);
  return { ...result, data: { [one]: publicRecord(result.data[one] as Json, fields) } };
}

const TYPES = "{leads|contacts|companies|deals}";
const CREATABLE = "{contacts|companies|deals}";
// Record ids are ULIDs. Matching only those keeps the handlers' other paths (/board, /counts) out of the API.
const ID = "{[0-9A-HJKMNP-TV-Z]{26}}";

export const recordApiRoutes = new Hono<AppEnv>()
  .get(`/:type${TYPES}`, async (c) => {
    const open = await openCall(c, "read");
    const query = parseQuery(PublicListQuery, c.req.query());
    const params = new URLSearchParams();
    if (query.limit) params.set("limit", query.limit);
    if (query.cursor) params.set("cursor", query.cursor);
    if (query.updated_since) params.set("updatedSince", query.updated_since);
    if (RECORD_ROUTES[open.type].listView) params.set("view", "all");
    const { status, data } = await runRecordRoute(c, open, "GET", `/?${params}`);
    if (status !== 200) return c.json(data, status as 400);
    const fields = await loadCustomFields(c.env.DB, open.type);
    const records = (data[open.type] as Json[]).map((record) => publicRecord(record, fields));
    return c.json({ [open.type]: records, nextCursor: data.nextCursor ?? null });
  })

  .get(`/:type${TYPES}/:id${ID}`, async (c) => answer(c, await readOne(c, await openCall(c, "read"), c.req.param("id"))))

  .post(`/:type${CREATABLE}`, async (c) => {
    const open = await openCall(c, "write");
    const { raw, body } = await readBody(c);
    const internal = internalBody(body, await loadCustomFields(c.env.DB, open.type), open.type);
    return idempotentWrite(c, open, raw, () => writeOne(c, open, "POST", "/", internal), (result) => presentRecord(c, open, result));
  })

  .patch(`/:type${TYPES}/:id${ID}`, async (c) => {
    const open = await openCall(c, "write");
    const id = c.req.param("id");
    const { raw, body } = await readBody(c);
    const internal = internalBody(body, await loadCustomFields(c.env.DB, open.type), open.type);
    return idempotentWrite(c, open, raw, async () => {
      // Without a version the change applies to the record as it is now; with one, a stale version is a 409.
      const version = internal.version ?? (await currentVersion(c.env.DB, open.type, id));
      return writeOne(c, open, "PATCH", `/${encodeURIComponent(id)}`, { ...internal, version });
    }, (result) => presentRecord(c, open, result));
  })

  // Archives, as Archive does in the app. Archived records leave the lists; an Admin restores them in the app.
  .delete(`/:type${TYPES}/:id${ID}`, async (c) => {
    const open = await openCall(c, "write");
    const id = c.req.param("id");
    return idempotentWrite(c, open, "", async () => {
      const path = `/${encodeURIComponent(id)}/archive`;
      const { status, data } = await runRecordRoute(c, open, "POST", path, { version: await currentVersion(c.env.DB, open.type, id) });
      return status === 200 ? { status, data: { ok: true }, recordId: id } : { status, data, recordId: null };
    });
  });
