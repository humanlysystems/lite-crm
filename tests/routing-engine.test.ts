import { describe, expect, it } from "vitest";
import { type RouteEntry, arrangeSteps, compactSteps, currentStep, openRows, routeState, stepAdvanced } from "../src/routing/engine";

let n = 0;
const row = (step: number, role: RouteEntry["role"], status: RouteEntry["status"] = "waiting"): RouteEntry => ({ id: `r${++n}`, step, role, status });

describe("routing engine", () => {
  it("in order: only the lowest unfinished step is open", () => {
    const rows = [row(1, "approve", "approved"), row(2, "sign"), row(3, "sign")];
    expect(currentStep(rows)).toBe(2);
    expect(openRows(rows).map((r) => r.step)).toEqual([2]);
    expect(routeState(rows)).toBe("open");
  });

  it("all at once: everyone in step 1 is open together", () => {
    const rows = [row(1, "sign"), row(1, "sign"), row(1, "approve")];
    expect(openRows(rows)).toHaveLength(3);
  });

  it("mixed steps: the next step waits until every row of the current one is done", () => {
    const rows = [row(1, "sign", "signed"), row(1, "sign"), row(2, "sign")];
    expect(openRows(rows).map((r) => r.step)).toEqual([1]);
    const before = currentStep(rows);
    rows[1]!.status = "signed";
    expect(openRows(rows).map((r) => r.step)).toEqual([2]);
    expect(stepAdvanced(before, currentStep(rows))).toBe(true);
  });

  it("copy rows never act and never hold a step open", () => {
    const rows = [row(1, "sign", "signed"), row(2, "copy")];
    expect(currentStep(rows)).toBeNull();
    expect(openRows(rows)).toEqual([]);
    expect(routeState(rows)).toBe("complete");
  });

  it("return or decline stops the route, whatever is still waiting", () => {
    expect(routeState([row(1, "approve", "returned"), row(2, "sign")])).toBe("stopped");
    expect(routeState([row(1, "sign", "declined"), row(1, "sign", "signed")])).toBe("stopped");
  });

  it("cancelled rows count as done (an earlier round)", () => {
    expect(currentStep([row(1, "sign", "cancelled"), row(2, "sign")])).toBe(2);
  });

  it("no step advance when the same step stays open or the route finishes", () => {
    expect(stepAdvanced(1, 1)).toBe(false);
    expect(stepAdvanced(1, null)).toBe(false);
  });

  it("arranges In order and All at once, with copies after the last step", () => {
    const entries = [
      { role: "approve" as const, step: 9 },
      { role: "copy" as const, step: 1 },
      { role: "sign" as const, step: 9 },
      { role: "sign" as const, step: 9 },
    ];
    expect(arrangeSteps(entries, "in_order").map((e) => e.step)).toEqual([1, 3, 2, 3]);
    expect(arrangeSteps(entries, "all_at_once").map((e) => e.step)).toEqual([1, 1, 1, 1]);
  });

  it("compacts typed steps to 1, 2, 3 keeping parallel groups", () => {
    const entries = [
      { role: "sign" as const, step: 5 },
      { role: "approve" as const, step: 2 },
      { role: "sign" as const, step: 5 },
      { role: "copy" as const, step: 1 },
    ];
    expect(compactSteps(entries).map((e) => e.step)).toEqual([2, 1, 2, 2]);
  });
});
