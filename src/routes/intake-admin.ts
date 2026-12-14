import { Hono } from "hono";
import { z } from "zod";
import { auditStatement } from "../audit";
import { assertRecentSignIn, requireRecentSignIn } from "../auth/recent-sign-in";
import { requireRole, requireUser } from "../auth/require-user";
import { AccessBody, allows, hasAnyAccess, needsActor, parseAccess } from "../api/access";
import { notFound, text } from "../crm/common";
import { assertActiveOwner } from "../crm/owners";
import { isLeadField } from "../intake/fields";
import { intakeLead } from "../intake/pipeline";
import { type FormRow, type SiteRow, hostsOf, loadLiveForm, normaliseOrigin, parseMapping, siteOrigins } from "../intake/repo";
import { randomToken, sha256Hex } from "../lib/crypto";
import { AppError } from "../lib/errors";
import { newId } from "../lib/ids";
import { nowIso } from "../lib/time";
import { parseJson } from "../lib/validate";
import type { AppEnv } from "../types";

// ---------- shared shapes ----------

const Origins = z.array(z.string().max(300)).max(20);
/** { incomingFieldName: leadField or "" to drop }. Lead fields are checked by name so a typo can't silently lose data. */
const Mapping = z
  .record(z.string().trim().min(1).max(100), z.string().max(40))
  .refine((m) => Object.keys(m).length <= 50)
  .refine((m) => Object.values(m).every((v) => v === "" || isLeadField(v)), { message: "unknown lead field" });
const OwnerId = z.string().max(64).nullable();

const SiteBody = z.object({ name: text(120).min(1), allowedOrigins: Origins, turnstile: z.boolean() });
const SitePatch = SiteBody.partial();
// The visitor's browser is sent here after submitting; javascript:, data: and other schemes would run or
// show content on our origin's say-so, so only web URLs are accepted.
const RedirectUrl = z.union([z.literal(""), z.url({ protocol: /^https?$/ }).max(1000)]);
// Edits are built from the fields without their defaults: zod fills a default in for a missing key even inside
// .partial(), so a rename would otherwise clear the redirect, the mapping and the default owner.
const FormFields = z.object({ name: text(120).min(1), redirectUrl: RedirectUrl, fieldMapping: Mapping, defaultOwnerId: OwnerId });
const FormBody = FormFields.extend({
  siteId: z.string().max(64),
  redirectUrl: RedirectUrl.default(""),
  fieldMapping: Mapping.default({}),
  defaultOwnerId: OwnerId.default(null),
});
const FormPatch = FormFields.partial();
const KeyBody = z.object({
  name: text(120).min(1),
  defaultOwnerId: OwnerId.default(null),
  // A key made without saying otherwise does what every key did before the records API: create leads only.
  access: AccessBody.default({ leads: "create" }),
  actsAsUserId: OwnerId.default(null),
});
const HookFields = z.object({ name: text(120).min(1), fieldMapping: Mapping, defaultOwnerId: OwnerId });
const HookBody = HookFields.extend({
  preset: z.enum(["generic", "google_ads"]),
  fieldMapping: Mapping.default({}),
  defaultOwnerId: OwnerId.default(null),
});
const HookPatch = HookFields.partial();

/** Origins must be https (http only for localhost). Each one is reduced to scheme://host[:port]. */
function cleanOrigins(raw: string[]): string[] {
  const origins = raw.map((o) => normaliseOrigin(o));
  if (origins.some((o) => o === null)) {
    throw new AppError(400, "invalid_origin", "Enter each website address as https://example.com.");
  }
  return [...new Set(origins as string[])];
}

function monthStart(): string {
  const now = new Date();
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString();
}

/** Leads per intake ref since the start of this month (UTC), for "41 leads this month". */
async function leadsThisMonth(db: D1Database): Promise<Map<string, number>> {
  const { results } = await db
    .prepare("SELECT intake_ref AS ref, COUNT(*) AS n FROM leads WHERE intake_ref IS NOT NULL AND created_at >= ? GROUP BY intake_ref")
    .bind(monthStart())
    .all<{ ref: string; n: number }>();
  return new Map(results.map((r) => [r.ref, r.n]));
}

async function assertActivePerson(db: D1Database, userId: string | null): Promise<void> {
  if (userId === null) return;
  const row = await db.prepare("SELECT 1 AS yes FROM users WHERE id = ? AND active = 1").bind(userId).first();
  if (!row) throw new AppError(400, "invalid_person", "Pick an active person for the key to act as.");
}

