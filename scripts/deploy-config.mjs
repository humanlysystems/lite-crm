// Pure helpers behind scripts/deploy.mjs and scripts/make-config.mjs. No file system, no network, no process access,
// so the same code is unit tested in the Workers runtime (tests/deploy-config.test.ts).

export const DEPLOY_TARGETS = ["staging", "production"];
export const D1_PLACEHOLDER_ID = "00000000-0000-0000-0000-000000000000";
// Rate limiter namespace ids are account-wide, not per Worker: staging and production deployed to one account with
// the same ids would share counters, so staging traffic could lock production users out. Staging shifts each id by
// this much (2001 -> 2101); production keeps the ids in wrangler.jsonc.
export const STAGING_RATE_LIMIT_NAMESPACE_OFFSET = 100;

/**
 * Cloudflare resource names per target. Staging gets its own of everything, so a staging run can never read
 * or write production data.
 */
export function resourceNames(target) {
  assertTarget(target);
  const base = target === "production" ? "lite-crm" : "lite-crm-staging";
  return {
    worker: base,
    database: base,
    bucket: `${base}-files`,
    queue: `${base}-jobs`,
    deadLetterQueue: `${base}-jobs-dlq`,
  };
}

/**
 * Removes // and /* *\/ comments and trailing commas from JSONC. Comment markers inside strings are kept:
 * a URL value such as "https://crm.example" must survive.
 */
export function stripJsonComments(text) {
  let out = "";
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    const next = text[i + 1];
    if (inString) {
      out += ch;
      if (ch === "\\") {
        out += next ?? "";
        i++;
      } else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
    } else if (ch === "/" && next === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      out += "\n";
    } else if (ch === "/" && next === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i++;
      i++;
    } else out += ch;
  }
  // Trailing commas before } or ] (outside strings, which no longer hold comments at this point).
  return out.replace(/,(\s*[}\]])/g, "$1");
}

/** KEY=value lines; # comments, blank lines and one pair of surrounding quotes ignored. The file is data, never sourced. */
export function parseEnvFile(text) {
  const values = {};
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq < 1) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    const quoted = value.match(/^"(.*)"$/) ?? value.match(/^'(.*)'$/);
    if (quoted) value = quoted[1];
    values[key] = value;
  }
  return values;
}

/**
 * The deploy settings a target needs, checked. APP_ORIGIN is the address people open; passkeys are bound to
 * its host (RP_ID), so it must be exactly an origin, and https everywhere but localhost.
 */
export function deploySettings(target, env) {
  assertTarget(target);
  const problems = [];
  let origin = null;
  try {
    const url = new URL(env.APP_ORIGIN ?? "");
    if (url.protocol !== "https:") problems.push("APP_ORIGIN must start with https://.");
    else if (url.origin !== String(env.APP_ORIGIN).replace(/\/$/, "")) problems.push("APP_ORIGIN must be an origin only, without a path, such as https://crm.acme.example.");
    else origin = url;
  } catch {
    problems.push("APP_ORIGIN is missing or not a URL, such as https://crm.acme.example.");
  }
  const mailFrom = (env.MAIL_FROM ?? "").trim();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(mailFrom)) problems.push("MAIL_FROM must be an address on a domain onboarded to Cloudflare Email Sending.");
  const turnstileSiteKey = (env.TURNSTILE_SITE_KEY ?? "").trim();
  if (!turnstileSiteKey) problems.push("TURNSTILE_SITE_KEY is missing: create a managed Turnstile widget for your hostname.");
  // Shown on /security and in /.well-known/security.txt, so people who find a flaw know whom to tell.
  const securityEmail = (env.SECURITY_EMAIL ?? "").trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(securityEmail)) problems.push("SECURITY_EMAIL must be the address that takes security reports for this install.");
  const route = (env.ROUTE ?? "").trim();
  if (route && target !== "production") problems.push("ROUTE (a custom domain) is for production only; staging stays on workers.dev.");
  if (route && origin && route !== origin.host) problems.push(`ROUTE must be the host of APP_ORIGIN (${origin.host}).`);
  // Workers Logs and traces are billed per event past the included amount, which adds up on a busy install, so
  // they are a choice: "on" or "off". Unset (an env file from before this question) reads as null: the deploy
  // asks once, and deploys off when it can't ask.
  const observabilityValue = (env.OBSERVABILITY ?? "").trim().toLowerCase();
  if (observabilityValue && observabilityValue !== "on" && observabilityValue !== "off") problems.push('OBSERVABILITY must be "on" or "off".');
  const observability = observabilityValue === "" ? null : observabilityValue === "on";
  if (problems.length) throw new Error(problems.join("\n"));
  return { origin: origin.origin, rpId: origin.hostname, mailFrom, turnstileSiteKey, securityEmail, route: route || null, observability };
}

