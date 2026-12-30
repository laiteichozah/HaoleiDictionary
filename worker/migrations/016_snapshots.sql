-- 016: dictionary snapshot (F1). ADDITIVE ONLY.
--
-- Before running on production: take a D1 Time Travel bookmark
--   npx wrangler d1 time-travel info lexica
-- Idempotent (IF NOT EXISTS): safe to run twice.
-- Rollback: 016_snapshots.down.sql  (npm run db:rollback:016:remote)
--
-- snapshots: one row per snapshot version. The cron job (src/snapshot.mjs) builds a version in small
-- resumable chunks so that every run fits the Workers Free limits (10 ms CPU, 50 subrequests).
--   status           building -> ready | failed ; ready -> pruned (older than the 3 previous versions)
--   data_updated_at  the change clock when the build STARTED; the app syncs forward from here
--                    (GET /api/updates?since=<this>), so edits made during the build are never missed
--   after_id         last concept id already written to a part (keyset cursor)
--   parts/part_sizes chunk objects written so far (build/vN/part-NNNNN.gz) and their byte sizes
--   chunk_size       entries per chunk; halved automatically after a run that never finished
--   in_flight        1 while a run is working; still 1 on the next run => that run was killed
--   lease_until      stops two runs from working on the same build at once
CREATE TABLE IF NOT EXISTS snapshots (
  version         INTEGER PRIMARY KEY,
  status          TEXT    NOT NULL DEFAULT 'building' CHECK (status IN ('building', 'ready', 'failed', 'pruned')),
  data_updated_at TEXT,
  entries         INTEGER NOT NULL DEFAULT 0,
  bytes           INTEGER,
  sha256          TEXT,
  r2_key          TEXT,
  after_id        INTEGER NOT NULL DEFAULT 0,
  parts           INTEGER NOT NULL DEFAULT 0,
  part_sizes      TEXT    NOT NULL DEFAULT '',
  chunk_size      INTEGER NOT NULL DEFAULT 100,
  in_flight       INTEGER NOT NULL DEFAULT 0,
  all_chunks_done INTEGER NOT NULL DEFAULT 0,
  lease_until     TEXT,
  error           TEXT,
  created_at      TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  finished_at     TEXT
);
CREATE INDEX IF NOT EXISTS idx_snapshots_status ON snapshots (status, version);

-- Lets each chunk read the next approved English entries in concept-id order without scanning the
-- 121k pending ones. Tiny: it holds only approved English rows (a partial index, like the two from 014).
CREATE INDEX IF NOT EXISTS idx_entries_approved_concept ON entries (concept_id) WHERE status = 'approved' AND language_id = 1;
