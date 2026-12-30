-- ============================================================
-- 014b: remove identical duplicate senses (same entry, part_of_speech, definition)
--
-- Root cause: worker/scripts/migrate-to-lexica.mjs created the entry's primary
-- meaning from the flat legacy row AND re-added the same sense from the old
-- `meanings` table (fixed in the script alongside this file). Example: "hello" has
-- meanings 133 and 134, both interjection / "A common greeting.".
--
-- For every group the LOWEST meaning id is kept. Nothing is lost:
--   * examples that exist only on a surplus row are MOVED to the kept row,
--   * labels on a surplus row are copied to the kept row,
--   * then the surplus row's remaining examples/labels and the row itself are deleted.
-- D1 does not rely on ON DELETE CASCADE here, so children are handled explicitly.
-- The child-table triggers from migration 014 bump entries.updated_at, so app
-- clients resync the affected entries. RUN 014 BEFORE THIS SCRIPT.
--
-- Idempotent (a second run finds nothing). Production dry run (read-only):
--   SELECT COUNT(*) FROM meanings WHERE id NOT IN
--     (SELECT MIN(id) FROM meanings GROUP BY entry_id, part_of_speech, definition);   -- expect 39
-- Rollback: D1 Time Travel bookmark taken before running this script.
-- ============================================================

-- 1. move examples that the kept sense does not already have
WITH dup AS (
  SELECT m.id AS surplus_id,
         (SELECT MIN(k.id) FROM meanings k
           WHERE k.entry_id = m.entry_id AND k.part_of_speech = m.part_of_speech
             AND k.definition = m.definition) AS keep_id
    FROM meanings m
)
UPDATE examples
   SET meaning_id = (SELECT keep_id FROM dup WHERE surplus_id = examples.meaning_id)
 WHERE meaning_id IN (SELECT surplus_id FROM dup WHERE surplus_id <> keep_id)
   AND sentence NOT IN (
         SELECT e2.sentence FROM examples e2
          WHERE e2.meaning_id = (SELECT keep_id FROM dup WHERE surplus_id = examples.meaning_id));

-- 2. drop the surplus rows' remaining (identical) examples
WITH dup AS (
  SELECT m.id AS surplus_id,
         (SELECT MIN(k.id) FROM meanings k
           WHERE k.entry_id = m.entry_id AND k.part_of_speech = m.part_of_speech
             AND k.definition = m.definition) AS keep_id
    FROM meanings m
)
DELETE FROM examples
 WHERE meaning_id IN (SELECT surplus_id FROM dup WHERE surplus_id <> keep_id);

-- 3. carry labels over, then drop the surplus rows' label links
WITH dup AS (
  SELECT m.id AS surplus_id,
         (SELECT MIN(k.id) FROM meanings k
           WHERE k.entry_id = m.entry_id AND k.part_of_speech = m.part_of_speech
             AND k.definition = m.definition) AS keep_id
    FROM meanings m
)
INSERT OR IGNORE INTO meaning_labels (meaning_id, label_id)
SELECT d.keep_id, ml.label_id
  FROM meaning_labels ml JOIN dup d ON d.surplus_id = ml.meaning_id
 WHERE d.surplus_id <> d.keep_id;

WITH dup AS (
  SELECT m.id AS surplus_id,
         (SELECT MIN(k.id) FROM meanings k
           WHERE k.entry_id = m.entry_id AND k.part_of_speech = m.part_of_speech
             AND k.definition = m.definition) AS keep_id
    FROM meanings m
)
DELETE FROM meaning_labels
 WHERE meaning_id IN (SELECT surplus_id FROM dup WHERE surplus_id <> keep_id);

-- 4. delete the surplus senses
DELETE FROM meanings
 WHERE id NOT IN (SELECT MIN(id) FROM meanings GROUP BY entry_id, part_of_speech, definition);
