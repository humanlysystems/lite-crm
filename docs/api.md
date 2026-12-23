# Lite CRM API

JSON over HTTPS at `https://<your CRM>/v1`. It sends leads in, and reads and changes leads, contacts, companies and deals.

## Keys

An Admin makes keys in Settings › API keys. Each key has its own access per record type:

| Record type | Choices |
|---|---|
| Leads | No access, Create only, Read, Read and write |
| Contacts, companies, deals | No access, Read, Read and write |

Read and write includes reading. For leads it also includes creating.

Any access beyond creating leads needs a person the key acts as. The key then has that person's role and visibility: it sees only the records they see, and a Viewer's key can read but not write. Changes show in the record's timeline and the audit log as that person "via" the key's name. If the person is deactivated or deleted, the key answers 403 `key_person_inactive` until an Admin makes a new one.

A key is shown once, when it is made. Keep it on your server, never in a web page. Access can't be changed later: make a new key and revoke the old one. Revoking takes effect at once.

Send the key with every request:

```bash
curl https://crm.example.com/v1/contacts?limit=10 \
  -H "Authorization: Bearer $LITE_CRM_KEY"
```

## Records

The same five calls work for `leads`, `contacts`, `companies` and `deals`:

| Call | Does |
|---|---|
| `GET /v1/{records}` | Lists live records, newest first |
| `GET /v1/{records}/{id}` | Reads one record, archived or not |
| `POST /v1/{records}` | Creates one (contacts, companies and deals) |
| `PATCH /v1/{records}/{id}` | Changes the fields you send |
| `DELETE /v1/{records}/{id}` | Archives it, as Archive does in the app |

`POST /v1/leads` is lead intake, described in the README: it matches common field names, deduplicates by email and answers `{"lead": {"id"}, "deduped"}`.

### Lists

| Query | Meaning |
|---|---|
| `limit` | 1 to 100; 50 when left out |
| `cursor` | The `nextCursor` of the previous page |
| `updated_since` | An ISO time such as `2026-12-14T09:00:00Z`; only records changed at or after it |

```json
{ "contacts": [ { "id": "01KCZ…", "firstName": "Nora", "fields": { "Account number": "A-1001" } } ], "nextCursor": "01KCY…" }
```

`nextCursor` is null on the last page. To keep another system in step, store the time you start a sync and pass it as `updated_since` next time. Lists hold live records only, so an archived record drops out of them rather than showing as changed: to notice archiving, read the records you hold by id (`archivedAt` is set) or use outgoing webhooks.

### One record

A single record comes back under its type's name: `{"contact": {…}}`, `{"company": {…}}`, `{"deal": {…}}` or `{"lead": {…}}`. Each has `id`, `version`, `createdAt`, `updatedAt`, `archivedAt`, `owner` and `fields`, plus its own fields.

### Writing

| Type | Fields |
|---|---|
| Contacts | `firstName`, `lastName`, `email`, `phone`, `title`, `linkedinUrl`, `companyId`, `ownerId` (a name or an email is required) |
| Companies | `name` (required), `domain`, `industry`, `size`, `country`, `ownerId` |
| Deals | `name` (required), `companyId`, `primaryContactId`, `ownerId`, `amount` (in cents), `currency` (`USD`), `businessId`, `expectedClose` (`2027-01-31`), `nextStep`, `stageId` (on create) |
| Leads (`PATCH` only) | `name`, `email`, `phone`, `companyName`, `title`, `message`, `ownerId`, `status` (`new`, `working`, `qualified`, `disqualified`) |

New leads come in through `POST /v1/leads`, which takes the form-style fields in the README and sends them to the key's "New leads go to" person. A new contact, company or deal is owned by the key's person unless `ownerId` says otherwise. Moving a deal between stages, winning or losing it, adding products to it and converting a lead happen in the app. A deal whose `productCount` is above 0 takes its amount from its products: changing its `amount` or `currency` is a 409 `amount_from_products` or `currency_from_products`.

Custom field values go under `fields`, keyed by the field's name as Settings › CRM › Custom fields shows it (case doesn't matter). A name that isn't a field is a 400 `unknown_field`. Send `null` to clear a value.

```bash
curl -X PATCH https://crm.example.com/v1/contacts/01KCZ… \
  -H "Authorization: Bearer $LITE_CRM_KEY" \
  -H "Content-Type: application/json" \
  -d '{"title": "IT Manager", "fields": {"Account number": "A-1002"}}'
```

A `PATCH` without `version` applies to the record as it is now. With `version` (from the record you read), a record someone changed since is a 409 `stale`, so nothing is overwritten unseen.

### Retries

Every write takes an `Idempotency-Key` header of up to 200 characters. A retry with the same key and the same request does nothing new and answers with the record as it is now. The same key with a different request is a 409 `idempotency_mismatch`; one still running is a 409 `in_progress`. A request that fails frees its key for the corrected request. Keys are kept for 24 hours.

## Errors

Errors share one shape:

```json
{ "error": { "code": "forbidden", "message": "This key can't change deals." } }
```

| Status | When |
|---|---|
| 400 | The body or query isn't valid (`invalid_input`, `unknown_field`) |
| 401 | The key is missing, wrong or revoked (`invalid_key`) |
| 403 | The key lacks the access, or its person lacks the role (`forbidden`, `key_person_inactive`) |
| 404 | No such record, or one the key's person can't see |
| 409 | `stale`, `archived`, `already_archived`, `amount_from_products`, `currency_from_products`, `idempotency_mismatch` or `in_progress` |
| 429 | More than 600 requests in a minute for this key (`rate_limited`); wait for `Retry-After` seconds |

