import { app } from "./app";
import { receiveEmail } from "./intake/email-intake";
import { type Job, handleJobs, handleSchedule } from "./jobs/queue";

export default {
  fetch: app.fetch,
  email: (message, env) => receiveEmail(message, env),
  queue: (batch, env) => handleJobs(batch as MessageBatch<Job>, env),
  scheduled: (controller, env, ctx) => ctx.waitUntil(handleSchedule(env, new Date(controller.scheduledTime))),
} satisfies ExportedHandler<Env, Job>;
