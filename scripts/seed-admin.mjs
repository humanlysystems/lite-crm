#!/usr/bin/env node
// Inserts the first Admin into D1, only when the users table is empty.
// The email comes from ADMIN_EMAIL or the untracked .admin-email file, never from the repo.
//   ADMIN_EMAIL=you@company.example npm run seed:admin            (local D1)
//   npm run seed:admin -- --remote                                 (remote D1, uses .admin-email)
// WRANGLER_CONFIG_FLAG=--config=<generated config> points a remote run at that target's database.
// Deploys add the first Admin themselves (scripts/deploy.mjs); this is for local development and repairs.
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { wrangler } from "./deploy/run.mjs";

const target = process.argv.includes("--remote") ? "--remote" : "--local";
const fromFile = existsSync(".admin-email") ? readFileSync(".admin-email", "utf8") : "";
const email = (process.env.ADMIN_EMAIL ?? fromFile).trim().toLowerCase();

// The pattern rejects quotes, backslashes and whitespace, so the value is safe to place in the SQL literal below.
if (!/^[^\s@'"\\]+@[^\s@'"\\]+\.[^\s@'"\\]+$/.test(email)) {
  console.error("Set ADMIN_EMAIL or put one address in .admin-email (untracked).");
  process.exit(1);
}

const now = new Date().toISOString();
// The only user id that is not a ULID. Ordering never relies on user ids, so this is harmless.
const id = randomUUID();
const sql =
  `INSERT INTO users (id, email, name, role, active, created_at, updated_at) ` +
  `SELECT '${id}', '${email}', '', 'admin', 1, '${now}', '${now}' ` +
  `WHERE NOT EXISTS (SELECT 1 FROM users);`;

const configFlag = process.env.WRANGLER_CONFIG_FLAG ? [process.env.WRANGLER_CONFIG_FLAG] : [];
if (!wrangler(["d1", "execute", "DB", target, ...configFlag, "--command", sql]).ok) process.exit(1);
console.log(`Seeded ${email} as Admin if no users existed (${target.slice(2)}).`);
