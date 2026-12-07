import { Hono } from "hono";
import { z } from "zod";
import { auditStatement } from "../audit";
import { requireRecentSignIn } from "../auth/recent-sign-in";
import { requireRole, requireUser } from "../auth/require-user";
import { notFound } from "../crm/common";
import { EVENT_TYPES, type WebhookDeliverJob, emitEvent } from "../events";
import { WEBHOOK_SECRET_PURPOSE } from "../jobs/webhook-delivery";
import { randomToken } from "../lib/crypto";
import { AppError } from "../lib/errors";
import { newId } from "../lib/ids";
import { sealSecret } from "../lib/secret-box";
import { nowIso } from "../lib/time";
import { parseJson } from "../lib/validate";
import { webhookUrlProblem } from "../lib/webhook-url";
import type { AppEnv } from "../types";

const Events = z.array(z.enum(EVENT_TYPES)).min(1, "Choose at least one event.").max(EVENT_TYPES.length);
const WebhookBody = z.object({ url: z.string().trim().max(1000), events: Events });
const WebhookPatch = z.object({ url: z.string().trim().max(1000).optional(), events: Events.optional(), active: z.boolean().optional() });

interface WebhookRow {
  id: string;
  url: string;
  events: string;
  active: number;
  created_at: string;
}

interface DeliveryListRow {
  id: string;
  event_id: string;
  event: string;
  status: string;
  attempts: number;
  last_status: number | null;
  last_error: string;
  next_attempt_at: string | null;
  delivered_at: string | null;
  replay_of: string | null;
  created_at: string;
}

const DELIVERIES_SHOWN = 50;

function checkedUrl(raw: string, appOrigin: string): string {
  const problem = webhookUrlProblem(raw, appOrigin);
  if (problem) throw new AppError(400, "invalid_url", problem);
  return new URL(raw).toString();
}

/** "whsec_…": the receiver's key for checking X-Signature. Sealed at rest, shown in full only once. */
async function newSigningSecret(authSecret: string): Promise<{ secret: string; sealed: string }> {
  const secret = `whsec_${randomToken(24)}`;
  return { secret, sealed: await sealSecret(authSecret, WEBHOOK_SECRET_PURPOSE, secret) };
}

const audit = (db: D1Database, actorId: string, action: string, objectId: string, detail: Record<string, unknown> = {}) =>
  auditStatement(db, { actorId, action, objectType: "webhook", objectId, detail });

async function loadWebhook(db: D1Database, id: string): Promise<WebhookRow> {
  const row = await db.prepare("SELECT id, url, events, active, created_at FROM webhooks WHERE id = ? AND archived_at IS NULL").bind(id).first<WebhookRow>();
  if (!row) throw notFound();
  return row;
}

