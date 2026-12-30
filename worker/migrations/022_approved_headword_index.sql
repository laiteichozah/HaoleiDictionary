-- Migration 022: a small index of the PUBLIC headwords, so typing in the search box and opening a word page stop reading the pending ones.
--
-- Why. About 102,000 of the ~140,000 entries are still `pending` (not public). The suggestion dropdown, the "did you mean" list and the
-- "related words" of a word page only ever want approved rows, but their prefix lookups ran on idx_entries_headword, which holds ALL of them,
-- or (without table statistics, which D1 does not keep unless PRAGMA optimize is run) on idx_entries_status, which holds every approved row of both
-- languages. One suggestion request therefore read tens of thousands of rows; a word page read about the same for its "related words".
--
-- What. A partial index (approved rows only, ~38,000 today), by language and then headword in the same case-insensitive order as
-- idx_entries_headword. A prefix lookup becomes one short range on it. Additive and idempotent; nothing existing is changed. The Worker pins its
-- queries to it with INDEXED BY and, until this migration has run, falls back to the same queries without the pin, so deploy order does not matter.
--
-- Apply:  npx wrangler d1 execute lexica --remote --file=./migrations/022_approved_headword_index.sql
-- Then:   npx wrangler d1 execute lexica --remote --command "PRAGMA optimize"      (lets the query planner use real table statistics)
-- Rollback: 022_approved_headword_index.down.sql
CREATE INDEX IF NOT EXISTS idx_entries_approved_headword
  ON entries (language_id, headword COLLATE NOCASE)
  WHERE status = 'approved';
