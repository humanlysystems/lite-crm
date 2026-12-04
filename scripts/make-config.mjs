#!/usr/bin/env node
// Writes the untracked wrangler.<target>.generated.jsonc that scripts/deploy.mjs deploys with.
// scripts/deploy.mjs writes it itself; this is for deploying by hand.
//   node scripts/make-config.mjs <staging|production> <d1-database-id>
// Settings come from deploy.<target>.env (untracked; see deploy.env.example), and variables already set in
// the environment win over the file. The tracked wrangler.jsonc is never edited.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { deploySettings, generateConfig, parseEnvFile } from "./deploy-config.mjs";

const [target, databaseId] = process.argv.slice(2);
if (!target || !databaseId) {
  console.error("Usage: node scripts/make-config.mjs <staging|production> <d1-database-id>");
  process.exit(2);
}

const envFile = `deploy.${target}.env`;
const fromFile = existsSync(envFile) ? parseEnvFile(readFileSync(envFile, "utf8")) : {};
const keys = ["APP_ORIGIN", "MAIL_FROM", "TURNSTILE_SITE_KEY", "SECURITY_EMAIL", "ROUTE"];
const env = Object.fromEntries(keys.map((k) => [k, process.env[k] ?? fromFile[k]]));

try {
  const settings = deploySettings(target, env);
  const output = `wrangler.${target}.generated.jsonc`;
  writeFileSync(output, generateConfig(readFileSync("wrangler.jsonc", "utf8"), target, databaseId, settings));
  console.log(`Wrote ${output} for ${settings.origin}.`);
} catch (error) {
  console.error(`${envFile}: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}
