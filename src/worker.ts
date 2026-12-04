import { app } from "./app";
import { receiveEmail } from "./intake/email-intake";
import { type Job, handleJobs } from "./jobs/queue";

export default {
  fetch: app.fetch,
  email: (message, env) => receiveEmail(message, env),
  queue: (batch, env) => handleJobs(batch as MessageBatch<Job>, env),
} satisfies ExportedHandler<Env, Job>;
