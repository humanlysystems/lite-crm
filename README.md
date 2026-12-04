# Lite CRM

A small CRM that runs entirely on your own Cloudflare account: Workers, D1, R2, Queues and Email Service. No servers to look after, no third-party SaaS in the path of your customer data.

One organisation per install. Sign-in by emailed link or passkey; only people an Admin invites can get in.

- **Leads** from website forms (embed script), an API, inbound webhooks (generic, Google Ads) and email
- **Contacts, companies and deals** with activity timelines, tasks and reminders, duplicate checks and search
- **Pipeline board** with stages, close reasons, costs and cycle times; currencies kept apart, never summed
- **Roles**: Admin, Manager, Sales, Viewer; optionally Sales see only their own records
- **Outgoing webhooks** (signed, retried, replayable) and notification email
- **CSV import** (HubSpot and Pipedrive exports recognised; check before anything is written) and **export**
- **Reports** (win rate, days to win or lose, cost per won and lost deal, open pipeline) and an **audit log**

Free and open source under MIT or Apache-2.0, at your choice.

## Deploy

You need a Cloudflare account and a domain on it for sending email. Pick one of three ways.

### 1. Deploy to Cloudflare button

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/marirs/lite-crm)

Cloudflare copies the repository into your GitHub or GitLab account, creates the database, bucket and queues, asks for the two secrets (`AUTH_SECRET`, `TURNSTILE_SECRET`), applies the migrations and deploys. Then:

1. In the Worker's **Settings → Variables**, set `APP_ORIGIN` (the address you'll open, such as `https://crm.acme.example`), `RP_ID` (its host, `crm.acme.example`), `MAIL_FROM` and `TURNSTILE_SITE_KEY`. See [Settings](#settings).
2. [Set up email](#email).
3. Add yourself as the first Admin: in **D1 → lite-crm → Console**, run
   `INSERT INTO users (id, email, name, role, active, created_at, updated_at) VALUES (lower(hex(randomblob(16))), 'you@company.example', '', 'admin', 1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));`
4. Open your address and sign in.

### 2. `deploy.sh` from your machine

Needs Node 24 or later.

```bash
git clone https://github.com/marirs/lite-crm.git && cd lite-crm
npm ci --ignore-scripts && npm rebuild workerd esbuild
npx wrangler login
cp deploy.env.example deploy.production.env     # fill it in
cp .dev.vars.example .dev.vars                   # put your Turnstile secret in it
ADMIN_EMAIL=you@company.example ./deploy.sh production
```

`deploy.sh` builds and tests the code, creates whatever is missing (D1 database, private R2 bucket, job queue and its dead-letter queue), writes an untracked `wrangler.production.generated.jsonc` with the real ids, applies migrations, deploys, sets secrets that aren't set yet (a random `AUTH_SECRET` if `.dev.vars` has none), adds the first Admin if there are no users, and runs a smoke test against the live address. Each step is safe to repeat. Production asks you to type `deploy production` first and refuses uncommitted changes.

- `./deploy.sh --dry-run` builds, checks and bundles without an account. Nothing is uploaded.
- `./deploy.sh staging` deploys a separate copy (`lite-crm-staging`, with its own database, bucket and queues) to workers.dev. Leave `APP_ORIGIN` out of `deploy.staging.env` on the first run and the script finds the address.
- `--rotate-secrets` replaces secrets that are already set.

Credentials come from `wrangler login` or `CLOUDFLARE_API_TOKEN` / `CLOUDFLARE_ACCOUNT_ID` in your environment. The scripts never read, print or store a token, and no account id or resource id is ever written to a tracked file.

### 3. By hand with Wrangler

Create the resources (`wrangler d1 create`, `wrangler r2 bucket create`, `wrangler queues create` for the job queue and its `-dlq`), copy `wrangler.jsonc` to an untracked file, put in your D1 id and [settings](#settings), then `wrangler d1 migrations apply DB --remote --config <file>`, `wrangler deploy --config <file>`, `wrangler secret put AUTH_SECRET` and `TURNSTILE_SECRET`, and `npm run seed:admin -- --remote`.

## Settings

| Name | What | Where |
| --- | --- | --- |
| `APP_ORIGIN` | The address people open, origin only: `https://crm.acme.example` | variable |
| `RP_ID` | Its host, `crm.acme.example`. Passkeys are tied to it, so choose the address before people add passkeys | variable |
| `MAIL_FROM` | Sender of sign-in links and notifications, on a domain onboarded to Email Sending | variable |
| `TURNSTILE_SITE_KEY` | Site key of an **invisible** [Turnstile](https://developers.cloudflare.com/turnstile/) widget for your host | variable |
| `TURNSTILE_SECRET` | That widget's secret | secret |
| `AUTH_SECRET` | Random, 32 bytes or more (`openssl rand -hex 32`). Signs sessions and seals webhook secrets. Changing it signs everyone out and breaks stored webhook secrets | secret |

Everything else (company name, time zone, currencies, stages, close reasons, people, forms, API keys, webhooks, privacy and terms text) is set in the app under **Settings**.

**Custom domain:** with `deploy.sh`, set `ROUTE=crm.acme.example` in `deploy.production.env` (the zone must be on Cloudflare). workers.dev is then turned off, so the CRM has one address.

## Email

**Sending** (sign-in links, notifications, reminders) uses Cloudflare Email Service through the `EMAIL` binding; no API key.

1. Onboard the domain of `MAIL_FROM` to Email Sending in the dashboard's Email Service section, or run `npx wrangler email sending enable acme.example`. Cloudflare adds the SPF and DKIM records.
2. Add a DMARC record for the domain if it has none (`v=DMARC1; p=none;` is a safe start).
3. Sign in once and check the link arrives; look in spam the first time.

**Leads by email** (optional): mail sent to an address such as `leads@acme.example` becomes a lead.

1. Turn on **Email Routing** for the domain.
2. Add a routing rule: that address → **Send to a Worker** → `lite-crm`.
3. In the app, **Settings → Email to lead**, enter the same address.

Messages are kept in the private R2 bucket and parsed in the background; senders are rate limited.

## Updating

```bash
git pull
./deploy.sh production
```

Migrations only move forward and are applied before the new code goes live. The Deploy-button copy updates through the Git integration Cloudflare set up (push to your copy's main branch).

**Backups:** D1 keeps point-in-time history ([Time Travel](https://developers.cloudflare.com/d1/reference/time-travel/)): `npx wrangler d1 time-travel restore lite-crm --timestamp=<time>`. For your own copy, export CSVs from **Settings → Import and export** or run `npx wrangler d1 export lite-crm --remote --output=backup.sql`.

## Run it locally

```bash
npm ci --ignore-scripts && npm rebuild workerd esbuild
cp .dev.vars.example .dev.vars          # then set AUTH_SECRET (openssl rand -hex 32)
npm run db:migrate:local
ADMIN_EMAIL=you@company.example npm run seed:admin
npm run dev                              # builds the web app, then http://localhost:8787
```

While working on the web app, run `npm run web:watch` in a second terminal and reload after each rebuild.

Locally no email is sent: Wrangler writes each one under `.wrangler/tmp/email/` and prints the path. Turnstile uses Cloudflare's always-pass test keys.

## Checks

```bash
npm run check                            # web build, typecheck, Worker tests in the Workers runtime
npm run e2e                              # Playwright, desktop and phone, against local wrangler dev
npm run smoke -- https://crm.acme.example   # read-only checks against a live install
```

## License

Licensed under either of [Apache License 2.0](LICENSE-APACHE) or [MIT](LICENSE-MIT), at your option. Contributions are taken under the same terms.
