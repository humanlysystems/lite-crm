// The few Cloudflare API calls wrangler has no command for: listing zones, the account's workers.dev subdomain,
// and a Turnstile widget. The token is wrangler's own sign-in (or CLOUDFLARE_API_TOKEN) and is never printed,
// logged or written anywhere.
import { wrangler } from "./run.mjs";

const API = "https://api.cloudflare.com/client/v4";

function apiToken() {
  if (process.env.CLOUDFLARE_API_TOKEN) return process.env.CLOUDFLARE_API_TOKEN;
  const result = wrangler(["auth", "token", "--json"], { capture: true });
  if (!result.ok) throw new Error("Could not read wrangler's sign-in. Run: npx wrangler login");
  const token = JSON.parse(result.stdout).token;
  if (!token) throw new Error("wrangler returned no sign-in token. Run: npx wrangler login");
  return token;
}

let cachedToken = null;
async function call(method, path, body) {
  cachedToken ??= apiToken();
  const response = await fetch(`${API}${path}`, {
    method,
    headers: { Authorization: `Bearer ${cachedToken}`, ...(body ? { "Content-Type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await response.json().catch(() => ({}));
  if (!response.ok || json.success === false) {
    const message = json.errors?.map((e) => e.message).join("; ") || `HTTP ${response.status}`;
    const error = new Error(`Cloudflare API ${method} ${path.split("?")[0]}: ${message}`);
    error.status = response.status;
    throw error;
  }
  return json;
}

/** The signed-in identity and its accounts, from `wrangler whoami --json`; null when not signed in. */
export function whoami() {
  const result = wrangler(["whoami", "--json"], { capture: true });
  if (!result.ok) return null;
  try {
    const parsed = JSON.parse(result.stdout);
    return parsed.loggedIn === false ? null : { email: parsed.email ?? "", accounts: (parsed.accounts ?? []).map((a) => ({ id: a.id, name: a.name })) };
  } catch {
    return null;
  }
}

/** Active zones (domains) in the account, sorted by name. */
export async function listZones(accountId) {
  const names = [];
  for (let page = 1; page <= 20; page++) {
    const json = await call("GET", `/zones?account.id=${encodeURIComponent(accountId)}&status=active&per_page=50&page=${page}`);
    names.push(...json.result.map((z) => z.name));
    if (page >= (json.result_info?.total_pages ?? 1)) break;
  }
  return names.sort();
}

/** The account's workers.dev subdomain ("acme" in lite-crm.acme.workers.dev), or "" when it has none yet. */
export async function workersSubdomain(accountId) {
  try {
    const json = await call("GET", `/accounts/${encodeURIComponent(accountId)}/workers/subdomain`);
    return json.result?.subdomain ?? "";
  } catch (error) {
    if (error.status === 404 || error.status === 400) return "";
    throw error;
  }
}

/**
 * A managed Turnstile widget for this hostname: the one made by an earlier run if there is one (found by name),
 * otherwise a new one. Managed, not invisible: most people still see nothing (the app renders it
 * "interaction-only"), but when Turnstile judges a visitor suspicious, such as one asking again and again, it
 * shows a check to click instead of silently failing. A widget from an earlier run in invisible mode is switched.
 * Returns the site key (public) and secret (goes to `wrangler secret put` only).
 */
export async function turnstileWidget(accountId, hostname) {
  const base = `/accounts/${encodeURIComponent(accountId)}/challenges/widgets`;
  const name = `Lite CRM ${hostname}`;
  const existing = (await call("GET", `${base}?per_page=50`)).result.find((w) => w.name === name);
  if (existing) {
    const detail = (await call("GET", `${base}/${encodeURIComponent(existing.sitekey)}`)).result;
    if (detail.mode !== "managed") {
      await call("PUT", `${base}/${encodeURIComponent(existing.sitekey)}`, { name, domains: detail.domains ?? [hostname], mode: "managed" });
    }
    return { siteKey: detail.sitekey, secret: detail.secret };
  }
  const created = (await call("POST", base, { name, domains: [hostname], mode: "managed" })).result;
  return { siteKey: created.sitekey, secret: created.secret };
}

// --- Domain hardening (scripts/deploy/harden.mjs) ------------------------------------------------------
// These need more than `wrangler login` grants: reading works with its zone:read scope on most settings, but
// changing them needs an API token with Zone Settings: Edit, DNS: Edit or the like. A 403 is passed up as
// error.status so the caller can say which permission was missing.

/** The id of one of the account's zones, by its name. */
export async function zoneIdByName(accountId, zoneName) {
  const json = await call("GET", `/zones?account.id=${encodeURIComponent(accountId)}&name=${encodeURIComponent(zoneName)}`);
  const id = json.result?.[0]?.id;
  if (!id) throw new Error(`No zone named ${zoneName} in this account.`);
  return id;
}

/** A zone setting's value, such as "on" for always_use_https or "1.2" for min_tls_version. */
export async function zoneSetting(zoneId, settingId) {
  return (await call("GET", `/zones/${encodeURIComponent(zoneId)}/settings/${encodeURIComponent(settingId)}`)).result?.value;
}

export async function setZoneSetting(zoneId, settingId, value) {
  await call("PATCH", `/zones/${encodeURIComponent(zoneId)}/settings/${encodeURIComponent(settingId)}`, { value });
}

/** DNSSEC status: "active", "pending", "disabled" and so on. */
export async function dnssecStatus(zoneId) {
  return (await call("GET", `/zones/${encodeURIComponent(zoneId)}/dnssec`)).result?.status ?? "unknown";
}

/** Turns DNSSEC on and returns the DS record the registrar needs (empty when Cloudflare is the registrar and adds it). */
export async function enableDnssec(zoneId) {
  const result = (await call("PATCH", `/zones/${encodeURIComponent(zoneId)}/dnssec`, { status: "active" })).result ?? {};
  return result.ds ?? "";
}

/** The contents of the TXT records at one name. */
export async function txtRecords(zoneId, name) {
  const json = await call("GET", `/zones/${encodeURIComponent(zoneId)}/dns_records?type=TXT&name=${encodeURIComponent(name)}&per_page=50`);
  return (json.result ?? []).map((r) => r.content);
}

export async function createTxtRecord(zoneId, name, content) {
  // ttl 1 means "automatic" in Cloudflare's API.
  await call("POST", `/zones/${encodeURIComponent(zoneId)}/dns_records`, { type: "TXT", name, content, ttl: 1 });
}

/** True when Bot Fight Mode is on. Read only: the deploy never changes bot settings. */
export async function botFightModeOn(zoneId) {
  return Boolean((await call("GET", `/zones/${encodeURIComponent(zoneId)}/bot_management`)).result?.fight_mode);
}
