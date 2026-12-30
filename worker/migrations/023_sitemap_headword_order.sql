-- Allows a sitemap page to stream groups in its existing LOWER(headword) order.
-- LOWER is deliberate: the public sitemap groups the same spelling case-insensitively.
CREATE INDEX IF NOT EXISTS idx_entries_sitemap_headword
  ON entries (language_id, LOWER(headword))
  WHERE status = 'approved';
