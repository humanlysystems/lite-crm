import { app } from "./app";
import { receiveEmail } from "./intake/email-intake";
import { queueMailboxSyncsUnlessRestoring } from "./email-sync/sync";
import { type Job, handleJobs, handleSchedule } from "./jobs/queue";

/** Must match the second cron in wrangler.jsonc: email sync runs every 5 minutes, the rest every 15. */
const EMAIL_SYNC_CRON = "*/5 * * * *";

export default {
  fetch: app.fetch,
  email: (message, env) => receiveEmail(message, env),
  queue: (batch, env) => handleJobs(batch as MessageBatch<Job>, env),
  scheduled: (controller, env, ctx) =>
    ctx.waitUntil(controller.cron === EMAIL_SYNC_CRON ? queueMailboxSyncsUnlessRestoring(env) : handleSchedule(env, new Date(controller.scheduledTime))),
} satisfies ExportedHandler<Env, Job>;
