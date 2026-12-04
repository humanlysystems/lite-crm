import { env } from "cloudflare:test";
import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { handleError } from "../src/lib/errors";
import { csrfGuard } from "../src/middleware/csrf";
import { requestId } from "../src/middleware/request-id";
import type { AppEnv } from "../src/types";
import { ORIGIN } from "./helpers";

const probe = new Hono<AppEnv>();
probe.use("*", requestId);
probe.onError(handleError);
probe.use("/api/*", csrfGuard);
probe.post("/api/thing", (c) => c.json({ ok: true }));
probe.get("/api/thing", (c) => c.json({ ok: true }));

const post = (headers: Record<string, string>) => probe.request("/api/thing", { method: "POST", headers }, env);

describe("csrfGuard", () => {
  it("allows same-origin mutations with the custom header", async () => {
    expect((await post({ Origin: ORIGIN, "X-Requested-With": "lite-crm" })).status).toBe(200);
  });
  it("blocks a mutation without the custom header", async () => {
    expect((await post({ Origin: ORIGIN })).status).toBe(403);
  });
  it("blocks a mutation from another origin", async () => {
    expect((await post({ Origin: "https://evil.example", "X-Requested-With": "lite-crm" })).status).toBe(403);
  });
  it("blocks a mutation with no Origin", async () => {
    expect((await post({ "X-Requested-With": "lite-crm" })).status).toBe(403);
  });
  it("lets reads through", async () => {
    expect((await probe.request("/api/thing", {}, env)).status).toBe(200);
  });
});
