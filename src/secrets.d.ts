// Secrets live in Cloudflare (wrangler secret put) and in the untracked .dev.vars,
// so `wrangler types` cannot always see them. Declare them here.
// The generated file declares both the global `Env` and `Cloudflare.Env` (used by cloudflare:test)
// as separate interfaces, so each one is augmented.
interface Secrets {
  AUTH_SECRET: string;
}

interface Env extends Secrets {}

declare namespace Cloudflare {
  interface Env extends Secrets {}
}
