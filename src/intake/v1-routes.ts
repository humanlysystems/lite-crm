import { type Context, Hono } from "hono";
import type { CreateLeadResult } from "../crm/leads";
import { sha256Hex } from "../lib/crypto";
import { AppError } from "../lib/errors";
import { clientIp, enforceLimit } from "../lib/rate-limit";
import { nowIso } from "../lib/time";
import type { AppEnv } from "../types";
import { CHANNELS } from "./channel";
import { type MappedSubmission, flatValue, mapFields } from "./fields";
import { intakeLead } from "./pipeline";
import { parseMapping } from "./repo";
import { readBodyCapped } from "../lib/body";
import { MAX_INTAKE_BYTES, readSubmission } from "./form-route";

const invalidKey = () => new AppError(401, "invalid_key", "Send a valid API key as `Authorization: Bearer <key>`.");
const invalidSecret = () => new AppError(401, "invalid_secret", "The hook secret is missing or wrong.");

function bearer(c: Context<AppEnv>): string | null {
  const match = (c.req.header("authorization") ?? "").match(/^Bearer\s+(\S+)$/i);
  return match?.[1] ?? null;
}

/** Equal-time comparison of two SHA-256 hex digests, so response time says nothing about how close a guess was. */
async function sameSecret(providedSecret: string, storedHash: string): Promise<boolean> {
  const provided = new TextEncoder().encode(await sha256Hex(providedSecret));
  const stored = new TextEncoder().encode(storedHash);
  return provided.byteLength === stored.byteLength && crypto.subtle.timingSafeEqual(provided, stored);
}

const leadAnswer = (c: Context<AppEnv>, result: CreateLeadResult) =>
  c.json({ lead: { id: result.leadId }, deduped: result.deduped }, result.deduped ? 200 : 201);

// ---------- POST /v1/leads ----------

interface ApiKeyRow {
  id: string;
  name: string;
  scopes: string;
  default_owner_id: string | null;
}

async function authenticateKey(c: Context<AppEnv>): Promise<ApiKeyRow> {
  const key = bearer(c);
  if (!key || !key.startsWith("lcrm_") || key.length > 100) throw invalidKey();
  const row = await c.env.DB.prepare("SELECT id, name, scopes, default_owner_id FROM api_keys WHERE key_hash = ? AND archived_at IS NULL")
    .bind(await sha256Hex(key))
    .first<ApiKeyRow>();
  if (!row) throw invalidKey();
  if (!(JSON.parse(row.scopes) as string[]).includes("leads:write")) {
    throw new AppError(403, "forbidden", "This key can't create leads.");
  }
  return row;
}

/**
 * `form` (a label like "partner referral"), `extra` and `fields` (objects) are API-only; the rest is mapped like a
 * form. `fields` holds custom field values keyed by field name; it joins `extra`, where intakeLead picks them out.
 */
function mapApiBody(body: Record<string, unknown>): { mapped: MappedSubmission; formLabel: string; siteLabel: string } {
  const { form, site, extra, fields, ...rest } = body;
  const mapped = mapFields(rest);
  for (const object of [fields, extra]) {
    if (!object || typeof object !== "object" || Array.isArray(object)) continue;
    for (const [k, v] of Object.entries(object).slice(0, 50)) {
      const value = flatValue(v).trim().slice(0, 2000);
      if (value) mapped.extra[k.slice(0, 100)] = value;
    }
  }
  // Labels are shown as "Received via {site} {form}"; one line each, so a caller can't break the layout.
  const label = (value: unknown, max: number) => flatValue(value).replace(/\s+/g, " ").trim().slice(0, max);
  return { mapped, formLabel: label(form, 120), siteLabel: label(site, 100) };
}

type IdempotencyClaim = { kind: "new" } | { kind: "replay"; result: CreateLeadResult };

/**
 * Claims (key, Idempotency-Key) before any work, so a retry racing the first request can't create a second lead.
 * INSERT … ON CONFLICT DO NOTHING is atomic in D1; whoever inserts the row runs the request.
 */
