import { defineConfig, devices } from "@playwright/test";

// Same port and origin as wrangler.jsonc APP_ORIGIN, so CSRF Origin checks and the passkey RP ID match.
const ORIGIN = "http://localhost:8787";
// A separate local D1 store, wiped on each run, so e2e never touches your dev data.
const PERSIST = ".wrangler/e2e";
// New installs require a passkey for Admins. The suite signs Admins in by emailed link to test everything else,
// so the requirement starts off here; e2e/passkey.spec.ts turns it on to check the "add a passkey" screen.
const E2E_SETTINGS = "INSERT INTO settings (key, value, updated_at) VALUES ('require_passkey_admins', '0', '2026-01-01T00:00:00Z')";

export default defineConfig({
  testDir: "e2e",
  workers: 1,
  // Tests seed rows by shelling out to `wrangler d1 execute` (e2e/support.ts), which takes several seconds a
  // call and gets slower late in a full run. 30s left a few mobile tests timing out mid-step, never failing
  // an assertion; 60s gives the seeding room without hiding a real hang.
  timeout: 60_000,
  retries: process.env.CI ? 1 : 0,
  use: { baseURL: ORIGIN, trace: "retain-on-failure" },
  projects: [
    { name: "desktop", use: { ...devices["Desktop Chrome"] } },
    { name: "mobile", use: { ...devices["Pixel 7"] } },
  ],
  webServer: {
    command: `rm -rf ${PERSIST} && npx wrangler d1 migrations apply DB --local --persist-to ${PERSIST} && npx wrangler d1 execute DB --local --persist-to ${PERSIST} --command "${E2E_SETTINGS}" && npx wrangler dev --persist-to ${PERSIST}`,
    url: `${ORIGIN}/api/health`,
    // Never reuse a running dev server: it would use your dev database, not the e2e one.
    reuseExistingServer: false,
    timeout: 180_000,
  },
});
