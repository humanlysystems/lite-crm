#!/usr/bin/env node
// Builds, checks and deploys Lite CRM to your own Cloudflare account. Runs the same on macOS, Linux and Windows.
//
//   node scripts/deploy.mjs                 production; asks where it should run and who the first Admin is
//   node scripts/deploy.mjs staging         a separate copy on workers.dev with its own database, bucket and queues
//   node scripts/deploy.mjs --dry-run       build, typecheck, tests, bundle. Needs no account; uploads nothing
//   --reconfigure     ask the questions again instead of reusing deploy.<target>.env
//   --rotate-secrets  replace AUTH_SECRET and TURNSTILE_SECRET on the Worker
//   --yes             deploy without the final confirmation (for CI, where nothing can be asked)
//
// Answers are kept in deploy.<target>.env and .admin-email (both untracked), so later runs just deploy.
// Every step is safe to repeat: resources are created only when missing, secrets set only when missing, the
// first Admin added only to an empty users table.
import { spawnSync } from "node:child_process";
import { randomBytes, createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ask, askSecret, askUntil, canAsk, choose, closeQuestions, confirm } from "./deploy/ask.mjs";
import { listZones, turnstileWidget, whoami, workersSubdomain } from "./deploy/cloudflare.mjs";
import { hardenDomains } from "./deploy/harden.mjs";
import { r2DevUrlIsEnabled } from "./deploy/hardening-rules.mjs";
import { npm, wrangler, wranglerOrFail } from "./deploy/run.mjs";
import { deploySettings, firstSignInEmail, generateConfig, isHostLabel, parseEnvFile, placementOrigin, resourceNames, updateEnvFile } from "./deploy-config.mjs";

const info = (m) => console.log(`[*] ${m}`);
const ok = (m) => console.log(`[ok] ${m}`);
const warn = (m) => console.log(`[!] ${m}`);

const EMAIL_PATTERN = /^[^\s@'"\\]+@[^\s@'"\\]+\.[^\s@'"\\]+$/;
// Cloudflare's always-pass Turnstile test secret: it would let every bot through the sign-in check.
const TEST_TURNSTILE_SECRET = "1x0000000000000000000000000000000AA";
// Long enough for an email to arrive and be opened later the same week; single use either way.
const FIRST_LINK_HOURS = 72;

function parseArgs(argv) {
  const options = { target: "production", dryRun: false, reconfigure: false, rotateSecrets: false, yes: false };
  for (const arg of argv) {
    if (arg === "--dry-run") options.dryRun = true;
    else if (arg === "--reconfigure") options.reconfigure = true;
    else if (arg === "--rotate-secrets") options.rotateSecrets = true;
    else if (arg === "--yes") options.yes = true;
    else if (arg === "staging" || arg === "production") options.target = arg;
    else throw new Error(`Unknown option "${arg}". Use: [staging|production] [--dry-run] [--reconfigure] [--rotate-secrets] [--yes]`);
  }
  return options;
}

// --- Build and check ---------------------------------------------------------------------------------

// Written after a successful install. npm ci empties node_modules first, so a stale marker never survives a reinstall.
const INSTALLED_LOCK_HASH_FILE = join("node_modules", ".lite-crm-lock-hash");

function packageLockHash() {
  return createHash("sha256").update(readFileSync("package-lock.json")).digest("hex");
}

function installedLockHash() {
  return existsSync(INSTALLED_LOCK_HASH_FILE) ? readFileSync(INSTALLED_LOCK_HASH_FILE, "utf8").trim() : "";
}

/**
 * Installs dependencies when node_modules is missing or was installed from a different package-lock.json. Checking
 * only for node_modules meant an update (git pull through install.sh or install.ps1) kept the old, possibly
 * vulnerable, dependencies forever.
 */
function installDependenciesIfLockChanged() {
  const wantedLockHash = packageLockHash();
  if (existsSync("node_modules") && installedLockHash() === wantedLockHash) return;
  info("Installing dependencies...");
  // No install scripts from the dependency tree; only the two packages that need a native step get one.
  npm(["ci", "--ignore-scripts"]);
  npm(["rebuild", "workerd", "esbuild"]);
  writeFileSync(INSTALLED_LOCK_HASH_FILE, `${wantedLockHash}\n`);
}

