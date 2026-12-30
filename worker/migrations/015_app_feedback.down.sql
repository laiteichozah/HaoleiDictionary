-- Rollback for 015_app_feedback.sql.
-- Suggestions and feedback rows themselves are kept; only the columns added by 015 are removed
-- (so reviewer notes, install hashes and the web/app marker are lost). For a full restore use the
-- D1 Time Travel bookmark taken before running 015.
DROP INDEX IF EXISTS idx_app_rate_limits_window;
DROP TABLE IF EXISTS app_rate_limits;
ALTER TABLE feedback    DROP COLUMN source;
ALTER TABLE suggestions DROP COLUMN credit_opt_in;
ALTER TABLE suggestions DROP COLUMN reviewed_at;
ALTER TABLE suggestions DROP COLUMN public_note;
ALTER TABLE suggestions DROP COLUMN install_hash;
ALTER TABLE suggestions DROP COLUMN source;
