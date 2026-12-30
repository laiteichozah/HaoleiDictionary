-- ============================================================
-- Migration 007: Track the Lexica enrichment schema
-- (pronunciations, etymologies, word_forms, categories, labels,
--  media, sources, licenses, and lookup tables) — these tables
-- already exist on the live `lexica` D1 database (provisioned
-- alongside the base concepts/entries/meanings schema) but were
-- never captured in a tracked migration file until now. All
-- statements are idempotent (IF NOT EXISTS) against the live DB.
-- ============================================================

CREATE TABLE IF NOT EXISTS pronunciations (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    entry_id INTEGER NOT NULL,
    accent TEXT,
    ipa TEXT,
    speaker TEXT,
    audio_url TEXT,
    is_default INTEGER DEFAULT 1,
    FOREIGN KEY(entry_id) REFERENCES entries(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS etymologies (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    entry_id INTEGER NOT NULL,
    origin_language TEXT,
    origin_word TEXT,
    description TEXT,
    FOREIGN KEY(entry_id) REFERENCES entries(id)
);

CREATE TABLE IF NOT EXISTS word_forms (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    entry_id INTEGER NOT NULL,
    form TEXT NOT NULL,
    form_type TEXT NOT NULL,
    display_order INTEGER DEFAULT 0,
    FOREIGN KEY(entry_id) REFERENCES entries(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS categories (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL UNIQUE,
    description TEXT
);

CREATE TABLE IF NOT EXISTS entry_categories (
    entry_id INTEGER NOT NULL,
    category_id INTEGER NOT NULL,
    PRIMARY KEY(entry_id, category_id),
    FOREIGN KEY(entry_id) REFERENCES entries(id),
    FOREIGN KEY(category_id) REFERENCES categories(id)
);

CREATE TABLE IF NOT EXISTS labels (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL UNIQUE,
    description TEXT
);

CREATE TABLE IF NOT EXISTS meaning_labels (
    meaning_id INTEGER NOT NULL,
    label_id INTEGER NOT NULL,
    PRIMARY KEY(meaning_id, label_id),
    FOREIGN KEY(meaning_id) REFERENCES meanings(id),
    FOREIGN KEY(label_id) REFERENCES labels(id)
);

CREATE TABLE IF NOT EXISTS media_types (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    code TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS media (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    entry_id INTEGER NOT NULL,
    media_type TEXT NOT NULL,
    url TEXT NOT NULL,
    caption TEXT,
    license TEXT,
    copyright TEXT,
    display_order INTEGER DEFAULT 0,
    FOREIGN KEY(entry_id) REFERENCES entries(id)
);

CREATE TABLE IF NOT EXISTS licenses (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    code TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    url TEXT
);

CREATE TABLE IF NOT EXISTS sources (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    uuid TEXT NOT NULL UNIQUE,
    title TEXT NOT NULL,
    author TEXT,
    publisher TEXT,
    publication_year INTEGER,
    url TEXT,
    license_id INTEGER,
    FOREIGN KEY (license_id) REFERENCES licenses(id)
);

CREATE TABLE IF NOT EXISTS statuses (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    code TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS parts_of_speech (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    code TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    description TEXT
);

CREATE TABLE IF NOT EXISTS relationship_types (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    code TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    description TEXT
);

-- Indexes: these tables are currently empty, so adding them now is
-- near-zero cost versus retrofitting against live data later.
CREATE INDEX IF NOT EXISTS idx_pronunciations_entry ON pronunciations(entry_id);
CREATE INDEX IF NOT EXISTS idx_etymologies_entry    ON etymologies(entry_id);
CREATE INDEX IF NOT EXISTS idx_word_forms_entry     ON word_forms(entry_id);
CREATE INDEX IF NOT EXISTS idx_media_entry          ON media(entry_id);
CREATE INDEX IF NOT EXISTS idx_entry_categories_cat ON entry_categories(category_id);
CREATE INDEX IF NOT EXISTS idx_meaning_labels_label ON meaning_labels(label_id);
