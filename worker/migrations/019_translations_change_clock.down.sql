-- Rollback for 019_translations_change_clock.sql. Only drops the three triggers; no rows are touched.
DROP TRIGGER IF EXISTS trg_bump_translations_ai;
DROP TRIGGER IF EXISTS trg_bump_translations_au;
DROP TRIGGER IF EXISTS trg_bump_translations_ad;
