import { beforeEach, describe, expect, it, vi } from "vitest";
import { sendApprovedInvoice, submitForApproval } from "../src/invoices/approvals";
import {
  CLAIM_HELD_RETRY_SECONDS,
  CLAIM_STALE_AFTER_MS,
  DELIVERY_JOB_GAVE_UP,
  SENT_NOT_QUEUED,
  SENT_NOT_SHOWN,
  SendCommittedError,
  deliverCommittedSend,
  sentEventId,
} from "../src/invoices/send";
import { type InvoiceRow, invoiceJson, loadLines } from "../src/invoices/repo";
import { DELIVERY_BACKSTOP_AFTER_MS, DELIVERY_STALE_AFTER_MS, OWED_EVENT_AFTER_MS, STRANDED_APPROVAL_AFTER_MS, reconcileInvoices } from "../src/jobs/invoice-reconciler";
import { DEAD_LETTER_QUEUE, type Job, handleJobs, handleSchedule } from "../src/jobs/queue";
import { AppError } from "../src/lib/errors";
import { MINUTE } from "../src/lib/time";
import { json, sessionAs } from "./helpers";
import { type Err, type Invoice, draftBody, newInvoice, runJobs, wonDeal } from "./invoice-fixtures";

// The cron's invoice reconciler (src/jobs/invoice-reconciler.ts). Each test builds the state a run of failures
// would leave, then checks that one reconciler run repairs it and leaves live work alone.

const RECEIVER = "https://hooks.acme.example/crm";
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();