/** Outgoing webhooks (design §5). Admin only: they send CRM data to another system. */
export const webhookRoutes = new Hono<AppEnv>()
  .use("*", requireUser, requireRole("admin"))

  .get("/", async (c) => {
    const { results } = await c.env.DB.prepare(
      `SELECT w.id, w.url, w.events, w.active, w.created_at,
              (SELECT MAX(created_at) FROM webhook_deliveries d WHERE d.webhook_id = w.id) AS last_sent_at,
              (SELECT COUNT(*) FROM webhook_deliveries d WHERE d.webhook_id = w.id AND d.status = 'dead') AS failed
         FROM webhooks w WHERE w.archived_at IS NULL ORDER BY w.created_at DESC`,
    ).all<WebhookRow & { last_sent_at: string | null; failed: number }>();
    return c.json({
      events: EVENT_TYPES,
      webhooks: results.map((w) => ({
        id: w.id,
        url: w.url,
        events: JSON.parse(w.events) as string[],
        active: w.active === 1,
        createdAt: w.created_at,
        lastSentAt: w.last_sent_at,
        failed: w.failed,
      })),
    });
  })

  // A new webhook sends CRM data to any URL, so a stolen session cookie alone must not be enough.
  .post("/", requireRecentSignIn(), async (c) => {
    const body = await parseJson(c, WebhookBody);
    const url = checkedUrl(body.url, c.env.APP_ORIGIN);
    const actor = c.get("user");
    const id = newId();
    const at = nowIso();
    const { secret, sealed } = await newSigningSecret(c.env.AUTH_SECRET);
    const events = [...new Set(body.events)];
    await c.env.DB.batch([
      c.env.DB.prepare(
        "INSERT INTO webhooks (id, url, events, secret_encrypted, created_at, updated_at, created_by, updated_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      ).bind(id, url, JSON.stringify(events), sealed, at, at, actor.id, actor.id),
      audit(c.env.DB, actor.id, "webhook.created", id, { url, events }),
    ]);
    return c.json({ webhook: { id, url, events, secret } }, 201);
  })

  // Same guard as creating one: pointing an existing webhook at a new URL from a stolen session would leak
  // every event just as well, and would survive "Sign out everywhere".
  .patch("/:id", requireRecentSignIn(), async (c) => {
    const body = await parseJson(c, WebhookPatch);
    const current = await loadWebhook(c.env.DB, c.req.param("id"));
    const url = body.url === undefined ? current.url : checkedUrl(body.url, c.env.APP_ORIGIN);
    const events = body.events ? [...new Set(body.events)] : (JSON.parse(current.events) as string[]);
    const active = body.active === undefined ? current.active === 1 : body.active;
    const actor = c.get("user");
    await c.env.DB.batch([
      c.env.DB.prepare("UPDATE webhooks SET url = ?, events = ?, active = ?, updated_at = ?, updated_by = ? WHERE id = ?").bind(
        url,
        JSON.stringify(events),
        active ? 1 : 0,
        nowIso(),
        actor.id,
        current.id,
      ),
      audit(c.env.DB, actor.id, "webhook.updated", current.id, { url, events, active }),
    ]);
    return c.json({ webhook: { id: current.id, url, events, active } });
  })

  /** The old secret stops working at once: deliveries already queued are signed with the new one when sent. */
  .post("/:id/rotate-secret", requireRecentSignIn(), async (c) => {
    const current = await loadWebhook(c.env.DB, c.req.param("id"));
    const actor = c.get("user");
    const { secret, sealed } = await newSigningSecret(c.env.AUTH_SECRET);
    await c.env.DB.batch([
      c.env.DB.prepare("UPDATE webhooks SET secret_encrypted = ?, updated_at = ?, updated_by = ? WHERE id = ?").bind(sealed, nowIso(), actor.id, current.id),
      audit(c.env.DB, actor.id, "webhook.secret_rotated", current.id),
    ]);
    return c.json({ secret });
  })

  .post("/:id/archive", async (c) => {
    const id = c.req.param("id");
    const actor = c.get("user");
    const at = nowIso();
    const [result] = await c.env.DB.batch([
      c.env.DB.prepare("UPDATE webhooks SET archived_at = ?, active = 0, updated_at = ?, updated_by = ? WHERE id = ? AND archived_at IS NULL").bind(at, at, actor.id, id),
      audit(c.env.DB, actor.id, "webhook.archived", id),
    ]);
    if (!result!.meta.changes) throw notFound();
    return c.json({ ok: true });
  })

  .post("/:id/test", async (c) => {
    const hook = await loadWebhook(c.env.DB, c.req.param("id"));
    if (hook.active !== 1) throw new AppError(409, "inactive", "Turn this webhook on before sending a test.");
    await emitEvent(c.env, "webhook.test", { message: "A test event from Settings." }, { onlyWebhookId: hook.id });
    return c.json({ ok: true }, 202);
  })

  .get("/:id/deliveries", async (c) => {
    const hook = await loadWebhook(c.env.DB, c.req.param("id"));
    const { results } = await c.env.DB.prepare(
      `SELECT id, event_id, event, status, attempts, last_status, last_error, next_attempt_at, delivered_at, replay_of, created_at
         FROM webhook_deliveries WHERE webhook_id = ? ORDER BY created_at DESC, id DESC LIMIT ${DELIVERIES_SHOWN}`,
    )
      .bind(hook.id)
      .all<DeliveryListRow>();
    return c.json({
      deliveries: results.map((d) => ({
        id: d.id,
        eventId: d.event_id,
        event: d.event,
        status: d.status,
        attempts: d.attempts,
        lastStatus: d.last_status,
        lastError: d.last_error,
        nextAttemptAt: d.next_attempt_at,
        deliveredAt: d.delivered_at,
        replayOf: d.replay_of,
        createdAt: d.created_at,
      })),
    });
  })

  /** A new delivery with the same event id and body, so a receiver that already has it can tell. */
  .post("/:id/deliveries/:deliveryId/replay", async (c) => {
    const hook = await loadWebhook(c.env.DB, c.req.param("id"));
    if (hook.active !== 1) throw new AppError(409, "inactive", "Turn this webhook on before replaying.");
    const original = await c.env.DB.prepare("SELECT event_id, event, payload FROM webhook_deliveries WHERE id = ? AND webhook_id = ?")
      .bind(c.req.param("deliveryId"), hook.id)
      .first<{ event_id: string; event: string; payload: string }>();
    if (!original) throw notFound();
    const id = newId();
    const at = nowIso();
    const actor = c.get("user");
    await c.env.DB.batch([
      c.env.DB.prepare(
        "INSERT INTO webhook_deliveries (id, webhook_id, event_id, event, payload, replay_of, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      ).bind(id, hook.id, original.event_id, original.event, original.payload, c.req.param("deliveryId"), at, at),
      audit(c.env.DB, actor.id, "webhook.replayed", hook.id, { eventId: original.event_id }),
    ]);
    await c.env.JOBS.send({ type: "webhook.deliver", deliveryId: id } satisfies WebhookDeliverJob);
    return c.json({ delivery: { id } }, 202);
  });
