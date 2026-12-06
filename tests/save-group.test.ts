import { describe, expect, it } from "vitest";
import { SaveGroup } from "../web/src/lib/save-group";

// The save indicator's bookkeeping (web/src/components/SaveStatus.tsx): overlapping saves settle as one group.

describe("save group", () => {
  it("says Saved once the last of overlapping saves lands", () => {
    const group = new SaveGroup();
    const first = group.start();
    const second = group.start();
    expect(first(true)).toBeNull();
    expect(second(true)).toBe("saved");
  });

  it("stays failed when an earlier save in the group failed and a later one succeeded", () => {
    const group = new SaveGroup();
    const first = group.start();
    const second = group.start();
    expect(first(false)).toBeNull();
    expect(second(true)).toBe("failed");
  });

  it("a save joining a group after its failure still settles failed", () => {
    const group = new SaveGroup();
    const first = group.start();
    const second = group.start();
    expect(first(false)).toBeNull();
    const third = group.start();
    expect(second(true)).toBeNull();
    expect(third(true)).toBe("failed");
  });

  it("a fresh group after the failed one settles on its own result", () => {
    const group = new SaveGroup();
    expect(group.start()(false)).toBe("failed");
    expect(group.start()(true)).toBe("saved");
  });

  it("saves started before a reset report nothing", () => {
    const group = new SaveGroup();
    const before = group.start();
    group.reset();
    const after = group.start();
    expect(before(false)).toBeNull();
    expect(after(true)).toBe("saved");
  });
});