/**
 * The deployable config: the tracked wrangler.jsonc with this target's names, its real D1 id and its vars, the
 * EMAIL binding locked to MAIL_FROM and, for staging, its own rate limiter namespaces. Everything else (other
 * bindings, limits, cron, assets) is carried over unchanged. Observability follows settings.observability: the
 * tracked config's logs and traces when on, everything off otherwise (unset included).
 */
export function generateConfig(baseConfigText, target, databaseId, settings) {
  assertTarget(target);
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(databaseId) || databaseId === D1_PLACEHOLDER_ID) {
    throw new Error(`Not a D1 database id: ${databaseId}`);
  }
  const config = JSON.parse(stripJsonComments(baseConfigText));
  const names = resourceNames(target);
  delete config.$schema;

  config.name = names.worker;
  config.vars = deployedVars(config.vars, settings);
  config.d1_databases = config.d1_databases.map((d) => (d.binding === "DB" ? { ...d, database_name: names.database, database_id: databaseId } : d));
  config.r2_buckets = config.r2_buckets.map((b) => (b.binding === "FILES" ? { ...b, bucket_name: names.bucket } : b));

  config.observability = settings.observability === true ? config.observability : { enabled: false, logs: { enabled: false }, traces: { enabled: false } };
  config.send_email = restrictEmailSenders(config.send_email, settings.mailFrom);
  config.ratelimits = rateLimitersForTarget(config.ratelimits, target);

  const queueRename = { "lite-crm-jobs": names.queue, "lite-crm-jobs-dlq": names.deadLetterQueue };
  const renameQueue = (name) => queueRename[name] ?? name;
  config.queues = {
    producers: config.queues.producers.map((p) => ({ ...p, queue: renameQueue(p.queue) })),
    consumers: config.queues.consumers.map((c) => ({
      ...c,
      queue: renameQueue(c.queue),
      ...(c.dead_letter_queue ? { dead_letter_queue: renameQueue(c.dead_letter_queue) } : {}),
    })),
  };

  placeOnOrigin(config, settings.route);
  return `// Generated by scripts/make-config.mjs for ${target}. Untracked: it holds real resource ids. Do not edit.\n${JSON.stringify(config, null, 2)}\n`;
}

/**
 * The Worker's runtime vars for a deploy. FIRST_ADMIN_EMAIL is read by the deploy that adds the first Admin and is
 * never needed at runtime, so it is left out of the deployed Worker.
 */
function deployedVars(vars, settings) {
  const { FIRST_ADMIN_EMAIL: _deployOnly, ...runtimeVars } = vars ?? {};
  return {
    ...runtimeVars,
    APP_ORIGIN: settings.origin,
    RP_ID: settings.rpId,
    MAIL_FROM: settings.mailFrom,
    TURNSTILE_SITE_KEY: settings.turnstileSiteKey,
    SECURITY_EMAIL: settings.securityEmail,
  };
}

/** A custom domain serves the CRM, and workers.dev would be a second, unlisted address for the same data. */
function placeOnOrigin(config, route) {
  if (route) {
    config.routes = [{ pattern: route, custom_domain: true }];
    config.workers_dev = false;
  } else {
    delete config.routes;
    config.workers_dev = true;
  }
}

