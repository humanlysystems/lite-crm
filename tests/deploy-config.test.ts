import { describe, expect, it } from "vitest";
import {
  deploySettings,
  firstSignInEmail,
  generateConfig,
  isHostLabel,
  parseEnvFile,
  placementOrigin,
  resourceNames,
  stripJsonComments,
  updateEnvFile,
} from "../scripts/deploy-config.mjs";

const BASE = `{
  "$schema": "./node_modules/wrangler/config-schema.json",
  "name": "lite-crm", // the Worker
  /* block comment */
  "vars": { "APP_ORIGIN": "http://localhost:8787", "RP_ID": "localhost", "MAIL_FROM": "crm@example.com", "TURNSTILE_SITE_KEY": "x", "APP_NAME": "Lite CRM" },
  "d1_databases": [{ "binding": "DB", "database_name": "lite-crm", "database_id": "00000000-0000-0000-0000-000000000000", "migrations_dir": "migrations" }],
  "r2_buckets": [{ "binding": "FILES", "bucket_name": "lite-crm-files" }],
  "queues": {
    "producers": [{ "binding": "JOBS", "queue": "lite-crm-jobs" }],
    "consumers": [
      { "queue": "lite-crm-jobs", "max_retries": 5, "dead_letter_queue": "lite-crm-jobs-dlq" },
      { "queue": "lite-crm-jobs-dlq", "max_retries": 2 },
    ],
  },
  "send_email": [{ "name": "EMAIL" }],
  "ratelimits": [
    { "name": "AUTH_LIMITER", "namespace_id": "2001", "simple": { "limit": 10, "period": 60 } },
    { "name": "INTAKE_LIMITER", "namespace_id": "2002", "simple": { "limit": 20, "period": 60 } },
    { "name": "API_LIMITER", "namespace_id": "2003", "simple": { "limit": 120, "period": 60 } },
  ],
  "workers_dev": true,
  "observability": { "enabled": true, "logs": { "enabled": true }, "traces": { "enabled": true } },
}`;

const DB_ID = "3f2a9c1e-7b4d-4e8a-9c2f-1a2b3c4d5e6f";
const settings = { APP_ORIGIN: "https://crm.acme.example", MAIL_FROM: "crm@acme.example", TURNSTILE_SITE_KEY: "0x4AAAAAAAexample", SECURITY_EMAIL: "Security@Acme.example" };