async function claimIdempotencyKey(db: D1Database, apiKeyId: string, key: string, requestHash: string): Promise<IdempotencyClaim> {
  const insert = await db
    .prepare("INSERT INTO idempotency_keys (api_key_id, key, request_hash, created_at) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING")
    .bind(apiKeyId, key, requestHash, nowIso())
    .run();
  if (insert.meta.changes) return { kind: "new" };
  const row = await db
    .prepare("SELECT request_hash, lead_id, deduped FROM idempotency_keys WHERE api_key_id = ? AND key = ?")
    .bind(apiKeyId, key)
    .first<{ request_hash: string; lead_id: string | null; deduped: number }>();
  if (!row) return { kind: "new" }; // released between the two statements by a failed first attempt; run it.
  if (row.request_hash !== requestHash) {
    throw new AppError(409, "idempotency_mismatch", "This Idempotency-Key was already used with a different request body.");
  }
  if (!row.lead_id) throw new AppError(409, "in_progress", "A request with this Idempotency-Key is still running. Retry in a moment.");
  return { kind: "replay", result: row.deduped ? { leadId: row.lead_id, deduped: true } : { leadId: row.lead_id, deduped: false } };
}

async function postLead(c: Context<AppEnv>): Promise<Response> {
  const apiKey = await authenticateKey(c);
  await enforceLimit(c.env.API_LIMITER, `key:${apiKey.id}`);
  // Streamed with a running count, so an oversized or chunked body is refused before it is all in memory.
  const raw = await readBodyCapped(c.req.raw, MAX_INTAKE_BYTES).catch((error: unknown) => {
    throw error instanceof AppError && error.status === 413 ? new AppError(413, "too_large", "The request body is too large.") : error;
  });
  let body: Record<string, unknown>;
  try {
    const value: unknown = JSON.parse(new TextDecoder().decode(raw) || "null");
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("not an object");
    body = value as Record<string, unknown>;
  } catch {
    throw new AppError(400, "invalid_input", "Send a JSON object.");
  }

  const idempotencyKey = c.req.header("idempotency-key")?.trim() || null;
  if (idempotencyKey && idempotencyKey.length > 200) throw new AppError(400, "invalid_input", "Idempotency-Key is too long (200 characters at most).");
  if (idempotencyKey) {
    const claim = await claimIdempotencyKey(c.env.DB, apiKey.id, idempotencyKey, await sha256Hex(new TextDecoder().decode(raw)));
    if (claim.kind === "replay") return leadAnswer(c, claim.result);
  }

  try {
    const { mapped, formLabel, siteLabel } = mapApiBody(body);
    // `site` lets a website's server name itself ("criuslogic.com") instead of the generic "API". It is only a
    // label from an authenticated key: the lead's channel still comes from referrer and UTM fields.
    const source = { site: siteLabel || "API", form: formLabel || apiKey.name, defaultOwnerId: apiKey.default_owner_id, ref: apiKey.id };
    const result = await intakeLead(c.env, mapped, source, body);
    const statements = [c.env.DB.prepare("UPDATE api_keys SET last_used_at = ? WHERE id = ?").bind(nowIso(), apiKey.id)];
    if (idempotencyKey) {
      statements.push(
        c.env.DB.prepare("UPDATE idempotency_keys SET lead_id = ?, deduped = ? WHERE api_key_id = ? AND key = ?").bind(
          result.leadId,
          result.deduped ? 1 : 0,
          apiKey.id,
          idempotencyKey,
        ),
      );
    }
    await c.env.DB.batch(statements);
    return leadAnswer(c, result);
  } catch (error) {
    // A failed request releases its key, so the caller can fix the body and retry with the same key.
    if (idempotencyKey) {
      await c.env.DB.prepare("DELETE FROM idempotency_keys WHERE api_key_id = ? AND key = ? AND lead_id IS NULL").bind(apiKey.id, idempotencyKey).run();
    }
    throw error;
  }
}

// ---------- POST /v1/hooks/:id ----------

interface HookRow {
  id: string;
  name: string;
  preset: "generic" | "google_ads";
  secret_hash: string;
  field_mapping: string;
  default_owner_id: string | null;
}