function buildAndCheck() {
  const major = Number(process.versions.node.split(".")[0]);
  if (major < 24) throw new Error(`Node 24 or later is needed; this is Node ${process.versions.node}.`);
  installDependenciesIfLockChanged();
  info("Building the web app, typechecking and running the tests...");
  npm(["run", "check"]);
  info("Bundling the Worker (no upload)...");
  wranglerOrFail(["deploy", "--dry-run", "--outdir", join(tmpdir(), "lite-crm-dry-run")], "Bundling the Worker");
  ok("Worker bundle is valid.");
}

// --- Cloudflare sign-in and account --------------------------------------------------------------------

function signIn() {
  info("Checking your Cloudflare sign-in...");
  let identity = whoami();
  if (!identity && canAsk() && !process.env.CLOUDFLARE_API_TOKEN) {
    info("Not signed in. Opening Cloudflare in your browser...");
    wrangler(["login"], { interactive: true });
    identity = whoami();
  }
  if (!identity) throw new Error("Not signed in to Cloudflare. Run: npx wrangler login (or set CLOUDFLARE_API_TOKEN).");
  ok(`Signed in${identity.email ? ` as ${identity.email}` : ""}.`);
  return identity;
}

/** The account to deploy into. Exported to every later wrangler call so none of them asks again. */
async function pickAccount(identity) {
  let accountId = process.env.CLOUDFLARE_ACCOUNT_ID;
  if (!accountId) {
    if (identity.accounts.length === 0) throw new Error("This Cloudflare login has no accounts.");
    if (identity.accounts.length === 1 || !canAsk()) accountId = identity.accounts[0].id;
    else accountId = identity.accounts[await choose("Which Cloudflare account?", identity.accounts.map((a) => a.name))].id;
  }
  process.env.CLOUDFLARE_ACCOUNT_ID = accountId;
  const name = identity.accounts.find((a) => a.id === accountId)?.name;
  ok(`Account: ${name ?? accountId}.`);
  return accountId;
}

// --- Where it runs, who signs in first ------------------------------------------------------------------

function readEnvFile(file) {
  return existsSync(file) ? parseEnvFile(readFileSync(file, "utf8")) : {};
}

function savedAdminEmail() {
  const fromFile = existsSync(".admin-email") ? readFileSync(".admin-email", "utf8") : "";
  return (process.env.ADMIN_EMAIL ?? fromFile).trim().toLowerCase();
}

/** One saved answer, so asking again offers it as the default. */
function savedEnvValue(target, key) {
  return (process.env[key] ?? readEnvFile(`deploy.${target}.env`)[key] ?? "").trim();
}

/** Settings from the environment, then deploy.<target>.env; null when something needed is missing. */
function savedSettings(target) {
  const file = readEnvFile(`deploy.${target}.env`);
  const env = Object.fromEntries(["APP_ORIGIN", "MAIL_FROM", "TURNSTILE_SITE_KEY", "SECURITY_EMAIL", "ROUTE", "OBSERVABILITY"].map((k) => [k, process.env[k] ?? file[k]]));
  try {
    return deploySettings(target, env);
  } catch {
    return null;
  }
}

async function askPlacement(target, accountId, worker, zones) {
  const onDomain =
    target === "production" && zones.length > 0
      ? (await choose("Where should Lite CRM run?", [`On workers.dev (free address, ${worker}.<your-subdomain>.workers.dev)`, "On one of my domains"])) === 1
      : false;
  if (!onDomain) {
    const accountSubdomain = await workersSubdomain(accountId);
    if (!accountSubdomain) {
      throw new Error("This account has no workers.dev subdomain yet. Open Workers & Pages in the Cloudflare dashboard once to choose one, then run this again.");
    }
    return { placement: placementOrigin({ kind: "workers_dev", worker, accountSubdomain }), zone: null };
  }
  const zone = zones[await choose("Which domain?", zones)];
  const apex = (await choose(`On ${zone} itself, or a subdomain of it?`, [`A subdomain, such as crm.${zone}`, `${zone} itself`])) === 1;
  if (apex) {
    warn(`Cloudflare adds ${zone} as the Worker's custom domain only if no DNS record already uses that name. Remove any first.`);
    return { placement: placementOrigin({ kind: "apex", zone }), zone };
  }
  const label = await askUntil(`Subdomain (the part before .${zone})`, (a) => (isHostLabel(a.toLowerCase()) ? "" : "Letters, digits and hyphens only, such as crm."), "crm");
  return { placement: placementOrigin({ kind: "subdomain", zone, label: label.toLowerCase() }), zone };
}

