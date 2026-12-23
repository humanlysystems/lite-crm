# Lite CRM

Open-source CRM with invoices and e-signing that runs on your own Cloudflare account.

![Lite CRM's pipeline board, with deals in columns from Discovery to Negotiation](https://litecrm.org/shots/pipeline.webp)

Lite CRM keeps leads, contacts, deals, invoices and signed documents for one organisation. Records sit in your account's D1 database and files in a private R2 bucket, so there is no server to run and no fee per person. Cloudflare bills about $5 a month for a team of ten ([how that is worked out](https://litecrm.org/deploy)).

```bash
curl -fsSL https://litecrm.org/install.sh | bash
```

On Windows, in PowerShell:

```powershell
irm https://litecrm.org/install.ps1 | iex
```

You need a Cloudflare account with a domain on it, and Node 24 or later. It takes about ten minutes. You can also [deploy from your browser](#from-your-browser).

[Screenshots](https://litecrm.org/features) · [Install guide and costs](https://litecrm.org/deploy) · [API](docs/api.md) · [Ask a question](https://github.com/humanlysystems/lite-crm/discussions)

## What it does

- **Brings leads in** from website forms, an API, webhooks, Google Ads and email, and catches duplicates.
- **Tracks deals** on a pipeline board, with tasks, reminders, custom fields and saved views.
- **Sends the paperwork**: quotes, NDAs and proposals signed by email code, then invoices with discounts that keep the list price on the paper, approval steps and optional Stripe payment links.
- **Keeps the conversation** with email from a record, and read-only Gmail and Outlook sync.
- **Moves your data in and out**: it recognises HubSpot and Pipedrive CSV exports, and exports to CSV.
- **Backs itself up** every night, and an Admin can restore a backup to undo a mistake.

The [full list](#every-feature) is further down.

![A mutual NDA in Lite CRM, ready to send for signing](https://litecrm.org/shots/document.webp)

## When to choose something else

- You can't use Cloudflare's Workers Paid plan ($5 a month).
- You need several separate organisations in one install.
- You need custom record types. Lite CRM has custom fields, but a fixed set of records.
- You need email campaigns or marketing automation.

[How it compares](https://litecrm.org/features) with Twenty, EspoCRM, SuiteCRM and Odoo.

Free and open source under MIT or Apache-2.0, at your choice. Developed by [Humanly Systems LLC](https://humanly.is).

## Install

Two ways, both into your own Cloudflare account: from your browser with the Deploy to Cloudflare button, or from a terminal. The guide with costs is at [litecrm.org/deploy](https://litecrm.org/deploy).

### From your browser

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/humanlysystems/lite-crm)

Have these ready:

- A Cloudflare account with R2 turned on, and a domain on it with [Email Sending](https://developers.cloudflare.com/email-service/) turned on. Sign-in links are emailed from it.
- A GitHub or GitLab account. Cloudflare puts your copy of Lite CRM there and deploys again whenever it changes.
- An invisible [Turnstile](https://dash.cloudflare.com/?to=/:account/turnstile) widget for the address Lite CRM will run on, and its two keys.

Cloudflare copies Lite CRM into your Git account, creates the database, file storage and queues, and deploys. Its form asks for `FIRST_ADMIN_EMAIL`, `MAIL_FROM`, `TURNSTILE_SITE_KEY`, `TURNSTILE_SECRET` and `AUTH_SECRET`, each with a note. Leave `APP_ORIGIN` as it is to run on workers.dev. Tick **Create private Git repository**: the first Admin's email is saved in your copy's `wrangler.jsonc`. When the deploy finishes, open the address and sign in with the first Admin's email.

If connecting GitHub leaves you on a "Select a repository" page, open the button link again. Give Cloudflare access to all repositories, so it can create your copy.

Your copy doesn't follow new releases by itself: pull them in from this repository, and Cloudflare deploys again. The button doesn't make the Turnstile widget or check the domain settings in step 7 below; the terminal deploy does both.

### From a terminal

You need a Cloudflare account with a domain on it (sign-in links are sent by email from that domain), and Node 24 or later.

macOS and Linux:

```bash
curl -fsSL https://litecrm.org/install.sh | bash
```

Windows (PowerShell):

```powershell
irm https://litecrm.org/install.ps1 | iex
```

This downloads the newest Lite CRM release into `./lite-crm` and deploys it. Set `LITE_CRM_VERSION=v1.2.0` (PowerShell: `$env:LITE_CRM_VERSION`) to install a particular release instead. Along the way it:

1. Signs you in to Cloudflare (opens the browser) if Wrangler isn't signed in yet, and asks which account if you have more than one.
2. Asks where Lite CRM should run: on workers.dev, on a subdomain of one of your domains (`crm.acme.example`), or on the domain itself.
3. Asks which address sign-in email comes from, and turns on Cloudflare Email Sending for that domain.
4. Asks for the first Admin's email, and the address that takes security reports (shown on the install's `/security` page and `/.well-known/security.txt`).
5. Creates a managed Turnstile widget (shown only when Turnstile wants a visitor to confirm) for the address, the D1 database, a private R2 bucket (and turns off its public `r2.dev` URL if someone turned it on) and the job queues; applies the migrations; deploys; sets the secrets.
6. Emails the first Admin a sign-in link (and shows it in the terminal if the email can't be sent). Admins must use a passkey by default, so the first sign-in asks them to add one before anything else.
7. Checks the Cloudflare settings around the CRM: Always Use HTTPS, minimum TLS 1.2, DNSSEC, a DMARC record on the mail domain, and Bot Fight Mode off. It offers to fix each one that is missing and asks first, because each applies to the whole domain. An existing DMARC record is never replaced. Then it runs a smoke test and lists what is left for the dashboard: the WAF managed rules (with an exception for `/hooks/stripe`, `/v1/` and `/f/`) and two-factor sign-in on your Cloudflare login.

The answers are kept in `deploy.production.env` and `.admin-email` (both untracked), so running it again only updates and deploys.

From a clone, the same deploy is:

```bash
./deploy.sh                    # macOS, Linux
node scripts/deploy.mjs        # any system, Windows included
```

- `staging` deploys a separate copy (`lite-crm-staging`, with its own database, bucket and queues) on workers.dev.
- `--dry-run` builds, checks and bundles without an account. Nothing is uploaded.
- `--reconfigure` asks the questions again.
- `--rotate-secrets` replaces `AUTH_SECRET` and `TURNSTILE_SECRET`. Replacing `AUTH_SECRET` signs everyone out, breaks stored webhook secrets and stops connected mailboxes.
- `--yes` skips the final confirmation, for CI. Without a terminal the deploy reads `deploy.<target>.env` (see `deploy.env.example`) and asks nothing.

Credentials come from `wrangler login`, or `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` in your environment. When your login reaches more than one account, the deploy asks which one; with `--yes` or no terminal it stops and lists them, and `CLOUDFLARE_ACCOUNT_ID` picks one. `wrangler login` can't change domain settings or DNS, so step 7 then only checks them and lists the fixes. To let it make them, use an API token that also has **Zone Settings: Edit**, **Zone DNS Settings: Edit** and **DNS: Edit** on the domain. The deploy never prints or stores a token, and no account id or resource id is written to a tracked file.

## Every feature

A small CRM that runs entirely on your own Cloudflare account: Workers, D1, R2, Queues, Email Service and Browser Run. No servers to look after, no third-party SaaS in the path of your customer data.

One organisation per install. Sign-in by passkey (required for Admins by default, optionally for everyone) or emailed link; only people an Admin invites can get in. Each install has its own `/privacy`, `/terms` and `/security` pages.

- **Leads** from website forms (embed script), an API, inbound webhooks (generic, Google Ads) and email, or typed in by hand; files such as meeting minutes kept on each lead (PDF, Office, text and images, up to 10 MB each)
- **Contacts, companies and deals** with activity timelines, tasks and reminders, duplicate checks and search
- **Email from a record**: write and send a plain text email to a lead, contact or a deal's or company's people from the Email tab, from shared templates whose fields fill in (Settings › Email templates). It goes out from the CRM's sending address with the sender's name, replies go to the sender's own mailbox, and it is added to the timeline; 100 emails per person a day
- **Gmail and Outlook sync**: each person can connect their own work mailbox (read only), and the emails they send to and get from leads and contacts are added to those timelines every 5 minutes; mail with anyone else isn't copied
- **Custom fields** on leads, contacts, companies and deals (text, number, date, dropdown, checkbox, link), up to 30 per record type
- **Saved views**: filter leads, contacts, companies and the pipeline by owner, status, dates, amounts and custom fields, and keep the filters as a named view for yourself or the whole team
- **Bulk actions**: tick leads, contacts, companies or deals and change their owner, status, stage or a custom field, or archive them, up to 1,000 at a time; each record is checked as if changed on its own
- **Pipeline board** with stages, close reasons, costs and cycle times; currencies kept apart, never summed
- **Products and price list**: keep what you sell with a price per currency and a default tax rate, add products to a deal so its amount adds itself up, and start the deal's invoice with the same lines
- **Invoices and credit notes** with PDFs, approval steps, the company seal and optional Stripe payment links
- **Discounts**: a percentage or an amount off any line of a deal, quote or invoice; the paper keeps the list price and shows each discount next to it
- **Paid proofs of concept**: a deal's PoC can carry a fee with its own invoice, and the fee can come off the deal's invoice once the deal is won
- **Documents** from templates (NDA, statement of work, proposal, quote), approved in the app and signed by email code, with a signed PDF and an audit certificate anyone can check. A quote lists the deal's products with tax and total, and can be signed until its link expires 30 days after sending
- **Roles**: Admin, Manager, Sales, Accounts, Viewer, and one person can hold several (Sales with Accounts on top, say); optionally Sales see only their own records
- **Outgoing webhooks** (signed, retried, replayable) and notification email
- **CSV import** (HubSpot and Pipedrive exports recognised; checked before anything is written) and **export**
- **Reports** (win rate, days to win or lose, cost per won and lost deal, open pipeline) and an **audit log**
- **Privacy requests**: find everything held about an email address, download it as one JSON file, or erase it (sent invoices and signed documents are kept)
- **Backups**: the CRM backs itself up every night and keeps each backup for 7, 30 or 90 days; an Admin can back up at any moment, download a backup, or restore one to undo a mistake ([docs/backups.md](docs/backups.md))
- **Records API**: read and change leads, contacts, companies and deals from your own tools, with keys that act as one person and see only what that person sees ([docs/api.md](docs/api.md))

## Settings

The deploy sets these. To change one by hand, edit `deploy.production.env` and deploy again.

| Name | What | Where |
| --- | --- | --- |
| `APP_ORIGIN` | The address people open, origin only: `https://crm.acme.example`. Passkeys are tied to its host | variable |
| `MAIL_FROM` | Sender of sign-in links and notifications, on a domain with Email Sending on | variable |
| `TURNSTILE_SITE_KEY` | Site key of the managed [Turnstile](https://developers.cloudflare.com/turnstile/) widget for the host | variable |
| `SECURITY_EMAIL` | Where security reports go. Shown on `/security` and in `/.well-known/security.txt` | variable |
| `ROUTE` | The custom domain, when Lite CRM isn't on workers.dev. workers.dev is then off, so the CRM has one address | variable |
| `OBSERVABILITY` | `on` or `off`: Workers Logs and traces. Billed per event past the included amount, so off suits a busy install. The deploy asks; unset deploys off when it can't ask | deploy setting |
| `TURNSTILE_SECRET` | That widget's secret | secret |
| `AUTH_SECRET` | Random 32 bytes. Signs sessions and seals webhook secrets | secret |

Everything else (company name, time zone, currencies, stages, close reasons, people, forms, API keys, webhooks, billing, document templates, privacy and terms text) is set in the app under **Settings**.

## Leads from your website or other systems

Four ways in; all end in the same lead, deduplicated by email (a repeat within 24 hours becomes a note on the open lead). A lead typed in by hand is always a new lead, even when another lead has the same email.

- **Website form** (Settings › Websites and forms): add your site and a form, then paste the embed script, or point your own form at `POST /f/<formId>`. Only the site's own origins may post; Turnstile is optional.
- **API** (Settings › API keys): for a server, such as your website's own backend. Send JSON with the key:

  ```bash
  curl https://crm.example.com/v1/leads \
    -H "Authorization: Bearer lcrm_…" \
    -H "Idempotency-Key: 6f1c0c9e-…" \
    -H "Content-Type: application/json" \
    -d '{"name":"Ravi K","email":"ravi@delta.example","company":"Delta","message":"Need a demo","site":"example.com","form":"contact","extra":{"subject":"Request a demo"}}'
  ```

  Fields with common names (`name`, `first_name`, `email`, `phone`, `company`, `title`, `message`, `utm_*`, `referrer`, `landing_page`) are matched; anything else goes to `extra`. `fields` holds lead custom field values keyed by the field's name (`"fields":{"Budget":"48000"}`); a key that names a field fills it, and a value that doesn't fit stays in `extra`. A field's name works the same way in a form or inbound webhook submission. Outgoing webhooks carry each lead's and deal's custom field values as `fields`, keyed by name. `site` and `form` label the lead ("Received via example.com contact"); without them it shows the key's name. Answers 201 with `{"lead":{"id"},"deduped":false}`, or 200 when it joined an open lead. Retrying with the same `Idempotency-Key` never makes a second lead. Keep the key on the server: never put it in a web page. A key made with more access also reads and changes records; see [docs/api.md](docs/api.md).
- **Inbound webhook** (Settings › Webhooks): a URL with its own secret for tools that post leads, with presets for Google Ads lead forms and a field mapping for anything else.
- **Email** (Settings › Email to lead): mail to the addresses you choose becomes a lead from its sender.

API keys, inbound webhooks and outgoing webhooks belong to the Admin who made them. When that person is deleted, deactivated or moved to another role, they stop working; another Admin makes new ones. Bank accounts, payment links, the billing email, phone and website, and where a form sends visitors after they submit need a sign-in in the last 15 minutes to change.

## Email

**Sending** (sign-in links, notifications, reminders, invoices, documents) uses Cloudflare Email Service through the `EMAIL` binding; no API key. Cloudflare adds the SPF and DKIM records when Email Sending is turned on. The deploy offers to add a DMARC record if the domain has none. Look in spam the first time.

**Leads by email** (optional): mail sent to an address such as `leads@acme.example` becomes a lead.

1. Turn on **Email Routing** for the domain.
2. Add a routing rule: that address → **Send to a Worker** → `lite-crm`.
3. In the app, **Settings → Email to lead**, enter the same address.

Messages are kept in the private R2 bucket and parsed in the background; senders are rate limited.

**Gmail and Outlook sync** (optional): people connect their own mailbox in **Your profile › Email**, and emails with an address that is already a lead or contact are added to that record's timeline, and to the contact's open deals. Sync starts 30 days before connecting and runs every 5 minutes. It reads mail only; it never sends, deletes or changes it. Each provider is set up once by registering Lite CRM with it and adding two secrets. **Settings › Email sync** shows which are set up.

Gmail (Google Workspace or Gmail accounts):

1. In the Google Cloud console, create a project and turn on the **Gmail API**.
2. Set up the OAuth consent screen. For a Google Workspace organisation choose **Internal**, so no Google review is needed. Add the scope `https://www.googleapis.com/auth/gmail.readonly`.
3. Create an **OAuth client ID** of type Web application with the redirect URI `https://<your APP_ORIGIN>/api/email-sync/callback/google`.
4. Add its ID and secret to the Worker:

```bash
npx wrangler secret put GOOGLE_CLIENT_ID --name lite-crm
npx wrangler secret put GOOGLE_CLIENT_SECRET --name lite-crm
```

Outlook (Microsoft 365 work accounts):

1. In the Microsoft Entra admin center, open **App registrations › New registration**. Pick accounts in any organizational directory and add a Web redirect URI `https://<your APP_ORIGIN>/api/email-sync/callback/microsoft`.
2. Under **API permissions**, add the Microsoft Graph delegated permissions `Mail.Read`, `User.Read` and `offline_access`.
3. Under **Certificates & secrets**, create a client secret. Microsoft secrets expire, at most 24 months after they are made; add a new one before then.
4. Add the application (client) ID and the secret's value:

```bash
npx wrangler secret put MICROSOFT_CLIENT_ID --name lite-crm
npx wrangler secret put MICROSOFT_CLIENT_SECRET --name lite-crm
```

The access each person gives is stored sealed with `AUTH_SECRET`. Disconnect deletes it, and for Gmail also asks Google to revoke it; Microsoft offers no way for an app to revoke its own access, so the deleted token expires unused after 90 days. Replacing `AUTH_SECRET` stops every mailbox; each person then connects again. When Google or Microsoft ends the access (a changed password, an admin removing the app), the mailbox stops and its owner gets one email.

## Signing in

People sign in with a passkey, or with a single-use link emailed to them. Passkeys use post-quantum ML-DSA signatures (FIPS 204, COSE -49/-48/-50) when the authenticator supports them, verified in the Worker with `@noble/post-quantum` until the Workers runtime has ML-DSA in WebCrypto; authenticators without ML-DSA fall back to Ed25519, P-256 or RSA. Sessions end after 15 minutes without use and 24 hours after sign-in; an Admin can change both in Settings › Security, which explains where these figures come from.

In **Settings → Security**, an Admin chooses who must use a passkey:

- **Require a passkey for Admins** is on for new installs.
- **Require a passkey for everyone** covers all roles, Admins included.

Someone the requirement covers can't use emailed links once they have a passkey, and a session they opened with a link ends at their next click, whether they were promoted, the rule was turned on or they added a passkey on another device. Someone without one yet (a new invitee) signs in once by link and must add a passkey before they can do anything else. They can't remove their last passkey.

**Lost device:** an Admin opens **Settings → People**, edits that person and chooses **Reset passkeys**. Their passkeys are removed, they're signed out everywhere and emailed, and they sign in once by link to add a new one. If the only Admin has lost theirs, run this from the install's folder:

```bash
npm run reset:passkeys -- you@company.example --remote
```

## Updating

Run the install command again: it moves the copy to the newest release and deploys. From a clone:

```bash
git fetch --tags
git checkout v1.2.0                      # the release you want
./deploy.sh
```

Migrations only move forward and are applied before the new code goes live.

**Backups:** D1 keeps point-in-time history ([Time Travel](https://developers.cloudflare.com/d1/reference/time-travel/)): `npx wrangler d1 time-travel restore lite-crm --timestamp=<time>`. For your own copy, export CSVs from **Settings → Import and export** or run `npx wrangler d1 export lite-crm --remote --output=backup.sql`.

## Run it locally

```bash
npm ci --ignore-scripts && npm rebuild workerd esbuild
cp .dev.vars.example .dev.vars          # then set AUTH_SECRET and TURNSTILE_SECRET (see the file)
npm run db:migrate:local
ADMIN_EMAIL=you@company.example npm run seed:admin
npm run dev                              # builds the web app, then http://localhost:8787
```

While working on the web app, run `npm run web:watch` in a second terminal and reload after each rebuild.

Locally no email is sent: Wrangler writes each one under `.wrangler/tmp/email/` and prints the path. Turnstile uses Cloudflare's always-pass test keys.

## Releasing

Push a version tag from `master`:

```bash
git tag v1.2.0
git push origin v1.2.0
```

The Release workflow runs every check on that commit, then publishes the GitHub release with `install.sh` and `install.ps1` attached. The installers and `litecrm.org/install.sh` follow GitHub's newest release, so nothing else changes.

## Checks

```bash
npm run check                            # web build, typecheck, Worker tests in the Workers runtime
npm run e2e                              # Playwright, desktop and phone, against local wrangler dev
npm run smoke -- https://crm.acme.example   # read-only checks against a live install
```

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). Report security problems privately as [SECURITY.md](SECURITY.md) describes.

## License

Licensed under either of [Apache License 2.0](LICENSE-APACHE) or [MIT](LICENSE-MIT), at your option. Contributions are taken under the same terms.
