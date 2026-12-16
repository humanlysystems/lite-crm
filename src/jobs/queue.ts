import type { WebhookDeliverJob } from "../events";
import { type EmailReceivedJob, processEmail } from "../intake/email-intake";
import { CLAIM_HELD_RETRY_SECONDS, type InvoiceDeliverJob, deliverInvoice, failDeadDeliveryJob } from "../invoices/send";
import type { ApprovalNotifyJob } from "../invoices/approvals";
import { type DocumentJob, completeDocument, prepareSentDocument, remindAndExpireDocuments } from "../documents/flow";
import { type LeadAssignedJob, type LeadsAssignedJob, type LeadTeamOwnerChangedJob, remindDueTasks, sendInvoiceApproval, sendLeadAssigned, sendLeadsAssigned, sendLeadTeamOwnerChanged } from "../notify";
import { writeBackup } from "../backups/create";
import { runningRestore } from "../backups/read-only";
import { NOT_RESTORED, finish, runRestore } from "../backups/restore";
import { runScheduledBackups } from "../backups/schedule";
import { type MailboxSyncJob, syncMailbox } from "../email-sync/sync";
import { cleanUp } from "./cleanup";
import { reconcileInvoices } from "./invoice-reconciler";
import { deliverWebhook, markDeliveryDead } from "./webhook-delivery";

/** Settings › Backups: Back up now, and a restore (src/routes/backups.ts). */
export type BackupJob = { type: "backup.create"; backupId: string } | { type: "backup.restore"; restoreId: string };

/** Every message on the JOBS queue. */
export type Job = EmailReceivedJob | WebhookDeliverJob | LeadAssignedJob | LeadsAssignedJob | LeadTeamOwnerChangedJob | InvoiceDeliverJob | ApprovalNotifyJob | DocumentJob | BackupJob | MailboxSyncJob;

/** How long a job waits while a restore runs; restores take about a minute. */
const RESTORE_WAIT_SECONDS = 60;

/** Must match max_retries of the jobs queue in wrangler.jsonc. */
export const JOB_MAX_RETRIES = 5;

/** How long a job that ran out of retries while a restore held it waits before it is queued again. */
const RESTORE_REQUEUE_SECONDS = 300;

/** Must match the dead-letter queue name in wrangler.jsonc. */
export const DEAD_LETTER_QUEUE = "lite-crm-jobs-dlq";

function logError(job: string | undefined, attempt: number, error: unknown) {
  // No personal data in logs: the job type and error message only.
  console.error(JSON.stringify({ level: "error", job, attempt, message: error instanceof Error ? error.message : String(error) }));
}

async function runJob(env: Env, message: Message<Job>): Promise<void> {
  const job = message.body;
  switch (job.type) {
    case "email.received": {
      const outcome = await processEmail(env, job);
      console.log(JSON.stringify({ level: "info", job: job.type, outcome: outcome.kind, ...(outcome.kind === "ignored" ? { reason: outcome.reason } : {}) }));
      message.ack();
      return;
    }
    case "webhook.deliver": {
      // A failed attempt is not an error: the delivery row records it and the message comes back after the
      // planned delay. Only a throw (a bug, D1 down) uses the queue's own retries and, at the end, the DLQ.
      const result = await deliverWebhook(env, job);
      if (result.kind === "retry") message.retry({ delaySeconds: result.delaySeconds });
      else message.ack();
      return;
    }
    case "notify.lead_assigned":
      await sendLeadAssigned(env, job);
      message.ack();
      return;
    case "notify.leads_assigned":
      await sendLeadsAssigned(env, job);
      message.ack();
      return;
    case "notify.lead_team_owner_changed":
      await sendLeadTeamOwnerChanged(env, job);
      message.ack();
      return;
    case "notify.invoice_approval":
      await sendInvoiceApproval(env, job);
      message.ack();
      return;
    case "invoice.deliver": {
      // Never throws on a failed send: the invoice records it and the app offers a retry. Asks to come back later
      // only while another consumer holds a live claim on the delivery, so a crashed holder's work is picked up
      // once its claim is stale instead of being dropped.
      const outcome = await deliverInvoice(env, job);
      if (outcome.kind === "retry") message.retry({ delaySeconds: outcome.delaySeconds });
      else message.ack();
      return;
    }
    case "document.sent":
      // Throws when Browser Run fails, so the queue retries it; Remind in the app also re-queues it.
      await prepareSentDocument(env, job.documentId);
      message.ack();
      return;
    case "document.complete":
      await completeDocument(env, job.documentId);
      message.ack();
      return;
    case "backup.create":
      // A failure marks the row failed ("Didn't finish") and is not retried: Back up now can be pressed again.
      await writeBackup(env, job.backupId).catch((error) => logError(job.type, message.attempts, error));
      message.ack();
      return;
    case "backup.restore":
      // Throws only once the data is back and erasing again failed; the retry picks up from there.
      await runRestore(env, job.restoreId);
      message.ack();
      return;
    case "email_sync.mailbox":
      // Not retried: the cron queues the next run five minutes later, and that one starts where this one stopped.
      await syncMailbox(env, job.mailboxId).then(
        (logged) => console.log(JSON.stringify({ level: "info", job: job.type, logged })),
        (error) => logError(job.type, message.attempts, error),
      );
      message.ack();
      return;
    default:
      // An unknown job from a newer or older version of the code: drop it rather than retrying forever.
      console.warn(JSON.stringify({ level: "warn", job: (job as { type?: string }).type, message: "unknown job type" }));
      message.ack();
  }
}

