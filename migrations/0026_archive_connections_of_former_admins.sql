-- Webhooks, API keys and inbound hooks stop when the Admin who made them stops being one (src/people/delete-person.ts,
-- ADMIN_MADE_CONNECTIONS). This applies the same rule once to connections made before that, by people who are no
-- longer active Admins. Rows with no recorded maker are left alone.
UPDATE webhooks SET archived_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
 WHERE archived_at IS NULL AND created_by IS NOT NULL
   AND created_by NOT IN (SELECT id FROM users WHERE role = 'admin' AND active = 1 AND deleted_at IS NULL);
UPDATE api_keys SET archived_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
 WHERE archived_at IS NULL AND created_by IS NOT NULL
   AND created_by NOT IN (SELECT id FROM users WHERE role = 'admin' AND active = 1 AND deleted_at IS NULL);
UPDATE inbound_hooks SET archived_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
 WHERE archived_at IS NULL AND created_by IS NOT NULL
   AND created_by NOT IN (SELECT id FROM users WHERE role = 'admin' AND active = 1 AND deleted_at IS NULL);
