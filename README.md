# Lite CRM

A small, self-hosted CRM that runs entirely on Cloudflare (Workers, D1, Email Service).
One organisation per install. Sign-in by magic link or passkey, invited people only.

Status: early. The API foundation (sign-in, sessions, roles, audit log) is in place; the web app comes next.

## Run it locally

Needs Node 24+.

```bash
npm ci --ignore-scripts && npm rebuild workerd esbuild
cp .dev.vars.example .dev.vars          # then set AUTH_SECRET (openssl rand -hex 32)
npm run db:migrate:local
ADMIN_EMAIL=you@company.example npm run seed:admin
npm run dev                              # http://localhost:8787
```

Locally, emails are not sent. Wrangler writes each one to `.wrangler/tmp/email/…` and prints the path.

## Checks

```bash
npm run check     # typecheck + tests (run inside the Workers runtime)
```
