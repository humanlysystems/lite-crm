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

  it("privacy covers signers, files, PDFs and the signer cookie, and links to /security", async () => {
    const { env } = testEnv();
    const html = await (await call(env, "GET", "/privacy")).text();
    for (const phrase of ["Turnstile", "usually invisible", "People asked to sign", "IP address", "Browser Run", "one hour", "Stripe", 'href="/security"']) {
      expect(html).toContain(phrase);
    }
  });

  it("/security is public, names Cloudflare hosting and the install's security contact", async () => {
    const { env } = testEnv();
    const res = await call(env, "GET", "/security");
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toContain("text/html");
    expect(res.headers.get("Content-Security-Policy")).toContain("default-src 'none'");
    const html = await res.text();
    expect(html).toContain("<h1>Security</h1>");
    for (const phrase of ["Cloudflare Workers", "D1", "R2", "Turnstile", "passkey", "ML-DSA", "audit log", "Content-Security-Policy", "HMAC-SHA256", "AES-GCM"]) {
      expect(html).toContain(phrase);
    }
    expect(html).toContain('<a href="mailto:security@example.com">security@example.com</a>');
    expect(html).toContain('href="https://litecrm.org/security"');
  });

  it("/.well-known/security.txt follows RFC 9116 with the install's contact", async () => {
    const { env } = testEnv();
    const res = await call(env, "GET", "/.well-known/security.txt");
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toContain("text/plain");
    const text = await res.text();
    expect(text).toContain("Contact: mailto:security@example.com\n");
    expect(text).toContain("Policy: http://localhost:8787/security\n");
    expect(text).toContain("Canonical: http://localhost:8787/.well-known/security.txt\n");
    const expires = /^Expires: (\S+)$/m.exec(text)?.[1] ?? "";
    const days = (Date.parse(expires) - Date.now()) / 86_400_000;
    expect(days).toBeGreaterThan(300);
    expect(days).toBeLessThanOrEqual(366);
  });
});
