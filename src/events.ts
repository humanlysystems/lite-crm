import { loadCustomFields, withNamedFields } from "./crm/custom-fields";
import { type DealRow, dealJson, loadDeal } from "./crm/deals";
import { LEAD_SELECT, type LeadRow, leadJson } from "./crm/leads";
import { newId } from "./lib/ids";
import { nowIso } from "./lib/time";

/** The lead as the app API shows it. The raw intake payload is never part of an event (it can hold anything). */
export async function leadEventData(db: D1Database, leadId: string) {
  const row = await db.prepare(`${LEAD_SELECT} WHERE l.id = ?`).bind(leadId).first<LeadRow>();
  if (!row) throw new Error("lead vanished before its event was sent");
  return { lead: withNamedFields(leadJson(row), await loadCustomFields(db, "leads"), row.custom_values) };
}

/** A deal as events carry it: custom field values keyed by field name, as for leads. */
export async function dealEventJson(db: D1Database, row: DealRow) {
  return withNamedFields(dealJson(row), await loadCustomFields(db, "deals"), row.custom_values ?? "{}");
}

export async function dealEventData(db: D1Database, dealId: string) {
  return { deal: await dealEventJson(db, await loadDeal(db, dealId)) };
}

/** Events a webhook can subscribe to (design §5). `webhook.test` is sent only on request, to one webhook. */
export const EVENT_TYPES = ["lead.created", "lead.converted", "deal.created", "deal.stage_changed", "deal.won", "deal.lost", "invoice.sent", "invoice.paid", "document.sent", "document.signed", "document.completed", "document.declined"] as const;
export type SubscribableEvent = (typeof EVENT_TYPES)[number];
export type EventType = SubscribableEvent | "webhook.test";

export interface WebhookDeliverJob {
  type: "webhook.deliver";
  deliveryId: string;
}

interface WebhookTarget {
  id: string;
  events: string;
}

export interface EmitOptions {
  /** Send to this webhook alone (test events), subscribed or not. */
  onlyWebhookId?: string;
  /**
   * A fixed event id instead of a fresh one, for an event that may be emitted again after a partial failure
   * (invoice.sent, src/invoices/send.ts): a receiver that has seen the id can drop the repeat.
   */
  eventId?: string;
  /**
   * The event's createdAt, when it is not now: an event frozen when the change happened and emitted later
   * (invoice.sent, retried by the reconciler) keeps the time of the change, so every copy carries the same payload.
   * The delivery rows themselves are still stamped now.
   */
  createdAt?: string;
}

/** An event as it goes to a receiver: the exact JSON body of every webhook delivery. */
export interface EventEnvelope<T = unknown> {
  id: string;
  type: EventType;
  createdAt: string;
  data: T;
}

/**
 * Records one delivery per subscribed webhook and queues it. Call after the change it reports has been
 * written.
 */
export async function emitEvent(env: Env, type: EventType, data: unknown, options: EmitOptions = {}): Promise<number> {
  const { onlyWebhookId } = options;
  const { results } = await env.DB.prepare("SELECT id, events FROM webhooks WHERE active = 1 AND archived_at IS NULL").all<WebhookTarget>();
  const targets = results.filter((w) => (onlyWebhookId ? w.id === onlyWebhookId : (JSON.parse(w.events) as string[]).includes(type)));
  if (targets.length === 0) return 0;

  const eventId = options.eventId ?? `evt_${newId()}`;
  const at = nowIso();
  const envelope: EventEnvelope = { id: eventId, type, createdAt: options.createdAt ?? at, data };
  const payload = JSON.stringify(envelope);
  const deliveries = targets.map((w) => ({ id: newId(), webhookId: w.id }));
  await env.DB.batch(
    deliveries.map((d) =>
      env.DB.prepare(
        "INSERT INTO webhook_deliveries (id, webhook_id, event_id, event, payload, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      ).bind(d.id, d.webhookId, eventId, type, payload, at, at),
    ),
  );
  await env.JOBS.sendBatch(deliveries.map((d) => ({ body: { type: "webhook.deliver", deliveryId: d.id } satisfies WebhookDeliverJob })));
  return deliveries.length;
}

/**
 * For request handlers: the change is already saved, so a webhook or queue failure is logged and swallowed
 * (design §5: side effects never undo or fail the thing they report).
 */
export async function emitSafely(env: Env, type: EventType, data: () => Promise<unknown> | unknown): Promise<void> {
  try {
    await emitEvent(env, type, await data());
  } catch (error) {
    console.error(JSON.stringify({ level: "error", event: type, message: error instanceof Error ? error.message : String(error) }));
  }
}