interface OwnedRow {
  default_owner_id: string | null;
  owner_name: string | null;
  owner_email: string | null;
}
const ownerOf = (row: OwnedRow) => (row.default_owner_id ? { id: row.default_owner_id, name: row.owner_name ?? "", email: row.owner_email ?? "" } : null);

function formJson(row: FormRow & OwnedRow, counts: Map<string, number>, origin: string) {
  return {
    id: row.id,
    siteId: row.site_id,
    name: row.name,
    redirectUrl: row.redirect_url,
    fieldMapping: parseMapping(row.field_mapping),
    defaultOwner: ownerOf(row),
    leadsThisMonth: counts.get(row.id) ?? 0,
    // Where the form posts and the embed script lives: shown in the pane's snippets.
    actionUrl: `${origin}/f/${row.id}`,
    embedUrl: `${origin}/embed.js?form=${row.id}`,
  };
}

const audit = (db: D1Database, actorId: string, action: string, objectType: string, objectId: string, detail: Record<string, unknown> = {}) =>
  auditStatement(db, { actorId, action, objectType, objectId, detail });

// ---------- sites and forms ----------

const FORM_SELECT = `SELECT f.*, o.name AS owner_name, o.email AS owner_email FROM forms f LEFT JOIN users o ON o.id = f.default_owner_id`;

