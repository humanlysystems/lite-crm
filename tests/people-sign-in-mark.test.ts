import { describe, expect, it } from "vitest";
import { type SignInFacts, signInMark } from "../web/src/lib/sign-in-mark";

/** Settings › People shows after each name how that person signs in (mock people-passkeys). */
const person = (over: Partial<SignInFacts>): SignInFacts => ({ active: 1, hasSignedIn: true, passkeys: 0, ...over });

describe("sign-in icon on Settings › People", () => {
  it("shows a key with the passkey count", () => {
    expect(signInMark(person({ passkeys: 1 }))).toEqual({ icon: "key", tip: "1 passkey enabled" });
    expect(signInMark(person({ passkeys: 2 }))).toEqual({ icon: "key", tip: "2 passkeys enabled" });
  });

  it("shows an envelope for someone who signs in by emailed link", () => {
    expect(signInMark(person({ passkeys: 0 }))).toEqual({ icon: "mail", tip: "Magic link" });
  });

  it("shows nothing for someone who hasn't signed in yet or is deactivated", () => {
    expect(signInMark(person({ hasSignedIn: false }))).toBeNull();
    expect(signInMark(person({ active: 0, passkeys: 1 }))).toBeNull();
  });
});