describe("deploy config", () => {
  it("strips comments and trailing commas but keeps // inside strings", () => {
    const parsed = JSON.parse(stripJsonComments(`{ "url": "https://a.example//x", // note\n "list": [1, 2,], /* gone */ "q": "say \\"//\\"" }`));
    expect(parsed).toEqual({ url: "https://a.example//x", list: [1, 2], q: 'say "//"' });
  });

  it("reads env files as data: comments, blanks and quotes", () => {
    expect(parseEnvFile(`# deploy\nAPP_ORIGIN="https://crm.acme.example"\n\nMAIL_FROM='crm@acme.example'\nBROKEN\nROUTE=crm.acme.example\r\n`)).toEqual({
      APP_ORIGIN: "https://crm.acme.example",
      MAIL_FROM: "crm@acme.example",
      ROUTE: "crm.acme.example",
    });
  });

  it("gives staging its own resources", () => {
    expect(resourceNames("staging")).toEqual({
      worker: "lite-crm-staging",
      database: "lite-crm-staging",
      bucket: "lite-crm-staging-files",
      queue: "lite-crm-staging-jobs",
      deadLetterQueue: "lite-crm-staging-jobs-dlq",
    });
    expect(resourceNames("production").worker).toBe("lite-crm");
    expect(() => resourceNames("dev")).toThrow(/Unknown target/);
  });

  it("checks settings: https origin only, mail address, Turnstile key, security contact, route only for production on the same host", () => {
    expect(deploySettings("staging", settings)).toEqual({
      origin: "https://crm.acme.example",
      rpId: "crm.acme.example",
      mailFrom: "crm@acme.example",
      turnstileSiteKey: "0x4AAAAAAAexample",
      securityEmail: "security@acme.example",
      route: null,
      observability: null,
    });
    expect(() => deploySettings("staging", { ...settings, APP_ORIGIN: "http://crm.acme.example" })).toThrow(/https/);
    expect(() => deploySettings("staging", { ...settings, APP_ORIGIN: "https://crm.acme.example/app" })).toThrow(/origin only/);
    expect(() => deploySettings("staging", { ...settings, MAIL_FROM: "nope" })).toThrow(/MAIL_FROM/);
    expect(() => deploySettings("staging", { ...settings, TURNSTILE_SITE_KEY: "" })).toThrow(/TURNSTILE_SITE_KEY/);
    expect(() => deploySettings("staging", { ...settings, SECURITY_EMAIL: "" })).toThrow(/SECURITY_EMAIL/);
    expect(() => deploySettings("staging", { ...settings, SECURITY_EMAIL: "not an address" })).toThrow(/SECURITY_EMAIL/);
    expect(() => deploySettings("staging", { ...settings, ROUTE: "crm.acme.example" })).toThrow(/production only/);
    expect(() => deploySettings("production", { ...settings, ROUTE: "other.acme.example" })).toThrow(/host of APP_ORIGIN/);
    expect(deploySettings("production", { ...settings, ROUTE: "crm.acme.example" }).route).toBe("crm.acme.example");
  });

  it("Workers Logs and traces follow OBSERVABILITY: on keeps the tracked config's, off or unset turns them off", () => {
    const observabilityOf = (value: string | undefined) =>
      JSON.parse(stripJsonComments(generateConfig(BASE, "production", DB_ID, deploySettings("production", { ...settings, OBSERVABILITY: value })))).observability;
    const off = { enabled: false, logs: { enabled: false }, traces: { enabled: false } };
    expect(observabilityOf("off")).toEqual(off);
    expect(observabilityOf(undefined)).toEqual(off);
    expect(observabilityOf("on")).toEqual({ enabled: true, logs: { enabled: true }, traces: { enabled: true } });
    expect(() => deploySettings("production", { ...settings, OBSERVABILITY: "maybe" })).toThrow(/OBSERVABILITY/);
  });

  it("generates a staging config with its names, the real D1 id and its vars", () => {
    const text = generateConfig(BASE, "staging", DB_ID, deploySettings("staging", settings));
    expect(text.startsWith("// Generated by scripts/make-config.mjs for staging.")).toBe(true);
    const config = JSON.parse(stripJsonComments(text));
    expect(config.$schema).toBeUndefined();
    expect(config.name).toBe("lite-crm-staging");
    expect(config.vars).toEqual({ APP_ORIGIN: "https://crm.acme.example", RP_ID: "crm.acme.example", MAIL_FROM: "crm@acme.example", TURNSTILE_SITE_KEY: "0x4AAAAAAAexample", SECURITY_EMAIL: "security@acme.example", APP_NAME: "Lite CRM" });
    expect(config.d1_databases[0]).toMatchObject({ database_name: "lite-crm-staging", database_id: DB_ID, migrations_dir: "migrations" });
    expect(config.r2_buckets[0].bucket_name).toBe("lite-crm-staging-files");
    expect(config.queues.producers[0].queue).toBe("lite-crm-staging-jobs");
    expect(config.queues.consumers[0]).toMatchObject({ queue: "lite-crm-staging-jobs", dead_letter_queue: "lite-crm-staging-jobs-dlq", max_retries: 5 });
    expect(config.queues.consumers[1].queue).toBe("lite-crm-staging-jobs-dlq");
    expect(config.workers_dev).toBe(true);
    expect(config.routes).toBeUndefined();
  });

  it("lets the EMAIL binding send only from MAIL_FROM", () => {
    for (const target of ["staging", "production"]) {
      const config = JSON.parse(stripJsonComments(generateConfig(BASE, target, DB_ID, deploySettings(target, settings))));
      expect(config.send_email).toEqual([{ name: "EMAIL", allowed_sender_addresses: ["crm@acme.example"] }]);
    }
  });

  it("gives staging its own rate limiter namespaces, so it never shares counters with production in one account", () => {
    const namespaceIds = (target: string) =>
      JSON.parse(stripJsonComments(generateConfig(BASE, target, DB_ID, deploySettings(target, settings)))).ratelimits.map(
        (limiter: { name: string; namespace_id: string }) => [limiter.name, limiter.namespace_id],
      );
    expect(namespaceIds("production")).toEqual([
      ["AUTH_LIMITER", "2001"],
      ["INTAKE_LIMITER", "2002"],
      ["API_LIMITER", "2003"],
    ]);
    expect(namespaceIds("staging")).toEqual([
      ["AUTH_LIMITER", "2101"],
      ["INTAKE_LIMITER", "2102"],
      ["API_LIMITER", "2103"],
    ]);
    const nonNumeric = BASE.replace('"namespace_id": "2001"', '"namespace_id": "auth"');
    expect(() => generateConfig(nonNumeric, "staging", DB_ID, deploySettings("staging", settings))).toThrow(/namespace_id/);
  });

  it("puts production on its custom domain and turns workers.dev off", () => {
    const config = JSON.parse(stripJsonComments(generateConfig(BASE, "production", DB_ID, deploySettings("production", { ...settings, ROUTE: "crm.acme.example" }))));
    expect(config.name).toBe("lite-crm");
    expect(config.routes).toEqual([{ pattern: "crm.acme.example", custom_domain: true }]);
    expect(config.workers_dev).toBe(false);
  });

  it("refuses the placeholder or a malformed D1 id", () => {
    const s = deploySettings("staging", settings);
    expect(() => generateConfig(BASE, "staging", "00000000-0000-0000-0000-000000000000", s)).toThrow(/Not a D1 database id/);
    expect(() => generateConfig(BASE, "staging", "abc", s)).toThrow(/Not a D1 database id/);
  });

  it("turns where-to-run answers into an address and a custom domain", () => {
    expect(placementOrigin({ kind: "workers_dev", worker: "lite-crm", accountSubdomain: "acme" })).toEqual({ origin: "https://lite-crm.acme.workers.dev", route: null });
    expect(placementOrigin({ kind: "subdomain", zone: "acme.example", label: "crm" })).toEqual({ origin: "https://crm.acme.example", route: "crm.acme.example" });
    expect(placementOrigin({ kind: "apex", zone: "acme.example" })).toEqual({ origin: "https://acme.example", route: "acme.example" });
    expect(() => placementOrigin({ kind: "subdomain", zone: "acme.example", label: "-bad" })).toThrow(/subdomain/);
    expect(() => placementOrigin({ kind: "workers_dev", worker: "lite-crm", accountSubdomain: "" })).toThrow(/workers.dev/);
  });

  it("accepts only single DNS labels as a subdomain", () => {
    for (const ok of ["crm", "lite-crm", "a1"]) expect(isHostLabel(ok)).toBe(true);
    for (const bad of ["", "-crm", "crm-", "crm.sales", "CRM!", "a".repeat(64)]) expect(isHostLabel(bad)).toBe(false);
  });

  it("updates an env file in place, keeping comments and other keys", () => {
    const before = "# where it lives\nAPP_ORIGIN=https://old.example\n\n# keep\nOTHER=1\n";
    const after = updateEnvFile(before, { APP_ORIGIN: "https://crm.acme.example", ROUTE: "crm.acme.example", MAIL_FROM: undefined });
    expect(after).toBe("# where it lives\nAPP_ORIGIN=https://crm.acme.example\n\n# keep\nOTHER=1\nROUTE=crm.acme.example\n");
    expect(parseEnvFile(updateEnvFile("", { ROUTE: "" }))).toEqual({});
    // A value never smuggles a second line into the file.
    expect(() => updateEnvFile("", { MAIL_FROM: "a@b.example\nAPP_ORIGIN=x" })).toThrow(/one line/);
  });

  it("writes the first Admin's sign-in email", () => {
    const email = firstSignInEmail({ appName: "Lite CRM", origin: "https://crm.acme.example", link: "https://crm.acme.example/auth/link#token=abc", hours: 72 });
    expect(email.subject).toBe("Sign in to Lite CRM");
    expect(email.text).toContain("https://crm.acme.example/auth/link#token=abc");
    expect(email.text).toContain("72 hours");
    expect(email.text).toContain("https://crm.acme.example");
  });
});
