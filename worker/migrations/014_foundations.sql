-- ============================================================
-- Migration 014: Foundations for app sync (additive, idempotent)
--
-- Apply order on a fresh database: 000, 006-013, 014.
-- Production: schema-only; no existing rows are changed by THIS file.
-- Data fixes are separate, reviewable scripts:
--   014a_normalize_timestamps.sql   (updated_at -> ISO-8601 UTC, ever-public rows only)
--   014b_dedupe_meanings.sql        (remove identical duplicate senses, e.g. "hello")
--   014c_purge_raw_ip_rate_limits.sql (drop rate-limit counters that hold raw IPs/emails)
-- Rollback: 014_foundations.down.sql (drops everything below), data scripts are
-- undone with the D1 Time Travel bookmark taken before running them.
-- ============================================================

-- 1. meta: tiny key/value store. 'resync_floor' is the instant before which a
--    delta client can no longer trust incremental sync (set when a concept is
--    ever PHYSICALLY deleted, e.g. by migrations/data/_clear.sql). The API never
--    deletes concepts; it archives them (status), which the feed reports as removals.
CREATE TABLE IF NOT EXISTS meta (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
INSERT OR IGNORE INTO meta (key, value) VALUES ('resync_floor', '1970-01-01T00:00:00.000Z');

CREATE TRIGGER IF NOT EXISTS trg_concepts_after_delete
AFTER DELETE ON concepts
BEGIN
  INSERT INTO meta (key, value, updated_at)
  VALUES ('resync_floor', strftime('%Y-%m-%dT%H:%M:%fZ','now'), strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at;
END;

-- 2. Change clock. The sync feed orders and filters on entries.updated_at of the
--    ENGLISH entry (the "dict" view). Any write to a child row bumps its parent entry
--    IN THE SAME STATEMENT, so every present and future write path is covered:
--    meanings, examples, relationships, pronunciations, etymologies, word_forms,
--    media, entry_categories, meaning_labels. (Status changes and entry edits already
--    set updated_at in worker.js.) max() keeps the clock monotonic.
CREATE TRIGGER IF NOT EXISTS trg_bump_meanings_ai
AFTER INSERT ON meanings
BEGIN
  UPDATE entries
     SET updated_at = max(COALESCE(updated_at, ''), strftime('%Y-%m-%dT%H:%M:%fZ','now'))
   WHERE id = NEW.entry_id;
END;

CREATE TRIGGER IF NOT EXISTS trg_bump_meanings_au
AFTER UPDATE ON meanings
BEGIN
  UPDATE entries
     SET updated_at = max(COALESCE(updated_at, ''), strftime('%Y-%m-%dT%H:%M:%fZ','now'))
   WHERE id = NEW.entry_id;
END;

CREATE TRIGGER IF NOT EXISTS trg_bump_meanings_ad
AFTER DELETE ON meanings
BEGIN
  UPDATE entries
     SET updated_at = max(COALESCE(updated_at, ''), strftime('%Y-%m-%dT%H:%M:%fZ','now'))
   WHERE id = OLD.entry_id;
END;

CREATE TRIGGER IF NOT EXISTS trg_bump_examples_ai
AFTER INSERT ON examples
BEGIN
  UPDATE entries
     SET updated_at = max(COALESCE(updated_at, ''), strftime('%Y-%m-%dT%H:%M:%fZ','now'))
   WHERE id = (SELECT entry_id FROM meanings WHERE id = NEW.meaning_id);
END;

CREATE TRIGGER IF NOT EXISTS trg_bump_examples_au
AFTER UPDATE ON examples
BEGIN
  UPDATE entries
     SET updated_at = max(COALESCE(updated_at, ''), strftime('%Y-%m-%dT%H:%M:%fZ','now'))
   WHERE id = (SELECT entry_id FROM meanings WHERE id = NEW.meaning_id);
END;

CREATE TRIGGER IF NOT EXISTS trg_bump_examples_ad
AFTER DELETE ON examples
BEGIN
  UPDATE entries
     SET updated_at = max(COALESCE(updated_at, ''), strftime('%Y-%m-%dT%H:%M:%fZ','now'))
   WHERE id = (SELECT entry_id FROM meanings WHERE id = OLD.meaning_id);
END;

CREATE TRIGGER IF NOT EXISTS trg_bump_relationships_ai
AFTER INSERT ON relationships
BEGIN
  UPDATE entries
     SET updated_at = max(COALESCE(updated_at, ''), strftime('%Y-%m-%dT%H:%M:%fZ','now'))
   WHERE id = NEW.source_entry_id;
END;

CREATE TRIGGER IF NOT EXISTS trg_bump_relationships_au
AFTER UPDATE ON relationships
BEGIN
  UPDATE entries
     SET updated_at = max(COALESCE(updated_at, ''), strftime('%Y-%m-%dT%H:%M:%fZ','now'))
   WHERE id = NEW.source_entry_id;
END;

CREATE TRIGGER IF NOT EXISTS trg_bump_relationships_ad
AFTER DELETE ON relationships
BEGIN
  UPDATE entries
     SET updated_at = max(COALESCE(updated_at, ''), strftime('%Y-%m-%dT%H:%M:%fZ','now'))
   WHERE id = OLD.source_entry_id;
END;

CREATE TRIGGER IF NOT EXISTS trg_bump_pronunciations_ai
AFTER INSERT ON pronunciations
BEGIN
  UPDATE entries
     SET updated_at = max(COALESCE(updated_at, ''), strftime('%Y-%m-%dT%H:%M:%fZ','now'))
   WHERE id = NEW.entry_id;
END;

CREATE TRIGGER IF NOT EXISTS trg_bump_pronunciations_au
AFTER UPDATE ON pronunciations
BEGIN
  UPDATE entries
     SET updated_at = max(COALESCE(updated_at, ''), strftime('%Y-%m-%dT%H:%M:%fZ','now'))
   WHERE id = NEW.entry_id;
END;

CREATE TRIGGER IF NOT EXISTS trg_bump_pronunciations_ad
AFTER DELETE ON pronunciations
BEGIN
  UPDATE entries
     SET updated_at = max(COALESCE(updated_at, ''), strftime('%Y-%m-%dT%H:%M:%fZ','now'))
   WHERE id = OLD.entry_id;
END;

CREATE TRIGGER IF NOT EXISTS trg_bump_etymologies_ai
AFTER INSERT ON etymologies
BEGIN
  UPDATE entries
     SET updated_at = max(COALESCE(updated_at, ''), strftime('%Y-%m-%dT%H:%M:%fZ','now'))
   WHERE id = NEW.entry_id;
END;

CREATE TRIGGER IF NOT EXISTS trg_bump_etymologies_au
AFTER UPDATE ON etymologies
BEGIN
  UPDATE entries
     SET updated_at = max(COALESCE(updated_at, ''), strftime('%Y-%m-%dT%H:%M:%fZ','now'))
   WHERE id = NEW.entry_id;
END;

CREATE TRIGGER IF NOT EXISTS trg_bump_etymologies_ad
AFTER DELETE ON etymologies
BEGIN
  UPDATE entries
     SET updated_at = max(COALESCE(updated_at, ''), strftime('%Y-%m-%dT%H:%M:%fZ','now'))
   WHERE id = OLD.entry_id;
END;

CREATE TRIGGER IF NOT EXISTS trg_bump_word_forms_ai
AFTER INSERT ON word_forms
BEGIN
  UPDATE entries
     SET updated_at = max(COALESCE(updated_at, ''), strftime('%Y-%m-%dT%H:%M:%fZ','now'))
   WHERE id = NEW.entry_id;
END;

CREATE TRIGGER IF NOT EXISTS trg_bump_word_forms_au
AFTER UPDATE ON word_forms
BEGIN
  UPDATE entries
     SET updated_at = max(COALESCE(updated_at, ''), strftime('%Y-%m-%dT%H:%M:%fZ','now'))
   WHERE id = NEW.entry_id;
END;

CREATE TRIGGER IF NOT EXISTS trg_bump_word_forms_ad
AFTER DELETE ON word_forms
BEGIN
  UPDATE entries
     SET updated_at = max(COALESCE(updated_at, ''), strftime('%Y-%m-%dT%H:%M:%fZ','now'))
   WHERE id = OLD.entry_id;
END;

CREATE TRIGGER IF NOT EXISTS trg_bump_media_ai
AFTER INSERT ON media
BEGIN
  UPDATE entries
     SET updated_at = max(COALESCE(updated_at, ''), strftime('%Y-%m-%dT%H:%M:%fZ','now'))
   WHERE id = NEW.entry_id;
END;

CREATE TRIGGER IF NOT EXISTS trg_bump_media_au
AFTER UPDATE ON media
BEGIN
  UPDATE entries
     SET updated_at = max(COALESCE(updated_at, ''), strftime('%Y-%m-%dT%H:%M:%fZ','now'))
   WHERE id = NEW.entry_id;
END;

CREATE TRIGGER IF NOT EXISTS trg_bump_media_ad
AFTER DELETE ON media
BEGIN
  UPDATE entries
     SET updated_at = max(COALESCE(updated_at, ''), strftime('%Y-%m-%dT%H:%M:%fZ','now'))
   WHERE id = OLD.entry_id;
END;

CREATE TRIGGER IF NOT EXISTS trg_bump_entry_categories_ai
AFTER INSERT ON entry_categories
BEGIN
  UPDATE entries
     SET updated_at = max(COALESCE(updated_at, ''), strftime('%Y-%m-%dT%H:%M:%fZ','now'))
   WHERE id = NEW.entry_id;
END;

CREATE TRIGGER IF NOT EXISTS trg_bump_entry_categories_au
AFTER UPDATE ON entry_categories
BEGIN
  UPDATE entries
     SET updated_at = max(COALESCE(updated_at, ''), strftime('%Y-%m-%dT%H:%M:%fZ','now'))
   WHERE id = NEW.entry_id;
END;

CREATE TRIGGER IF NOT EXISTS trg_bump_entry_categories_ad
AFTER DELETE ON entry_categories
BEGIN
  UPDATE entries
     SET updated_at = max(COALESCE(updated_at, ''), strftime('%Y-%m-%dT%H:%M:%fZ','now'))
   WHERE id = OLD.entry_id;
END;

CREATE TRIGGER IF NOT EXISTS trg_bump_meaning_labels_ai
AFTER INSERT ON meaning_labels
BEGIN
  UPDATE entries
     SET updated_at = max(COALESCE(updated_at, ''), strftime('%Y-%m-%dT%H:%M:%fZ','now'))
   WHERE id = (SELECT entry_id FROM meanings WHERE id = NEW.meaning_id);
END;

CREATE TRIGGER IF NOT EXISTS trg_bump_meaning_labels_au
AFTER UPDATE ON meaning_labels
BEGIN
  UPDATE entries
     SET updated_at = max(COALESCE(updated_at, ''), strftime('%Y-%m-%dT%H:%M:%fZ','now'))
   WHERE id = (SELECT entry_id FROM meanings WHERE id = NEW.meaning_id);
END;

CREATE TRIGGER IF NOT EXISTS trg_bump_meaning_labels_ad
AFTER DELETE ON meaning_labels
BEGIN
  UPDATE entries
     SET updated_at = max(COALESCE(updated_at, ''), strftime('%Y-%m-%dT%H:%M:%fZ','now'))
   WHERE id = (SELECT entry_id FROM meanings WHERE id = OLD.meaning_id);
END;

-- 3. Indexes for the delta feed. Both are PARTIAL and tiny (only public / ever-public
--    English rows - a few dozen today, not the 121k pending ones), so creating them
--    writes almost nothing. They are pinned with INDEXED BY in src/sync.mjs because
--    without table statistics SQLite prefers idx_entries_language_id, which matches
--    every English row. The Worker falls back to an un-pinned query if these are
--    missing, so deploying the Worker before this migration never breaks the feed.
--      approved set, ordered for keyset paging:
CREATE INDEX IF NOT EXISTS idx_entries_approved_updated
  ON entries (updated_at, concept_id)
  WHERE status = 'approved' AND language_id = 1;
--      entries that are, or ever were, public (removals + data_updated_at):
CREATE INDEX IF NOT EXISTS idx_entries_public_updated
  ON entries (updated_at, concept_id)
  WHERE language_id = 1 AND approved_at IS NOT NULL;

-- 4. Rate-limit tables are purged by age (48 h) on every check: index the column.
CREATE INDEX IF NOT EXISTS idx_suggestion_rate_limits_window ON suggestion_rate_limits (window_start);
CREATE INDEX IF NOT EXISTS idx_feedback_rate_limits_window ON feedback_rate_limits (window_start);
CREATE INDEX IF NOT EXISTS idx_admin_login_rate_limits_window ON admin_login_rate_limits (window_start);
CREATE INDEX IF NOT EXISTS idx_otp_request_rate_limits_window ON otp_request_rate_limits (window_start);
CREATE INDEX IF NOT EXISTS idx_otp_email_rate_limits_window ON otp_email_rate_limits (window_start);
CREATE INDEX IF NOT EXISTS idx_forgot_password_rate_limits_window ON forgot_password_rate_limits (window_start);
