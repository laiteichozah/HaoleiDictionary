-- ============================================================
-- Migration 006: Editorial Workflow tables + FTS for the Lexica schema
-- (admin_users, audit_logs, suggestions, word_revisions,
--  suggestion_rate_limits, entries_fts)
-- ============================================================

-- ── 1. Admin Users (application-level authorization) ──────────
CREATE TABLE IF NOT EXISTS admin_users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email TEXT UNIQUE NOT NULL,
  role TEXT NOT NULL CHECK(role IN ('super_admin','senior_reviewer','reviewer')),
  is_active BOOLEAN DEFAULT 1,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_admin_users_email ON admin_users(email);

-- ── 2. Audit Logs ────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS audit_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  action TEXT NOT NULL,
  table_name TEXT NOT NULL,
  record_id INTEGER,
  performed_by TEXT NOT NULL,
  old_value TEXT,
  new_value TEXT,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_audit_logs_table ON audit_logs(table_name, record_id);
CREATE INDEX IF NOT EXISTS idx_audit_logs_actor ON audit_logs(performed_by);
CREATE INDEX IF NOT EXISTS idx_audit_logs_created ON audit_logs(created_at DESC);

-- ── 3. Suggestions (public improvement submissions) ───────────
CREATE TABLE IF NOT EXISTS suggestions (
  id                   INTEGER PRIMARY KEY AUTOINCREMENT,
  source_word          TEXT    NOT NULL,
  source_lang          TEXT    NOT NULL,
  english_word         TEXT,
  mara_word            TEXT,
  suggested_definition TEXT    NOT NULL,
  suggested_example    TEXT,
  notes                TEXT,
  submitter_name       TEXT,
  submitter_email      TEXT,
  status               TEXT    NOT NULL DEFAULT 'new',
  created_at           TEXT    NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_suggestions_created_at ON suggestions (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_suggestions_status     ON suggestions (status);

-- ── 4. Rate limiting for POST /api/suggestions ────────────────
CREATE TABLE IF NOT EXISTS suggestion_rate_limits (
  ip_hash      TEXT PRIMARY KEY,
  count        INTEGER NOT NULL DEFAULT 1,
  window_start TEXT    NOT NULL DEFAULT (datetime('now'))
);

-- ── 5. Word Revisions (pending edits) ─────────────────────────
-- word_id references concepts(id) — a concept is the cross-language
-- unit (english entry + mara entry + meanings) an admin edit affects.
CREATE TABLE IF NOT EXISTS word_revisions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  word_id INTEGER NOT NULL,
  proposed_english_word TEXT,
  proposed_mara_word TEXT,
  proposed_definition TEXT,
  proposed_example TEXT,
  proposed_part_of_speech TEXT,
  proposed_meanings TEXT,
  created_by TEXT NOT NULL,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  reviewed_by TEXT,
  reviewed_at DATETIME,
  review_note TEXT,
  status TEXT DEFAULT 'pending' CHECK(status IN ('pending','approved','rejected')),
  FOREIGN KEY (word_id) REFERENCES concepts(id)
);

CREATE INDEX IF NOT EXISTS idx_revisions_word_id ON word_revisions(word_id);
CREATE INDEX IF NOT EXISTS idx_revisions_status ON word_revisions(status);
CREATE INDEX IF NOT EXISTS idx_revisions_created_by ON word_revisions(created_by);

-- ── 6. Supporting indexes on the Lexica lexicon tables ────────
CREATE INDEX IF NOT EXISTS idx_entries_language_id ON entries(language_id);
CREATE INDEX IF NOT EXISTS idx_entries_concept_id ON entries(concept_id);
CREATE INDEX IF NOT EXISTS idx_entries_status ON entries(status);
CREATE INDEX IF NOT EXISTS idx_entries_headword ON entries(headword COLLATE NOCASE);
CREATE INDEX IF NOT EXISTS idx_entries_updated_at ON entries(updated_at);
CREATE INDEX IF NOT EXISTS idx_meanings_entry_id ON meanings(entry_id);
CREATE INDEX IF NOT EXISTS idx_examples_meaning_id ON examples(meaning_id);
CREATE INDEX IF NOT EXISTS idx_relationships_source ON relationships(source_entry_id);
CREATE INDEX IF NOT EXISTS idx_relationships_target ON relationships(target_entry_id);

-- ── 7. FTS5 virtual table over entries.headword ───────────────
-- One shared FTS index across all languages; queries filter by
-- entries.language_id via a join on rowid = entries.id.
CREATE VIRTUAL TABLE IF NOT EXISTS entries_fts USING fts5(
  headword,
  content='entries',
  content_rowid='id'
);

INSERT INTO entries_fts(entries_fts) VALUES('rebuild');

CREATE TRIGGER IF NOT EXISTS trg_entries_fts_after_insert
AFTER INSERT ON entries BEGIN
  INSERT INTO entries_fts(rowid, headword) VALUES (NEW.id, NEW.headword);
END;

CREATE TRIGGER IF NOT EXISTS trg_entries_fts_after_update
AFTER UPDATE ON entries BEGIN
  DELETE FROM entries_fts WHERE rowid = OLD.id;
  INSERT INTO entries_fts(rowid, headword) VALUES (NEW.id, NEW.headword);
END;

CREATE TRIGGER IF NOT EXISTS trg_entries_fts_after_delete
AFTER DELETE ON entries BEGIN
  DELETE FROM entries_fts WHERE rowid = OLD.id;
END;
