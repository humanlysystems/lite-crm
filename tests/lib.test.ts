import { describe, expect, it } from "vitest";
import { base64url, hmacSha256Hex, randomToken, sha256Hex } from "../src/lib/crypto";
import { newId } from "../src/lib/ids";
import { addMs, iso } from "../src/lib/time";

describe("newId", () => {
  it("is a 26-character Crockford base32 ULID", () => {
    expect(newId()).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
  });
  it("sorts by creation time", () => {
    const a = newId(new Date("2026-01-01T00:00:00Z"));
    const b = newId(new Date("2026-01-01T00:00:01Z"));
    expect(a < b).toBe(true);
  });
  it("keeps order within one millisecond (monotonic)", () => {
    const at = new Date("2026-02-02T00:00:00Z");
    const ids = Array.from({ length: 50 }, () => newId(at));
    expect([...ids].sort()).toEqual(ids);
    expect(new Set(ids).size).toBe(50);
  });
  it("does not repeat", () => {
    const ids = new Set(Array.from({ length: 1000 }, () => newId()));
    expect(ids.size).toBe(1000);
  });
});

describe("crypto helpers", () => {
  it("randomToken has the requested entropy as base64url", () => {
    const t = randomToken(32);
    expect(t).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });
  it("sha256Hex matches a known vector", async () => {
    expect(await sha256Hex("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  });
  it("hmacSha256Hex matches RFC 4231 test case 2", async () => {
    expect(await hmacSha256Hex("Jefe", "what do ya want for nothing?")).toBe(
      "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843",
    );
  });
  it("base64url has no padding or unsafe characters", () => {
    expect(base64url(new Uint8Array([251, 255, 191]))).toBe("-_-_");
  });
});

describe("time helpers", () => {
  it("iso and addMs", () => {
    const d = new Date("2026-12-03T10:00:00.000Z");
    expect(iso(addMs(d, 15 * 60_000))).toBe("2026-12-03T10:15:00.000Z");
  });
});
