// Secrets live in Cloudflare (wrangler secret put) and in the untracked .dev.vars,
// so `wrangler types` cannot always see them. Declare them here.
// The generated file declares both the global `Env` and `Cloudflare.Env` (used by cloudflare:test)
// as separate interfaces, so each one is augmented.
interface Secrets {
  AUTH_SECRET: string;
  // Cloudflare Turnstile secret for the sign-in widget. Locally: the always-pass test secret.
  TURNSTILE_SECRET: string;
  // Optional (Plan 9b): set both to offer card payment through Stripe Checkout. Absent means no Pay button.
  STRIPE_SECRET_KEY?: string;
  STRIPE_WEBHOOK_SECRET?: string;
  // Optional: set a provider's pair to offer connecting that mailbox in Your profile › Email (src/email-sync).
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  MICROSOFT_CLIENT_ID?: string;
  MICROSOFT_CLIENT_SECRET?: string;
}

interface Env extends Secrets {}

declare namespace Cloudflare {
  interface Env extends Secrets {}
}
