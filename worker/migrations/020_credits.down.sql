-- Rollback for 020_credits.sql: drops the credits table (and with it the names, links and picture keys entered in the dashboard),
-- its index, its three triggers and the change clock. The picture files in R2 (keys "credits/...") are NOT deleted; remove them
-- with `wrangler r2 object delete haolei-snapshots/<key>` if they matter.
DROP TRIGGER IF EXISTS trg_credits_ai;
DROP TRIGGER IF EXISTS trg_credits_au;
DROP TRIGGER IF EXISTS trg_credits_ad;
DROP INDEX IF EXISTS idx_credits_group_order;
DROP TABLE IF EXISTS credits;
DELETE FROM meta WHERE key = 'credits_version';
