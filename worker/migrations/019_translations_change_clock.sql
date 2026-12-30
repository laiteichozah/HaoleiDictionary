-- 019: change-clock triggers for translations (the Mara words of one sense). ADDITIVE ONLY.
--
-- Before running on production: take a D1 Time Travel bookmark
--   npx wrangler d1 time-travel info lexica
-- Idempotent (IF NOT EXISTS): safe to run twice. Instant: it creates three triggers and touches no row.
-- Rollback: 019_translations_change_clock.down.sql
--
-- WHY. Migration 014 made every write to a child row of an entry bump the ENGLISH entry's updated_at, because that column is the
-- change clock the sync feed (GET /api/updates) and the snapshot read: meanings, examples, relationships, pronunciations,
-- etymologies, word forms, media, entry_categories and meaning_labels. `translations` was missed, as it was empty. It now holds the
-- Mara words of each sense and is part of the public API (meanings[].translations), so adding or editing one must reach the apps
-- like any other change. Existing rows are NOT bumped here: they are served by the next snapshot, and a data script can touch
-- the entries when an app release that shows them ships.
CREATE TRIGGER IF NOT EXISTS trg_bump_translations_ai
AFTER INSERT ON translations
BEGIN
  UPDATE entries
     SET updated_at = max(COALESCE(updated_at, ''), strftime('%Y-%m-%dT%H:%M:%fZ','now'))
   WHERE id = (SELECT entry_id FROM meanings WHERE id = NEW.meaning_id);
END;

CREATE TRIGGER IF NOT EXISTS trg_bump_translations_au
AFTER UPDATE ON translations
BEGIN
  UPDATE entries
     SET updated_at = max(COALESCE(updated_at, ''), strftime('%Y-%m-%dT%H:%M:%fZ','now'))
   WHERE id = (SELECT entry_id FROM meanings WHERE id = NEW.meaning_id);
END;

CREATE TRIGGER IF NOT EXISTS trg_bump_translations_ad
AFTER DELETE ON translations
BEGIN
  UPDATE entries
     SET updated_at = max(COALESCE(updated_at, ''), strftime('%Y-%m-%dT%H:%M:%fZ','now'))
   WHERE id = (SELECT entry_id FROM meanings WHERE id = OLD.meaning_id);
END;
