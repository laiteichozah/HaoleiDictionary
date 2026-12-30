-- ============================================================
-- Migration 000: Core Lexica schema (languages, concepts, entries, meanings,
-- examples, relationships, translations) + entries FTS index.
--
-- WHY THIS FILE EXISTS: these tables were created out of band when the old flat
-- "dictionary" table was migrated to Lexica (worker/scripts/migrate-to-lexica.mjs
-- only loads data), so no migration in this repo described them. This file is the
-- DDL read from the production "lexica" D1 database on 2026-11-13 so a fresh
-- environment (tests, local dev) can be rebuilt from the repository alone.
--
-- Every statement is IF NOT EXISTS: running it against production is a no-op.
-- Apply order for a fresh database: 000, then 006 - 013, then 014+.
-- ============================================================

CREATE TABLE IF NOT EXISTS languages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    code TEXT NOT NULL UNIQUE,
    iso639_3 TEXT,
    name TEXT NOT NULL,
    native_name TEXT,
    script TEXT DEFAULT 'Latn',
    direction TEXT DEFAULT 'ltr',
    is_active INTEGER DEFAULT 1,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS concepts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    uuid TEXT NOT NULL UNIQUE,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME
);

CREATE TABLE IF NOT EXISTS entries (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    uuid TEXT NOT NULL UNIQUE,
    headword TEXT NOT NULL,
    language_id INTEGER NOT NULL,
    slug TEXT,
    status TEXT DEFAULT 'approved',
    version INTEGER DEFAULT 1,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME,
    approved_by TEXT,
    approved_at DATETIME,
    updated_by TEXT, concept_id INTEGER
REFERENCES concepts(id),
    FOREIGN KEY(language_id) REFERENCES languages(id)
);

CREATE TABLE IF NOT EXISTS meanings (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    uuid TEXT NOT NULL UNIQUE,
    entry_id INTEGER NOT NULL,
    part_of_speech TEXT NOT NULL,
    definition TEXT NOT NULL,
    usage_note TEXT,
    grammar_note TEXT,
    display_order INTEGER DEFAULT 0,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME,
    FOREIGN KEY(entry_id) REFERENCES entries(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS examples (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    meaning_id INTEGER NOT NULL,
    language_id INTEGER NOT NULL,
    sentence TEXT NOT NULL,
    translated_sentence TEXT,
    source TEXT,
    display_order INTEGER DEFAULT 0,
    FOREIGN KEY(meaning_id) REFERENCES meanings(id) ON DELETE CASCADE,
    FOREIGN KEY(language_id) REFERENCES languages(id)
);

CREATE TABLE IF NOT EXISTS relationships (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    source_entry_id INTEGER NOT NULL,
    target_entry_id INTEGER NOT NULL,
    relationship_type TEXT NOT NULL,
    display_order INTEGER DEFAULT 0,
    note TEXT,
    FOREIGN KEY(source_entry_id) REFERENCES entries(id),
    FOREIGN KEY(target_entry_id) REFERENCES entries(id)
);

CREATE TABLE IF NOT EXISTS translations (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    meaning_id INTEGER NOT NULL,
    language_id INTEGER NOT NULL,
    translation TEXT NOT NULL,
    is_preferred INTEGER DEFAULT 1,
    notes TEXT,
    FOREIGN KEY(meaning_id) REFERENCES meanings(id) ON DELETE CASCADE,
    FOREIGN KEY(language_id) REFERENCES languages(id)
);

CREATE INDEX IF NOT EXISTS idx_entries_concept_id ON entries(concept_id);
CREATE INDEX IF NOT EXISTS idx_entries_headword ON entries(headword COLLATE NOCASE);
CREATE INDEX IF NOT EXISTS idx_entries_language_id ON entries(language_id);
CREATE INDEX IF NOT EXISTS idx_entries_status ON entries(status);
CREATE INDEX IF NOT EXISTS idx_entries_updated_at ON entries(updated_at);
CREATE INDEX IF NOT EXISTS idx_examples_meaning_id ON examples(meaning_id);
CREATE INDEX IF NOT EXISTS idx_meanings_entry_id ON meanings(entry_id);
CREATE INDEX IF NOT EXISTS idx_relationships_source ON relationships(source_entry_id);
CREATE INDEX IF NOT EXISTS idx_relationships_target ON relationships(target_entry_id);

CREATE VIRTUAL TABLE IF NOT EXISTS entries_fts USING fts5(
  headword,
  content='entries',
  content_rowid='id'
);

-- FTS5 sync triggers (as deployed in production).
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

-- Language ids are hard-coded throughout worker.js (1 = English, 2 = Mara).
INSERT OR IGNORE INTO languages (id, code, iso639_3, name, native_name, script, direction, is_active)
VALUES (1, 'en',  'eng', 'English', 'English', 'Latn', 'ltr', 1),
       (2, 'mrh', 'mrh', 'Mara',    'Mara',    'Latn', 'ltr', 1);