/** The address sign-in links come from. It must be on a domain in this account, onboarded to Email Sending. */
async function askMailFrom(zone, zones) {
  let mailZone = zone;
  if (!mailZone) {
    if (zones.length === 0) {
      throw new Error("Sign-in links are sent by email, which needs a domain on this Cloudflare account. Add one in the dashboard, then run this again.");
    }
    mailZone = zones[await choose("Sign-in links are emailed. Which of your domains should they come from?", zones)];
  }
  const belongs = (address) => {
    const domain = address.split("@")[1] ?? "";
    return domain === mailZone || domain.endsWith(`.${mailZone}`);
  };
  const mailFrom = await askUntil("Send email from", (a) => (EMAIL_PATTERN.test(a) && belongs(a.toLowerCase()) ? "" : `An address at ${mailZone}, such as crm@${mailZone}.`), `crm@${mailZone}`);
  return { mailFrom: mailFrom.toLowerCase(), mailDomain: mailFrom.toLowerCase().split("@")[1] };
}

/** Turnstile guards sign-in against bots. Made through the API when the sign-in allows it, else pasted in. */
async function turnstileFor(accountId, hostname) {
  try {
    const widget = await turnstileWidget(accountId, hostname);
    ok(`Turnstile widget for ${hostname}.`);
    return widget;
  } catch (error) {
    warn(`Could not create a Turnstile widget automatically (${error.message}).`);
    console.log(`    In the Cloudflare dashboard: Turnstile > Add widget, hostname ${hostname}, mode Managed.`);
    const siteKey = await askUntil("Turnstile site key", (a) => (a ? "" : "Paste the site key."));
    const secret = await askSecret("Turnstile secret key (not shown)");
    return { siteKey, secret };
  }
}

function enableEmailSending(mailDomain) {
  info(`Turning on Cloudflare Email Sending for ${mailDomain}...`);
  const result = wrangler(["email", "sending", "enable", mailDomain], { capture: true });
  const said = `${result.stdout}\n${result.stderr}`;
  if (result.ok || /already/i.test(said)) ok(`Email Sending is on for ${mailDomain}.`);
  else warn(`Could not turn on Email Sending for ${mailDomain}. Turn it on in the dashboard (Email > Email Sending), or sign-in emails won't arrive.\n${said.trim()}`);
}

/**
 * Asks where Lite CRM runs, where its email comes from and who the first Admin is, then saves the answers.
 * Returns the deploy settings plus what isn't saved in the env file: the Turnstile secret and the Admin email.
 */
async function interview(target, accountId) {
  const worker = resourceNames(target).worker;
  let zones = [];
  try {
    zones = await listZones(accountId);
  } catch (error) {
    warn(`Could not list your domains (${error.message}). Continuing with workers.dev.`);
  }
  const { placement, zone } = await askPlacement(target, accountId, worker, zones);
  const { mailFrom, mailDomain } = await askMailFrom(zone, zones);
  const adminEmail = (
    await askUntil("Email of the first Admin (gets the sign-in link)", (a) => (EMAIL_PATTERN.test(a) ? "" : "Type an email address."), savedAdminEmail())
  ).toLowerCase();
  const securityEmail = (
    await askUntil(
      "Email for security reports (shown on the install's /security page)",
      (a) => (EMAIL_PATTERN.test(a) ? "" : "Type an email address."),
      savedEnvValue(target, "SECURITY_EMAIL") || adminEmail,
    )
  ).toLowerCase();
  const observability = await askObservability();
  const hostname = new URL(placement.origin).hostname;
  const turnstile = await turnstileFor(accountId, hostname);

  const envFile = `deploy.${target}.env`;
  const current = existsSync(envFile) ? readFileSync(envFile, "utf8") : "";
  writeFileSync(
    envFile,
    updateEnvFile(current, {
      APP_ORIGIN: placement.origin,
      MAIL_FROM: mailFrom,
      TURNSTILE_SITE_KEY: turnstile.siteKey,
      SECURITY_EMAIL: securityEmail,
      ROUTE: placement.route ?? "",
      OBSERVABILITY: observability ? "on" : "off",
    }),
  );
  writeFileSync(".admin-email", `${adminEmail}\n`);
  ok(`Saved your answers in ${envFile} and .admin-email (both untracked).`);

  enableEmailSending(mailDomain);
  const settings = deploySettings(target, {
    APP_ORIGIN: placement.origin,
    MAIL_FROM: mailFrom,
    TURNSTILE_SITE_KEY: turnstile.siteKey,
    SECURITY_EMAIL: securityEmail,
    ROUTE: placement.route ?? undefined,
    OBSERVABILITY: observability ? "on" : "off",
  });
  return { settings, turnstileSecret: turnstile.secret, adminEmail };
}

