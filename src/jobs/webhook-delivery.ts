import type { WebhookDeliverJob } from "../events";
import { hmacSha256Hex } from "../lib/crypto";
import { openSecret } from "../lib/secret-box";
import { nowIso } from "../lib/time";
import { webhookUrlProblem } from "../lib/webhook-url";

export const WEBHOOK_SECRET_PURPOSE = "webhook-signing-secret";
/** Waits before attempts 2…9: about 23.5 h in all (design §5: "retries for about 24 h"). */
export const RETRY_DELAYS_SECONDS = [60, 300, 900, 3600, 7200, 14400, 28800, 28800];
const TIMEOUT_MS = 10_000;

interface DeliveryRow {
  id: string;
  webhook_id: string;
  event_id: string;
  event: string;
  payload: string;
  status: string;
  attempts: number;
  url: string;
  secret_encrypted: string;
  active: number;
  archived_at: string | null;
}

/** "t=1733300000,v1=<hex>": the receiver recomputes HMAC(secret, "t.body") and rejects old timestamps. */
export async function signatureHeader(secret: string, body: string, unixSeconds: number): Promise<string> {
  return `t=${unixSeconds},v1=${await hmacSha256Hex(secret, `${unixSeconds}.${body}`)}`;
}

export type DeliveryResult = { kind: "done" } | { kind: "retry"; delaySeconds: number };

async function finish(db: D1Database, id: string, status: "delivered" | "dead", attempts: number, lastStatus: number | null, lastError: string) {
  const at = nowIso();
  await db
    .prepare(
      `UPDATE webhook_deliveries SET status = ?, attempts = ?, last_status = ?, last_error = ?, next_attempt_at = NULL,
         delivered_at = CASE WHEN ? = 'delivered' THEN ? ELSE delivered_at END, updated_at = ? WHERE id = ?`,
    )
    .bind(status, attempts, lastStatus, lastError.slice(0, 500), status, at, at, id)
    .run();
}

/**
 * One attempt at one delivery. The attempt count lives in the row, not the queue message, so a redelivered
 * message can't reset it; a delivered or dead row is never sent again.
 */
export async function deliverWebhook(env: Env, job: WebhookDeliverJob, fetcher: typeof fetch = fetch): Promise<DeliveryResult> {
  const row = await env.DB.prepare(
    `SELECT d.*, w.url, w.secret_encrypted, w.active, w.archived_at
       FROM webhook_deliveries d JOIN webhooks w ON w.id = d.webhook_id WHERE d.id = ?`,
  )
    .bind(job.deliveryId)
    .first<DeliveryRow>();
  if (!row || row.status === "delivered" || row.status === "dead") return { kind: "done" };

  if (!row.active || row.archived_at) {
    await finish(env.DB, row.id, "dead", row.attempts, null, "The webhook was turned off.");
    return { kind: "done" };
  }
  // Checked again at send time: the rules may have tightened since the webhook was saved.
  const problem = webhookUrlProblem(row.url, env.APP_ORIGIN);
  if (problem) {
    await finish(env.DB, row.id, "dead", row.attempts, null, problem);
    return { kind: "done" };
  }

  const attempts = row.attempts + 1;
  const secret = await openSecret(env.AUTH_SECRET, WEBHOOK_SECRET_PURPOSE, row.secret_encrypted);
  let status: number | null = null;
  let error = "";
  try {
    const res = await fetcher(row.url, {
      method: "POST",
      // Never follow a redirect: it could send the signed body somewhere the Admin didn't choose.
      redirect: "manual",
      signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: {
        "Content-Type": "application/json",
        "User-Agent": "LiteCRM-Webhooks/1",
        "X-Webhook-Id": row.id,
        "X-Webhook-Event": row.event,
        "X-Signature": await signatureHeader(secret, row.payload, Math.floor(Date.now() / 1000)),
      },
      body: row.payload,
    });
    status = res.status;
    // Drain so the connection is released; the receiver's body isn't kept (it could hold anything).
    await res.body?.cancel();
    if (res.ok) {
      await finish(env.DB, row.id, "delivered", attempts, status, "");
      return { kind: "done" };
    }
    error = `The receiver answered ${status}.`;
  } catch (e) {
    error = e instanceof Error && e.name === "TimeoutError" ? "No answer within 10 seconds." : "Couldn't connect to the receiver.";
  }

  // 410 Gone is the receiver saying it will never want these again.
  const delay = status === 410 ? undefined : RETRY_DELAYS_SECONDS[attempts - 1];
  if (delay === undefined) {
    await finish(env.DB, row.id, "dead", attempts, status, status === 410 ? "The receiver answered 410 Gone." : error);
    return { kind: "done" };
  }
  const next = new Date(Date.now() + delay * 1000).toISOString();
  await env.DB.prepare(
    "UPDATE webhook_deliveries SET status = 'retrying', attempts = ?, last_status = ?, last_error = ?, next_attempt_at = ?, updated_at = ? WHERE id = ?",
  )
    .bind(attempts, status, error, next, nowIso(), row.id)
    .run();
  return { kind: "retry", delaySeconds: delay };
}

/** A delivery whose job kept throwing (bad data, a bug) and ended in the dead-letter queue. */
export async function markDeliveryDead(env: Env, deliveryId: string): Promise<void> {
  const at = nowIso();
  await env.DB.prepare(
    "UPDATE webhook_deliveries SET status = 'dead', last_error = 'Delivery failed repeatedly and was stopped.', next_attempt_at = NULL, updated_at = ? WHERE id = ? AND status != 'delivered'",
  )
    .bind(at, deliveryId)
    .run();
}
