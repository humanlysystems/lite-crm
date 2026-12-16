import { MAX_INTAKE_BYTES, readSubmission } from "../src/intake/form-route";
import { Hono } from "hono";
import { afterEach, describe, expect, it, vi } from "vitest";
import { app } from "../src/app";
import { sendMail, singleLineHeader } from "../src/email/send-mail";
import { type Job, handleJobs } from "../src/jobs/queue";
import { readBodyCapped } from "../src/lib/body";
import { MIN_AUTH_SECRET_LENGTH, hmacWithAuthSecret, requireAuthSecret } from "../src/lib/crypto";
import { AppError } from "../src/lib/errors";
import { sealSecret } from "../src/lib/secret-box";
import { securityHeaders } from "../src/middleware/security-headers";
import { htmlToPdf } from "../src/pdf/browser";
import { BOT_OK, ORIGIN, call, json, seedUser, sessionAs, testEnv } from "./helpers";

afterEach(() => vi.restoreAllMocks());

// ---------- 1. security headers on Worker-rendered responses ----------

describe("security headers", () => {
  it("marks signed-in API answers no-store and nosniff, with no referrer", async () => {
    const { env, cookie } = await sessionAs("sales");
    const res = await call(env, "GET", "/api/me", { cookie });
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(res.headers.get("Referrer-Policy")).toBe("no-referrer");
    expect(res.headers.get("X-Robots-Tag")).toBe("noindex, nofollow");
    // The test origin is plain http: HSTS would be meaningless there and is left off.
    expect(res.headers.get("Strict-Transport-Security")).toBeNull();
  });

  it("covers API errors too (404 JSON)", async () => {
    const { env } = testEnv();
    const res = await call(env, "GET", "/api/no-such-route");
    expect(res.status).toBe(404);
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(res.headers.get("Cache-Control")).toBe("no-store");
  });

  it("keeps the legal pages' own headers and adds HSTS over https", async () => {
    const { env } = testEnv();
    const res = await app.request("https://crm.example/privacy", {}, env);
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("no-cache");
    expect(res.headers.get("Referrer-Policy")).toBe("no-referrer");
    expect(res.headers.get("Content-Security-Policy")).toContain("default-src 'none'");
    expect(res.headers.get("Strict-Transport-Security")).toBe("max-age=31536000");
  });

  it("never overrides a route's own Cache-Control or Referrer-Policy", async () => {
    const probe = new Hono().use("*", securityHeaders).get("/api/probe", (c) =>
      c.text("ok", 200, { "Cache-Control": "private, max-age=60", "Referrer-Policy": "same-origin" }),
    );
    const res = await probe.request("https://crm.example/api/probe");
    expect(res.headers.get("Cache-Control")).toBe("private, max-age=60");
    expect(res.headers.get("Referrer-Policy")).toBe("same-origin");
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
  });

  it("leaves Cache-Control alone outside /api", async () => {
    const probe = new Hono().use("*", securityHeaders).get("/page", (c) => c.text("ok"));
    const res = await probe.request("http://crm.example/page");
    expect(res.headers.get("Cache-Control")).toBeNull();
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
  });
});

// ---------- 2. capped body reading ----------

/** A body with no Content-Length, so only the streaming count can catch it. */
function streamedRequest(totalBytes: number, chunkBytes = 4096): Request {
  let remaining = totalBytes;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (remaining <= 0) return controller.close();
      const size = Math.min(chunkBytes, remaining);
      remaining -= size;
      controller.enqueue(new Uint8Array(size).fill(97));
    },
  });
  return new Request("https://crm.example/upload", { method: "POST", body });
}

describe("intake bodies", () => {
  it("refuses a streamed form or hook body past 32 KB without reading it all", async () => {
    await expect(readSubmission(streamedRequest(MAX_INTAKE_BYTES + 1))).rejects.toMatchObject({ status: 413, code: "too_large" });
  });
});

describe("readBodyCapped", () => {
  it("returns the bytes of a body within the cap", async () => {
    const bytes = await readBodyCapped(new Request("https://crm.example/", { method: "POST", body: "hello" }), 10);
    expect(new TextDecoder().decode(bytes)).toBe("hello");
  });

  it("returns an empty array when there is no body", async () => {
    expect((await readBodyCapped(new Request("https://crm.example/"), 10)).byteLength).toBe(0);
  });

  it("rejects a streamed body past the cap even without Content-Length", async () => {
    await expect(readBodyCapped(streamedRequest(20_000), 10_000)).rejects.toMatchObject({ status: 413, code: "too_large" });
  });

  it("rejects early when Content-Length already says too big", async () => {
    const req = new Request("https://crm.example/", { method: "POST", body: "x", headers: { "Content-Length": "999999" } });
    await expect(readBodyCapped(req, 10)).rejects.toMatchObject({ status: 413, code: "too_large" });
  });
});

