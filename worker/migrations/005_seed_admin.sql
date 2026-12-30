-- Source-review safety: do not automatically seed an administrator.
-- After creating the actual target schema, configure the initial administrator
-- using an explicitly authorized local bootstrap procedure. Never commit emails,
-- sessions, credential hashes, or a real account's seed SQL.
SELECT 1;
