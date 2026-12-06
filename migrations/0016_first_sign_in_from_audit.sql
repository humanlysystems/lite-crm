-- 0013 filled first_signed_in_at from sessions, passkeys and used sign-in links. Expired sessions and old links are
-- deleted, so someone who only ever signed in by link long ago could still read as "Invited, not signed in yet".
-- Every sign-in is audited (auth.sign_in on the user, by link or passkey) and audit rows are kept: take the first.
UPDATE users SET first_signed_in_at = (
  SELECT MIN(at) FROM audit_log WHERE object_type = 'user' AND object_id = users.id AND action = 'auth.sign_in'
)
WHERE first_signed_in_at IS NULL;
