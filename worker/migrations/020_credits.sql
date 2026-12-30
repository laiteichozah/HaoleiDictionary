-- 020: Credits, Contributors and Partners. ADDITIVE ONLY: one table, one index, three triggers, no existing row is touched.
--
-- Before running on production: take a D1 Time Travel bookmark
--   npx wrangler d1 time-travel info lexica
-- Idempotent (IF NOT EXISTS): safe to run twice. Rollback: 020_credits.down.sql (it does not touch R2).
--
-- WHAT. The names shown on the About screens of the Android app and the website, kept in the Developer Dashboard instead of in code:
-- people and organisations that are credited for the work (credit), that contributed to it (contributor) or that support it
-- (partner), each with an optional role line, optional profile / website links and an optional logo or profile picture.
-- The pictures live in R2 (the bucket the dictionary snapshots use, under "credits/"); this table only keeps their key.
--
-- CHANGE CLOCK. Apps and the website cache the public list. Every insert, update and delete bumps meta('credits_version'), which
-- GET /api/credits reports as updated_at and hashes into its ETag, so a deletion reaches a client that cached the list too.
CREATE TABLE IF NOT EXISTS credits (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  category      TEXT NOT NULL CHECK (category IN ('credit', 'contributor', 'partner')),
  name          TEXT NOT NULL,
  role          TEXT,
  links         TEXT,                                  -- JSON array of {"label": "...", "url": "https://..."}; NULL = none
  image_key     TEXT,                                  -- R2 object key of the logo / profile picture; NULL = none
  image_type    TEXT,                                  -- image/png | image/jpeg | image/webp
  image_version INTEGER NOT NULL DEFAULT 0,            -- +1 on every upload: the address changes, so caches never serve an old picture
  display_order INTEGER NOT NULL DEFAULT 0,
  is_visible    INTEGER NOT NULL DEFAULT 1,
  created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_by    TEXT
);

CREATE INDEX IF NOT EXISTS idx_credits_group_order ON credits (category, display_order, id);

CREATE TRIGGER IF NOT EXISTS trg_credits_ai
AFTER INSERT ON credits
BEGIN
  INSERT INTO meta (key, value, updated_at)
  VALUES ('credits_version', strftime('%Y-%m-%dT%H:%M:%fZ','now'), strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at;
END;

CREATE TRIGGER IF NOT EXISTS trg_credits_au
AFTER UPDATE ON credits
BEGIN
  INSERT INTO meta (key, value, updated_at)
  VALUES ('credits_version', strftime('%Y-%m-%dT%H:%M:%fZ','now'), strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at;
END;

CREATE TRIGGER IF NOT EXISTS trg_credits_ad
AFTER DELETE ON credits
BEGIN
  INSERT INTO meta (key, value, updated_at)
  VALUES ('credits_version', strftime('%Y-%m-%dT%H:%M:%fZ','now'), strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at;
END;
