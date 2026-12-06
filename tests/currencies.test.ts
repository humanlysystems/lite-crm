import { describe, expect, it } from "vitest";
import { isCurrencyCode, minorDigits } from "../src/crm/money";
import { json, sessionAs } from "./helpers";

describe("money helpers", () => {
  it("knows ISO codes and their minor units", () => {
    expect(isCurrencyCode("AED")).toBe(true);
    expect(isCurrencyCode("aed")).toBe(false);
    expect(isCurrencyCode("ZZZ")).toBe(false);
    expect([minorDigits("USD"), minorDigits("JPY"), minorDigits("KWD")]).toEqual([2, 0, 3]);
  });
});

describe("currency settings", () => {
  it("starts with USD only and every role can read it", async () => {
    const { env, cookie } = await sessionAs("viewer");
    await env.DB.prepare("DELETE FROM settings WHERE key = 'currencies'").run();
    const res = await json(env, cookie, "GET", "/api/settings/currencies");
    expect(res.body).toMatchObject({ enabled: ["USD"], default: "USD" });
  });

  it("lets an Admin turn currencies on and pick the default", async () => {
    const { env, cookie } = await sessionAs("admin");
    const res = await json(env, cookie, "PUT", "/api/settings/currencies", { enabled: ["AED", "USD", "EUR"], default: "AED" });
    expect(res.status).toBe(200);
    expect((await json(env, cookie, "GET", "/api/me")).body).toMatchObject({ viewCurrency: "AED", ownViewCurrency: null });
  });

  it("lists enabled currencies A to Z by code, including ones saved in another order", async () => {
    const { env, cookie } = await sessionAs("admin");
    const saved = await json<{ enabled: string[] }>(env, cookie, "PUT", "/api/settings/currencies", { enabled: ["USD", "SAR", "AED", "EUR"], default: "USD" });
    expect(saved.body.enabled).toEqual(["AED", "EUR", "SAR", "USD"]);
    // A row stored before sorting came in keeps its order on disk; reads still come back sorted.
    await env.DB.prepare("UPDATE settings SET value = ? WHERE key = 'currencies'").bind(JSON.stringify({ enabled: ["USD", "INR", "AED"], default: "USD" })).run();
    expect((await json<{ enabled: string[] }>(env, cookie, "GET", "/api/settings/currencies")).body.enabled).toEqual(["AED", "INR", "USD"]);
  });

  it("refuses an unknown code, a default that's off, and non-Admins", async () => {
    const { env, cookie } = await sessionAs("admin");
    expect((await json(env, cookie, "PUT", "/api/settings/currencies", { enabled: ["ZZZ"], default: "ZZZ" })).status).toBe(400);
    expect((await json(env, cookie, "PUT", "/api/settings/currencies", { enabled: ["USD"], default: "EUR" })).status).toBe(400);
    const manager = await sessionAs("manager");
    expect((await json(manager.env, manager.cookie, "PUT", "/api/settings/currencies", { enabled: ["USD"], default: "USD" })).status).toBe(403);
  });

  it("won't turn off a currency that open deals use", async () => {
    const { env, cookie } = await sessionAs("admin");
    await json(env, cookie, "PUT", "/api/settings/currencies", { enabled: ["USD", "EUR"], default: "USD" });
    const now = new Date().toISOString();
    await env.DB.prepare("INSERT INTO deals (id, name, stage_id, stage_entered_at, currency, created_at, updated_at) VALUES ('eur-deal', 'D', 'stage-demo', ?, 'EUR', ?, ?)")
      .bind(now, now, now)
      .run();
    const res = await json<{ error: { code: string } }>(env, cookie, "PUT", "/api/settings/currencies", { enabled: ["USD"], default: "USD" });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe("currency_in_use");
  });

  it("each person picks a view currency from the enabled list, or follows the default", async () => {
    const admin = await sessionAs("admin");
    await json(admin.env, admin.cookie, "PUT", "/api/settings/currencies", { enabled: ["USD", "EUR"], default: "USD" });
    const { env, cookie } = await sessionAs("sales");
    expect((await json(env, cookie, "PUT", "/api/me/view-currency", { currency: "EUR" })).status).toBe(200);
    expect((await json(env, cookie, "GET", "/api/me")).body).toMatchObject({ viewCurrency: "EUR", ownViewCurrency: "EUR" });
    expect((await json(env, cookie, "PUT", "/api/me/view-currency", { currency: "INR" })).status).toBe(400);
    await json(env, cookie, "PUT", "/api/me/view-currency", { currency: null });
    expect((await json(env, cookie, "GET", "/api/me")).body).toMatchObject({ viewCurrency: "USD" });
  });
});
