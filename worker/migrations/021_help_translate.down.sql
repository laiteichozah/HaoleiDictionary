-- Rollback of 021_help_translate.sql. Drops the three Help translate tables and their indexes. Nothing else is touched:
-- Mara entries that editors accepted from proposals are ordinary entries and stay (their ids were also recorded in the audit log).
DROP INDEX IF EXISTS idx_translate_submissions_ip;
DROP INDEX IF EXISTS idx_translate_submissions_proposal;
DROP INDEX IF EXISTS idx_translate_submissions_install;
DROP TABLE IF EXISTS translate_submissions;
DROP INDEX IF EXISTS idx_translate_proposals_review;
DROP TABLE IF EXISTS translate_proposals;
DROP INDEX IF EXISTS idx_translate_queue_pick;
DROP TABLE IF EXISTS translate_queue;
