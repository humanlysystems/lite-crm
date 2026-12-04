import { describe, expect, it, vi } from "vitest";
import { verifyTurnstile } from "../src/auth/turnstile";
import { stubTurnstile } from "./helpers";

describe("verifyTurnstile", () => {
  it("posts secret, token and visitor IP to siteverify and passes on success", async () => {
    const spy = stubTurnstile(true);
    await expect(verifyTurnstile("sec", "tok", "203.0.113.5")).resolves.toBeUndefined();
    const [url, init] = spy.mock.calls[0]!;
    expect(String(url)).toBe("https://challenges.cloudflare.com/turnstile/v0/siteverify");
    const form = init!.body as FormData;
    expect(form.get("secret")).toBe("sec");
    expect(form.get("response")).toBe("tok");
    expect(form.get("remoteip")).toBe("203.0.113.5");
  });

  it("leaves out remoteip when the IP is unknown", async () => {
    const spy = stubTurnstile(true);
    await verifyTurnstile("sec", "tok", "local");
    expect((spy.mock.calls[0]![1]!.body as FormData).has("remoteip")).toBe(false);
  });

  it("rejects with bot_check when Cloudflare says no", async () => {
    stubTurnstile(false);
    await expect(verifyTurnstile("sec", "tok", "local")).rejects.toMatchObject({ status: 400, code: "bot_check" });
  });

  it("fails closed when siteverify cannot be reached", async () => {
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new TypeError("network down"));
    await expect(verifyTurnstile("sec", "tok", "local")).rejects.toMatchObject({ code: "bot_check" });
  });

  it("refuses to run without a secret (deploy mistake, surfaces as 500)", async () => {
    await expect(verifyTurnstile("", "tok", "local")).rejects.toThrow("TURNSTILE_SECRET is not set");
  });
});