// --- Deploy to Cloudflare button ----------------------------------------------------------------------
// The button copies the repository into the installer's Git account, provisions D1, R2 and the queues (writing
// their ids into that copy's wrangler.jsonc), and runs `npm run deploy` in Workers Builds. Its form edits the
// vars below in the copy's wrangler.jsonc, so that file is where the deploy reads the answers from.

/** wrangler.jsonc's APP_ORIGIN as tracked, for local development. Left as is, the CRM runs on workers.dev. */
export const LOCAL_APP_ORIGIN = "http://localhost:8787";

/** Cloudflare's documented Turnstile test site keys: they would let every bot through the sign-in check. */
const TEST_TURNSTILE_SITE_KEYS = /^[123]x0{20}(AA|AB|BB|FF)$/;

/** example.com, .org and .net, and the .example top-level domain: the defaults shipped in wrangler.jsonc. */
export function isPlaceholderAddress(address) {
  const domain = String(address).split("@")[1]?.toLowerCase() ?? "";
  return /^(.+\.)?example\.(com|org|net)$/.test(domain) || /(^|\.)example$/.test(domain);
}

/**
 * What the deployed CRM said to a sign-in check carrying Cloudflare's dummy Turnstile token
 * (XXXX.DUMMY.TOKEN.XXXX). Only Cloudflare's always-pass test secret accepts that token, so: refused as a bot check
 * means that secret is not set (a wrong secret is refused too, and shows up only when nobody can sign in);
 * accepted means the always-pass secret; a server error means no secret is set.
 */
export function turnstileProbeVerdict(status, body) {
  if (status === 400 && body?.error?.code === "bot_check") return "refuses-dummy";
  if (status === 200) return "test-secret";
  if (status >= 500) return "missing-secret";
  return "unknown";
}

/** True inside Cloudflare's build for the Deploy to Cloudflare button (`npm run deploy` with no arguments). */
export function isButtonBuild(env, args) {
  return env.WORKERS_CI === "1" && args.length === 0;
}

/**
 * The button's answers, checked, from the vars in the copy's wrangler.jsonc. `workersDevOrigin` is the Worker's
 * workers.dev address, used when APP_ORIGIN is still the local default (null when it could not be looked up).
 * `isAdminEmail` is scripts/deploy/admin-email.mjs's check, passed in so this file needs no dependencies.
 * Every problem names the var to change, since the fix is an edit to wrangler.jsonc in the installer's repository.
 */
export function buttonSettings(vars, workersDevOrigin, isAdminEmail) {
  const problems = [];
  const email = (key) => String(vars[key] ?? "").trim().toLowerCase();
  const isAddress = isAdminEmail;

  const appOrigin = String(vars.APP_ORIGIN ?? "").trim();
  const useWorkersDev = appOrigin === "" || appOrigin === LOCAL_APP_ORIGIN;
  if (useWorkersDev && !workersDevOrigin) {
    problems.push("APP_ORIGIN: could not look up this Worker's workers.dev address. Set APP_ORIGIN to it, such as https://lite-crm.acme.workers.dev.");
  }

  // The SQL that adds the first Admin puts this address in a string literal; isAdminEmail rejects quotes and backslashes.
  const adminEmail = email("FIRST_ADMIN_EMAIL");
  if (!isAddress(adminEmail) || isPlaceholderAddress(adminEmail)) problems.push("FIRST_ADMIN_EMAIL: the email of the first Admin, who signs in first.");
  const mailFrom = email("MAIL_FROM");
  if (!isAddress(mailFrom) || isPlaceholderAddress(mailFrom)) {
    problems.push("MAIL_FROM: the address sign-in links come from, on a domain with Cloudflare Email Sending turned on.");
  }
  const turnstileSiteKey = String(vars.TURNSTILE_SITE_KEY ?? "").trim();
  if (!turnstileSiteKey || TEST_TURNSTILE_SITE_KEYS.test(turnstileSiteKey)) {
    problems.push("TURNSTILE_SITE_KEY: the site key of your own invisible Turnstile widget (the default is a test key that lets every bot through).");
  }
  // As in the terminal deploy, security reports go to the first Admin unless another address is given.
  const securityEmail = isAddress(email("SECURITY_EMAIL")) && !isPlaceholderAddress(email("SECURITY_EMAIL")) ? email("SECURITY_EMAIL") : adminEmail;

  let settings = null;
  if (problems.length === 0) {
    try {
      const checked = deploySettings("production", {
        APP_ORIGIN: useWorkersDev ? workersDevOrigin : appOrigin,
        MAIL_FROM: mailFrom,
        TURNSTILE_SITE_KEY: turnstileSiteKey,
        SECURITY_EMAIL: securityEmail,
      });
      const host = new URL(checked.origin).hostname;
      settings = { ...checked, route: host.endsWith(".workers.dev") ? null : host };
    } catch (error) {
      problems.push(...String(error.message).split("\n"));
    }
  }
  if (problems.length) {
    throw new Error(`Change these in wrangler.jsonc ("vars") in your copy of Lite CRM, then commit; Cloudflare deploys again:\n- ${problems.join("\n- ")}`);
  }
  return { settings, adminEmail };
}

