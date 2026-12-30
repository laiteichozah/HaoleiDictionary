-- 021: Help translate (F3). ADDITIVE ONLY - three new tables, nothing existing is altered. Design: docs/F3-help-translate-design.md
--
-- Before running on production: take a D1 Time Travel bookmark
--   npx wrangler d1 time-travel info lexica
-- Idempotent (IF NOT EXISTS), but run it ONCE like the others.
-- Rollback: 021_help_translate.down.sql  (drops the three tables; accepted words are ordinary entries and stay)
--
-- The feature ships OFF: until the Worker variable HELP_TRANSLATE_ENABLED is "1" the app endpoints answer 503 feature_disabled.
-- No public endpoint reads these tables, so a queued word stays hidden.

-- The words people may be asked about, in a fixed random order (rank), so "the next words" is an index range scan and never a
-- scan of the whole dictionary. Filled by POST /api/admin/translate/seed.
CREATE TABLE IF NOT EXISTS translate_queue (
  concept_id  INTEGER PRIMARY KEY REFERENCES concepts(id),
  rank        INTEGER NOT NULL,                     -- unique per concept: (concept_id * 2654435761) mod 4294967311, a prime
  state       TEXT    NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'agreed', 'done', 'hold')),
  answers     INTEGER NOT NULL DEFAULT 0,           -- answers from distinct installs (recomputed from the rows, never incremented)
  skips       INTEGER NOT NULL DEFAULT 0,
  updated_at  TEXT    NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_translate_queue_pick ON translate_queue (state, answers, rank);

-- One row per (word, normalised first Mara word): what agreement is counted on and what an editor reviews.
CREATE TABLE IF NOT EXISTS translate_proposals (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  concept_id       INTEGER NOT NULL REFERENCES concepts(id),
  text_key         TEXT    NOT NULL,                -- normalised first word: what "agreement" compares
  display_text     TEXT    NOT NULL,                -- as first typed (NFC); may carry alternatives after commas
  support          INTEGER NOT NULL DEFAULT 0,      -- distinct installs (recomputed from translate_submissions)
  flags            TEXT,                            -- JSON array: same_as_english, list
  state            TEXT    NOT NULL DEFAULT 'collecting'
                   CHECK (state IN ('collecting', 'agreed', 'accepted', 'rejected', 'superseded')),
  agreed_at        TEXT,
  reviewed_by      TEXT,
  reviewed_at      TEXT,
  review_note      TEXT,
  merged_entry_id  INTEGER,                         -- the Mara entry an accepted proposal created (for rollback)
  created_at       TEXT    NOT NULL DEFAULT (datetime('now')),
  UNIQUE (concept_id, text_key)
);
CREATE INDEX IF NOT EXISTS idx_translate_proposals_review ON translate_proposals (state, agreed_at);

-- What each install sent. One row per install per word: a second answer changes nothing and counts nothing.
CREATE TABLE IF NOT EXISTS translate_submissions (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  concept_id       INTEGER NOT NULL REFERENCES concepts(id),
  install_hash     TEXT    NOT NULL,                -- SHA-256 (hex) of the install token, as in suggestions.install_hash; never the token
  kind             TEXT    NOT NULL CHECK (kind IN ('answer', 'skip')),
  text             TEXT,                            -- NFC as typed; NULL for a skip
  proposal_id      INTEGER REFERENCES translate_proposals(id),
  ip_key           TEXT,                            -- the rate limiter's daily-salted keyed hash of the IP; emptied after 48 h
  consent_version  TEXT,                            -- the version of the consent text the person accepted
  created_at       TEXT    NOT NULL DEFAULT (datetime('now')),
  UNIQUE (concept_id, install_hash)
);
CREATE INDEX IF NOT EXISTS idx_translate_submissions_install ON translate_submissions (install_hash, created_at);
CREATE INDEX IF NOT EXISTS idx_translate_submissions_proposal ON translate_submissions (proposal_id);
CREATE INDEX IF NOT EXISTS idx_translate_submissions_ip ON translate_submissions (created_at) WHERE ip_key IS NOT NULL;
