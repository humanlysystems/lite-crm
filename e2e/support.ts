import { execFileSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";

const PERSIST = ".wrangler/e2e";

/** Runs SQL against the e2e local D1 store. Test-only: never used by the app. */
export function sql(statement: string): void {
  execFileSync("npx", ["wrangler", "d1", "execute", "DB", "--local", "--persist-to", PERSIST, "--command", statement], { stdio: "pipe" });
}

/** Runs a SELECT against the e2e local D1 store and returns its rows. Test-only. */
export function query<T = Record<string, unknown>>(statement: string): T[] {
  const out = execFileSync("npx", ["wrangler", "d1", "execute", "DB", "--local", "--persist-to", PERSIST, "--json", "--command", statement], { stdio: "pipe" }).toString();
  return (JSON.parse(out) as { results: T[] }[])[0]?.results ?? [];
}

const q = (value: string) => `'${value.replaceAll("'", "''")}'`;

export function seedUser(role: "admin" | "manager" | "sales" | "viewer" | "accounts", name = "Test Person"): { id: string; email: string } {
  const id = randomUUID();
  const email = `e2e-${id.slice(0, 8)}@acme.example`;
  const now = new Date().toISOString();
  sql(`INSERT INTO users (id, email, name, role, active, created_at, updated_at) VALUES (${q(id)}, ${q(email)}, ${q(name)}, ${q(role)}, 1, ${q(now)}, ${q(now)})`);
  return { id, email };
}

/**
 * Stores a sign-in token the way the API does (SHA-256 hex of the raw base64url token) and returns the link path.
 * This replaces reading the email: Wrangler's local email output is a file path in its logs, too brittle for tests.
 */
export function signInLink(userId: string): string {
  const raw = randomBytes(32).toString("base64url");
  const hash = createHash("sha256").update(raw).digest("hex");
  const now = new Date();
  const expires = new Date(now.getTime() + 15 * 60_000);
  sql(`INSERT INTO login_tokens (token_hash, user_id, expires_at, created_at) VALUES (${q(hash)}, ${q(userId)}, ${q(expires.toISOString())}, ${q(now.toISOString())})`);
  return `/auth/link#token=${raw}`;
}

export function setCompanyName(name: string | null): void {
  if (name === null) sql("DELETE FROM settings WHERE key = 'company_name'");
  else
    sql(
      `INSERT INTO settings (key, value, updated_at) VALUES ('company_name', ${q(name)}, ${q(new Date().toISOString())}) ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    );
}

/**
 * A made-up client IP for one sign-in. The sign-in endpoints are rate limited per IP (10 a minute), and the
 * whole suite signs in faster than that from one machine. wrangler dev keeps a CF-Connecting-IP header it is
 * given, so each sign-in counts against its own IP. Set only around the sign-in steps: a custom header on
 * every request would turn the embed test's cross-site fetch into a preflighted one.
 */
export function freshIpHeader(): Record<string, string> {
  const octet = () => Math.floor(Math.random() * 254) + 1;
  return { "cf-connecting-ip": `10.${octet()}.${octet()}.${octet()}` };
}