/**
 * The button's deployable config: the copy's wrangler.jsonc with its own names and resource ids kept, the checked
 * vars, the EMAIL binding locked to MAIL_FROM, and the custom domain when APP_ORIGIN is on one. Logs, limits,
 * cron and the rest are kept as the copy has them, so the installer changes them there.
 */
export function buttonConfig(baseConfigText, settings) {
  const config = JSON.parse(stripJsonComments(baseConfigText));
  delete config.$schema;
  config.vars = deployedVars(config.vars, settings);
  config.send_email = restrictEmailSenders(config.send_email, settings.mailFrom);
  placeOnOrigin(config, settings.route);
  return `// Generated by scripts/deploy.mjs for the Deploy to Cloudflare button. Do not edit.\n${JSON.stringify(config, null, 2)}\n`;
}

/** The copy's runtime vars, read from its wrangler.jsonc. */
export function configVars(baseConfigText) {
  return JSON.parse(stripJsonComments(baseConfigText)).vars ?? {};
}

/** The Worker's name and its R2 bucket, as the copy's wrangler.jsonc names them. */
export function configNames(baseConfigText) {
  const config = JSON.parse(stripJsonComments(baseConfigText));
  return { worker: config.name, bucket: config.r2_buckets?.find((b) => b.binding === "FILES")?.bucket_name ?? null };
}

/**
 * Without allowed_sender_addresses the send_email binding may send as any address on the account's onboarded
 * domains, so a bug or injected input in the Worker could spoof another sender. Every send in src/ uses MAIL_FROM.
 */
function restrictEmailSenders(sendEmailBindings, mailFrom) {
  if (!sendEmailBindings) return sendEmailBindings;
  return sendEmailBindings.map((binding) => (binding.name === "EMAIL" ? { ...binding, allowed_sender_addresses: [mailFrom] } : binding));
}

/** Production keeps the tracked namespace ids; staging gets distinct ones (see STAGING_RATE_LIMIT_NAMESPACE_OFFSET). */
function rateLimitersForTarget(rateLimiters, target) {
  if (!rateLimiters) return rateLimiters;
  return rateLimiters.map((limiter) => {
    // The schema types namespace_id as a string, but Cloudflare only accepts a positive integer in it.
    if (!/^[1-9][0-9]*$/.test(limiter.namespace_id)) throw new Error(`Rate limiter ${limiter.name} needs a numeric namespace_id, not "${limiter.namespace_id}".`);
    if (target === "production") return limiter;
    return { ...limiter, namespace_id: String(Number(limiter.namespace_id) + STAGING_RATE_LIMIT_NAMESPACE_OFFSET) };
  });
}

/** One DNS label: what goes before the zone in crm.acme.example. */
export function isHostLabel(label) {
  return /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label);
}

/**
 * Where Lite CRM runs, from scripts/deploy.mjs's questions: the account's workers.dev address, a subdomain of one of the
 * account's zones, or the zone itself. A custom domain becomes the Worker's route; workers.dev has none.
 */
