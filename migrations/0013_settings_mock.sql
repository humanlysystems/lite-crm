-- Settings follow the approved mock: tax rates made of parts, and "Invited, not signed in yet" in People.

-- A tax rate made of named parts prints one totals line per part: "GST 18%" = CGST 9% + SGST 9%.
-- NULL keeps the original meaning (one part: name + rate_bp), so every rate made before this prints as it did.
-- '[]' is a rate that prints no tax line at all ("No tax"). rate_bp holds the sum of the parts.
ALTER TABLE tax_rates ADD COLUMN parts TEXT CHECK (parts IS NULL OR (json_valid(parts) AND json_type(parts) = 'array'));

-- When the person first signed in. Sessions are deleted once they expire, so "has a session" can't tell an
-- invitee from someone who signed in last month; this column never goes back to NULL.
ALTER TABLE users ADD COLUMN first_signed_in_at TEXT;
-- Anyone with a session, a passkey or a used sign-in link has signed in at some point.
UPDATE users SET first_signed_in_at = COALESCE(
  (SELECT MIN(created_at) FROM sessions WHERE sessions.user_id = users.id),
  (SELECT MIN(created_at) FROM passkeys WHERE passkeys.user_id = users.id),
  (SELECT MIN(used_at) FROM login_tokens WHERE login_tokens.user_id = users.id AND used_at IS NOT NULL)
);
