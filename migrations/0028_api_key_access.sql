-- Records API (docs/api.md): each API key has access per record type and acts as one person.
-- `access` is a JSON object: {"leads": "create" | "read" | "write", "contacts" | "companies" | "deals": "read" | "write"};
-- a type that is missing has no access. Keys made before this release could only create leads, so that is the default.
-- The old `scopes` column is no longer read.
ALTER TABLE api_keys ADD COLUMN access TEXT NOT NULL DEFAULT '{"leads":"create"}';
-- The person whose role and visibility the key uses. Needed for any access beyond creating leads.
ALTER TABLE api_keys ADD COLUMN acts_as_user_id TEXT REFERENCES users(id);

-- One row per (key, Idempotency-Key) on a records API write. record_id and status are null while the first request
-- is still running. The request is kept only as an HMAC keyed by AUTH_SECRET, and the response not at all: a replay
-- reads the record again.
CREATE TABLE api_idempotency (
  api_key_id    TEXT NOT NULL REFERENCES api_keys(id),
  key           TEXT NOT NULL,
  request_hash  TEXT NOT NULL,
  status        INTEGER,
  record_id     TEXT,
  created_at    TEXT NOT NULL,
  PRIMARY KEY (api_key_id, key)
);
CREATE INDEX api_idempotency_created ON api_idempotency(created_at);
