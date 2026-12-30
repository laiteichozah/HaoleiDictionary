-- Rollback of 022_approved_headword_index.sql. The Worker falls back to its un-pinned queries when the index is gone.
DROP INDEX IF EXISTS idx_entries_approved_headword;
