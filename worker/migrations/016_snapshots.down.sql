-- Rollback for 016_snapshots.sql. Snapshot files already written to R2 are NOT touched
-- (delete them with: npx wrangler r2 object delete haolei-snapshots/<key>, or empty the bucket).
DROP INDEX IF EXISTS idx_entries_approved_concept;
DROP INDEX IF EXISTS idx_snapshots_status;
DROP TABLE IF EXISTS snapshots;
