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
 * An invisible Turnstile widget for this hostname: the one made by an earlier run if there is one (found by
 * name), otherwise a new one. Returns the site key (public) and secret (goes to `wrangler secret put` only).
 */
export async function turnstileWidget(accountId, hostname) {
  const base = `/accounts/${encodeURIComponent(accountId)}/challenges/widgets`;
  const name = `Lite CRM ${hostname}`;
  const existing = (await call("GET", `${base}?per_page=50`)).result.find((w) => w.name === name);
  if (existing) {
    const detail = (await call("GET", `${base}/${encodeURIComponent(existing.sitekey)}`)).result;
    return { siteKey: detail.sitekey, secret: detail.secret };
  }
  const created = (await call("POST", base, { name, domains: [hostname], mode: "invisible" })).result;
  return { siteKey: created.sitekey, secret: created.secret };
}
