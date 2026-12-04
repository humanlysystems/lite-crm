import { describe, expect, it } from "vitest";
import { call, seedUser, signIn, testEnv } from "./helpers";

describe("legal pages", () => {
  for (const path of ["/privacy", "/terms"]) {
    it(`${path} is public HTML with the default operator wording and the credit link`, async () => {
      const { env } = testEnv();
      const res = await call(env, "GET", path);
      expect(res.status).toBe(200);
      expect(res.headers.get("Content-Type")).toContain("text/html");
      const html = await res.text();
      expect(html).toContain("The operator of this site runs this CRM.");
      expect(html).toContain('<a href="https://litecrm.org" target="_blank" rel="noopener">Lite CRM is free and open source.</a>');
      expect(html).toContain('href="/sign-in"');
    });

    it(`${path} sends a strict Content-Security-Policy`, async () => {
      const { env } = testEnv();
      const res = await call(env, "GET", path);
      expect(res.headers.get("Content-Security-Policy")).toBe(
        "default-src 'none'; style-src 'unsafe-inline'; font-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
      );
      expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
      expect(res.headers.get("Referrer-Policy")).toBe("no-referrer");
    });
  }

  it("uses the company name once set, escaped", async () => {
    const { env, sent } = testEnv();
    const { email } = await seedUser(env, { role: "admin" });
    const cookie = await signIn(env, sent, email);
    await call(env, "PUT", "/api/settings/company", { cookie, body: { name: "Acme <b>Labs</b> & Co" } });
    const html = await (await call(env, "GET", "/privacy")).text();
    expect(html).toContain("Acme &lt;b&gt;Labs&lt;/b&gt; &amp; Co runs this CRM.");
    expect(html).not.toContain("<b>Labs</b>");
  });
});