describe("body caps on routes", () => {
  it("refuses an oversized JSON body on a public auth route with 413", async () => {
    const { env } = testEnv();
    const res = await call(env, "POST", "/api/auth/link", { body: { email: "a@acme.example", ...BOT_OK, padding: "x".repeat(70 * 1024) } });
    expect(res.status).toBe(413);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("too_large");
  });

  it("still takes a normal JSON body", async () => {
    const { env } = testEnv();
    const res = await call(env, "POST", "/api/auth/link", { body: { email: "a@acme.example", ...BOT_OK } });
    expect(res.status).toBe(202);
  });

  it("takes a document template body near its 100k-character limit (larger explicit cap)", async () => {
    const { env, cookie } = await sessionAs("admin");
    const res = await json(env, cookie, "POST", "/api/doc-templates", { name: "Big", body: "é".repeat(90_000) });
    expect(res.status).toBe(201);
  });

  it("refuses an oversized form post to /verify with 413", async () => {
    const { env } = testEnv();
    const res = await app.request(
      "/verify",
      { method: "POST", headers: { Origin: ORIGIN, "Content-Type": "application/x-www-form-urlencoded" }, body: `hash=${"a".repeat(20 * 1024)}` },
      env,
    );
    expect(res.status).toBe(413);
  });

  it("refuses an oversized Stripe webhook body with 413 before checking the signature", async () => {
    const { env } = testEnv();
    const stripeEnv = { ...env, STRIPE_SECRET_KEY: "sk_test_only", STRIPE_WEBHOOK_SECRET: "whsec_test_only" };
    const res = await app.request("/hooks/stripe", { method: "POST", headers: { "Stripe-Signature": "t=1,v1=00" }, body: "x".repeat(70 * 1024) }, stripeEnv);
    expect(res.status).toBe(413);
  });

  it("refuses an oversized image upload with 413", async () => {
    const { env, cookie } = await sessionAs("admin");
    const res = await call(env, "PUT", "/api/billing/profiles/business-main/logo", { cookie, headers: { "Content-Type": "image/png" } });
    expect(res.status).toBe(400); // empty file: the normal image check still runs
    const big = await app.request(
      "/api/billing/profiles/business-main/logo",
      { method: "PUT", headers: { Origin: ORIGIN, "X-Requested-With": "lite-crm", Cookie: cookie, "Content-Type": "image/png" }, body: new Uint8Array(700 * 1024) },
      env,
    );
    expect(big.status).toBe(413);
  });
});

// ---------- 3. AUTH_SECRET guard ----------

describe("AUTH_SECRET guard", () => {
  const SHORT = "too-short-secret";

  it("accepts a secret of at least 32 characters", () => {
    const ok = "x".repeat(MIN_AUTH_SECRET_LENGTH);
    expect(requireAuthSecret(ok)).toBe(ok);
  });

  it("fails closed with a 500 and a log line for a short or missing secret", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    for (const bad of [SHORT, "", undefined as unknown as string]) {
      expect(() => requireAuthSecret(bad)).toThrow(AppError);
    }
    await expect(sealSecret(SHORT, "test", "plain")).rejects.toMatchObject({ status: 500 });
    await expect(hmacWithAuthSecret(SHORT, "message")).rejects.toMatchObject({ status: 500 });
    expect(log.mock.calls.some((args) => String(args[0]).includes("AUTH_SECRET is missing or shorter than 32 characters"))).toBe(true);
  });

  it("makes a route that needs AUTH_SECRET answer 500 instead of using a weak key", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { env } = testEnv();
    const res = await call({ ...env, AUTH_SECRET: SHORT }, "POST", "/api/auth/start", { body: { email: "a@acme.example", ...BOT_OK } });
    expect(res.status).toBe(500);
  });
});

// ---------- 5. Browser Run lockdown ----------

describe("htmlToPdf", () => {
  it("asks Browser Run for no JavaScript and no network beyond data: URLs", async () => {
    let seen: Record<string, unknown> = {};
    const BROWSER = {
      quickAction: async (_action: string, options: Record<string, unknown>) => {
        seen = options;
        return new Response("%PDF-1.7", { headers: { "Content-Type": "application/pdf" } });
      },
    } as unknown as BrowserRun;
    const { env } = testEnv();
    await htmlToPdf({ ...env, BROWSER }, "<p>hi</p>");
    expect(seen.setJavaScriptEnabled).toBe(false);
    expect(seen.allowRequestPattern).toEqual(["^data:"]);
  });
});

// ---------- 6. email header injection ----------

describe("email headers", () => {
  it("singleLineHeader folds CR, LF and Unicode line separators to one space", () => {
    expect(singleLineHeader("a\r\nBcc: x@y.example")).toBe("a Bcc: x@y.example");
    expect(singleLineHeader(" one\u2028two\u2029three\n")).toBe("one two three");
  });

  it("sendMail strips line breaks from subject and from-name", async () => {
    const { env, sent } = testEnv();
    await sendMail(env, { from: { email: "crm@acme.example", name: "Acme\r\nBcc: evil@x.example" }, to: "a@acme.example", subject: "Hi\r\nBcc: evil@x.example", text: "body" });
    const mail = sent.at(-1)!;
    expect(mail.subject).toBe("Hi Bcc: evil@x.example");
    expect((mail.from as EmailAddress).name).toBe("Acme Bcc: evil@x.example");
  });

  it("a lead named with CR/LF gives a notification subject without line breaks", async () => {
    const { env, cookie, jobs, sent } = await sessionAs("admin");
    const rep = await seedUser(env, { role: "sales" });
    const created = await json(env, cookie, "POST", "/api/leads", { name: "x\r\nBcc: a@b.example", ownerId: rep.id });
    expect(created.status).toBe(201);
    const job = jobs.find((j) => j.type === "notify.lead_assigned")!;
    await handleJobs({ queue: "lite-crm-jobs", messages: [{ id: "m", body: job, attempts: 1, timestamp: new Date(), ack() {}, retry() {} }], ackAll() {}, retryAll() {} } as unknown as MessageBatch<Job>, env);
    const mail = sent.at(-1)!;
    expect(mail.subject).not.toMatch(/[\r\n]/);
    expect(mail.subject).toContain("Bcc: a@b.example");
  });
});
