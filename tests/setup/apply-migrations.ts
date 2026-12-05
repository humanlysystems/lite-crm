import { applyD1Migrations, env } from "cloudflare:test";

// Runs once per test file. Each file gets isolated storage, so every file starts from a migrated, empty database.
await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);

// New installs require a passkey for Admins (src/auth/passkey-policy.ts). Most tests sign Admins in by emailed
// link and are about something else, so the requirement is off here; tests/passkey-policy.test.ts removes this
// row to check the real default.
await env.DB.prepare("INSERT INTO settings (key, value, updated_at) VALUES ('require_passkey_admins', '0', '2026-01-01T00:00:00Z')").run();
