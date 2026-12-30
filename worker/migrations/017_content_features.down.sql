-- Rollback for 017_content_features.sql.
-- After rolling back, the snapshot job (which needs snapshots.format) does nothing until 017 is applied again;
-- already published snapshot files keep working.
DROP INDEX IF EXISTS idx_word_of_the_day_concept;
DROP TABLE IF EXISTS word_of_the_day;
ALTER TABLE snapshots DROP COLUMN format;
