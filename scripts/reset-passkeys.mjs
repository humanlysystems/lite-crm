#!/usr/bin/env node
// For when the only Admin has lost the device their passkey is on, so no Admin can use People → Reset passkeys.
// Removes that person's passkeys and ends their sessions; they then sign in once by emailed link and add a new
// passkey (the passkey requirement lets someone with none in for that alone).
//   npm run reset:passkeys -- you@company.example --remote
// WRANGLER_CONFIG_FLAG=--config=<generated config> points a remote run at that target's database, as for seed:admin.
// Wrangler's own sign-in to the Cloudflare account is the proof of authority here, as it is for the deploy.
import { wrangler } from "./deploy/run.mjs";

const target = process.argv.includes("--remote") ? "--remote" : "--local";
const email = (process.argv.slice(2).find((arg) => !arg.startsWith("--")) ?? "").trim().toLowerCase();

// The pattern rejects quotes, backslashes and whitespace, so the value is safe to place in the SQL literals below.
if (!/^[^\s@'"\\]+@[^\s@'"\\]+\.[^\s@'"\\]+$/.test(email)) {
  console.error("Usage: npm run reset:passkeys -- <their email> [--remote]");
  process.exit(1);
}

const now = new Date().toISOString();
const user = `(SELECT id FROM users WHERE email = '${email}')`;
const sql = [
  `DELETE FROM passkeys WHERE user_id = ${user};`,
  `UPDATE sessions SET revoked_at = '${now}' WHERE user_id = ${user} AND revoked_at IS NULL;`,
  // Recorded like the in-app reset; the actor is empty because it came from the command line, not a person in the app.
  `INSERT INTO audit_log (id, at, actor_id, action, object_type, object_id, detail) SELECT lower(hex(randomblob(16))), '${now}', NULL, 'user.passkeys_reset', 'user', id, '{"via":"command line"}' FROM users WHERE email = '${email}';`,
].join(" ");

const configFlag = process.env.WRANGLER_CONFIG_FLAG ? [process.env.WRANGLER_CONFIG_FLAG] : [];
if (!wrangler(["d1", "execute", "DB", target, ...configFlag, "--command", sql]).ok) process.exit(1);
console.log(`Reset passkeys for ${email} (${target.slice(2)}), if that address has an account. Ask them to sign in with an emailed link and add a new passkey.`);
