import { env } from "cloudflare:test";
import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { app } from "../src/app";
import { AppError, handleError, handleNotFound } from "../src/lib/errors";
import { parseJson } from "../src/lib/validate";
import { requestId } from "../src/middleware/request-id";
import type { AppEnv } from "../src/types";

// A throwaway app with the same error handling, so tests can trigger each failure on purpose.
function probeApp() {
  const probe = new Hono<AppEnv>();
  probe.use("*", requestId);
  probe.onError(handleError);
  probe.notFound(handleNotFound);
  probe.get("/conflict", () => {
    throw new AppError(409, "version_conflict", "Someone else changed this record.");
  });
  probe.get("/crash", () => {
    throw new Error("SELECT * FROM secrets leaked in a message");
  });
  probe.post("/validate", async (c) => {
    const body = await parseJson(c, z.object({ email: z.email() }));
    return c.json(body);
  });
  return probe;
}

describe("error envelope", () => {
  it("unknown route returns 404 envelope with request id", async () => {
    const res = await app.request("/api/nope", {}, env);
    expect(res.status).toBe(404);
    const body = await res.json<{ error: { code: string; requestId: string } }>();
    expect(body.error.code).toBe("not_found");
    expect(body.error.requestId).toBe(res.headers.get("X-Request-Id"));
  });

  it("AppError keeps its status, code and message", async () => {
    const res = await probeApp().request("/conflict", {}, env);
    expect(res.status).toBe(409);
    const body = await res.json<{ error: { code: string; message: string } }>();
    expect(body.error).toMatchObject({ code: "version_conflict", message: "Someone else changed this record." });
  });

  it("unexpected errors return a generic 500 without internals", async () => {
    const res = await probeApp().request("/crash", {}, env);
    expect(res.status).toBe(500);
    const text = await res.text();
    expect(text).not.toContain("SELECT");
    expect(JSON.parse(text).error.code).toBe("internal");
  });

  it("invalid JSON body returns 400 invalid_input", async () => {
    const res = await probeApp().request(
      "/validate",
      { method: "POST", body: "{not json", headers: { "Content-Type": "application/json" } },
      env,
    );
    expect(res.status).toBe(400);
    expect((await res.json<{ error: { code: string } }>()).error.code).toBe("invalid_input");
  });

  it("schema mismatch returns 400 invalid_input", async () => {
    const res = await probeApp().request(
      "/validate",
      { method: "POST", body: JSON.stringify({ email: "nope" }), headers: { "Content-Type": "application/json" } },
      env,
    );
    expect(res.status).toBe(400);
  });
});