/** Workers Logs and traces: off unless chosen, since each logged request counts toward a per-event bill. */
async function askObservability() {
  console.log("\n    Workers Logs and traces keep each request's logs for debugging in the Cloudflare dashboard.");
  console.log("    They are billed per event past the included amount, which adds up when the CRM is busy.");
  return confirm("Turn on Workers Logs and traces?");
}

/** An env file from before the question: ask once and save the answer; without a terminal, deploy with them off. */
async function observabilityForOlderEnvFile(target) {
  if (!canAsk()) return false;
  const on = await askObservability();
  const envFile = `deploy.${target}.env`;
  writeFileSync(envFile, updateEnvFile(readFileSync(envFile, "utf8"), { OBSERVABILITY: on ? "on" : "off" }));
  return on;
}

async function settingsFor(target, accountId, reconfigure) {
  const saved = reconfigure ? null : savedSettings(target);
  if (saved) {
    ok(`Using deploy.${target}.env: ${saved.origin}.`);
    if (saved.observability === null) saved.observability = await observabilityForOlderEnvFile(target);
    ok(`Workers Logs and traces: ${saved.observability ? "on" : "off"} (OBSERVABILITY in deploy.${target}.env).`);
    return { settings: saved, turnstileSecret: null, adminEmail: savedAdminEmail() };
  }
  if (!canAsk()) throw new Error(`deploy.${target}.env is missing or incomplete, and there is no terminal to ask in. Copy deploy.env.example and fill it in.`);
  return interview(target, accountId);
}

// --- Resources (created only when missing) ----------------------------------------------------------

function ensureResources(names) {
  // A failed listing stops the run: reading it as "nothing exists" would create what already does.
  const findDatabase = () => JSON.parse(wranglerOrFail(["d1", "list", "--json"], "Listing D1 databases")).find((d) => d.name === names.database);
  let database = findDatabase();
  if (!database) {
    info(`Creating D1 database ${names.database}...`);
    wranglerOrFail(["d1", "create", names.database], "Creating the D1 database");
    database = findDatabase();
  }
  const databaseId = database?.uuid ?? database?.id ?? "";
  if (!/^[0-9a-f-]{36}$/.test(databaseId)) throw new Error(`Could not find the id of D1 database ${names.database}.`);
  ok(`D1 database ${names.database}.`);

  const buckets = wranglerOrFail(["r2", "bucket", "list"], "Listing R2 buckets (is R2 enabled on the account?)");
  if (new RegExp(`^name:\\s+${names.bucket}\\s*$`, "m").test(buckets)) ok(`R2 bucket ${names.bucket}.`);
  else {
    info(`Creating private R2 bucket ${names.bucket}...`);
    wranglerOrFail(["r2", "bucket", "create", names.bucket], "Creating the R2 bucket");
    ok(`R2 bucket ${names.bucket} created.`);
  }
  keepBucketPrivate(names.bucket);

  const queues = wranglerOrFail(["queues", "list"], "Listing queues");
  for (const queue of [names.queue, names.deadLetterQueue]) {
    // The listing is a table; a queue name is a whole cell, so match it between separators.
    if (new RegExp(`(^|[\\s│|])${queue}([\\s│|]|$)`, "m").test(queues)) ok(`Queue ${queue}.`);
    else {
      info(`Creating queue ${queue}...`);
      wranglerOrFail(["queues", "create", queue], `Creating queue ${queue}`);
      ok(`Queue ${queue} created.`);
    }
  }
  return databaseId;
}

/**
 * The bucket holds signed contracts and invoices; the Worker reads it through its binding and never needs a public
 * URL. New buckets have the r2.dev URL off, but someone may have switched it on in the dashboard, so every deploy
 * checks and turns it off again.
 */
function keepBucketPrivate(bucket) {
  const status = wrangler(["r2", "bucket", "dev-url", "get", bucket], { capture: true });
  if (!status.ok) {
    warn(`Could not check ${bucket}'s public r2.dev URL. Make sure it is off (R2 > ${bucket} > Settings).`);
    return;
  }
  if (!r2DevUrlIsEnabled(status.stdout)) {
    ok(`R2 bucket ${bucket} has no public URL.`);
    return;
  }
  wranglerOrFail(["r2", "bucket", "dev-url", "disable", bucket, "--force"], `Turning off ${bucket}'s public r2.dev URL`);
  ok(`Turned off the public r2.dev URL of ${bucket}; its files were readable by anyone with the link.`);
}

