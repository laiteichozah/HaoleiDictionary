-- An external-content FTS5 index needs the OLD indexed text to remove its terms.
-- A plain DELETE in the previous AFTER triggers could see the new row or no row at all.
DROP TRIGGER IF EXISTS trg_entries_fts_after_update;
DROP TRIGGER IF EXISTS trg_entries_fts_after_delete;

CREATE TRIGGER trg_entries_fts_after_update
AFTER UPDATE OF id, headword ON entries
WHEN OLD.id IS NOT NEW.id OR OLD.headword IS NOT NEW.headword
BEGIN
  INSERT INTO entries_fts(entries_fts, rowid, headword) VALUES ('delete', OLD.id, OLD.headword);
  INSERT INTO entries_fts(rowid, headword) VALUES (NEW.id, NEW.headword);
END;

CREATE TRIGGER trg_entries_fts_after_delete
AFTER DELETE ON entries
BEGIN
  INSERT INTO entries_fts(entries_fts, rowid, headword) VALUES ('delete', OLD.id, OLD.headword);
END;

-- Rebuild the derived index from current entry text. This touches the whole index.
-- Apply in a separately approved maintenance window with sufficient D1 read/write headroom.
INSERT INTO entries_fts(entries_fts) VALUES ('rebuild');
