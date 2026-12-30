-- ============================================================
-- 014a: normalize entries.updated_at to ISO-8601 UTC (YYYY-MM-DDTHH:MM:SS.sssZ)
--
-- Why: the import wrote 'YYYY-MM-DD HH:MM:SS' while the admin API writes ISO.
-- /api/updates compares them as strings, and 'T' sorts after ' ', so a client
-- cursor in ISO form skips same-day rows stored in the space form.
--
-- Scope: ONLY entries that are, or ever were, public (status = 'approved' or
-- approved_at set) - the only rows the delta feed can ever return. The ~121k
-- never-published pending rows are untouched (no FTS churn, no cost); they get an
-- ISO value the first time they are published or edited.
--
-- Idempotent. Production dry run (read-only):
--   SELECT COUNT(*) FROM entries
--    WHERE (status = 'approved' OR approved_at IS NOT NULL)
--      AND (updated_at IS NULL OR updated_at NOT LIKE '%T%');
-- Rollback: D1 Time Travel bookmark taken before running this script.
-- ============================================================

UPDATE entries
   SET updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', COALESCE(updated_at, approved_at, created_at))
 WHERE (status = 'approved' OR approved_at IS NOT NULL)
   AND (updated_at IS NULL OR updated_at NOT LIKE '%T%');
