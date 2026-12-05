import { describe, expect, it } from "vitest";
import { dmarcRecordFor, isDmarcRecord, r2DevUrlIsEnabled, tlsNeedsRaise, zoneForHostname } from "../scripts/deploy/hardening-rules.mjs";

describe("deploy domain hardening rules", () => {
  it("raises TLS below 1.2 and never lowers 1.3", () => {
    expect(tlsNeedsRaise("1.0")).toBe(true);
    expect(tlsNeedsRaise("1.1")).toBe(true);
    expect(tlsNeedsRaise("1.2")).toBe(false);
    expect(tlsNeedsRaise("1.3")).toBe(false);
    expect(tlsNeedsRaise(undefined)).toBe(true);
  });

  it("recognises DMARC records, quoted or not, and nothing else", () => {
    expect(isDmarcRecord('"v=DMARC1; p=none"')).toBe(true);
    expect(isDmarcRecord("v=DMARC1;p=reject")).toBe(true);
    expect(isDmarcRecord("v=dmarc1; p=quarantine")).toBe(true);
    expect(isDmarcRecord('"v=spf1 include:_spf.example.com ~all"')).toBe(false);
    expect(isDmarcRecord("v=DMARC10; p=none")).toBe(false);
    expect(isDmarcRecord(undefined)).toBe(false);
  });

  it("offers only the known DMARC policies, without a report address", () => {
    expect(dmarcRecordFor("quarantine")).toBe("v=DMARC1; p=quarantine");
    expect(dmarcRecordFor("none")).toBe("v=DMARC1; p=none");
    expect(() => dmarcRecordFor("reject; rua=mailto:x@example.com")).toThrow();
  });

  it("finds the zone a hostname belongs to, preferring the longest match", () => {
    const zones = ["example.com", "crm.example.com", "other.example"];
    expect(zoneForHostname("crm.example.com", zones)).toBe("crm.example.com");
    expect(zoneForHostname("app.example.com", zones)).toBe("example.com");
    expect(zoneForHostname("EXAMPLE.COM", zones)).toBe("example.com");
    expect(zoneForHostname("notexample.com", zones)).toBeNull();
    expect(zoneForHostname("lite-crm.acme.workers.dev", zones)).toBeNull();
  });

  it("reads wrangler's r2.dev status line", () => {
    expect(r2DevUrlIsEnabled("Public access is enabled at 'https://pub-abc.r2.dev'.")).toBe(true);
    expect(r2DevUrlIsEnabled("Public access via the r2.dev URL is disabled.")).toBe(false);
  });
});
