import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig(async () => {
  const migrations = await readD1Migrations("./migrations");
  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: "./wrangler.jsonc" },
        miniflare: {
          // A second, empty database for tests/migration-0018-upgrade.test.ts, which migrates it step by step.
          d1Databases: { MIGRATION_PROOF_DB: "migration-proof" },
          bindings: {
            AUTH_SECRET: "test-only-secret-not-used-anywhere-else",
            TURNSTILE_SECRET: "test-only-turnstile-secret",
            TEST_MIGRATIONS: migrations,
          },
        },
      }),
    ],
    test: {
      include: ["tests/**/*.test.ts"],
      setupFiles: ["./tests/setup/apply-migrations.ts", "./tests/setup/stub-turnstile.ts"],
    },
  };
});
