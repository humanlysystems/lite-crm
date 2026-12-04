# Lite CRM

A small, self-hosted CRM that runs entirely on Cloudflare (Workers, D1, Email Service).
One organisation per install. Sign-in by magic link or passkey, invited people only.

Status: early. Sign-in (magic link, passkeys), sessions, roles, audit log, the web app shell, and leads, contacts and companies (with activity timelines, duplicate checks and search) are in place. Deals and the pipeline come next.

## Run it locally

Needs Node 24+.

```bash
npm ci --ignore-scripts && npm rebuild workerd esbuild
cp .dev.vars.example .dev.vars          # then set AUTH_SECRET (openssl rand -hex 32)
npm run db:migrate:local
ADMIN_EMAIL=you@company.example npm run seed:admin
npm run dev                              # builds the web app, then http://localhost:8787
```

While working on the web app, run `npm run web:watch` in a second terminal; reload the page after each rebuild.

Locally, emails are not sent. Wrangler writes each one to `.wrangler/tmp/email/…` and prints the path.

The sign-in screen uses Cloudflare Turnstile. Locally it uses Cloudflare's always-pass test keys (`TURNSTILE_SITE_KEY` in `wrangler.jsonc`, `TURNSTILE_SECRET` in `.dev.vars`). For production, create an invisible Turnstile widget for your hostname, put its site key in `wrangler.jsonc` and its secret in `wrangler secret put TURNSTILE_SECRET`.

## Checks

```bash
npm run check     # builds the web app, typecheck, Worker tests (in the Workers runtime)
npm run e2e       # Playwright, desktop and phone, against local wrangler dev (needs network for Turnstile's script)
```
