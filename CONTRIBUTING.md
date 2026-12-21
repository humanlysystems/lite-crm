# Contributing to Lite CRM

Bug reports, fixes and small improvements are welcome. For a larger change, open an issue first so we can agree on the approach before you write the code.

By taking part you agree to the [code of conduct](CODE_OF_CONDUCT.md). Security problems go through [SECURITY.md](SECURITY.md), not public issues.

## Set up

You need Node.js 26. Local work needs no Cloudflare account.

```bash
npm ci --ignore-scripts && npm rebuild workerd esbuild
cp .dev.vars.example .dev.vars          # then set AUTH_SECRET and TURNSTILE_SECRET (see the file)
npm run db:migrate:local
ADMIN_EMAIL=you@company.example npm run seed:admin
npm run dev                              # http://localhost:8787
```

Run `npm run web:watch` in a second terminal while working on the web app. Locally no email is sent: Wrangler writes each one under `.wrangler/tmp/email/`.

## Make a change

- Branch from `master`. One change per pull request.
- Follow the patterns in the code around you: the Worker is Hono on D1 in `src/`, the web app is React in `web/src/`.
- Money is stored in integer minor units. Writes that depend on what was read are guarded in SQL (`UPDATE ... WHERE`), so two people editing at once can't overwrite each other.
- Database changes are a new file in `migrations/`. Migrations only move forward; never edit one that has shipped.
- New behaviour comes with a test that fails without it, and every bug fix with a regression test.
- Screens follow the existing components and design tokens. Ask in the issue before adding a new pattern.
- Comments say why, not what. Docs and comments describe the code as it is now.

## Check it

```bash
npm run check                            # web build, typecheck, Worker tests in the Workers runtime
npm run e2e                              # Playwright, desktop and phone, against local wrangler dev
```

CI runs both on every pull request. A pull request is merged once they pass and it has been reviewed.

## Commit messages

Write the subject in the imperative and say what changed: "Keep a deal product's discount when a change leaves it out", not "fix bug". Use the body for why.

## License

Lite CRM is licensed under either of [Apache License 2.0](LICENSE-APACHE) or [MIT](LICENSE-MIT), at your option. Unless you say otherwise, any contribution you submit is licensed under the same terms, without any additional terms or conditions.