export function placementOrigin(placement) {
  if (placement.kind === "workers_dev") {
    if (!placement.accountSubdomain) throw new Error("This account has no workers.dev subdomain yet.");
    return { origin: `https://${placement.worker}.${placement.accountSubdomain}.workers.dev`, route: null };
  }
  const zone = String(placement.zone ?? "").toLowerCase();
  if (!zone.includes(".")) throw new Error(`Not a domain: ${zone}`);
  if (placement.kind === "apex") return { origin: `https://${zone}`, route: zone };
  if (placement.kind === "subdomain") {
    const label = String(placement.label ?? "").toLowerCase();
    if (!isHostLabel(label)) throw new Error(`Not a subdomain: "${label}". Use letters, digits and hyphens, such as crm.`);
    return { origin: `https://${label}.${zone}`, route: `${label}.${zone}` };
  }
  throw new Error(`Unknown placement: ${placement.kind}`);
}

/**
 * Sets KEY=value lines in an env file's text. Existing keys are replaced where they are, new ones appended,
 * comments and other keys kept. undefined leaves a key alone; an empty string removes it.
 */
export function updateEnvFile(text, values) {
  for (const [key, value] of Object.entries(values)) {
    // The file is read back as data, one KEY=value per line; a line break in a value would forge another key.
    if (value !== undefined && /[\r\n]/.test(value)) throw new Error(`${key} must be one line.`);
  }
  const lines = text === "" ? [] : text.replace(/\n$/, "").split("\n");
  const seen = new Set();
  const kept = [];
  for (const line of lines) {
    const key = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=/)?.[1];
    if (key && key in values && values[key] !== undefined) {
      seen.add(key);
      if (values[key] !== "") kept.push(`${key}=${values[key]}`);
      continue;
    }
    kept.push(line);
  }
  for (const [key, value] of Object.entries(values)) {
    if (!seen.has(key) && value) kept.push(`${key}=${value}`);
  }
  return kept.length ? `${kept.join("\n")}\n` : "";
}

/** The email scripts/deploy.mjs sends the first Admin through Cloudflare Email Sending. Plain text only. */
export function firstSignInEmail({ appName, origin, link, hours }) {
  return {
    subject: `Sign in to ${appName}`,
    text:
      `${appName} is up at ${origin}.\n\n` +
      `You are its first Admin. Open this link to sign in:\n\n${link}\n\n` +
      `The link works once and for ${hours} hours. After that, sign in at ${origin} with this email address.\n`,
  };
}

/**
 * A plain-text email as a raw MIME message, for `wrangler email sending send-raw --mime-file`. The body is base64 in
 * 76-character lines, so any text (and any line length) survives; a non-ASCII subject is RFC 2047 encoded.
 */
export function plainTextMime({ fromName, from, to, subject, text, date = new Date() }) {
  // A line break in a header value would start a header of its own in a message that carries a sign-in link.
  for (const value of [fromName, from, to, subject]) if (/[\r\n]/.test(value)) throw new Error("An email header can't contain a line break.");
  const encodeWord = (value) => (/^[\x20-\x7e]*$/.test(value) ? value : `=?UTF-8?B?${Buffer.from(value, "utf8").toString("base64")}?=`);
  const body = Buffer.from(text, "utf8").toString("base64").replace(/.{76}/g, "$&\r\n");
  return [
    `From: ${encodeWord(fromName)} <${from}>`,
    `To: <${to}>`,
    `Subject: ${encodeWord(subject)}`,
    `Date: ${date.toUTCString()}`,
    `Message-ID: <${crypto.randomUUID()}@${from.slice(from.lastIndexOf("@") + 1)}>`,
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=utf-8",
    "Content-Transfer-Encoding: base64",
    "",
    body,
    "",
  ].join("\r\n");
}

function assertTarget(target) {
  if (!DEPLOY_TARGETS.includes(target)) throw new Error(`Unknown target "${target}": use staging or production.`);
}
