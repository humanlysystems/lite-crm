-- How the person signed in to make each session: 'link' (emailed link) or 'passkey'. readSession refuses a link
-- session once the passkey requirement covers the person and they have a passkey, whenever that happens (a role
-- change, a policy change, a passkey added elsewhere). Sessions made before this column existed count as link
-- sessions: someone the requirement covers signs in once more with their passkey.
ALTER TABLE sessions ADD COLUMN sign_in_method TEXT NOT NULL DEFAULT 'link' CHECK (sign_in_method IN ('link', 'passkey'));
