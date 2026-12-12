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
// In Cloudflare's Workers Builds for a copy made by the Deploy to Cloudflare button, `npm run deploy` with no
// arguments takes its own short path instead (deployFromButton below).
//
// Answers are kept in deploy.<target>.env and .admin-email (both untracked), so later runs just deploy.
// Every step is safe to repeat: resources are created only when missing, secrets set only when missing, the
// first Admin added only to an empty users table.
import { spawnSync } from "node:child_process";
import { randomBytes, createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ask, askSecret, askUntil, canAsk, choose, closeQuestions, confirm } from "./deploy/ask.mjs";
import { accountChoice } from "./deploy/account-choice.mjs";
import { listZones, turnstileWidget, whoami, workersSubdomain } from "./deploy/cloudflare.mjs";
import { hardenDomains } from "./deploy/harden.mjs";
import { r2DevUrlIsEnabled } from "./deploy/hardening-rules.mjs";
import { npm, wrangler, wranglerOrFail } from "./deploy/run.mjs";
import {
  buttonConfig,
  buttonSettings,
  configNames,
  configVars,
  deploySettings,
  firstSignInEmail,
  plainTextMime,
  generateConfig,
  isButtonBuild,
  isHostLabel,
  parseEnvFile,
  placementOrigin,
  resourceNames,
  turnstileProbeVerdict,
  updateEnvFile,
} from "./deploy-config.mjs";

