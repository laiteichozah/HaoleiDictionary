-- ============================================================
-- 014c: drop rate-limit counters written by the OLD code
--
-- Until now the `ip_hash` columns held the RAW client IP, and
-- otp_email_rate_limits.email held the raw email address. The new code stores
-- keyed HMAC hashes (daily-salted for IPs) and purges anything older than 48 h on
-- every check. These tables are only short-lived counters, so the simplest way to
-- stop retaining the old raw values is to empty them. Effect: everybody's limit
-- window restarts once.
--
-- Deploy the new Worker first, then run this (otherwise the old code re-fills them).
-- Production dry run (read-only): SELECT COUNT(*) FROM <table>;  for each table below.
-- Rollback: not needed (counters only); Time Travel bookmark covers it anyway.
-- ============================================================

DELETE FROM suggestion_rate_limits;
DELETE FROM feedback_rate_limits;
DELETE FROM admin_login_rate_limits;
DELETE FROM otp_request_rate_limits;
DELETE FROM otp_email_rate_limits;
DELETE FROM forgot_password_rate_limits;
