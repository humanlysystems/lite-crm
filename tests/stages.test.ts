import { describe, expect, it } from "vitest";
import { json, sessionAs } from "./helpers";

type Err = { error: { code: string } };

// Its own file: editing stages changes them for every later test in the same file (shared storage).
describe("stages and close reasons", () => {
  it("lists the seeded stages in order and the close reasons by kind", async () => {
    const { env, cookie } = await sessionAs("viewer");
    const stages = await json<{ stages: { id: string; probability: number }[] }>(env, cookie, "GET", "/api/stages");
    expect(stages.body.stages.map((s) => s.id)).toEqual(["stage-discovery", "stage-demo", "stage-evaluation", "stage-proposal", "stage-negotiation"]);
    const reasons = await json<{ won: unknown[]; lost: { id: string }[] }>(env, cookie, "GET", "/api/close-reasons");
    expect(reasons.body.lost.map((r) => r.id)).toContain("lost-price");
    expect(reasons.body.won.length).toBeGreaterThan(0);
  });

  it("lets an Admin rename, reorder, add and remove stages, but not remove one with open deals", async () => {
    const { env, cookie } = await sessionAs("admin");
    await json(env, cookie, "POST", "/api/deals", { name: "In demo", stageId: "stage-demo" });
    const blocked = await json<Err>(env, cookie, "PUT", "/api/stages", { stages: [{ id: "stage-discovery", name: "Discovery", probability: 10 }] });
    expect(blocked.status).toBe(409);
    expect(blocked.body.error.code).toBe("stage_in_use");

    const res = await json<{ stages: { id: string; name: string }[] }>(env, cookie, "PUT", "/api/stages", {
      stages: [
        { id: "stage-demo", name: "Live demo", probability: 25 },
        { id: "stage-discovery", name: "Discovery", probability: 10 },
        { name: "Security review", probability: 50 },
      ],
    });
    expect(res.status).toBe(200);
    expect(res.body.stages.map((s) => s.name)).toEqual(["Live demo", "Discovery", "Security review"]);
  });

  it("refuses stage edits from non-Admins", async () => {
    const { env, cookie } = await sessionAs("manager");
    expect((await json(env, cookie, "PUT", "/api/stages", { stages: [{ name: "X", probability: 1 }] })).status).toBe(403);
  });
});