const info = (m) => console.log(`[*] ${m}`);
// Needs zod, so it is loaded only once dependencies are installed (scripts/deploy/admin-email.mjs).
const loadAdminEmailCheck = async () => (await import("./deploy/admin-email.mjs")).isAdminEmail;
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
async function pickAccount(identity, unattended) {
  // --yes means nobody confirms, so nobody picks either: an ambiguous account stops the deploy.
  const choice = accountChoice(identity.accounts, process.env.CLOUDFLARE_ACCOUNT_ID, canAsk() && !unattended);
  const accountId = "id" in choice ? choice.id : identity.accounts[await choose("Which Cloudflare account?", identity.accounts.map((a) => a.name))].id;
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
  const isAdminEmail = await loadAdminEmailCheck();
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
    await askUntil("Email of the first Admin (gets the sign-in link)", (a) => (isAdminEmail(a.toLowerCase()) ? "" : "Type an email address."), savedAdminEmail())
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

/** Adds the first Admin, only to an empty users table, so every later deploy leaves the users alone. */
function addFirstAdmin(config, adminEmail, now = new Date()) {
  // The only user id that is not a ULID. Ordering never relies on user ids, so this is harmless.
  d1(
    config,
    `INSERT INTO users (id, email, name, role, active, created_at, updated_at) SELECT '${crypto.randomUUID()}', '${adminEmail}', '', 'admin', 1, '${now.toISOString()}', '${now.toISOString()}' WHERE NOT EXISTS (SELECT 1 FROM users);`,
  );
}

/**
 * Adds the first Admin to an empty users table, then, while that Admin has never signed in, emails them a
 * single-use sign-in link. The link is printed only when the email could not be sent and a person is at the terminal.
 */
async function welcomeFirstAdmin(config, adminEmail, settings) {
  const isAdminEmail = await loadAdminEmailCheck();
  // isAdminEmail rejects quotes, backslashes and whitespace, so the address is safe inside the SQL literals below.
  if (!isAdminEmail(adminEmail)) {
    warn(`No first Admin email. Run again with --reconfigure, or put one address in .admin-email.`);
    return;
  }
  const now = new Date();
  addFirstAdmin(config, adminEmail, now);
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
  const sent = sendWithoutLinkInArgs(settings.mailFrom, adminEmail, email);
  if (sent.ok) {
    ok(`Emailed a sign-in link to ${adminEmail}.`);
    return;
  }
  warn(`Could not email ${adminEmail} (${(sent.stderr || sent.stdout).trim().split("\n")[0]}).`);
  showUnsentSignInLink(adminEmail, link, settings);
}

/**
 * Sends the email through `wrangler email sending send-raw --mime-file`. The body holds a sign-in link, and a
 * command-line argument shows in the process list to every local user, so the message goes in a file only this
 * user can read, in a fresh private folder, removed as soon as wrangler is done.
 */
function sendWithoutLinkInArgs(from, to, email) {
  const folder = mkdtempSync(join(tmpdir(), "lite-crm-mail-"));
  try {
    const file = join(folder, "message.eml");
    writeFileSync(file, plainTextMime({ fromName: "Lite CRM", from, to, subject: email.subject, text: email.text }), { mode: 0o600 });
    return wrangler(["email", "sending", "send-raw", "--from", from, "--to", to, "--mime-file", file], { capture: true });
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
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

// --- Deploy to Cloudflare button ---------------------------------------------------------------------
// Runs instead of everything above when Cloudflare's Workers Builds runs `npm run deploy` for a copy made by the
// button. Nothing can be asked there, and Cloudflare has already created the database, bucket and queues and set
// the secrets typed into its form; the answers are the vars in the copy's wrangler.jsonc (scripts/deploy-config.mjs).

const BUTTON_CONFIG = "wrangler.button.generated.jsonc";

/** The Worker's workers.dev address, or null when the account's subdomain can't be read with the build's token. */
async function workersDevOriginFor(worker) {
  const accountId = process.env.CLOUDFLARE_ACCOUNT_ID || whoami()?.accounts[0]?.id;
  if (!accountId) return null;
  try {
    const accountSubdomain = await workersSubdomain(accountId);
    return accountSubdomain ? placementOrigin({ kind: "workers_dev", worker, accountSubdomain }).origin : null;
  } catch (error) {
    warn(`Could not look up the account's workers.dev subdomain (${error.message}).`);
    return null;
  }
}

/**
 * The form sets both secrets, but an installer can clear one later in the dashboard. A missing AUTH_SECRET gets a
 * new random one; a missing TURNSTILE_SECRET can't be made here, since the build's token can't create widgets.
 */
function checkButtonSecrets(config) {
  const existing = wranglerOrFail(["secret", "list", "--config", config], "Listing the Worker's secrets");
  if (!existing.includes('"AUTH_SECRET"')) {
    wranglerOrFail(["secret", "put", "AUTH_SECRET", "--config", config], "Setting AUTH_SECRET", { input: randomBytes(32).toString("hex") });
    ok("AUTH_SECRET was missing; set a new random one.");
  }
  if (!existing.includes('"TURNSTILE_SECRET"')) {
    throw new Error("TURNSTILE_SECRET is not set. Add your Turnstile widget's secret under the Worker's Settings > Variables and Secrets, then deploy again.");
  }
}

/**
 * The build can't read secrets, so it asks the deployed CRM: a sign-in check with Cloudflare's dummy Turnstile token
 * must be refused. If it is accepted, TURNSTILE_SECRET is Cloudflare's always-pass test secret and every bot gets past
 * sign-in. /api/auth/start only answers whether to offer a passkey, so the check writes and sends nothing. It also
 * passes the CSRF check only when APP_ORIGIN is the address the CRM really answers on.
 * Runs before the first Admin is added: until it passes, the CRM has nobody to sign in as.
 */
async function checkTurnstileSecret(settings) {
  const request = {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: settings.origin, "X-Requested-With": "lite-crm" },
    body: JSON.stringify({ email: `deploy-check@${settings.rpId}`, turnstileToken: "XXXX.DUMMY.TOKEN.XXXX" }),
  };
  const REFUSALS_NEEDED = 3;
  let refusals = 0;
  let lastAnswer = "no answer";
  // A new workers.dev address can take a minute or two to answer everywhere.
  for (let attempt = 1; attempt <= 12; attempt++) {
    try {
      const response = await fetch(`${settings.origin}/api/auth/start`, request);
      const verdict = turnstileProbeVerdict(response.status, await response.json().catch(() => null));
      // The app also answers bot_check when siteverify itself fails, so one refusal could hide the test secret during a
      // brief outage. Several, 10 seconds apart, make that unlikely; the test secret is accepted on any answered try.
      if (verdict === "refuses-dummy" && ++refusals >= REFUSALS_NEEDED) {
        return ok("Sign-in refuses Cloudflare's test token, so TURNSTILE_SECRET is not the always-pass test secret.");
      }
      if (verdict === "test-secret") {
        throw new Error("TURNSTILE_SECRET is Cloudflare's always-pass test secret, which lets every bot through sign-in. Put your own widget's secret under the Worker's Settings > Variables and Secrets, then deploy again.");
      }
      // A server error may be the new Worker starting up, so it is tried again like no answer at all.
      if (verdict !== "refuses-dummy") lastAnswer = verdict === "missing-secret" ? `HTTP ${response.status} (a server error: is TURNSTILE_SECRET set?)` : `HTTP ${response.status}`;
    } catch (error) {
      if (!(error instanceof TypeError)) throw error;
      lastAnswer = error.message;
    }
    await new Promise((resolve) => setTimeout(resolve, 10_000));
  }
  throw new Error(`Could not check TURNSTILE_SECRET: ${settings.origin}/api/auth/start answered ${lastAnswer}. The first Admin was not added; retry the deployment from the Cloudflare dashboard.`);
}

async function deployFromButton() {
  info("Deploying a copy made by the Deploy to Cloudflare button.");
  const baseConfig = readFileSync("wrangler.jsonc", "utf8");
  const names = configNames(baseConfig);
  const { settings, adminEmail } = buttonSettings(configVars(baseConfig), await workersDevOriginFor(names.worker), await loadAdminEmailCheck());
  writeFileSync(BUTTON_CONFIG, buttonConfig(baseConfig, settings));
  ok(`Lite CRM runs at ${settings.origin}; email comes from ${settings.mailFrom}.`);

  info("Applying database migrations...");
  if (!wrangler(["d1", "migrations", "apply", "DB", "--remote", "--config", BUTTON_CONFIG]).ok) throw new Error("Database migrations failed.");
  info(`Deploying ${names.worker}...`);
  if (!wrangler(["deploy", "--config", BUTTON_CONFIG]).ok) throw new Error("wrangler deploy failed.");

  checkButtonSecrets(BUTTON_CONFIG);
  await checkTurnstileSecret(settings);
  addFirstAdmin(BUTTON_CONFIG, adminEmail);
  ok("First Admin added (only when there were no users yet).");
  if (names.bucket) keepBucketPrivate(names.bucket);

  // A new workers.dev address can take a minute to answer everywhere, so a failed smoke test is reported, not fatal.
  const smoke = spawnSync(process.execPath, ["scripts/smoke.mjs", settings.origin], { stdio: "inherit" });
  if (smoke.status !== 0) warn(`The smoke test failed; a new address can take a few minutes. Open ${settings.origin} shortly.`);
  ok(`Lite CRM is up at ${settings.origin}. Sign in there with the first Admin's email; Email Sending must be on for ${settings.mailFrom.split("@")[1]}.`);
}

// --- Main ---------------------------------------------------------------------------------------------

function committedOnly() {
  const status = spawnSync("git", ["status", "--porcelain"], { encoding: "utf8" });
  // No git, or not a clone (a downloaded archive): nothing to compare against.
  if (status.status !== 0) return;
  if (status.stdout.trim()) throw new Error("Uncommitted changes. Production deploys only committed code.");
}

async function main() {
  const args = process.argv.slice(2);
  if (isButtonBuild(process.env, args)) {
    await deployFromButton();
    return;
  }
  const options = parseArgs(args);
  buildAndCheck();
  if (options.dryRun) {
    ok("Dry run finished. Nothing was uploaded.");
    return;
  }
  if (options.target === "production") committedOnly();

  const accountId = await pickAccount(signIn(), options.yes);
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
  await welcomeFirstAdmin(config, adminEmail, settings);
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
