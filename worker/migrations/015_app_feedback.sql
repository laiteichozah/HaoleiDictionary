-- 015: app feedback + suggestion status (F2). ADDITIVE ONLY - no existing column or row changes.
--
-- Before running on production: take a D1 Time Travel bookmark
--   npx wrangler d1 time-travel info lexica
-- Run it ONCE (ALTER TABLE ADD COLUMN is not idempotent; a second run fails and changes nothing).
-- Rollback: 015_app_feedback.down.sql  (npm run db:rollback:015:remote)
--
-- suggestions
--   source          'web' (existing form) | 'app' (POST /api/app/suggestions)
--   install_hash    SHA-256 (hex) of the app's random per-install token. The raw token is never
--                   stored. Only the install that holds the token can read the suggestion's status.
--   public_note     short note written by a reviewer; shown ONLY to the submitting install
--   reviewed_at     ISO-8601 instant the status last became approved/rejected
--   credit_opt_in   1 only when the submitter explicitly agreed to be credited by name
ALTER TABLE suggestions ADD COLUMN source        TEXT    NOT NULL DEFAULT 'web';
ALTER TABLE suggestions ADD COLUMN install_hash  TEXT;
ALTER TABLE suggestions ADD COLUMN public_note   TEXT;
ALTER TABLE suggestions ADD COLUMN reviewed_at   TEXT;
ALTER TABLE suggestions ADD COLUMN credit_opt_in INTEGER NOT NULL DEFAULT 0;

-- feedback: lets the admin inbox tell app messages from web messages.
-- App messages store NO ip_address, country or user_agent (privacy by default).
ALTER TABLE feedback ADD COLUMN source TEXT NOT NULL DEFAULT 'web';

-- One shared counter table for every limiter on the /api/app/* endpoints. key_hash is a keyed
-- HMAC (see src/ratelimit.mjs) of "<limiter>|<ip or install token>": never a raw IP or token.
-- Counters older than 48 h are deleted on every check.
CREATE TABLE IF NOT EXISTS app_rate_limits (
  key_hash     TEXT PRIMARY KEY,
  count        INTEGER NOT NULL DEFAULT 1,
  window_start TEXT    NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_app_rate_limits_window ON app_rate_limits (window_start);
