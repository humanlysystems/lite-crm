// Secrets live in Cloudflare (wrangler secret put) and in the untracked .dev.vars,
// so `wrangler types` cannot always see them. Declare them here.
declare namespace Cloudflare {
  interface Env {
    AUTH_SECRET: string;
  }
}
