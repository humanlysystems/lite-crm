import { z } from "zod";
import { AppError } from "../lib/errors";

const SITEVERIFY_URL = "https://challenges.cloudflare.com/turnstile/v0/siteverify";

interface SiteverifyResult {
  success: boolean;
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

/**
 * Checks a Turnstile token with Cloudflare. Fails closed: if siteverify can't be reached the request is refused,
 * because the endpoints it guards send email and reveal passkey options.
 */
export async function verifyTurnstile(secret: string, token: string, remoteIp: string): Promise<void> {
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
    const res = await fetch(SITEVERIFY_URL, { method: "POST", body });
    result = await res.json<SiteverifyResult>();
  } catch {
    throw botCheckFailed();
  }
  if (!result.success) throw botCheckFailed();
}