// --- Secrets (values go through stdin only) ---------------------------------------------------------

function devVar(name) {
  return readEnvFile(".dev.vars")[name] ?? "";
}

async function setSecrets(config, { rotate, turnstileSecret, accountId, hostname }) {
  // After the deploy, because `wrangler secret put` needs the Worker to exist. A failed listing stops the run:
  // reading it as "no secrets yet" would overwrite every secret.
  const existing = wranglerOrFail(["secret", "list", "--config", config], "Listing the Worker's secrets");
  const isSet = (name) => existing.includes(`"${name}"`);
  const put = (name, value) => {
    wranglerOrFail(["secret", "put", name, "--config", config], `Setting ${name}`, { input: value });
    ok(`${name} set.`);
  };

  if (rotate || !isSet("AUTH_SECRET")) {
    // v3 differs: deploy.sh reused AUTH_SECRET from .dev.vars when present; a deployed CRM now always gets its own,
    // so a local development secret never signs production sessions.
    put("AUTH_SECRET", randomBytes(32).toString("hex"));
  } else ok("AUTH_SECRET is set (--rotate-secrets to replace it).");

  if (!rotate && isSet("TURNSTILE_SECRET") && !turnstileSecret) {
    ok("TURNSTILE_SECRET is set.");
    return;
  }
  let secret = turnstileSecret || devVar("TURNSTILE_SECRET");
  if (!secret || secret === TEST_TURNSTILE_SECRET) {
    try {
      secret = (await turnstileWidget(accountId, hostname)).secret;
    } catch (error) {
      warn(`TURNSTILE_SECRET is not set and the widget could not be read (${error.message}). Set it: npx wrangler secret put TURNSTILE_SECRET --config ${config}`);
      return;
    }
  }
  put("TURNSTILE_SECRET", secret);
}

// --- First Admin and their sign-in link ---------------------------------------------------------------

function d1(config, sql) {
  const out = wranglerOrFail(["d1", "execute", "DB", "--remote", "--config", config, "--json", "--command", sql], "Querying D1");
  return JSON.parse(out)[0]?.results ?? [];
}

/**
 * Adds the first Admin to an empty users table, then, while that Admin has never signed in, emails them a
 * single-use sign-in link. The link is printed only when the email could not be sent and a person is at the terminal.
 */
function welcomeFirstAdmin(config, adminEmail, settings) {
  // EMAIL_PATTERN rejects quotes, backslashes and whitespace, so the address is safe inside the SQL literals below.
  if (!EMAIL_PATTERN.test(adminEmail)) {
    warn(`No first Admin email. Run again with --reconfigure, or put one address in .admin-email.`);
    return;
  }
  const now = new Date();
  // The only user id that is not a ULID. Ordering never relies on user ids, so this is harmless.
  d1(
    config,
    `INSERT INTO users (id, email, name, role, active, created_at, updated_at) SELECT '${crypto.randomUUID()}', '${adminEmail}', '', 'admin', 1, '${now.toISOString()}', '${now.toISOString()}' WHERE NOT EXISTS (SELECT 1 FROM users);`,
  );
  const [admin] = d1(
    config,
    `SELECT u.id, EXISTS (SELECT 1 FROM audit_log a WHERE a.actor_id = u.id AND a.action = 'auth.sign_in') AS signed_in FROM users u WHERE u.email = '${adminEmail}' AND u.role = 'admin' AND u.active = 1;`,
  );
  if (!admin) {
    ok(`Users already exist; ${adminEmail} is not an Admin there, so no sign-in link was made.`);
    return;
  }
  if (admin.signed_in) {
    ok(`${adminEmail} has signed in before; sign in at ${settings.origin}.`);
    return;
  }

  // Stored the way the Worker stores sign-in tokens: only the SHA-256 of the raw token.
  const raw = randomBytes(32).toString("base64url");
  const hash = createHash("sha256").update(raw).digest("hex");
  const expires = new Date(now.getTime() + FIRST_LINK_HOURS * 3600_000);
  d1(config, `INSERT INTO login_tokens (token_hash, user_id, expires_at, created_at) VALUES ('${hash}', '${admin.id}', '${expires.toISOString()}', '${now.toISOString()}');`);
  const link = `${settings.origin}/auth/link#token=${raw}`;

  const email = firstSignInEmail({ appName: "Lite CRM", origin: settings.origin, link, hours: FIRST_LINK_HOURS });
  // The link travels as a command-line argument to wrangler on this machine only; it works once and expires.
  // `wrangler email sending send` takes the body only as --text (no stdin or file option as of this Wrangler).
  const sent = wrangler(["email", "sending", "send", "--from", settings.mailFrom, "--from-name", "Lite CRM", "--to", adminEmail, "--subject", email.subject, "--text", email.text], {
    capture: true,
  });
  if (sent.ok) {
    ok(`Emailed a sign-in link to ${adminEmail}.`);
    return;
  }
  warn(`Could not email ${adminEmail} (${(sent.stderr || sent.stdout).trim().split("\n")[0]}).`);
  showUnsentSignInLink(adminEmail, link, settings);
}

