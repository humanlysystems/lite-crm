import { defineConfig, devices } from "@playwright/test";

// Same port and origin as wrangler.jsonc APP_ORIGIN, so CSRF Origin checks and the passkey RP ID match.
const ORIGIN = "http://localhost:8787";
// A separate local D1 store, wiped on each run, so e2e never touches your dev data.
const PERSIST = ".wrangler/e2e";

export default defineConfig({
  testDir: "e2e",
  workers: 1,
  retries: process.env.CI ? 1 : 0,
  use: { baseURL: ORIGIN, trace: "retain-on-failure" },
  projects: [
    { name: "desktop", use: { ...devices["Desktop Chrome"] } },
    { name: "mobile", use: { ...devices["Pixel 7"] } },
  ],
  webServer: {
    command: `rm -rf ${PERSIST} && npx wrangler d1 migrations apply DB --local --persist-to ${PERSIST} && npx wrangler dev --persist-to ${PERSIST}`,
    url: `${ORIGIN}/api/health`,
    // Never reuse a running dev server: it would use your dev database, not the e2e one.
    reuseExistingServer: false,
    timeout: 180_000,
  },
});
