import { describe, expect, it } from "vitest";
import { CHANNELS, deriveChannel } from "../src/intake/channel";
import { hasContactDetail, leadInputFrom, leadName, mapFields, normaliseKey } from "../src/intake/fields";

describe("mapFields", () => {
  it("matches common field names whatever their case or separators", () => {
    const { fields, extra } = mapFields({
      "Full Name": "Halima Rahman",
      "Email-Address": "halima@northwind.example",
      Organisation: "Northwind Bank",
      utm_campaign: "gcc-q4",
      budget: "50k",
    });
    expect(fields).toMatchObject({ name: "Halima Rahman", email: "halima@northwind.example", companyName: "Northwind Bank", utmCampaign: "gcc-q4" });
    expect(extra).toEqual({ budget: "50k" });
  });

  it("a custom mapping wins over automatic matching, and '' drops a field", () => {
    const { fields, extra } = mapFields({ role: "CTO", org_size: "200", tracking: "x" }, { org_size: "", role: "message", tracking: "utmContent" });
    expect(fields).toEqual({ message: "CTO", utmContent: "x" });
    expect(extra).toEqual({});
  });

  it("joins arrays, keeps the first value for a field, skips empties and caps lengths", () => {
    const { fields, extra } = mapFields({ name: "A", full_name: "B", interests: ["sso", "audit"], phone: "", message: "x".repeat(6000) });
    expect(fields.name).toBe("A");
    expect(fields.phone).toBeUndefined();
    expect(fields.message).toHaveLength(5000);
    expect(extra).toEqual({ interests: "sso, audit" });
  });

  it("builds a name from first and last name", () => {
    expect(leadName(mapFields({ first_name: "Jonas", last_name: "Weber" }).fields)).toBe("Jonas Weber");
  });

  it("needs a name or a valid email", () => {
    expect(hasContactDetail(mapFields({ email: "not-an-email" }).fields)).toBe(false);
    expect(hasContactDetail(mapFields({ email: "a@b.example" }).fields)).toBe(true);
    expect(hasContactDetail(mapFields({ name: "Omar" }).fields)).toBe(true);
  });

  it("drops an invalid email from the lead but keeps the name", () => {
    expect(leadInputFrom(mapFields({ name: "Omar", email: "nope" }), CHANNELS.direct).email).toBeNull();
  });

  it("normalises keys", () => expect(normaliseKey("  Job  Title ")).toBe("job_title"));
});

describe("deriveChannel", () => {
  it.each([
    [{ utmMedium: "cpc" }, CHANNELS.paidSearch],
    [{ utmMedium: "paid_social" }, CHANNELS.paidSocial],
    [{ utmMedium: "Email" }, CHANNELS.email],
    [{ referrer: "https://www.google.com/" }, CHANNELS.organicSearch],
    [{ referrer: "https://www.google.co.uk/search?q=x" }, CHANNELS.organicSearch],
    [{ referrer: "https://gemini.google.com/app" }, CHANNELS.aiReferral],
    [{ referrer: "https://perplexity.ai/search" }, CHANNELS.aiReferral],
    [{ referrer: "https://www.linkedin.com/feed" }, CHANNELS.social],
    [{ referrer: "https://partner.example/blog" }, CHANNELS.referral],
    [{}, CHANNELS.direct],
    [{ referrer: "not a url" }, CHANNELS.direct],
  ])("%j → %s", (input, expected) => expect(deriveChannel(input)).toBe(expected));

  it("treats the site's own pages as direct", () => {
    expect(deriveChannel({ referrer: "https://acme.example/pricing" }, ["acme.example"])).toBe(CHANNELS.direct);
  });
});
