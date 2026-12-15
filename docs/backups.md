# Backups

The CRM backs itself up every night at 3:00 AM in the workspace's time zone (Settings › General › Regional). An Admin manages backups in Settings › Backups.

## What a backup holds

One gzipped JSON file per backup, in the CRM's own R2 bucket under `backups/`. The bucket has no public URL. The file has one section per table and the database version it was made at:

```json
{ "format": "lite-crm-backup", "version": 1, "createdAt": "…", "dbVersion": "0030_backups.sql",
  "tables": { "leads": { "columns": ["id", "name", …], "rows": [["01J…", "Avery Cole", …]] } } }
```

It holds every record, setting and person. It leaves out sign-in sessions, sign-in links, passkey challenges and API retry keys. Files and PDFs are not copied: they stay in R2 as they are.

Backups are kept for 7, 30 or 90 days, as the Admin chooses (30 by default). Older ones are deleted on the next cron run. **Download** in Settings › Backups gives the file, so a copy can be kept outside Cloudflare. To look inside one:

```bash
gunzip -c acme-crm-2026-12-15-0300.json.gz | jq '.tables | map_values(.rows | length)'
```

## Restoring

An Admin restores a backup from Settings › Backups. It needs a sign-in in the last 15 minutes and the word "restore" typed to confirm.

- The CRM first makes a "Before restore" backup, so a restore can be undone by restoring that copy.
- While it runs, the CRM is read-only: every change through the app, the records API, signing pages, invoice payment and Stripe events is refused with a 503 `restoring`, and background jobs wait. Web forms, `POST /v1/leads` and email to the intake address keep taking leads; whatever they make during the restore is kept.
- The data goes back in one database transaction. If that fails, nothing changes and the result line says so.
- People, their passkeys, API keys, outgoing and incoming webhooks (with their secrets) and the audit log stay as they are now. So do the settings about signing in and visibility: passkey requirements, session limits, who sees whose records, and the intake address. Every other setting goes back.
- Records owned by someone no longer in the CRM become unassigned. A row that must point to something no longer there (a webhook deleted since, say) is left out, and the result line counts it.
- Anyone erased by a privacy request after the backup is erased again.
- A backup from an older version of the app is brought up to date as it goes in: columns added since take their default values.

Only the CRM's own backups can be restored. A downloaded file is a copy to keep.

## When the CRM itself can't be opened

Cloudflare D1 keeps its own history of the database (Time Travel): 30 days on Workers Paid, 7 on Workers Free. Whoever deployed the CRM can bring the whole database back to any minute with Wrangler. This also rewinds people, sessions and the audit log.

```bash
npx wrangler d1 time-travel info lite-crm --timestamp=2026-12-15T10:00:00Z
npx wrangler d1 time-travel restore lite-crm --timestamp=2026-12-15T10:00:00Z
```

Run these with `CLOUDFLARE_ACCOUNT_ID` set to the account the CRM runs in.