export const intakeAdminRoutes = new Hono<AppEnv>()
  .use("*", requireUser, requireRole("admin"))

  .get("/sites", async (c) => {
    const db = c.env.DB;
    const [sites, forms, counts] = await Promise.all([
      db.prepare("SELECT * FROM sites WHERE archived_at IS NULL ORDER BY name COLLATE NOCASE").all<SiteRow>(),
      db.prepare(`${FORM_SELECT} WHERE f.archived_at IS NULL ORDER BY f.created_at`).all<FormRow & OwnedRow>(),
      leadsThisMonth(db),
    ]);
    return c.json({
      sites: sites.results.map((s) => {
        const siteForms = forms.results.filter((f) => f.site_id === s.id).map((f) => formJson(f, counts, c.env.APP_ORIGIN));
        return {
          id: s.id,
          name: s.name,
          allowedOrigins: siteOrigins(s),
          turnstile: s.turnstile === 1,
          forms: siteForms,
          leadsThisMonth: siteForms.reduce((sum, f) => sum + f.leadsThisMonth, 0),
        };
      }),
      turnstileSiteKey: c.env.TURNSTILE_SITE_KEY,
    });
  })

  .post("/sites", async (c) => {
    const body = await parseJson(c, SiteBody);
    const origins = cleanOrigins(body.allowedOrigins);
    const actor = c.get("user");
    const id = newId();
    const at = nowIso();
    await c.env.DB.batch([
      c.env.DB.prepare(
        "INSERT INTO sites (id, name, allowed_origins, turnstile, created_at, updated_at, created_by, updated_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      ).bind(id, body.name, JSON.stringify(origins), body.turnstile ? 1 : 0, at, at, actor.id, actor.id),
      audit(c.env.DB, actor.id, "site.created", "site", id, { name: body.name, origins, turnstile: body.turnstile }),
    ]);
    return c.json({ site: { id } }, 201);
  })

  .patch("/sites/:id", async (c) => {
    const body = await parseJson(c, SitePatch);
    const site = await c.env.DB.prepare("SELECT * FROM sites WHERE id = ? AND archived_at IS NULL").bind(c.req.param("id")).first<SiteRow>();
    if (!site) throw notFound();
    const origins = body.allowedOrigins ? cleanOrigins(body.allowedOrigins) : siteOrigins(site);
    const name = body.name ?? site.name;
    const turnstile = body.turnstile ?? site.turnstile === 1;
    const actor = c.get("user");
    await c.env.DB.batch([
      c.env.DB.prepare("UPDATE sites SET name = ?, allowed_origins = ?, turnstile = ?, updated_at = ?, updated_by = ? WHERE id = ?").bind(
        name,
        JSON.stringify(origins),
        turnstile ? 1 : 0,
        nowIso(),
        actor.id,
        site.id,
      ),
      audit(c.env.DB, actor.id, "site.updated", "site", site.id, { name, origins, turnstile }),
    ]);
    return c.json({ ok: true });
  })

  .post("/sites/:id/archive", async (c) => {
    const id = c.req.param("id");
    const actor = c.get("user");
    const at = nowIso();
    // Archiving a site stops all its forms too: they can't take submissions without an allowed origin anyway.
    const [result] = await c.env.DB.batch([
      c.env.DB.prepare("UPDATE sites SET archived_at = ?, updated_at = ?, updated_by = ? WHERE id = ? AND archived_at IS NULL").bind(at, at, actor.id, id),
      c.env.DB.prepare("UPDATE forms SET archived_at = ?, updated_at = ?, updated_by = ? WHERE site_id = ? AND archived_at IS NULL").bind(at, at, actor.id, id),
      audit(c.env.DB, actor.id, "site.archived", "site", id),
    ]);
    if (!result!.meta.changes) throw notFound();
    return c.json({ ok: true });
  })

  .post("/forms", async (c) => {
    const body = await parseJson(c, FormBody);
    // Where visitors land after submitting is outside the app, so setting it needs a fresh sign-in.
    if (body.redirectUrl) assertRecentSignIn(c);
    const site = await c.env.DB.prepare("SELECT id FROM sites WHERE id = ? AND archived_at IS NULL").bind(body.siteId).first();
    if (!site) throw new AppError(400, "invalid_site", "Pick a website for this form.");
    await assertActiveOwner(c.env.DB, body.defaultOwnerId);
    const actor = c.get("user");
    const id = newId();
    const at = nowIso();
    await c.env.DB.batch([
      c.env.DB.prepare(
        `INSERT INTO forms (id, site_id, name, field_mapping, redirect_url, default_owner_id, created_at, updated_at, created_by, updated_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).bind(id, body.siteId, body.name, JSON.stringify(body.fieldMapping), body.redirectUrl, body.defaultOwnerId, at, at, actor.id, actor.id),
      audit(c.env.DB, actor.id, "form.created", "form", id, { name: body.name, siteId: body.siteId }),
    ]);
    const row = await c.env.DB.prepare(`${FORM_SELECT} WHERE f.id = ?`).bind(id).first<FormRow & OwnedRow>();
    return c.json({ form: formJson(row!, new Map(), c.env.APP_ORIGIN) }, 201);
  })

  .patch("/forms/:id", async (c) => {
    const body = await parseJson(c, FormPatch);
    const form = await c.env.DB.prepare("SELECT * FROM forms WHERE id = ? AND archived_at IS NULL").bind(c.req.param("id")).first<FormRow>();
    if (!form) throw notFound();
    if (body.redirectUrl !== undefined && body.redirectUrl !== form.redirect_url) assertRecentSignIn(c);
    if (body.defaultOwnerId !== undefined) await assertActiveOwner(c.env.DB, body.defaultOwnerId);
    const next = {
      name: body.name ?? form.name,
      redirectUrl: body.redirectUrl ?? form.redirect_url,
      fieldMapping: body.fieldMapping ?? parseMapping(form.field_mapping),
      defaultOwnerId: body.defaultOwnerId === undefined ? form.default_owner_id : body.defaultOwnerId,
    };
    const actor = c.get("user");
    await c.env.DB.batch([
      c.env.DB.prepare(
        "UPDATE forms SET name = ?, redirect_url = ?, field_mapping = ?, default_owner_id = ?, updated_at = ?, updated_by = ? WHERE id = ?",
      ).bind(next.name, next.redirectUrl, JSON.stringify(next.fieldMapping), next.defaultOwnerId, nowIso(), actor.id, form.id),
      audit(c.env.DB, actor.id, "form.updated", "form", form.id, { name: next.name }),
    ]);
    return c.json({ ok: true });
  })

  .post("/forms/:id/archive", async (c) => {
    const id = c.req.param("id");
    const actor = c.get("user");
    const at = nowIso();
    const [result] = await c.env.DB.batch([
      c.env.DB.prepare("UPDATE forms SET archived_at = ?, updated_at = ?, updated_by = ? WHERE id = ? AND archived_at IS NULL").bind(at, at, actor.id, id),
      audit(c.env.DB, actor.id, "form.archived", "form", id),
    ]);
    if (!result!.meta.changes) throw notFound();
    return c.json({ ok: true });
  })

  // "Send a test lead": runs the real pipeline (mapping, owner, dedupe) without the browser-only checks.
  .post("/forms/:id/test", async (c) => {
    const live = await loadLiveForm(c.env.DB, c.req.param("id"));
    if (!live) throw notFound();
    const actor = c.get("user");
    const submission = {
      name: "Test lead",
      email: `test-${Date.now()}@lite-crm.example`,
      message: `Sent from Settings by ${actor.name || actor.email} to check the ${live.form.name} form.`,
    };
    const result = await intakeLead(
      c.env,
      { fields: { ...submission }, extra: {} },
      { site: live.site.name, form: live.form.name, defaultOwnerId: live.form.default_owner_id, ownHosts: hostsOf(live.allowedOrigins), ref: live.form.id, channel: "Test", actorId: actor.id },
      submission,
    );
    return c.json({ lead: { id: result.leadId } }, 201);
  })

  // ---------- API keys ----------

  .get("/api-keys", async (c) => {
    const [{ results }, counts] = await Promise.all([
      c.env.DB.prepare(
        `SELECT k.id, k.name, k.key_prefix, k.access, k.acts_as_user_id, a.name AS acts_as_name, k.last_used_at, k.created_at, k.default_owner_id,
                o.name AS owner_name, o.email AS owner_email
           FROM api_keys k LEFT JOIN users o ON o.id = k.default_owner_id LEFT JOIN users a ON a.id = k.acts_as_user_id
          WHERE k.archived_at IS NULL ORDER BY k.created_at DESC`,
      ).all<
        {
          id: string;
          name: string;
          key_prefix: string;
          access: string;
          acts_as_user_id: string | null;
          acts_as_name: string | null;
          last_used_at: string | null;
          created_at: string;
        } & OwnedRow
      >(),
      leadsThisMonth(c.env.DB),
    ]);
    return c.json({
      keys: results.map((k) => ({
        id: k.id,
        name: k.name,
        prefix: k.key_prefix,
        access: parseAccess(k.access),
        actsAs: k.acts_as_user_id ? { id: k.acts_as_user_id, name: k.acts_as_name ?? "" } : null,
        defaultOwner: ownerOf(k),
        lastUsedAt: k.last_used_at,
        createdAt: k.created_at,
        leadsThisMonth: counts.get(k.id) ?? 0,
      })),
      endpoint: `${c.env.APP_ORIGIN}/v1`,
    });
  })

  // A new key reaches outside the app and outlives every session, so it needs a fresh sign-in.
  .post("/api-keys", requireRecentSignIn(), async (c) => {
    const body = await parseJson(c, KeyBody);
    if (!hasAnyAccess(body.access)) throw new AppError(400, "invalid_input", "Give the key access to at least one kind of record.");
    // Only access past creating leads acts as a person, and only creating leads sends new leads to an owner.
    const actsAsUserId = needsActor(body.access) ? body.actsAsUserId : null;
    if (needsActor(body.access) && !actsAsUserId) throw new AppError(400, "acts_as_required", "Pick the person this key acts as.");
    const defaultOwnerId = allows(body.access, "leads", "create") ? body.defaultOwnerId : null;
    await assertActiveOwner(c.env.DB, defaultOwnerId);
    await assertActivePerson(c.env.DB, actsAsUserId);
    const actor = c.get("user");
    const id = newId();
    const key = `lcrm_${randomToken(32)}`;
    await c.env.DB.batch([
      c.env.DB.prepare(
        `INSERT INTO api_keys (id, name, key_hash, key_prefix, default_owner_id, access, acts_as_user_id, scopes, created_at, created_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, '[]', ?, ?)`,
      ).bind(id, body.name, await sha256Hex(key), key.slice(0, 12), defaultOwnerId, JSON.stringify(body.access), actsAsUserId, nowIso(), actor.id),
      audit(c.env.DB, actor.id, "api_key.created", "api_key", id, { name: body.name, access: body.access, actsAsUserId }),
    ]);
    // The only time the key leaves the server. It is stored as a hash and can't be shown again.
    return c.json({ key: { id, name: body.name, secret: key } }, 201);
  })

  .post("/api-keys/:id/revoke", async (c) => {
    const id = c.req.param("id");
    const actor = c.get("user");
    const [result] = await c.env.DB.batch([
      c.env.DB.prepare("UPDATE api_keys SET archived_at = ? WHERE id = ? AND archived_at IS NULL").bind(nowIso(), id),
      audit(c.env.DB, actor.id, "api_key.revoked", "api_key", id),
    ]);
    if (!result!.meta.changes) throw notFound();
    return c.json({ ok: true });
  })

  // ---------- inbound hooks ----------

  .get("/hooks", async (c) => {
    const [{ results }, counts] = await Promise.all([
      c.env.DB.prepare(
        `SELECT h.id, h.name, h.preset, h.field_mapping, h.last_used_at, h.created_at, h.default_owner_id, o.name AS owner_name, o.email AS owner_email
           FROM inbound_hooks h LEFT JOIN users o ON o.id = h.default_owner_id
          WHERE h.archived_at IS NULL ORDER BY h.created_at DESC`,
      ).all<{ id: string; name: string; preset: string; field_mapping: string; last_used_at: string | null; created_at: string } & OwnedRow>(),
      leadsThisMonth(c.env.DB),
    ]);
    return c.json({
      hooks: results.map((h) => ({
        id: h.id,
        name: h.name,
        preset: h.preset,
        fieldMapping: parseMapping(h.field_mapping),
        defaultOwner: ownerOf(h),
        lastUsedAt: h.last_used_at,
        createdAt: h.created_at,
        url: `${c.env.APP_ORIGIN}/v1/hooks/${h.id}`,
        leadsThisMonth: counts.get(h.id) ?? 0,
      })),
    });
  })

  // A hook secret is a standing way to write leads, like an API key, so it needs the same fresh sign-in.
  .post("/hooks", requireRecentSignIn(), async (c) => {
    const body = await parseJson(c, HookBody);
    await assertActiveOwner(c.env.DB, body.defaultOwnerId);
    const actor = c.get("user");
    const id = newId();
    const at = nowIso();
    const secret = randomToken(24);
    await c.env.DB.batch([
      c.env.DB.prepare(
        `INSERT INTO inbound_hooks (id, name, preset, secret_hash, field_mapping, default_owner_id, created_at, updated_at, created_by, updated_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).bind(id, body.name, body.preset, await sha256Hex(secret), JSON.stringify(body.fieldMapping), body.defaultOwnerId, at, at, actor.id, actor.id),
      audit(c.env.DB, actor.id, "hook.created", "inbound_hook", id, { name: body.name, preset: body.preset }),
    ]);
    // Shown once, like an API key. For Google Ads it is the "Key" pasted into the lead form's webhook settings.
    return c.json({ hook: { id, name: body.name, secret, url: `${c.env.APP_ORIGIN}/v1/hooks/${id}` } }, 201);
  })

  .patch("/hooks/:id", async (c) => {
    const body = await parseJson(c, HookPatch);
    const hook = await c.env.DB.prepare("SELECT * FROM inbound_hooks WHERE id = ? AND archived_at IS NULL")
      .bind(c.req.param("id"))
      .first<{ id: string; name: string; field_mapping: string; default_owner_id: string | null }>();
    if (!hook) throw notFound();
    if (body.defaultOwnerId !== undefined) await assertActiveOwner(c.env.DB, body.defaultOwnerId);
    const actor = c.get("user");
    const name = body.name ?? hook.name;
    await c.env.DB.batch([
      c.env.DB.prepare("UPDATE inbound_hooks SET name = ?, field_mapping = ?, default_owner_id = ?, updated_at = ?, updated_by = ? WHERE id = ?").bind(
        name,
        JSON.stringify(body.fieldMapping ?? parseMapping(hook.field_mapping)),
        body.defaultOwnerId === undefined ? hook.default_owner_id : body.defaultOwnerId,
        nowIso(),
        actor.id,
        hook.id,
      ),
      audit(c.env.DB, actor.id, "hook.updated", "inbound_hook", hook.id, { name }),
    ]);
    return c.json({ ok: true });
  })

  .post("/hooks/:id/archive", async (c) => {
    const id = c.req.param("id");
    const actor = c.get("user");
    const at = nowIso();
    const [result] = await c.env.DB.batch([
      c.env.DB.prepare("UPDATE inbound_hooks SET archived_at = ?, updated_at = ?, updated_by = ? WHERE id = ? AND archived_at IS NULL").bind(at, at, actor.id, id),
      audit(c.env.DB, actor.id, "hook.archived", "inbound_hook", id),
    ]);
    if (!result!.meta.changes) throw notFound();
    return c.json({ ok: true });
  });
