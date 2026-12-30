-- Rollback for 018_translations_index.sql. Only drops the index; no rows are touched.
-- (Without it, inserting or deleting meanings scans the whole translations table: see 018.)
DROP INDEX IF EXISTS idx_translations_meaning_id;
