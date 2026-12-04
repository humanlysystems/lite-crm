import { type EmailReceivedJob, processEmail } from "../intake/email-intake";

/** Every message on the JOBS queue. Plan 6 adds webhook deliveries and notification email. */
export type Job = EmailReceivedJob;

/**
 * The Worker's queue() entry. Each message is acked or retried on its own, so one bad message never holds up
 * the rest of the batch. After max_retries (wrangler.jsonc) a message is dropped; Plan 6 adds the dead-letter queue.
 */
export async function handleJobs(batch: MessageBatch<Job>, env: Env): Promise<void> {
  for (const message of batch.messages) {
    try {
      const job = message.body;
      if (job.type === "email.received") {
        const outcome = await processEmail(env, job);
        console.log(JSON.stringify({ level: "info", job: job.type, outcome: outcome.kind, ...(outcome.kind === "ignored" ? { reason: outcome.reason } : {}) }));
      }
      message.ack();
    } catch (error) {
      // No personal data in logs: the job type and error message only.
      console.error(JSON.stringify({ level: "error", job: message.body?.type, attempt: message.attempts, message: error instanceof Error ? error.message : String(error) }));
      message.retry({ delaySeconds: Math.min(300, 10 * 2 ** message.attempts) });
    }
  }
}
