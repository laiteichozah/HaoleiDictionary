-- Additive: update only when the public headword corpus changes.
CREATE TABLE IF NOT EXISTS headword_index_revision (
 id INTEGER PRIMARY KEY CHECK(id=1),
 revision TEXT NOT NULL
);
INSERT OR IGNORE INTO headword_index_revision VALUES (1,lower(hex(randomblob(16))));
CREATE TRIGGER IF NOT EXISTS headword_index_insert AFTER INSERT ON entries
 WHEN NEW.status='approved' AND NEW.language_id IN (1,2)
 BEGIN UPDATE headword_index_revision SET revision=lower(hex(randomblob(16))) WHERE id=1; END;
CREATE TRIGGER IF NOT EXISTS headword_index_delete AFTER DELETE ON entries
 WHEN OLD.status='approved' AND OLD.language_id IN (1,2)
 BEGIN UPDATE headword_index_revision SET revision=lower(hex(randomblob(16))) WHERE id=1; END;
CREATE TRIGGER IF NOT EXISTS headword_index_update AFTER UPDATE OF headword,language_id,status ON entries
 WHEN ((OLD.status='approved' AND OLD.language_id IN (1,2)) OR (NEW.status='approved' AND NEW.language_id IN (1,2)))
 AND (OLD.headword IS NOT NEW.headword OR OLD.language_id IS NOT NEW.language_id OR OLD.status IS NOT NEW.status)
 BEGIN UPDATE headword_index_revision SET revision=lower(hex(randomblob(16))) WHERE id=1; END;
