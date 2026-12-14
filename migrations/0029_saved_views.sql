-- Saved views (mock saved-views): a person's named filters for one list. `filters` is the Filter sheet's choices as
-- JSON, read by the app; the server applies visibility to every list on its own, so a view never shows more.
-- A shared view (shared = 1) is listed for everyone; only Admins and Managers share, and only its maker or an Admin
-- changes it.
CREATE TABLE saved_views (
  id          TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  list        TEXT NOT NULL CHECK (list IN ('leads', 'contacts', 'companies', 'pipeline')),
  name        TEXT NOT NULL,
  filters     TEXT NOT NULL,
  shared      INTEGER NOT NULL DEFAULT 0 CHECK (shared IN (0, 1)),
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL
);
CREATE UNIQUE INDEX saved_views_name ON saved_views(user_id, list, lower(name));
CREATE INDEX saved_views_shared ON saved_views(list, shared);