/**
 * The Worker's queue() entry for both queues. Each message is acked or retried on its own, so one bad
 * message never holds up the rest of the batch.
 */
export async function handleJobs(batch: MessageBatch<Job>, env: Env): Promise<void> {
  if (batch.queue === DEAD_LETTER_QUEUE) return handleDeadLetters(batch, env);
  // During a restore a job's writes would be undone by it, and its emails would describe records about to change.
  // Every job but the backups' own waits and comes back.
  // If the check itself fails (D1 down), each job runs, fails on its own and is retried as usual.
  const restoring = await runningRestore(env.DB).then((r) => r !== null, () => false);
  for (const message of batch.messages) {
    // A mailbox sync is not kept: the cron queues the next run once the restore is over.
    if (restoring && message.body?.type === "email_sync.mailbox") {
      message.ack();
      continue;
    }
    if (restoring && !message.body?.type?.startsWith("backup.")) {
      // A retry uses up one of the job's retries, and the pause can outlast them: on its last one, a fresh copy
      // goes back on the queue instead, so the job never reaches the dead-letter queue for waiting.
      if (message.attempts >= JOB_MAX_RETRIES) {
        // If the copy can't be sent, the message is retried and reaches the dead-letter queue, which sends it back.
        await env.JOBS.send(message.body, { delaySeconds: RESTORE_WAIT_SECONDS }).then(
          () => message.ack(),
          () => message.retry({ delaySeconds: RESTORE_WAIT_SECONDS }),
        );
      } else message.retry({ delaySeconds: RESTORE_WAIT_SECONDS });
      continue;
    }
    try {
      await runJob(env, message);
    } catch (error) {
      logError(message.body?.type, message.attempts, error);
      message.retry({ delaySeconds: Math.min(300, 10 * 2 ** message.attempts) });
    }
  }
}

/**
 * Messages that threw on every try. A webhook delivery is marked dead so the Admin sees it and can replay it; an
 * invoice email's delivery is marked failed so the invoice shows Email again; anything else is logged (an email
 * job's raw message is still in R2) and acked.
 */
async function handleDeadLetters(batch: MessageBatch<Job>, env: Env): Promise<void> {
  // A job that only waited out a restore (each wait uses one of its retries) goes back on the queue, whole: the
  // pause lasts until erasing again works, which can be longer than the retries cover.
  // When the check itself fails, the jobs are handled as dead letters as before: holding them on an unknown state
  // could loop them forever.
  const restoring = await runningRestore(env.DB).then((r) => r !== null, () => false);
  for (const message of batch.messages) {
    try {
      const job = message.body;
      if (restoring && !job?.type?.startsWith("backup.") && job?.type !== "email_sync.mailbox") {
        await env.JOBS.send(job, { delaySeconds: RESTORE_REQUEUE_SECONDS });
        message.ack();
        continue;
      }
      if (job?.type === "webhook.deliver") await markDeliveryDead(env, job.deliveryId);
      else if (job?.type === "backup.restore") await giveUpRestore(env, job.restoreId);
      else if (job?.type === "invoice.deliver") {
        // A live claim means a duplicate of this job may be mailing right now: look again once it is stale. If the
        // dead-letter retries run out first, the reconciler's backstop still fails the delivery.
        if ((await failDeadDeliveryJob(env, job)) === "held") {
          message.retry({ delaySeconds: CLAIM_HELD_RETRY_SECONDS });
          continue;
        }
      } else logError(job?.type, message.attempts, new Error("job gave up after its retries"));
      message.ack();
    } catch (error) {
      logError(message.body?.type, message.attempts, error);
      message.retry();
    }
  }
}

/**
 * The cron (every 15 minutes): task reminders, document reminders and expiry, repairs to invoice sends a failure
 * left unfinished, cleanup, then the nightly backup and deleting expired ones. One failing never stops the rest.
 */
export async function handleSchedule(env: Env, now = new Date()): Promise<void> {
  // While a restore runs only the backups step runs: the others write records the restore would undo.
  const restoring = await runningRestore(env.DB, now).then((r) => r !== null, () => false);
  const steps: Array<[string, () => Promise<unknown>]> = [
    ["remindDueTasks", () => remindDueTasks(env, now)],
    ["remindAndExpireDocuments", () => remindAndExpireDocuments(env, now)],
    ["reconcileInvoices", () => reconcileInvoices(env, now)],
    ["cleanUp", () => cleanUp(env.DB, now)],
    ["backups", () => runScheduledBackups(env, now)],
  ];
  for (const [name, run] of steps) {
    if (restoring && name !== "backups") continue;
    try {
      console.log(JSON.stringify({ level: "info", cron: name, result: await run() }));
    } catch (error) {
      logError(`cron.${name}`, 0, error);
    }
  }
}

/**
 * A restore job that threw on every try. Before its data went back nothing changed, and it is marked failed. After,
 * it stays 'restored', and paused: the cron keeps erasing again until that works (finishRestored), since lifting the
 * pause would show erased people's restored records.
 */
async function giveUpRestore(env: Env, restoreId: string): Promise<void> {
  const restore = await env.DB.prepare("SELECT id, backup_id, started_by, status, detail FROM backup_restores WHERE id = ?")
    .bind(restoreId)
    .first<{ id: string; backup_id: string; started_by: string; status: string; detail: string }>();
  if (restore?.status !== "running") return;
  await finish(env.DB, restore, "failed", { ...JSON.parse(restore.detail), error: NOT_RESTORED });
}
