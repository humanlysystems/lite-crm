import { applyD1Migrations, env } from "cloudflare:test";

// Runs once per test file. Each file gets isolated storage, so every file starts from a migrated, empty database.
await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
