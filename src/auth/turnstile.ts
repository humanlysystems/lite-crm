import { z } from "zod";
import { AppError } from "../lib/errors";

const SITEVERIFY_URL = "https://challenges.cloudflare.com/turnstile/v0/siteverify";
/** Siteverify normally answers in well under a second; past this the visitor is refused (fail closed). */
const SITEVERIFY_TIMEOUT_MS = 5000;

/**
 * Cloudflare's documented dummy secrets (always pass / always fail / token already spent). Siteverify answers
 * them with hostname "example.com" whatever page the widget ran on, so the hostname can't be checked for them.
 * https://developers.cloudflare.com/turnstile/troubleshooting/testing/
 */
const CLOUDFLARE_TEST_SECRETS = new Set([
  "1x0000000000000000000000000000000AA",
  "2x0000000000000000000000000000000AA",
  "3x0000000000000000000000000000000AA",
]);
const CLOUDFLARE_TEST_HOSTNAME = "example.com";

interface SiteverifyResult {
  success: boolean;
  hostname?: string;
  "error-codes"?: string[];
}

/** Email plus the Turnstile token the sign-in screen sends with each bot-checked request. */
export const BotCheckedEmailBody = z.object({
  email: z.email().max(254),
  // Cloudflare documents 2048 as the maximum token length.
  turnstileToken: z.string().min(1).max(2048),
});

const botCheckFailed = () =>
  new AppError(400, "bot_check", "We couldn't confirm this request came from a person. Reload the page and try again.");

/** The hostname the app's own pages (sign-in) are served from. */
export function appHostnames(env: Pick<Env, "APP_ORIGIN">): string[] {
  return [new URL(env.APP_ORIGIN).hostname];
}

/**
 * True when the token was solved on a page we expect. A token solved on another site (a solver farm's page
 * using our sitekey) is refused. No hostname in the answer means nothing to compare, so it passes.
 */
function hostnameAccepted(secret: string, reportedHostname: string | undefined, allowedHostnames: string[]): boolean {
  if (!reportedHostname) return true;
  if (CLOUDFLARE_TEST_SECRETS.has(secret) && reportedHostname === CLOUDFLARE_TEST_HOSTNAME) return true;
  return allowedHostnames.includes(reportedHostname);
}

/**
 * Checks a Turnstile token with Cloudflare. Fails closed: if siteverify can't be reached in time the request is
 * refused, because the endpoints it guards send email and reveal passkey options.
 */
export async function verifyTurnstile(secret: string, token: string, remoteIp: string, allowedHostnames: string[]): Promise<void> {
  if (!secret) {
    // A deploy without the secret is an operator mistake, not the visitor's; the error handler logs it and answers 500.
    throw new Error("TURNSTILE_SECRET is not set");
  }
  const body = new FormData();
  body.append("secret", secret);
  body.append("response", token);
  // clientIp() returns "local" when there is no cf-connecting-ip header (local dev, tests).
  if (remoteIp !== "local") body.append("remoteip", remoteIp);

  let result: SiteverifyResult;
  try {
    const res = await fetch(SITEVERIFY_URL, { method: "POST", body, signal: AbortSignal.timeout(SITEVERIFY_TIMEOUT_MS) });
    result = await res.json<SiteverifyResult>();
  } catch {
    throw botCheckFailed();
  }
  if (!result.success) throw botCheckFailed();
  if (!hostnameAccepted(secret, result.hostname, allowedHostnames)) throw botCheckFailed();
}
