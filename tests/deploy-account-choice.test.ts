import { describe, expect, it } from "vitest";
import { accountChoice } from "../scripts/deploy/account-choice.mjs";

const one = [{ id: "a1", name: "Acme" }];
const three = [
  { id: "a1", name: "Acme" },
  { id: "b2", name: "Beta" },
  { id: "c3", name: "Gamma" },
];

describe("deploy account choice", () => {
  it("uses CLOUDFLARE_ACCOUNT_ID when it names one of the login's accounts", () => {
    expect(accountChoice(three, "b2", false)).toEqual({ id: "b2" });
  });

  it("refuses a CLOUDFLARE_ACCOUNT_ID this login can't reach", () => {
    expect(() => accountChoice(three, "zz", false)).toThrow(/CLOUDFLARE_ACCOUNT_ID/);
  });

  it("uses the only account without asking", () => {
    expect(accountChoice(one, undefined, false)).toEqual({ id: "a1" });
  });

  it("asks which account when there are several and someone can answer", () => {
    expect(accountChoice(three, undefined, true)).toEqual({ ask: true });
  });

  it("stops, naming every account, when there are several and nobody can answer", () => {
    expect(() => accountChoice(three, undefined, false)).toThrow(/Acme \(a1\), Beta \(b2\), Gamma \(c3\)/);
  });

  it("stops when the login has no accounts", () => {
    expect(() => accountChoice([], undefined, true)).toThrow(/no accounts/);
  });
});