/** Google Ads lead form column ids → lead fields. Anything else (custom questions, city…) goes to extra by its label. */
const GOOGLE_COLUMNS: Record<string, string> = {
  FULL_NAME: "name",
  FIRST_NAME: "first_name",
  LAST_NAME: "last_name",
  EMAIL: "email",
  WORK_EMAIL: "email",
  PHONE_NUMBER: "phone",
  WORK_PHONE: "phone",
  COMPANY_NAME: "company",
  JOB_TITLE: "job_title",
};

interface GoogleColumn {
  column_id?: unknown;
  column_name?: unknown;
  string_value?: unknown;
}

/** Google's lead form webhook body → a flat submission plus the source labels it implies. */
export function flattenGoogleLead(body: Record<string, unknown>): { submission: Record<string, unknown>; formLabel: string } {
  const submission: Record<string, unknown> = {};
  const columns = Array.isArray(body.user_column_data) ? (body.user_column_data as GoogleColumn[]) : [];
  for (const column of columns) {
    const id = String(column.column_id ?? "");
    const key = GOOGLE_COLUMNS[id] ?? (String(column.column_name ?? "") || id);
    if (key && submission[key] === undefined) submission[key] = flatValue(column.string_value);
  }
  for (const [from, to] of [
    ["campaign_id", "utm_campaign"],
    ["gcl_id", "gclid"],
    ["adgroup_id", "adgroup_id"],
    ["creative_id", "creative_id"],
    ["form_id", "google_form_id"],
    ["lead_id", "google_lead_id"],
  ] as const) {
    if (body[from] !== undefined && body[from] !== null) submission[to] = flatValue(body[from]);
  }
  submission.utm_source = "google";
  submission.utm_medium = "cpc";
  return { submission, formLabel: body.is_test === true ? "lead form (test)" : "lead form" };
}

async function postHook(c: Context<AppEnv>): Promise<Response> {
  const hook = await c.env.DB.prepare("SELECT * FROM inbound_hooks WHERE id = ? AND archived_at IS NULL").bind(c.req.param("id")).first<HookRow>();
  if (!hook) throw new AppError(404, "not_found", "Not found.");
  await enforceLimit(c.env.INTAKE_LIMITER, `hook:${hook.id}:${clientIp(c)}`);
  const body = await readSubmission(c.req.raw).catch((e: unknown) => {
    throw e instanceof AppError ? e : new AppError(400, "invalid_input", "Send a JSON object.");
  });

  // Google sends its key inside the body; every other tool can set a header.
  const provided = hook.preset === "google_ads" ? flatValue(body.google_key) : (bearer(c) ?? c.req.header("x-hook-secret") ?? "");
  if (!provided || !(await sameSecret(provided, hook.secret_hash))) throw invalidSecret();

  let submission: Record<string, unknown>;
  let site: string;
  let formLabel: string;
  if (hook.preset === "google_ads") {
    ({ submission, formLabel } = flattenGoogleLead(body));
    site = "Google Ads";
  } else {
    const fields = body.fields;
    submission = fields && typeof fields === "object" && !Array.isArray(fields) ? (fields as Record<string, unknown>) : body;
    site = hook.name;
    formLabel = flatValue(body.form).slice(0, 120) || "webhook";
    delete submission.form;
  }
  const { google_key: _secret, ...rawWithoutSecret } = body;
  const mapped = mapFields(submission, parseMapping(hook.field_mapping));
  const result = await intakeLead(
    c.env,
    mapped,
    { site, form: formLabel, defaultOwnerId: hook.default_owner_id, ref: hook.id, channel: hook.preset === "google_ads" ? CHANNELS.paidSearch : undefined },
    rawWithoutSecret,
  );
  await c.env.DB.prepare("UPDATE inbound_hooks SET last_used_at = ? WHERE id = ?").bind(nowIso(), hook.id).run();
  // Google treats any 200 as delivered; the body is for every other tool.
  return leadAnswer(c, result);
}

export const v1Routes = new Hono<AppEnv>().post("/leads", postLead).post("/hooks/:id", postHook);
