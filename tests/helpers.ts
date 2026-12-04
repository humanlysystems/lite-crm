import { env } from "cloudflare:test";
import { vi } from "vitest";
import { app } from "../src/app";
import type { Job } from "../src/jobs/queue";
import type { Role } from "../src/types";

export const ORIGIN = "http://localhost:8787";

export type SentEmail = EmailMessageBuilder;

/**
 * Env with a fake email binding that records messages instead of sending them, and a rate limiter
 * that always allows. Storage persists across tests within one file, so the real limiter would trip
 * after ten sign-ins from the same test IP. Rate limiting has its own test using the real binding.
 */
/** What the fake Browser Run binding was asked to print. */
export interface PdfCall {
  html: string;
}

/** A tiny stand-in PDF; the bytes only need to start like one. */
export const FAKE_PDF = "%PDF-1.7\n% lite-crm test\n%%EOF\n";

export function testEnv(): { env: Env; sent: SentEmail[]; jobs: Job[]; pdfs: PdfCall[] } {
  // Browser Run isn't available in tests: record the HTML and answer with a fixed PDF.
  const pdfs: PdfCall[] = [];
  const BROWSER = {
    quickAction: async (_action: string, options: { html?: string }) => {
      pdfs.push({ html: options.html ?? "" });
      return new Response(FAKE_PDF, { headers: { "Content-Type": "application/pdf" } });
    },
  } as unknown as BrowserRun;
  const sent: SentEmail[] = [];
  // Jobs are recorded, not run: a test that needs one to run passes it to handleJobs itself.
  const jobs: Job[] = [];
  const JOBS = {
    send: async (body: Job) => void jobs.push(body),
    sendBatch: async (messages: Iterable<MessageSendRequest<Job>>) => {
      for (const m of messages) jobs.push(m.body);
    },
  } as unknown as Queue<Job>;
  const EMAIL: SendEmail = {
    send: async (message: EmailMessage | EmailMessageBuilder) => {
      if ("subject" in message) sent.push(message);
      return { messageId: `test-${sent.length}` };
    },
  };
  const allow: RateLimit = { limit: async () => ({ success: true }) };
  return { env: { ...env, EMAIL, JOBS, BROWSER, AUTH_LIMITER: allow, INTAKE_LIMITER: allow, API_LIMITER: allow }, sent, jobs, pdfs };
}

interface CallOptions {
  body?: unknown;
  cookie?: string;
  headers?: Record<string, string>;
}

/**
 * An ExecutionContext whose waitUntil work is collected, so call() can wait for it. Routes push work such as
 * the sign-in email into waitUntil to keep response timing equal for known and unknown addresses; tests still
 * want to read `sent` right after the call returns.
 */
function collectingExecutionContext(): { executionContext: ExecutionContext; backgroundWork: Promise<unknown>[] } {
  const backgroundWork: Promise<unknown>[] = [];
  const executionContext = {
    waitUntil: (promise: Promise<unknown>) => void backgroundWork.push(promise),
    passThroughOnException: () => undefined,
    props: {},
  } as unknown as ExecutionContext;
  return { executionContext, backgroundWork };
}

/** Calls the app the way the browser app will: same origin, custom header, JSON. Waits for waitUntil work too. */
export async function call(e: Env, method: string, path: string, opts: CallOptions = {}): Promise<Response> {
  const headers: Record<string, string> = { Origin: ORIGIN, "X-Requested-With": "lite-crm", ...opts.headers };
  if (opts.body !== undefined) headers["Content-Type"] = "application/json";
  if (opts.cookie) headers.Cookie = opts.cookie;
  const { executionContext, backgroundWork } = collectingExecutionContext();
  const response = await app.request(path, { method, headers, body: opts.body === undefined ? undefined : JSON.stringify(opts.body) }, e, executionContext);
  await Promise.allSettled(backgroundWork);
  return response;
}

/** Makes every live session of the user look older than the fresh-sign-in window of sensitive actions. */
export async function ageSessions(e: Env, userId: string, minutesAgo = 60): Promise<void> {
  const createdAt = new Date(Date.now() - minutesAgo * 60_000).toISOString();
  await e.DB.prepare("UPDATE sessions SET created_at = ? WHERE user_id = ?").bind(createdAt, userId).run();
}

export function sessionCookie(res: Response): string {
  const match = (res.headers.get("Set-Cookie") ?? "").match(/__Host-session=([^;]+)/);
  return match ? `__Host-session=${match[1]}` : "";
}

let seq = 0;
export async function seedUser(e: Env, opts: { email?: string; role?: Role; active?: boolean; name?: string } = {}) {
  seq += 1;
  const id = `user-${seq}-${crypto.randomUUID()}`;
  const email = opts.email ?? `person${seq}@acme.example`;
  const now = new Date().toISOString();
  await e.DB.prepare("INSERT INTO users (id, email, name, role, active, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .bind(id, email, opts.name ?? "", opts.role ?? "sales", opts.active === false ? 0 : 1, now, now)
    .run();
  return { id, email };
}

/** Signs a user in through the real magic-link endpoints and returns the session cookie. */
export async function signIn(e: Env, sent: SentEmail[], email: string): Promise<string> {
  await call(e, "POST", "/api/auth/link", { body: { email, ...BOT_OK } });
  const token = extractToken(sent.at(-1));
  const res = await call(e, "POST", "/api/auth/redeem", { body: { token } });
  return sessionCookie(res);
}

/** A fresh env plus a signed-in user of the given role. */
export async function sessionAs(role: Role, opts: { name?: string } = {}) {
  const { env, sent, jobs, pdfs } = testEnv();
  const user = await seedUser(env, { role, name: opts.name });
  const cookie = await signIn(env, sent, user.email);
  return { env, sent, jobs, pdfs, user, cookie };
}

/** Calls the app as an already signed-in user and returns status + parsed JSON. */
export async function json<T = Record<string, unknown>>(
  e: Env,
  cookie: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; body: T }> {
  const res = await call(e, method, path, { cookie, body });
  return { status: res.status, body: (await res.json()) as T };
}

export function extractToken(mail: SentEmail | undefined): string {
  const match = (mail?.text ?? "").match(/#token=([A-Za-z0-9_-]+)/);
  if (!match?.[1]) throw new Error("no sign-in link in email");
  return match[1];
}

/** Body fields every bot-checked sign-in request carries. The value is Cloudflare's documented test token. */
export const BOT_OK = { turnstileToken: "XXXX.DUMMY.TOKEN.XXXX" } as const;

/**
 * Replaces outbound fetch: siteverify answers `success`, anything else fails the test loudly.
 * The Worker is called in-process (app.request), so the spy sees the Worker's own outbound calls.
 */
export function stubTurnstile(success: boolean) {
  return vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.startsWith("https://challenges.cloudflare.com/")) {
      return Response.json({ success, "error-codes": success ? [] : ["invalid-input-response"] });
    }
    throw new Error(`unexpected outbound fetch in a test: ${url}`);
  });
}
