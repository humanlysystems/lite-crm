import { describe, expect, it, vi } from "vitest";
import { verifyTurnstile } from "../src/auth/turnstile";
import { stubTurnstile } from "./helpers";

const APP_HOSTS = ["crm.acme.example"];
/** Cloudflare's documented always-passes test secret; its answers carry hostname "example.com". */
const CLOUDFLARE_TEST_SECRET = "1x0000000000000000000000000000000AA";

/** Siteverify answering success with the given hostname. */
function siteverifySays(hostname: string) {
  return vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ success: true, hostname, "error-codes": [] }));
}

describe("verifyTurnstile", () => {
  it("posts secret, token and visitor IP to siteverify and passes on success", async () => {
    const spy = stubTurnstile(true);
    await expect(verifyTurnstile("sec", "tok", "203.0.113.5", APP_HOSTS)).resolves.toBeUndefined();
    const [url, init] = spy.mock.calls[0]!;
    expect(String(url)).toBe("https://challenges.cloudflare.com/turnstile/v0/siteverify");
    const form = init!.body as FormData;
    expect(form.get("secret")).toBe("sec");
    expect(form.get("response")).toBe("tok");
    expect(form.get("remoteip")).toBe("203.0.113.5");
  });

  it("bounds the siteverify call with a timeout", async () => {
    const spy = stubTurnstile(true);
    await verifyTurnstile("sec", "tok", "local", APP_HOSTS);
    expect(spy.mock.calls[0]![1]!.signal).toBeInstanceOf(AbortSignal);
  });

  it("leaves out remoteip when the IP is unknown", async () => {
    const spy = stubTurnstile(true);
    await verifyTurnstile("sec", "tok", "local", APP_HOSTS);
    expect((spy.mock.calls[0]![1]!.body as FormData).has("remoteip")).toBe(false);
  });

  it("rejects with bot_check when Cloudflare says no", async () => {
    stubTurnstile(false);
    await expect(verifyTurnstile("sec", "tok", "local", APP_HOSTS)).rejects.toMatchObject({ status: 400, code: "bot_check" });
  });

  it("fails closed when siteverify cannot be reached or times out", async () => {
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new TypeError("network down"));
    await expect(verifyTurnstile("sec", "tok", "local", APP_HOSTS)).rejects.toMatchObject({ code: "bot_check" });
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new DOMException("timed out", "TimeoutError"));
    await expect(verifyTurnstile("sec", "tok", "local", APP_HOSTS)).rejects.toMatchObject({ code: "bot_check" });
  });

  it("refuses to run without a secret (deploy mistake, surfaces as 500)", async () => {
    await expect(verifyTurnstile("", "tok", "local", APP_HOSTS)).rejects.toThrow("TURNSTILE_SECRET is not set");
  });

  it("passes when the token was solved on one of our hostnames", async () => {
    siteverifySays("crm.acme.example");
    await expect(verifyTurnstile("sec", "tok", "local", APP_HOSTS)).resolves.toBeUndefined();
  });

  it("rejects a token solved on someone else's site", async () => {
    siteverifySays("evil.example");
    await expect(verifyTurnstile("sec", "tok", "local", APP_HOSTS)).rejects.toMatchObject({ status: 400, code: "bot_check" });
  });

  it("allows Cloudflare's example.com answer only for a Cloudflare test secret", async () => {
    siteverifySays("example.com");
    await expect(verifyTurnstile(CLOUDFLARE_TEST_SECRET, "tok", "local", APP_HOSTS)).resolves.toBeUndefined();
    siteverifySays("example.com");
    await expect(verifyTurnstile("real-secret", "tok", "local", APP_HOSTS)).rejects.toMatchObject({ code: "bot_check" });
  });
});