async function setting(env: Env, key: string, value: string | null) {
  if (value === null) await env.DB.prepare("DELETE FROM settings WHERE key = ?").bind(key).run();
  else
    await env.DB.prepare("INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .bind(key, value, new Date().toISOString())
      .run();
}

const send = (env: Env, cookie: string, inv: { id: string; version: number }) => json<{ invoice: Invoice } & Err>(env, cookie, "POST", `/api/invoices/${inv.id}/send`, { version: inv.version });

/** An Env whose D1 throws on any statement `fails` matches; every other call goes to the real database. */
function failingDb(env: Env, fails: (sql: string) => boolean, overrides: Partial<Env> = {}): Env {
  const DB = new Proxy(env.DB, {
    get(target, key) {
      if (key === "prepare") {
        return (sql: string) => {
          if (fails(sql)) throw new Error("database unavailable");
          return target.prepare(sql);
        };
      }
      const value = Reflect.get(target, key);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return { ...env, ...overrides, DB };
}

/**
 * An Env whose stranded-approval selection (findStrandedApprovals) runs `race` once, after reading its rows and
 * before the reconciler acts on them: the window in which a person can still change the invoice.
 */
function afterSelection(env: Env, race: () => Promise<void>): Env {
  let raced = false;
  const DB = new Proxy(env.DB, {
    get(target, key) {
      if (key === "prepare") {
        return (sql: string) => {
          const statement = target.prepare(sql);
          if (!sql.includes("JOIN route_recipients last")) return statement;
          return {
            bind: (...values: unknown[]) => ({
              all: async () => {
                const selected = await statement.bind(...values).all();
                if (!raced) {
                  raced = true;
                  await race();
                }
                return selected;
              },
            }),
          };
        };
      }
      const value = Reflect.get(target, key);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return { ...env, DB };
}

/**
 * An Env whose first read of an invoice's approval route (loadRoute) runs `race` before it executes: the window in
 * approveInvoice between reading the invoice and reading its route.
 */
function beforeRouteRead(env: Env, race: () => Promise<void>): Env {
  let raced = false;
  const DB = new Proxy(env.DB, {
    get(target, key) {
      if (key === "prepare") {
        return (sql: string) => {
          const statement = target.prepare(sql);
          if (!sql.includes("FROM route_recipients WHERE subject_type = 'invoice' AND subject_id = ? ORDER BY step")) return statement;
          return {
            bind: (...values: unknown[]) => ({
              all: async () => {
                if (!raced) {
                  raced = true;
                  await race();
                }
                return statement.bind(...values).all();
              },
            }),
          };
        };
      }
      const value = Reflect.get(target, key);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return { ...env, DB };
}

/** An Env whose first D1 batch runs `race` before it executes: a concurrent request committing first. */
function beforeBatch(env: Env, race: () => Promise<void>): Env {
  let raced = false;
  const DB = new Proxy(env.DB, {
    get(target, key) {
      if (key === "batch") {
        return async (statements: D1PreparedStatement[]) => {
          if (!raced) {
            raced = true;
            await race();
          }
          return target.batch(statements);
        };
      }
      const value = Reflect.get(target, key);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return { ...env, DB };
}

/** An Env whose first delivery claim runs `race` before it executes: the window between a job's link check and its claim. */
function beforeClaim(env: Env, race: () => Promise<void>): Env {
  let raced = false;
  const DB = new Proxy(env.DB, {
    get(target, key) {
      if (key === "prepare") {
        return (sql: string) => {
          const statement = target.prepare(sql);
          if (!sql.includes("SET delivery_claim_id = ?, delivery_claimed_at = ?")) return statement;
          return {
            bind: (...values: unknown[]) => ({
              run: async () => {
                if (!raced) {
                  raced = true;
                  await race();
                }
                return statement.bind(...values).run();
              },
            }),
          };
        };
      }
      const value = Reflect.get(target, key);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return { ...env, DB };
}

/** As a consumer that claimed the delivery at `claimedAt` and then died (or is still working) leaves it. */
const holdClaim = (env: Env, id: string, claimedAt: string) =>
  env.DB.prepare("UPDATE invoices SET delivery_claim_id = 'another-consumer', delivery_claimed_at = ? WHERE id = ?").bind(claimedAt, id).run();

const claimOf = (env: Env, id: string) => env.DB.prepare("SELECT delivery_claim_id, delivery_claimed_at FROM invoices WHERE id = ?").bind(id).first();

/** Runs one delivery message through the JOBS consumer and reports whether it was acked or asked to come back. */
async function consumeOnce(env: Env, job: Job): Promise<{ acked: boolean; retryDelaySeconds: number | null }> {
  const outcome = { acked: false, retryDelaySeconds: null as number | null };
  const message = {
    id: "m",
    body: job,
    attempts: 1,
    timestamp: new Date(),
    ack: () => void (outcome.acked = true),
    retry: (options?: { delaySeconds?: number }) => void (outcome.retryDelaySeconds = options?.delaySeconds ?? 0),
  };
  await handleJobs({ queue: "lite-crm-jobs", messages: [message], ackAll() {}, retryAll() {} } as unknown as MessageBatch<Job>, env);
  return outcome;
}

const invoiceRow = (env: Env, id: string) =>
  env.DB.prepare("SELECT status, number, delivery_status, delivery_error, sent_event_owed FROM invoices WHERE id = ?").bind(id).first<{
    status: string;
    number: string | null;
    delivery_status: string | null;
    delivery_error: string;
    sent_event_owed: number;
  }>();

const sentEventDeliveries = (env: Env, invoiceId: string) =>
  env.DB.prepare("SELECT event_id FROM webhook_deliveries WHERE event = 'invoice.sent' AND event_id = ?").bind(sentEventId(invoiceId)).all<{ event_id: string }>();

// Approval is a workspace setting and webhooks are workspace-wide: each test starts with neither.
beforeEach(async () => {
  const { env } = await sessionAs("viewer");
  await setting(env, "invoice_approval", null);
  await env.DB.prepare("UPDATE webhooks SET active = 0, archived_at = '2026-01-01T00:00:00.000Z' WHERE archived_at IS NULL").run();
});

describe("stale deliveries", () => {
  it("marks a delivery pending past the window as failed, so Email again shows, and leaves a recent one alone", async () => {
    const { env, cookie, user, jobs, sent } = await sessionAs("admin");
    const stale = await newInvoice(env, cookie, (await wonDeal(env, user.id)).dealId);
    const recent = await newInvoice(env, cookie, (await wonDeal(env, user.id)).dealId);
    expect((await send(env, cookie, stale)).body.invoice.deliveryStatus).toBe("pending");
    expect((await send(env, cookie, recent)).body.invoice.deliveryStatus).toBe("pending");
    // The stale one's job never reached the queue (no queued mark for its link), and it went pending long ago.
    await env.DB.prepare("UPDATE invoices SET delivery_pending_since = ?, delivery_queued_at = NULL WHERE id = ?").bind(ago(DELIVERY_STALE_AFTER_MS + MINUTE), stale.id).run();
    await env.DB.prepare("UPDATE invoices SET delivery_pending_since = ?, delivery_queued_at = NULL WHERE id = ?").bind(ago(DELIVERY_STALE_AFTER_MS - 5 * MINUTE), recent.id).run();

    const result = await reconcileInvoices(env);
    expect(result.deliveriesMarkedFailed).toBeGreaterThanOrEqual(1);
    expect(await invoiceRow(env, stale.id)).toMatchObject({ status: "sent", delivery_status: "failed", delivery_error: "The email could not be queued" });
    expect(await invoiceRow(env, recent.id)).toMatchObject({ delivery_status: "pending" });

    // Not re-sent by the reconciler, and a late copy of the given-up job doesn't email the customer either.
    const staleJob = jobs.filter((j) => j.type === "invoice.deliver" && j.invoiceId === stale.id);
    jobs.splice(0, jobs.length, ...staleJob);
    const before = sent.length;
    await runJobs(env, jobs);
    expect(sent.length).toBe(before);
    expect(await invoiceRow(env, stale.id)).toMatchObject({ delivery_status: "failed" });
  });

  it("leaves a queued delivery alone however long the queue holds it, and its job still delivers", async () => {
    const { env, cookie, user, jobs, sent } = await sessionAs("admin");
    const inv = await newInvoice(env, cookie, (await wonDeal(env, user.id)).dealId);
    expect((await send(env, cookie, inv)).body.invoice.deliveryStatus).toBe("pending");
    const queuedAt = await env.DB.prepare("SELECT delivery_queued_at FROM invoices WHERE id = ?").bind(inv.id).first<{ delivery_queued_at: string | null }>();
    expect(queuedAt!.delivery_queued_at).not.toBeNull();
    // The queue is paused or backlogged: the job sits there well past the window.
    await env.DB.prepare("UPDATE invoices SET delivery_pending_since = ? WHERE id = ?").bind(ago(DELIVERY_STALE_AFTER_MS * 10), inv.id).run();

    await reconcileInvoices(env);
    expect(await invoiceRow(env, inv.id)).toMatchObject({ delivery_status: "pending" });

    const job = jobs.find((j) => j.type === "invoice.deliver" && j.invoiceId === inv.id)!;
    const before = sent.length;
    await runJobs(env, [job]);
    expect(sent.length).toBe(before + 1);
    expect(await invoiceRow(env, inv.id)).toMatchObject({ delivery_status: "sent" });
  });

  it("records the queued mark before the queue accepts the job, so an accepted job is never timed out", async () => {
    const { env, cookie, user } = await sessionAs("admin");
    const inv = await newInvoice(env, cookie, (await wonDeal(env, user.id)).dealId);
    // The queue looks at the invoice at the moment it is handed the job: the mark is already there.
    const marksSeenByQueue: (string | null)[] = [];
    const inspectingQueue = {
      send: async () => {
        const row = await env.DB.prepare("SELECT delivery_queued_at FROM invoices WHERE id = ?").bind(inv.id).first<{ delivery_queued_at: string | null }>();
        marksSeenByQueue.push(row!.delivery_queued_at);
      },
      sendBatch: async () => undefined,
    } as unknown as Queue;
    expect((await send({ ...env, JOBS: inspectingQueue }, cookie, inv)).status).toBe(200);
    expect(marksSeenByQueue).toHaveLength(1);
    expect(marksSeenByQueue[0]).not.toBeNull();
  });

  it("drops a stale job that arrives after Email again, and the new job delivers", async () => {
    const { env, cookie, user, jobs, sent } = await sessionAs("admin");
    const inv = await newInvoice(env, cookie, (await wonDeal(env, user.id)).dealId);
    expect((await send(env, cookie, inv)).body.invoice.deliveryStatus).toBe("pending");
    // The first job's queued mark was never recorded, so the reconciler gives up on it; then someone presses
    // Email again, and the first job turns up after all.
    const staleJob = jobs.find((j) => j.type === "invoice.deliver" && j.invoiceId === inv.id)!;
    jobs.length = 0;
    await env.DB.prepare("UPDATE invoices SET delivery_pending_since = ?, delivery_queued_at = NULL WHERE id = ?").bind(ago(DELIVERY_STALE_AFTER_MS + MINUTE), inv.id).run();
    await reconcileInvoices(env);
    expect((await json(env, cookie, "POST", `/api/invoices/${inv.id}/resend`)).status).toBe(200);
    const freshJob = jobs.find((j) => j.type === "invoice.deliver" && j.invoiceId === inv.id)!;
    expect(freshJob).toBeDefined();
    jobs.length = 0;

    const before = sent.length;
    await runJobs(env, [staleJob]);
    expect(sent.length).toBe(before);
    expect(await invoiceRow(env, inv.id)).toMatchObject({ delivery_status: "pending" });

    await runJobs(env, [freshJob]);
    expect(sent.length).toBe(before + 1);
    const freshToken = (freshJob as { viewToken: string }).viewToken;
    expect(JSON.stringify(sent.at(-1))).toContain(`/i/${freshToken}`);
    expect(await invoiceRow(env, inv.id)).toMatchObject({ delivery_status: "sent" });
  });

  it("runs from the cron", async () => {
    const { env, cookie, user } = await sessionAs("admin");
    const inv = await newInvoice(env, cookie, (await wonDeal(env, user.id)).dealId);
    await send(env, cookie, inv);
    await env.DB.prepare("UPDATE invoices SET delivery_pending_since = ?, delivery_queued_at = NULL WHERE id = ?").bind(ago(DELIVERY_STALE_AFTER_MS + MINUTE), inv.id).run();
    await handleSchedule(env);
    expect(await invoiceRow(env, inv.id)).toMatchObject({ delivery_status: "failed" });
  });
});

describe("stranded final approvals", () => {
  /** An invoice awaiting approval whose only step was approved `approvedAgo` ago, with no send after it. */
  async function strandedApproval(approvedAgo: number) {
    const submitter = await sessionAs("sales", { name: "Sam Sales" });
    const approver = await sessionAs("accounts", { name: "Nadia Saleh" });
    await submitter.env.DB.prepare("UPDATE users SET can_approve_invoices = 1 WHERE id = ?").bind(approver.user.id).run();
    await setting(submitter.env, "invoice_approval", JSON.stringify({ mode: "all", thresholds: {}, steps: [] }));
    const inv = await newInvoice(submitter.env, submitter.cookie, (await wonDeal(submitter.env, submitter.user.id)).dealId);
    expect((await send(submitter.env, submitter.cookie, inv)).body.invoice.status).toBe("awaiting_approval");
    // The approval was recorded; the request then failed before (and while recovering from) the send.
    await submitter.env.DB.prepare("UPDATE route_recipients SET status = 'approved', acted_by = ?, acted_at = ? WHERE subject_type = 'invoice' AND subject_id = ? AND status = 'waiting'")
      .bind(approver.user.id, ago(approvedAgo), inv.id)
      .run();
    submitter.jobs.length = 0;
    return { ...submitter, approver, inv };
  }

  it("sends it as the last approver, numbered, with its email queued", async () => {
    const { env, inv, jobs } = await strandedApproval(STRANDED_APPROVAL_AFTER_MS + MINUTE);
    const result = await reconcileInvoices(env);
    expect(result.approvalsSent).toBeGreaterThanOrEqual(1);
    const row = await invoiceRow(env, inv.id);
    expect(row).toMatchObject({ status: "sent", delivery_status: "pending" });
    expect(row!.number).toMatch(/^INV-\d{4}$/);
    expect(jobs.some((j) => j.type === "invoice.deliver" && j.invoiceId === inv.id)).toBe(true);
    const snapshot = await env.DB.prepare("SELECT snapshot FROM invoices WHERE id = ?").bind(inv.id).first<{ snapshot: string }>();
    expect(JSON.parse(snapshot!.snapshot).approvedBy).toMatchObject({ name: "Nadia Saleh" });
  });

  it("returns it to draft with the refusal audited and the submitter told, when Send refuses", async () => {
    const { env, inv, jobs, user } = await strandedApproval(STRANDED_APPROVAL_AFTER_MS + MINUTE);
    // A readiness refusal: the draft lost its lines.
    await env.DB.prepare("DELETE FROM invoice_lines WHERE invoice_id = ?").bind(inv.id).run();

    const result = await reconcileInvoices(env);
    expect(result.approvalsReturnedToDraft).toBeGreaterThanOrEqual(1);
    expect(await invoiceRow(env, inv.id)).toMatchObject({ status: "draft", number: null });
    const audit = await env.DB.prepare("SELECT detail FROM audit_log WHERE action = 'invoice.send_refused' AND object_id = ?").bind(inv.id).all<{ detail: string }>();
    expect(audit.results.map((r) => JSON.parse(r.detail))).toEqual([{ code: "no_lines" }]);
    expect(jobs).toContainEqual(expect.objectContaining({ type: "notify.invoice_approval", invoiceId: inv.id, event: "returned", userIds: [user.id] }));
  });

  it.each([
    ["a database hiccup", () => new Error("D1_ERROR: network connection lost")],
    ["numbering contention", () => new AppError(409, "busy", "Too many invoices are being sent at once. Try again.")],
  ])("keeps the approvals when Send fails for a passing reason (%s), and the next run sends it", async (_reason, failure) => {
    const { env, inv, approver } = await strandedApproval(STRANDED_APPROVAL_AFTER_MS + MINUTE);
    const approvedVersion = (await env.DB.prepare("SELECT version FROM invoices WHERE id = ?").bind(inv.id).first<{ version: number }>())!.version;
    // The first read of the invoice's lines fails once, for a reason a retry gets past; everything after works.
    let failNextLinesRead = true;
    const flakyDb = new Proxy(env.DB, {
      get(target, property, receiver) {
        if (property === "prepare") {
          return (sql: string) => {
            if (failNextLinesRead && sql.includes("invoice_lines")) {
              failNextLinesRead = false;
              throw failure();
            }
            return target.prepare(sql);
          };
        }
        const value = Reflect.get(target, property, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const flakyEnv = { ...env, DB: flakyDb };
    await expect(sendApprovedInvoice(flakyEnv, inv.id, approvedVersion, { id: approver.user.id, name: "Nadia Saleh", email: "nadia@example.com" }, ago(MINUTE))).rejects.toThrow(failure().message);
    expect(failNextLinesRead).toBe(false);
    expect(await invoiceRow(env, inv.id)).toMatchObject({ status: "awaiting_approval", number: null });
    const refused = await env.DB.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'invoice.send_refused' AND object_id = ?").bind(inv.id).first<{ n: number }>();
    expect(refused!.n).toBe(0);

    await reconcileInvoices(env);
    expect(await invoiceRow(env, inv.id)).toMatchObject({ status: "sent" });
  });

  it("sends nothing when the submitter withdraws, edits and resubmits between selection and send", async () => {
    const { env, cookie, inv, jobs } = await strandedApproval(STRANDED_APPROVAL_AFTER_MS + MINUTE);
    // Right after the reconciler has selected the stranded invoice, the submitter takes it back, changes it and
    // sends it for approval again: a new route, waiting for approvals nobody has given.
    const resubmitted = { done: false };
    const racing = afterSelection(env, async () => {
      const withdrawn = await json<{ invoice: Invoice }>(env, cookie, "POST", `/api/invoices/${inv.id}/withdraw`);
      expect(withdrawn.status).toBe(200);
      const edited = await json<{ invoice: Invoice }>(env, cookie, "PUT", `/api/invoices/${inv.id}`, draftBody(withdrawn.body.invoice, { notes: "Changed after approval." }));
      expect(edited.status).toBe(200);
      expect((await send(env, cookie, edited.body.invoice)).body.invoice.status).toBe("awaiting_approval");
      resubmitted.done = true;
    });

    const result = await reconcileInvoices(racing);
    expect(resubmitted.done).toBe(true);
    expect(result.approvalsSent).toBe(0);
    expect(await invoiceRow(env, inv.id)).toMatchObject({ status: "awaiting_approval", number: null, delivery_status: null });
    expect(jobs.some((j) => j.type === "invoice.deliver")).toBe(false);
    // The new route is untouched: its step still waits, and nothing was returned or cancelled by the reconciler.
    const route = await env.DB.prepare("SELECT status FROM route_recipients WHERE subject_type = 'invoice' AND subject_id = ? ORDER BY created_at, status").bind(inv.id).all<{ status: string }>();
    expect(route.results.map((r) => r.status).sort()).toEqual(["approved", "waiting"]);
    const refused = await env.DB.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'invoice.send_refused' AND object_id = ?").bind(inv.id).first<{ n: number }>();
    expect(refused!.n).toBe(0);
  });

  it("never sends a resubmitted revision under the approval of the route before it", async () => {
    const { env, cookie, inv, approver, jobs } = await strandedApproval(STRANDED_APPROVAL_AFTER_MS + MINUTE);
    const approvedVersion = (await env.DB.prepare("SELECT version FROM invoices WHERE id = ?").bind(inv.id).first<{ version: number }>())!.version;
    const withdrawn = await json<{ invoice: Invoice }>(env, cookie, "POST", `/api/invoices/${inv.id}/withdraw`);
    const edited = await json<{ invoice: Invoice }>(env, cookie, "PUT", `/api/invoices/${inv.id}`, draftBody(withdrawn.body.invoice, { notes: "Changed after approval." }));
    expect((await send(env, cookie, edited.body.invoice)).body.invoice.status).toBe("awaiting_approval");
    // Even once the new route has no step waiting, the old approval's version no longer matches.
    await env.DB.prepare("UPDATE route_recipients SET status = 'approved', acted_by = ?, acted_at = ? WHERE subject_type = 'invoice' AND subject_id = ? AND status = 'waiting'")
      .bind(approver.user.id, new Date().toISOString(), inv.id)
      .run();

    const after = await sendApprovedInvoice(env, inv.id, approvedVersion, { id: approver.user.id, name: "Nadia Saleh", email: "nadia@example.com" }, ago(MINUTE));
    expect(after).toMatchObject({ status: "awaiting_approval", number: null });
    expect(jobs.some((j) => j.type === "invoice.deliver")).toBe(false);
  });

  it("sends nothing after two racing resubmissions, keeps the winner's route, and never counts an older route's approval", async () => {
    const { env, cookie, user, inv, jobs } = await strandedApproval(STRANDED_APPROVAL_AFTER_MS + MINUTE);
    const withdrawn = await json<{ invoice: Invoice }>(env, cookie, "POST", `/api/invoices/${inv.id}/withdraw`);
    expect(withdrawn.status).toBe(200);
    const draftVersion = withdrawn.body.invoice.version;

    // Both submits read the same draft; the loser's batch runs only after the winner's submit has committed.
    let winner: Awaited<ReturnType<typeof submitForApproval>> | undefined;
    const loserEnv = beforeBatch(env, async () => {
      winner = await submitForApproval(env, inv.id, draftVersion, user.id);
    });
    await expect(submitForApproval(loserEnv, inv.id, draftVersion, user.id)).rejects.toMatchObject({ status: 409, code: "stale" });
    expect(winner).toMatchObject({ status: "awaiting_approval", version: draftVersion + 1 });

    // The winner's route is intact and waiting; the old route's approval is still only history.
    const routeRows = async () =>
      (
        await env.DB.prepare("SELECT status, route_version FROM route_recipients WHERE subject_type = 'invoice' AND subject_id = ? ORDER BY created_at")
          .bind(inv.id)
          .all<{ status: string; route_version: number | null }>()
      ).results;
    const oldVersion = draftVersion - 1;
    expect(await routeRows()).toEqual([
      { status: "approved", route_version: oldVersion },
      { status: "waiting", route_version: draftVersion + 1 },
    ]);
    const submitted = await env.DB.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'invoice.submitted' AND object_id = ?").bind(inv.id).first<{ n: number }>();
    expect(submitted!.n).toBe(2);

    let result = await reconcileInvoices(env);
    expect(result.approvalsSent).toBe(0);
    expect(await invoiceRow(env, inv.id)).toMatchObject({ status: "awaiting_approval", number: null, delivery_status: null });

    // Even a current route lost some other way (cancelled under the invoice) never lets the older approval send it.
    await env.DB.prepare("UPDATE route_recipients SET status = 'cancelled' WHERE subject_type = 'invoice' AND subject_id = ? AND status = 'waiting'").bind(inv.id).run();
    result = await reconcileInvoices(env);
    expect(result.approvalsSent).toBe(0);
    expect(await invoiceRow(env, inv.id)).toMatchObject({ status: "awaiting_approval", number: null, delivery_status: null });
    expect(jobs.some((j) => j.type === "invoice.deliver")).toBe(false);
  });

  it("refuses an approval whose invoice was withdrawn, edited and resubmitted after the approver read it", async () => {
    const submitter = await sessionAs("sales", { name: "Sam Sales" });
    const approver = await sessionAs("accounts", { name: "Nadia Saleh" });
    await submitter.env.DB.prepare("UPDATE users SET can_approve_invoices = 1 WHERE id = ?").bind(approver.user.id).run();
    await setting(submitter.env, "invoice_approval", JSON.stringify({ mode: "all", thresholds: {}, steps: [] }));
    const inv = await newInvoice(submitter.env, submitter.cookie, (await wonDeal(submitter.env, submitter.user.id)).dealId);
    expect((await send(submitter.env, submitter.cookie, inv)).body.invoice.status).toBe("awaiting_approval");
    const { env, cookie, jobs } = submitter;

    // The approval request has read the invoice; before it reads the route, the submitter takes it back, changes it
    // and sends it for approval again. The route it then reads is the replacement's, waiting for "any approver".
    const resubmitted = { version: 0 };
    const racing = beforeRouteRead(approver.env, async () => {
      const withdrawn = await json<{ invoice: Invoice }>(env, cookie, "POST", `/api/invoices/${inv.id}/withdraw`);
      expect(withdrawn.status).toBe(200);
      const edited = await json<{ invoice: Invoice }>(env, cookie, "PUT", `/api/invoices/${inv.id}`, draftBody(withdrawn.body.invoice, { notes: "Changed after it was read." }));
      const again = await send(env, cookie, edited.body.invoice);
      expect(again.body.invoice.status).toBe("awaiting_approval");
      resubmitted.version = again.body.invoice.version;
    });
    const approval = await json<Err>(racing, approver.cookie, "POST", `/api/invoices/${inv.id}/approve`, {});
    expect(resubmitted.version).toBeGreaterThan(0);
    expect(approval.status).toBe(409);
    expect(approval.body.error.code).toBe("stale");

    // The replacement route is untouched, and nothing about the invoice moved.
    const route = await env.DB.prepare("SELECT status, acted_by FROM route_recipients WHERE subject_type = 'invoice' AND subject_id = ? AND route_version = ?")
      .bind(inv.id, resubmitted.version)
      .all<{ status: string; acted_by: string | null }>();
    expect(route.results).toEqual([{ status: "waiting", acted_by: null }]);
    expect(await invoiceRow(env, inv.id)).toMatchObject({ status: "awaiting_approval", number: null, delivery_status: null });
    const approvedAudit = await env.DB.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'invoice.approved' AND object_id = ?").bind(inv.id).first<{ n: number }>();
    expect(approvedAudit!.n).toBe(0);

    // Long after, the reconciler finds no completed route to send (other tests' invoices share the database, so
    // only this invoice is checked).
    jobs.length = 0;
    await reconcileInvoices(env, new Date(Date.now() + STRANDED_APPROVAL_AFTER_MS * 4));
    expect(await invoiceRow(env, inv.id)).toMatchObject({ status: "awaiting_approval", number: null, delivery_status: null });
    expect(jobs.some((j) => j.type === "invoice.deliver" && j.invoiceId === inv.id)).toBe(false);
  });

  it("leaves a just-approved invoice to the request still sending it, and an invoice with a step still waiting", async () => {
    const fresh = await strandedApproval(MINUTE);
    const waiting = await sessionAs("sales");
    await setting(waiting.env, "invoice_approval", JSON.stringify({ mode: "all", thresholds: {}, steps: [] }));
    const open = await newInvoice(waiting.env, waiting.cookie, (await wonDeal(waiting.env, waiting.user.id)).dealId);
    expect((await send(waiting.env, waiting.cookie, open)).body.invoice.status).toBe("awaiting_approval");
    await waiting.env.DB.prepare("UPDATE invoices SET updated_at = ? WHERE id = ?").bind(ago(STRANDED_APPROVAL_AFTER_MS * 4), open.id).run();

    await reconcileInvoices(fresh.env);
    expect(await invoiceRow(fresh.env, fresh.inv.id)).toMatchObject({ status: "awaiting_approval" });
    expect(await invoiceRow(fresh.env, open.id)).toMatchObject({ status: "awaiting_approval" });
  });
});

describe("a new view link while the email is still queued", () => {
  const newLink = (env: Env, cookie: string, id: string) => json<{ url: string } & Err>(env, cookie, "POST", `/api/invoices/${id}/view-link`);

  it("queues a replacement job carrying the new link, which emails the customer; the old job does nothing", async () => {
    const { env, cookie, user, jobs, sent } = await sessionAs("admin");
    const inv = await newInvoice(env, cookie, (await wonDeal(env, user.id)).dealId);
    expect((await send(env, cookie, inv)).body.invoice.deliveryStatus).toBe("pending");
    const oldJob = jobs.find((j) => j.type === "invoice.deliver" && j.invoiceId === inv.id)!;
    jobs.length = 0;

    const res = await newLink(env, cookie, inv.id);
    expect(res.status).toBe(200);
    const replacement = jobs.find((j) => j.type === "invoice.deliver" && j.invoiceId === inv.id)!;
    expect(replacement).toBeDefined();
    const newToken = (replacement as { viewToken: string }).viewToken;
    expect(res.body.url.endsWith(`/i/${newToken}`)).toBe(true);
    // Queued for the new link, so the reconciler leaves it alone even if the queue holds it a long time.
    await env.DB.prepare("UPDATE invoices SET delivery_pending_since = ? WHERE id = ?").bind(ago(DELIVERY_STALE_AFTER_MS * 10), inv.id).run();
    await reconcileInvoices(env);
    expect(await invoiceRow(env, inv.id)).toMatchObject({ delivery_status: "pending" });

    const before = sent.length;
    await runJobs(env, [oldJob]);
    expect(sent.length).toBe(before);
    await runJobs(env, [replacement]);
    expect(sent.length).toBe(before + 1);
    expect(JSON.stringify(sent.at(-1))).toContain(`/i/${newToken}`);
    expect(await invoiceRow(env, inv.id)).toMatchObject({ delivery_status: "sent" });
  });

  it("marks the delivery failed for the new link when the replacement can't be queued, and still returns the link", async () => {
    const { env, cookie, user } = await sessionAs("admin");
    const inv = await newInvoice(env, cookie, (await wonDeal(env, user.id)).dealId);
    expect((await send(env, cookie, inv)).body.invoice.deliveryStatus).toBe("pending");
    const quiet = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const downQueue = { send: async () => Promise.reject(new Error("queue unavailable")), sendBatch: async () => undefined } as unknown as Queue;
    const res = await newLink({ ...env, JOBS: downQueue }, cookie, inv.id);
    quiet.mockRestore();
    expect(res.status).toBe(200);
    expect(res.body.url).toMatch(/\/i\//);
    expect(await invoiceRow(env, inv.id)).toMatchObject({ delivery_status: "failed", delivery_error: "The email could not be queued" });
  });

  it("is refused while the job is handing the email to the provider, so the customer gets one email with a live link", async () => {
    const { env, cookie, user, jobs, sent } = await sessionAs("admin");
    const inv = await newInvoice(env, cookie, (await wonDeal(env, user.id)).dealId);
    expect((await send(env, cookie, inv)).body.invoice.deliveryStatus).toBe("pending");
    const job = jobs.find((j) => j.type === "invoice.deliver" && j.invoiceId === inv.id)! as { viewToken: string } & Job;
    jobs.length = 0;

    // The job has claimed the delivery and pauses inside the provider call: someone asks for a new link, and for
    // Email again, right then.
    const during: { status: number; code?: string; message?: string }[] = [];
    const pausingEmail = {
      send: async (message: EmailMessageBuilder) => {
        for (const path of ["view-link", "resend"]) {
          const res = await json<Err>(env, cookie, "POST", `/api/invoices/${inv.id}/${path}`);
          during.push({ status: res.status, code: res.body.error?.code, message: res.body.error?.message });
        }
        return env.EMAIL.send(message);
      },
    } as unknown as SendEmail;
    const before = sent.length;
    await runJobs({ ...env, EMAIL: pausingEmail }, [job]);

    const refused = { status: 409, code: "delivery_in_progress", message: "The email is being sent. Try again in a moment." };
    expect(during).toEqual([refused, refused]);
    expect(jobs.some((j) => j.type === "invoice.deliver")).toBe(false);
    expect(sent.length).toBe(before + 1);
    expect(JSON.stringify(sent.at(-1))).toContain(`/i/${job.viewToken}`);
    expect(await invoiceRow(env, inv.id)).toMatchObject({ delivery_status: "sent" });
    // Once the outcome is recorded the link can be replaced again.
    expect((await newLink(env, cookie, inv.id)).status).toBe(200);
  });

  it("makes a job paused before claiming skip when the link was replaced meanwhile; the replacement mails once", async () => {
    const { env, cookie, user, jobs, sent } = await sessionAs("admin");
    const inv = await newInvoice(env, cookie, (await wonDeal(env, user.id)).dealId);
    expect((await send(env, cookie, inv)).body.invoice.deliveryStatus).toBe("pending");
    const oldJob = jobs.find((j) => j.type === "invoice.deliver" && j.invoiceId === inv.id)!;
    jobs.length = 0;

    // The old job has passed its link check and is about to claim when the new link is made.
    let newLinkStatus = 0;
    const before = sent.length;
    await runJobs(beforeClaim(env, async () => void (newLinkStatus = (await newLink(env, cookie, inv.id)).status)), [oldJob]);
    expect(newLinkStatus).toBe(200);
    expect(sent.length).toBe(before);
    expect(await invoiceRow(env, inv.id)).toMatchObject({ delivery_status: "pending" });

    const replacement = jobs.find((j) => j.type === "invoice.deliver" && j.invoiceId === inv.id)! as { viewToken: string } & Job;
    expect(replacement).toBeDefined();
    await runJobs(env, [replacement]);
    expect(sent.length).toBe(before + 1);
    expect(JSON.stringify(sent.at(-1))).toContain(`/i/${replacement.viewToken}`);
    expect(await invoiceRow(env, inv.id)).toMatchObject({ delivery_status: "sent" });
  });

  it("is refused while the job renders the PDF, since the claim is taken before it", async () => {
    const { env, cookie, user, jobs, sent } = await sessionAs("admin");
    const inv = await newInvoice(env, cookie, (await wonDeal(env, user.id)).dealId);
    await send(env, cookie, inv);
    const job = jobs.find((j) => j.type === "invoice.deliver" && j.invoiceId === inv.id)!;
    jobs.length = 0;
    let newLinkStatus = 0;
    const pausingBrowser = {
      quickAction: async (action: string, options: { html?: string }) => {
        newLinkStatus = (await newLink(env, cookie, inv.id)).status;
        return env.BROWSER.quickAction(action as never, options as never);
      },
    } as unknown as BrowserRun;
    const before = sent.length;
    await runJobs({ ...env, BROWSER: pausingBrowser }, [job]);
    expect(newLinkStatus).toBe(409);
    expect(sent.length).toBe(before + 1);
    expect(await invoiceRow(env, inv.id)).toMatchObject({ delivery_status: "sent" });
  });

  it("mails nothing when the link is turned off while the PDF renders, and keeps a new link's job waiting till then", async () => {
    const { env, cookie, user, jobs, sent } = await sessionAs("admin");
    const inv = await newInvoice(env, cookie, (await wonDeal(env, user.id)).dealId);
    await send(env, cookie, inv);
    const job = jobs.find((j) => j.type === "invoice.deliver" && j.invoiceId === inv.id)!;
    jobs.length = 0;
    let revokeStatus = 0;
    let newLinkStatus = 0;
    const pausingBrowser = {
      quickAction: async (action: string, options: { html?: string }) => {
        revokeStatus = (await json(env, cookie, "DELETE", `/api/invoices/${inv.id}/view-link`)).status;
        // The claim is still held by the job rendering: a new link must wait, or its job would mail alongside.
        newLinkStatus = (await newLink(env, cookie, inv.id)).status;
        return env.BROWSER.quickAction(action as never, options as never);
      },
    } as unknown as BrowserRun;
    const before = sent.length;
    await runJobs({ ...env, BROWSER: pausingBrowser }, [job]);
    expect(revokeStatus).toBe(200);
    expect(newLinkStatus).toBe(409);
    // The job saw the link gone before mailing: no email, nothing recorded as sent, claim let go.
    expect(sent.length).toBe(before);
    expect(await invoiceRow(env, inv.id)).toMatchObject({ delivery_status: "pending" });
    expect(await claimOf(env, inv.id)).toEqual({ delivery_claim_id: null, delivery_claimed_at: null });

    // Now a new link goes through and its job mails once, with that link.
    expect((await newLink(env, cookie, inv.id)).status).toBe(200);
    const replacement = jobs.find((j) => j.type === "invoice.deliver" && j.invoiceId === inv.id)! as { viewToken: string } & Job;
    await runJobs(env, [replacement]);
    expect(sent.length).toBe(before + 1);
    expect(JSON.stringify(sent.at(-1))).toContain(`/i/${replacement.viewToken}`);
  });

  it("writes the audit row only when the link was replaced", async () => {
    const { env, cookie, user, jobs } = await sessionAs("admin");
    const inv = await newInvoice(env, cookie, (await wonDeal(env, user.id)).dealId);
    await send(env, cookie, inv);
    jobs.length = 0;
    const created = () => env.DB.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'invoice.view_link_created' AND object_id = ?").bind(inv.id).first<{ n: number }>();
    expect((await newLink(env, cookie, inv.id)).status).toBe(200);
    expect((await created())!.n).toBe(1);
    await holdClaim(env, inv.id, ago(MINUTE));
    expect((await newLink(env, cookie, inv.id)).status).toBe(409);
    expect((await created())!.n).toBe(1);
  });

  it("is not blocked by a stale claim, which it clears", async () => {
    const { env, cookie, user, jobs } = await sessionAs("admin");
    const inv = await newInvoice(env, cookie, (await wonDeal(env, user.id)).dealId);
    await send(env, cookie, inv);
    jobs.length = 0;
    await holdClaim(env, inv.id, ago(CLAIM_STALE_AFTER_MS + MINUTE));
    expect((await newLink(env, cookie, inv.id)).status).toBe(200);
    expect(await claimOf(env, inv.id)).toEqual({ delivery_claim_id: null, delivery_claimed_at: null });
    await holdClaim(env, inv.id, ago(CLAIM_STALE_AFTER_MS + MINUTE));
    expect((await json(env, cookie, "POST", `/api/invoices/${inv.id}/resend`)).status).toBe(200);
    expect(await claimOf(env, inv.id)).toEqual({ delivery_claim_id: null, delivery_claimed_at: null });
  });

  it("queues nothing when the email already went out", async () => {
    const { env, cookie, user, jobs } = await sessionAs("admin");
    const inv = await newInvoice(env, cookie, (await wonDeal(env, user.id)).dealId);
    await send(env, cookie, inv);
    await runJobs(env, jobs);
    expect(await invoiceRow(env, inv.id)).toMatchObject({ delivery_status: "sent" });
    jobs.length = 0;

    expect((await newLink(env, cookie, inv.id)).status).toBe(200);
    expect(jobs.some((j) => j.type === "invoice.deliver")).toBe(false);
    expect(await invoiceRow(env, inv.id)).toMatchObject({ delivery_status: "sent" });
  });
});

describe("invoice.sent events", () => {
  async function adminWithSentWebhook() {
    const admin = await sessionAs("admin");
    const res = await json(admin.env, admin.cookie, "POST", "/api/webhooks", { url: RECEIVER, events: ["invoice.sent"] });
    expect(res.status).toBe(201);
    return admin;
  }
  const later = () => new Date(Date.now() + OWED_EVENT_AFTER_MS + MINUTE);

  it("are emitted exactly once on the normal path, and the reconciler adds none", async () => {
    const { env, cookie, user } = await adminWithSentWebhook();
    const inv = await newInvoice(env, cookie, (await wonDeal(env, user.id)).dealId);
    expect((await send(env, cookie, inv)).status).toBe(200);
    expect((await sentEventDeliveries(env, inv.id)).results).toHaveLength(1);
    expect(await invoiceRow(env, inv.id)).toMatchObject({ sent_event_owed: 0 });

    await reconcileInvoices(env, later());
    expect((await sentEventDeliveries(env, inv.id)).results).toHaveLength(1);
  });

  it("stay owed when the request can't emit them, and the reconciler emits each once", async () => {
    const { env, cookie, user } = await adminWithSentWebhook();
    const inv = await newInvoice(env, cookie, (await wonDeal(env, user.id)).dealId);
    // The send commits but every webhook lookup fails, so the request emits nothing.
    const quiet = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const noWebhooks = failingDb(env, (sql) => sql.startsWith("SELECT id, events FROM webhooks"));
    expect((await send(noWebhooks, cookie, inv)).status).toBe(200);
    quiet.mockRestore();
    expect((await sentEventDeliveries(env, inv.id)).results).toHaveLength(0);
    expect(await invoiceRow(env, inv.id)).toMatchObject({ status: "sent", sent_event_owed: 1 });

    // Not yet: the sending request owns the event inside the window.
    await reconcileInvoices(env);
    expect((await sentEventDeliveries(env, inv.id)).results).toHaveLength(0);

    const result = await reconcileInvoices(env, later());
    expect(result.sentEventsEmitted).toBeGreaterThanOrEqual(1);
    expect((await sentEventDeliveries(env, inv.id)).results).toHaveLength(1);
    expect(await invoiceRow(env, inv.id)).toMatchObject({ sent_event_owed: 0 });

    await reconcileInvoices(env, later());
    expect((await sentEventDeliveries(env, inv.id)).results).toHaveLength(1);
  });

  it("carry what the invoice was at Send, with the same id and time, when retried after it was paid", async () => {
    const { env, cookie, user } = await adminWithSentWebhook();
    const inv = await newInvoice(env, cookie, (await wonDeal(env, user.id)).dealId);
    const quiet = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const noWebhooks = failingDb(env, (sql) => sql.startsWith("SELECT id, events FROM webhooks"));
    const sent = await send(noWebhooks, cookie, inv);
    quiet.mockRestore();
    expect(sent.status).toBe(200);
    // The invoice as Send committed it, before anything else touched it.
    const atSend = (await env.DB.prepare("SELECT * FROM invoices WHERE id = ?").bind(inv.id).first<InvoiceRow>())!;
    const expectedData = { invoice: invoiceJson(atSend, await loadLines(env.DB, inv.id)) };
    const frozen = await env.DB.prepare("SELECT sent_event_payload FROM invoices WHERE id = ?").bind(inv.id).first<{ sent_event_payload: string }>();
    expect(JSON.parse(frozen!.sent_event_payload)).toEqual({ id: sentEventId(inv.id), type: "invoice.sent", createdAt: atSend.sent_at, data: expectedData });

    // Paid before the reconciler gets to the owed event.
    const paid = await json<{ invoice: Invoice }>(env, cookie, "POST", `/api/invoices/${inv.id}/paid`, { paidOn: new Date().toISOString().slice(0, 10), note: "Wire received" });
    expect(paid.body.invoice.status).toBe("paid");

    await reconcileInvoices(env, later());
    const deliveries = await env.DB.prepare("SELECT event_id, payload FROM webhook_deliveries WHERE event_id = ?").bind(sentEventId(inv.id)).all<{ event_id: string; payload: string }>();
    expect(deliveries.results).toHaveLength(1);
    expect(deliveries.results[0]!.payload).toBe(frozen!.sent_event_payload);
    const delivered = JSON.parse(deliveries.results[0]!.payload) as { createdAt: string; data: { invoice: { status: string; paidAt: string | null; version: number } } };
    expect(delivered.createdAt).toBe(atSend.sent_at);
    expect(delivered.data.invoice).toMatchObject({ status: "sent", paidAt: null, version: atSend.version });
    // Emitted: no longer owed, and the frozen copy is gone with the flag.
    expect(await env.DB.prepare("SELECT sent_event_owed, sent_event_payload FROM invoices WHERE id = ?").bind(inv.id).first()).toEqual({ sent_event_owed: 0, sent_event_payload: null });
  });

  it("are owed by invoices only, never credit notes", async () => {
    const { env, cookie, user } = await sessionAs("admin");
    const inv = await newInvoice(env, cookie, (await wonDeal(env, user.id)).dealId);
    await send(env, cookie, inv);
    const credit = await json<{ invoice: Invoice }>(env, cookie, "POST", `/api/invoices/${inv.id}/credit-note`);
    expect(credit.status).toBe(201);
    expect((await send(env, cookie, credit.body.invoice)).body.invoice.number).toMatch(/^CN-\d{4}$/);
    expect(await invoiceRow(env, credit.body.invoice.id)).toMatchObject({ status: "sent", sent_event_owed: 0 });
  });
});

describe("a committed send whose reply can't be built", () => {
  it("answers 503 sent_not_shown when the reload after a recorded queue failure fails", async () => {
    const { env, cookie, user } = await sessionAs("sales");
    const inv = await newInvoice(env, cookie, (await wonDeal(env, user.id)).dealId);
    const quiet = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const downQueue = { send: async () => Promise.reject(new Error("queue unavailable")), sendBatch: async () => undefined } as unknown as Queue;
    // Reads of the invoice work until the queue failure has been recorded, then fail: the reload in afterSend.
    let failureRecorded = false;
    const reloadFails = failingDb(
      env,
      (sql) => {
        if (sql.startsWith("UPDATE invoices SET delivery_status = 'failed'")) failureRecorded = true;
        return failureRecorded && sql === "SELECT * FROM invoices WHERE id = ?";
      },
      { JOBS: downQueue },
    );
    const res = await send(reloadFails, cookie, inv);
    quiet.mockRestore();
    expect(failureRecorded).toBe(true);
    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe(SENT_NOT_SHOWN);
    expect(await invoiceRow(env, inv.id)).toMatchObject({ status: "sent", delivery_status: "failed" });
  });

  it("answers 503 sent_not_shown when building the response fails after Send", async () => {
    const { env, cookie, user } = await sessionAs("sales");
    const inv = await newInvoice(env, cookie, (await wonDeal(env, user.id)).dealId);
    const quiet = vi.spyOn(console, "error").mockImplementation(() => undefined);
    // A read only the response JSON makes (fullJson's "credited by" lookup).
    const replyFails = failingDb(env, (sql) => sql.startsWith("SELECT id, number FROM invoices WHERE credits_invoice_id"));
    const res = await send(replyFails, cookie, inv);
    quiet.mockRestore();
    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe(SENT_NOT_SHOWN);
    expect((await invoiceRow(env, inv.id))!.number).toMatch(/^INV-\d{4}$/);
  });
});

describe("a committed send whose email can't be queued or recorded", () => {
  it("answers an error instead of a success, and the reconciler later marks the delivery failed", async () => {
    const { env, cookie, user } = await sessionAs("sales");
    const inv = await newInvoice(env, cookie, (await wonDeal(env, user.id)).dealId);
    expect((await send(env, cookie, inv)).body.invoice.status).toBe("sent");
    const quiet = vi.spyOn(console, "error").mockImplementation(() => undefined);

    // As the numbering commit leaves it: pending, with no job queued for its link yet. D1 is down for the queued
    // mark, which is written before anything is queued, so no job is handed to the queue at all.
    await env.DB.prepare("UPDATE invoices SET delivery_queued_at = NULL WHERE id = ?").bind(inv.id).run();
    const queued: unknown[] = [];
    const recordingQueue = { send: async (job: unknown) => void queued.push(job), sendBatch: async () => undefined } as unknown as Queue;
    const unrecordable = failingDb(env, (sql) => sql.startsWith("UPDATE invoices SET delivery_"), { JOBS: recordingQueue });
    const committed = new SendCommittedError(inv.id, "token-from-the-commit", new Error("audit unavailable"));
    await expect(deliverCommittedSend(unrecordable, committed)).rejects.toMatchObject({ status: 503, code: SENT_NOT_QUEUED });
    quiet.mockRestore();
    expect(queued).toEqual([]);
    expect(await invoiceRow(env, inv.id)).toMatchObject({ delivery_status: "pending" });

    await env.DB.prepare("UPDATE invoices SET delivery_pending_since = ? WHERE id = ?").bind(ago(DELIVERY_STALE_AFTER_MS + MINUTE), inv.id).run();
    await reconcileInvoices(env);
    expect(await invoiceRow(env, inv.id)).toMatchObject({ delivery_status: "failed", delivery_error: "The email could not be queued" });
  });
});

describe("a delivery job that gave up after its retries", () => {
  const deadLetter = (env: Env, job: Job) =>
    handleJobs({ queue: DEAD_LETTER_QUEUE, messages: [{ id: "dead", body: job, attempts: 3, timestamp: new Date(), ack() {}, retry() {} }], ackAll() {}, retryAll() {} } as unknown as MessageBatch<Job>, env);

  it("is marked failed by the dead-letter handler, so Email again shows instead of 'Email queued' forever", async () => {
    const { env, cookie, user, jobs, sent } = await sessionAs("admin");
    const inv = await newInvoice(env, cookie, (await wonDeal(env, user.id)).dealId);
    expect((await send(env, cookie, inv)).body.invoice.deliveryStatus).toBe("pending");
    const job = jobs.find((j) => j.type === "invoice.deliver" && j.invoiceId === inv.id)!;
    jobs.length = 0;
    const emailsBefore = sent.length;

    // Every try throws on its first read, so the queue gives up and hands the job to the dead-letter queue.
    const quiet = vi.spyOn(console, "error").mockImplementation(() => undefined);
    let retried = 0;
    const brokenDb = failingDb(env, (sql) => sql === "SELECT * FROM invoices WHERE id = ?");
    const tryOnce = { id: "m", body: job, attempts: 1, timestamp: new Date(), ack() {}, retry: () => void retried++ };
    await handleJobs({ queue: "lite-crm-jobs", messages: [tryOnce], ackAll() {}, retryAll() {} } as unknown as MessageBatch<Job>, brokenDb);
    expect(retried).toBe(1);
    // The queued mark keeps the reconciler away, however long it waits.
    await reconcileInvoices(env, new Date(Date.now() + DELIVERY_STALE_AFTER_MS * 10));
    expect(await invoiceRow(env, inv.id)).toMatchObject({ delivery_status: "pending" });

    await deadLetter(env, job);
    quiet.mockRestore();
    expect(sent).toHaveLength(emailsBefore);
    expect(await invoiceRow(env, inv.id)).toMatchObject({ delivery_status: "failed", delivery_error: DELIVERY_JOB_GAVE_UP });
  });

  it("leaves a newer delivery alone when the dead job carried a replaced link", async () => {
    const { env, cookie, user, jobs } = await sessionAs("admin");
    const inv = await newInvoice(env, cookie, (await wonDeal(env, user.id)).dealId);
    await send(env, cookie, inv);
    const oldJob = jobs.find((j) => j.type === "invoice.deliver" && j.invoiceId === inv.id)!;
    expect((await json(env, cookie, "POST", `/api/invoices/${inv.id}/view-link`)).status).toBe(200);

    const quiet = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await deadLetter(env, oldJob);
    quiet.mockRestore();
    expect(await invoiceRow(env, inv.id)).toMatchObject({ delivery_status: "pending" });
  });
});

describe("exclusive delivery claims", () => {
  const newLink = (env: Env, cookie: string, id: string) => json<Err>(env, cookie, "POST", `/api/invoices/${id}/view-link`);

  it("lets only one of two consumers carrying the same job mail; the other comes back later and finds it sent", async () => {
    const { env, cookie, user, jobs, sent } = await sessionAs("admin");
    const inv = await newInvoice(env, cookie, (await wonDeal(env, user.id)).dealId);
    await send(env, cookie, inv);
    const job = jobs.find((j) => j.type === "invoice.deliver" && j.invoiceId === inv.id)!;
    jobs.length = 0;

    // The queue hands the same message to a second consumer while the first is inside the provider call.
    let duplicate: { acked: boolean; retryDelaySeconds: number | null } | undefined;
    const pausingEmail = {
      send: async (message: EmailMessageBuilder) => {
        duplicate = await consumeOnce(env, job);
        return env.EMAIL.send(message);
      },
    } as unknown as SendEmail;
    const before = sent.length;
    const first = await consumeOnce({ ...env, EMAIL: pausingEmail }, job);
    expect(first).toEqual({ acked: true, retryDelaySeconds: null });
    expect(duplicate).toEqual({ acked: false, retryDelaySeconds: CLAIM_HELD_RETRY_SECONDS });
    expect(sent.length).toBe(before + 1);
    expect(await invoiceRow(env, inv.id)).toMatchObject({ delivery_status: "sent" });
    expect(await claimOf(env, inv.id)).toEqual({ delivery_claim_id: null, delivery_claimed_at: null });

    // The duplicate's retry finds the delivery sent and mails nothing.
    expect(await consumeOnce(env, job)).toEqual({ acked: true, retryDelaySeconds: null });
    expect(sent.length).toBe(before + 1);
  });

  it("lets a duplicate's failure neither overwrite the holder's outcome nor release its claim", async () => {
    const { env, cookie, user, jobs, sent } = await sessionAs("admin");
    const inv = await newInvoice(env, cookie, (await wonDeal(env, user.id)).dealId);
    await send(env, cookie, inv);
    const job = jobs.find((j) => j.type === "invoice.deliver" && j.invoiceId === inv.id)!;
    jobs.length = 0;
    await holdClaim(env, inv.id, ago(MINUTE));
    // The duplicate's PDF render would fail, but it never gets that far: it can't claim.
    const brokenBrowser = { quickAction: async () => Promise.reject(new Error("render failed")) } as unknown as BrowserRun;
    const before = sent.length;
    expect(await consumeOnce({ ...env, BROWSER: brokenBrowser }, job)).toEqual({ acked: false, retryDelaySeconds: CLAIM_HELD_RETRY_SECONDS });
    expect(sent.length).toBe(before);
    expect(await invoiceRow(env, inv.id)).toMatchObject({ delivery_status: "pending" });
    expect(await claimOf(env, inv.id)).toMatchObject({ delivery_claim_id: "another-consumer" });
  });

  it("picks up a crashed claimant's delivery once its claim is stale, and mails once", async () => {
    const { env, cookie, user, jobs, sent } = await sessionAs("admin");
    const inv = await newInvoice(env, cookie, (await wonDeal(env, user.id)).dealId);
    await send(env, cookie, inv);
    const job = jobs.find((j) => j.type === "invoice.deliver" && j.invoiceId === inv.id)!;
    jobs.length = 0;
    // A consumer claimed a minute ago and died.
    await holdClaim(env, inv.id, ago(MINUTE));
    expect((await newLink(env, cookie, inv.id)).status).toBe(409);
    const before = sent.length;
    expect(await consumeOnce(env, job)).toEqual({ acked: false, retryDelaySeconds: CLAIM_HELD_RETRY_SECONDS });
    expect(sent.length).toBe(before);

    // By the time the queue brings the job back, the dead claim is stale.
    await holdClaim(env, inv.id, ago(CLAIM_STALE_AFTER_MS + MINUTE));
    expect(await consumeOnce(env, job)).toEqual({ acked: true, retryDelaySeconds: null });
    expect(sent.length).toBe(before + 1);
    expect(await invoiceRow(env, inv.id)).toMatchObject({ delivery_status: "sent" });
    expect(await claimOf(env, inv.id)).toEqual({ delivery_claim_id: null, delivery_claimed_at: null });
    expect(await consumeOnce(env, job)).toEqual({ acked: true, retryDelaySeconds: null });
    expect(sent.length).toBe(before + 1);
  });

  it("is released by revoking the link, after which the holder can't record the email as sent", async () => {
    const { env, cookie, user, jobs } = await sessionAs("admin");
    const inv = await newInvoice(env, cookie, (await wonDeal(env, user.id)).dealId);
    await send(env, cookie, inv);
    const job = jobs.find((j) => j.type === "invoice.deliver" && j.invoiceId === inv.id)!;
    jobs.length = 0;
    const revokingEmail = {
      send: async (message: EmailMessageBuilder) => {
        expect((await json(env, cookie, "DELETE", `/api/invoices/${inv.id}/view-link`)).status).toBe(200);
        return env.EMAIL.send(message);
      },
    } as unknown as SendEmail;
    await consumeOnce({ ...env, EMAIL: revokingEmail }, job);
    expect(await invoiceRow(env, inv.id)).toMatchObject({ delivery_status: "pending" });
    expect(await claimOf(env, inv.id)).toEqual({ delivery_claim_id: null, delivery_claimed_at: null });
  });
});

describe("the delivery backstop", () => {
  const afterBackstop = () => new Date(Date.now() + DELIVERY_BACKSTOP_AFTER_MS + MINUTE);

  it("fails a delivery marked queued whose job never reached the queue, once no job can still be waiting", async () => {
    const { env, cookie, user, jobs, sent } = await sessionAs("admin");
    const inv = await newInvoice(env, cookie, (await wonDeal(env, user.id)).dealId);
    // The mark is written, then the request dies before JOBS.send.
    const deadQueue = { send: async () => Promise.reject(new Error("worker terminated")), sendBatch: async () => undefined } as unknown as Queue;
    const quiet = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const noFailureRecord = failingDb(env, (sql) => sql.startsWith("UPDATE invoices SET delivery_status = 'failed', delivery_error = ? WHERE id = ? AND view_token_hash = ?"), { JOBS: deadQueue });
    await send(noFailureRecord, cookie, inv);
    quiet.mockRestore();
    const row = await env.DB.prepare("SELECT delivery_status, delivery_queued_at FROM invoices WHERE id = ?").bind(inv.id).first<{ delivery_status: string; delivery_queued_at: string | null }>();
    expect(row).toMatchObject({ delivery_status: "pending" });
    expect(row!.delivery_queued_at).not.toBeNull();
    expect(jobs.some((j) => j.type === "invoice.deliver" && j.invoiceId === inv.id)).toBe(false);

    // Inside the queue's retention a job could still be waiting: left alone.
    await reconcileInvoices(env, new Date(Date.now() + DELIVERY_BACKSTOP_AFTER_MS - MINUTE * 60));
    expect(await invoiceRow(env, inv.id)).toMatchObject({ delivery_status: "pending" });

    const before = sent.length;
    const result = await reconcileInvoices(env, afterBackstop());
    expect(result.deliveriesMarkedFailed).toBeGreaterThanOrEqual(1);
    expect(await invoiceRow(env, inv.id)).toMatchObject({ delivery_status: "failed", delivery_error: DELIVERY_JOB_GAVE_UP });
    expect(sent.length).toBe(before);
  });

  it("never fails a delivery whose job holds a live claim, and fails it once that claim is stale", async () => {
    const { env, cookie, user, jobs } = await sessionAs("admin");
    const inv = await newInvoice(env, cookie, (await wonDeal(env, user.id)).dealId);
    await send(env, cookie, inv);
    jobs.length = 0;
    const later = afterBackstop();
    // Claimed a minute before the reconciler runs.
    await holdClaim(env, inv.id, new Date(later.getTime() - MINUTE).toISOString());
    await reconcileInvoices(env, later);
    expect(await invoiceRow(env, inv.id)).toMatchObject({ delivery_status: "pending" });

    await holdClaim(env, inv.id, new Date(later.getTime() - CLAIM_STALE_AFTER_MS - MINUTE).toISOString());
    await reconcileInvoices(env, later);
    expect(await invoiceRow(env, inv.id)).toMatchObject({ delivery_status: "failed", delivery_error: DELIVERY_JOB_GAVE_UP });
    expect(await claimOf(env, inv.id)).toEqual({ delivery_claim_id: null, delivery_claimed_at: null });
  });

  it("leaves a live claim to the dead-letter handler's retry instead of failing it", async () => {
    const { env, cookie, user, jobs } = await sessionAs("admin");
    const inv = await newInvoice(env, cookie, (await wonDeal(env, user.id)).dealId);
    await send(env, cookie, inv);
    const job = jobs.find((j) => j.type === "invoice.deliver" && j.invoiceId === inv.id)!;
    jobs.length = 0;
    await holdClaim(env, inv.id, ago(MINUTE));
    let retryDelay: number | undefined;
    const message = { id: "dead", body: job, attempts: 3, timestamp: new Date(), ack() {}, retry: (o?: { delaySeconds?: number }) => void (retryDelay = o?.delaySeconds) };
    await handleJobs({ queue: DEAD_LETTER_QUEUE, messages: [message], ackAll() {}, retryAll() {} } as unknown as MessageBatch<Job>, env);
    expect(retryDelay).toBe(CLAIM_HELD_RETRY_SECONDS);
    expect(await invoiceRow(env, inv.id)).toMatchObject({ delivery_status: "pending" });
  });
});
