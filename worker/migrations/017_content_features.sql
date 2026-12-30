-- 017: word of the day (F6) + snapshot format marker (F5). ADDITIVE ONLY.
--
-- Before running on production: take a D1 Time Travel bookmark
--   npx wrangler d1 time-travel info lexica
-- Run it ONCE (ALTER TABLE ADD COLUMN is not idempotent; a second run fails and changes nothing).
-- Rollback: 017_content_features.down.sql  (npm run db:rollback:017:remote)
--
-- word_of_the_day: the entry chosen for a UTC date. The first request for a date picks and stores it, so every
-- client sees the same word ("chosen server-side so all clients agree") and an already-served day never changes.
-- The pick avoids every word shown within 365 days of the date (see src/content.mjs). Rows are only ever created
-- for today +/- 1 day, so the table grows by about one row per day.
CREATE TABLE IF NOT EXISTS word_of_the_day (
  date       TEXT PRIMARY KEY,                                   -- 'YYYY-MM-DD' (UTC)
  concept_id INTEGER NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX IF NOT EXISTS idx_word_of_the_day_concept ON word_of_the_day (concept_id);

-- snapshots.format: which layout of the snapshot FILE a version has. Version 1 (published before categories
-- existed) is format 1; the job rebuilds once when the code's format is newer, even if the data did not change.
ALTER TABLE snapshots ADD COLUMN format INTEGER NOT NULL DEFAULT 1;