/**
 * The link signs in as the first Admin for FIRST_LINK_HOURS, so it is shown only to a person at a terminal. Under
 * --yes or CI, stdout is usually a log file or a build log that others can read, so the link stays out of it.
 */
function showUnsentSignInLink(adminEmail, link, settings) {
  if (process.stdout.isTTY) {
    console.log(`\n    Sign-in link for ${adminEmail} (works once, for ${FIRST_LINK_HOURS} hours):\n    ${link}\n`);
    return;
  }
  warn(
    `The sign-in link is not printed here, because this output is not a terminal and may be kept in logs.\n` +
      `    Either run the deploy again from a terminal (it makes a new link while ${adminEmail} has never signed in),\n` +
      `    or, once Email Sending works for ${settings.mailFrom}, sign in at ${settings.origin} with ${adminEmail}.`,
  );
}

// --- Main ---------------------------------------------------------------------------------------------

function committedOnly() {
  const status = spawnSync("git", ["status", "--porcelain"], { encoding: "utf8" });
  // No git, or not a clone (a downloaded archive): nothing to compare against.
  if (status.status !== 0) return;
  if (status.stdout.trim()) throw new Error("Uncommitted changes. Production deploys only committed code.");
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  buildAndCheck();
  if (options.dryRun) {
    ok("Dry run finished. Nothing was uploaded.");
    return;
  }
  if (options.target === "production") committedOnly();

  const accountId = await pickAccount(signIn());
  const { settings, turnstileSecret, adminEmail } = await settingsFor(options.target, accountId, options.reconfigure);
  const names = resourceNames(options.target);

  console.log(`\n    ${options.target === "production" ? "Production" : "Staging"}: ${settings.origin}`);
  console.log(`    Email from: ${settings.mailFrom}`);
  console.log(`    Security reports to: ${settings.securityEmail}`);
  console.log(`    First Admin: ${adminEmail || "(none)"}\n`);
  if (!options.yes) {
    if (!canAsk()) throw new Error("No terminal to confirm in. Run with --yes to deploy without asking.");
    if (!(await confirm("Deploy now?"))) throw new Error("Not confirmed; nothing was deployed.");
  }
  closeQuestions();

  const databaseId = ensureResources(names);
  const config = `wrangler.${options.target}.generated.jsonc`;
  writeFileSync(config, generateConfig(readFileSync("wrangler.jsonc", "utf8"), options.target, databaseId, settings));

  info("Applying database migrations...");
  if (!wrangler(["d1", "migrations", "apply", "DB", "--remote", "--config", config]).ok) throw new Error("Database migrations failed.");
  info(`Deploying ${names.worker}...`);
  if (!wrangler(["deploy", "--config", config]).ok) throw new Error("wrangler deploy failed.");

  await setSecrets(config, { rotate: options.rotateSecrets, turnstileSecret, accountId, hostname: settings.rpId });
  welcomeFirstAdmin(config, adminEmail, settings);
  await hardenDomains({
    accountId,
    appHostname: settings.rpId,
    mailDomain: settings.mailFrom.split("@")[1],
    zones: await listZones(accountId).catch(() => []),
    interactive: canAsk() && !options.yes,
  });
  closeQuestions();

  info(`Smoke testing ${settings.origin}...`);
  const smoke = spawnSync(process.execPath, ["scripts/smoke.mjs", settings.origin], { stdio: "inherit" });
  if (smoke.status !== 0) throw new Error("Deployed, but the smoke test failed. A new custom domain can take a few minutes; run: node scripts/smoke.mjs " + settings.origin);
  ok(`Lite CRM is up at ${settings.origin}.`);
}

main().catch((error) => {
  closeQuestions();
  console.error(`[x] ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
