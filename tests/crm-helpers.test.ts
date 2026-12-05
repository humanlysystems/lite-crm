import { describe, expect, it } from "vitest";
import { containsPattern } from "../src/crm/like";
import { InvalidDomainError, emailDomain, isFreeMailDomain, normaliseDomain, normaliseEmail } from "../src/crm/normalise";
import { assertOwnerChangeAllowed } from "../src/crm/owners";
import type { SessionUser } from "../src/types";

describe("normaliseEmail", () => {
  it("trims and lowercases, and treats blank as missing", () => {
    expect(normaliseEmail("  Sam@Acme.Example ")).toBe("sam@acme.example");
    expect(normaliseEmail("   ")).toBeNull();
    expect(normaliseEmail(undefined)).toBeNull();
  });
});

describe("normaliseDomain", () => {
  it.each([
    ["acme.example", "acme.example"],
    ["https://www.Acme.example/about?x=1", "acme.example"],
    ["acme.example:443", "acme.example"],
    ["eu.shop.acme.example.", "eu.shop.acme.example"],
  ])("%s → %s", (input, expected) => {
    expect(normaliseDomain(input)).toBe(expected);
  });

  it("returns null for blank and throws for something that is not a host", () => {
    expect(normaliseDomain("")).toBeNull();
    expect(() => normaliseDomain("not a domain")).toThrow(InvalidDomainError);
    expect(() => normaliseDomain("localhost")).toThrow(InvalidDomainError);
  });
});

describe("email domains", () => {
  it("reads the domain and knows free-mail providers", () => {
    expect(emailDomain("sam@acme.example")).toBe("acme.example");
    expect(emailDomain(null)).toBeNull();
    expect(isFreeMailDomain("gmail.com")).toBe(true);
    expect(isFreeMailDomain("acme.example")).toBe(false);
  });
});

describe("containsPattern", () => {
  it("escapes LIKE wildcards and the escape character", () => {
    expect(containsPattern("50%_off\\")).toBe("%50\\%\\_off\\\\%");
  });
});

describe("assertOwnerChangeAllowed", () => {
  const sales: SessionUser = { id: "s1", email: "s@x.example", name: "S", role: "sales", roles: ["sales"] };
  const admin: SessionUser = { ...sales, id: "a1", role: "admin", roles: ["admin"] };

  it("lets an Admin or Manager give a record to anyone", () => {
    expect(() => assertOwnerChangeAllowed(admin, "s1", "s2")).not.toThrow();
    expect(() => assertOwnerChangeAllowed({ ...sales, role: "manager", roles: ["manager"] }, "s1", "s2")).not.toThrow();
  });

  it("lets Sales claim an unassigned record and release their own", () => {
    expect(() => assertOwnerChangeAllowed(sales, null, "s1")).not.toThrow();
    expect(() => assertOwnerChangeAllowed(sales, "s1", null)).not.toThrow();
    expect(() => assertOwnerChangeAllowed(sales, "s1", "s1")).not.toThrow();
  });

  it("stops Sales taking or handing over other records", () => {
    expect(() => assertOwnerChangeAllowed(sales, "s2", "s1")).toThrow(/Admin/);
    expect(() => assertOwnerChangeAllowed(sales, null, "s2")).toThrow(/Admin/);
    expect(() => assertOwnerChangeAllowed(sales, "s1", "s2")).toThrow(/Admin/);
  });
});
