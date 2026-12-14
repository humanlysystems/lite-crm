import { describe, expect, it } from "vitest";
import { app } from "../src/app";
import { call, testEnv } from "./helpers";

/**
 * Each router adds its own session check (src/app.ts mounts them one by one), so a new router that forgets it would
 * still pass every other test. These sweep the app's own route table instead: every API route refuses a caller with
 * no session unless it is on the short list below, and anything served outside /api is a known public page or
 * carries its own key (a form id, an API key, a per-record link, a provider signature).
 */

/** API routes that answer without a session: health, sign-in itself, and the config the sign-in page reads. */
const PUBLIC_API_ROUTES = [
  "GET /api/health",
  "GET /api/public-config",
  "GET /api/auth/session",
  "POST /api/auth/start",
  "POST /api/auth/link",
  "POST /api/auth/link-account",
  "POST /api/auth/redeem",
  "POST /api/auth/logout",
  "POST /api/auth/passkey/options",
  "POST /api/auth/passkey/verify",
];

/** Everything served outside /api. A new entry here needs its own check, reviewed like the ones already listed. */
const ROUTES_OUTSIDE_API = [
  // Static legal pages and the security contact.
  "GET /privacy",
  "GET /terms",
  "GET /security",
  "GET /.well-known/security.txt",
  // Intake: they only take a new lead in and never return records. Form id, API key or hook id and secret.
  "OPTIONS /f/:formId",
  "POST /f/:formId",
  "GET /embed.js",
  "POST /v1/leads",
  "POST /v1/hooks/:id",
  // Records API: an API key with access to the type, acting as one active person (src/api/records.ts).
  "GET /v1/:type{leads|contacts|companies|deals}",
  "GET /v1/:type{leads|contacts|companies|deals}/:id{[0-9A-HJKMNP-TV-Z]{26}}",
  "POST /v1/:type{contacts|companies|deals}",
  "PATCH /v1/:type{leads|contacts|companies|deals}/:id{[0-9A-HJKMNP-TV-Z]{26}}",
  "DELETE /v1/:type{leads|contacts|companies|deals}/:id{[0-9A-HJKMNP-TV-Z]{26}}",
  // One invoice per random link.
  "GET /i/:token{[A-Za-z0-9_-]{43}}",
  "POST /i/:token{[A-Za-z0-9_-]{43}}/opened",
  "GET /i/:token{[A-Za-z0-9_-]{43}}/pdf",
  "POST /i/:token{[A-Za-z0-9_-]{43}}/pay",
  // Signed by the payment provider.
  "POST /hooks/stripe",
  // One signer per random link, plus a code emailed to them.
  "GET /s/:token{[a-f0-9]{64}}",
  "POST /s/:token{[a-f0-9]{64}}/code",
  "POST /s/:token{[a-f0-9]{64}}/verify",
  "POST /s/:token{[a-f0-9]{64}}/sign",
  "POST /s/:token{[a-f0-9]{64}}/decline",
  // Answers only an exact hash of a completed document, with its title and date.
  "GET /verify",
  "POST /verify",
];

/**
 * "METHOD /path" for every handler the app registers. Entries with method ALL are left out: `.use()` middleware and
 * `.all()` handlers both register that way, so a test below requests each of those paths on its own.
 */
const registeredRoutes = (): string[] => [...new Set(app.routes.filter((r) => r.method !== "ALL").map((r) => `${r.method} ${r.path}`))];

/**
 * A URL that reaches the route itself: a parameter restricted to listed words (`:slot{logo|icon}`) gets its first
 * word, any other parameter or wildcard a placeholder. Otherwise a router's catch-all session check could answer 401
 * for a URL that matches no handler at all.
 */
const concretePath = (pattern: string): string =>
  pattern.replace(/:[A-Za-z]+(?:\{([^}]*)\})?/g, (_, constraint?: string) => (constraint && /^\w+(\|\w+)*$/.test(constraint) ? constraint.split("|")[0]! : "x")).replace(/\*/g, "x");

/** The route pattern as a regular expression, to confirm a concrete URL really matches it. */
const patternRegex = (pattern: string): RegExp =>
  new RegExp(`^${pattern.replace(/:[A-Za-z]+(?:\{([^}]*)\})?/g, (_, constraint?: string) => `(?:${constraint ?? "[^/]+"})`).replace(/\*/g, ".*")}$`);

describe("every route needs sign-in unless it is listed as public", () => {
  it("each API route outside the public list answers 401 with no session", async () => {
    const { env } = testEnv();
    const guarded = registeredRoutes().filter((route) => route.split(" ")[1]!.startsWith("/api/") && !PUBLIC_API_ROUTES.includes(route));
    // A route table this small means the sweep stopped seeing the app's routers.
    expect(guarded.length).toBeGreaterThan(100);
    expect(guarded.filter((route) => !patternRegex(route.split(" ")[1]!).test(concretePath(route.split(" ")[1]!)))).toEqual([]);
    const answers = await Promise.all(
      guarded.map(async (route) => {
        const [method, pattern] = route.split(" ") as [string, string];
        const body = method === "GET" || method === "DELETE" ? undefined : {};
        return `${route} -> ${(await call(env, method, concretePath(pattern), { body })).status}`;
      }),
    );
    expect(answers.filter((answer) => !answer.endsWith(" -> 401"))).toEqual([]);
  });

  it("the public API list names only routes that exist", () => {
    expect(PUBLIC_API_ROUTES.filter((route) => !registeredRoutes().includes(route))).toEqual([]);
  });

  // An ALL entry is middleware or an `.all()` handler; the route table can't tell which. Middleware alone answers a
  // request with no session by refusing it (401) or by finding no handler (404), so anything else is a handler that
  // served a signed-out caller.
  it("no path registered for every method answers a caller with no session", async () => {
    const { env } = testEnv();
    const allPaths = [...new Set(app.routes.filter((r) => r.method === "ALL").map((r) => r.path))];
    // Every method, since an `.all()` handler can branch on it.
    const probes = allPaths.flatMap((path) => ["GET", "POST", "PUT", "PATCH", "DELETE"].map((method) => ({ path, method })));
    const answers = await Promise.all(
      probes.map(async ({ path, method }) => {
        const body = method === "GET" || method === "DELETE" ? undefined : {};
        return `${method} ${path} -> ${(await call(env, method, concretePath(path), { body })).status}`;
      }),
    );
    expect(answers.filter((answer) => !/ -> (401|404)$/.test(answer))).toEqual([]);
  });

  it("nothing is served outside /api beyond the known public pages and keyed routes", () => {
    const outside = registeredRoutes().filter((route) => !route.split(" ")[1]!.startsWith("/api/"));
    expect(outside.sort()).toEqual([...ROUTES_OUTSIDE_API].sort());
  });
});
