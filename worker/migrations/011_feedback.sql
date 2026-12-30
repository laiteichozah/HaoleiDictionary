-- ============================================================
-- Migration 011: Feedback system (replaces the static Contact page).
-- Public submissions land here with request metadata for the Super-Admin
-- Feedback Inbox; reply history is tracked separately so a feedback item
-- can accumulate multiple sent replies over time.
-- ============================================================

CREATE TABLE IF NOT EXISTS feedback (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  subject          TEXT    NOT NULL,
  message          TEXT    NOT NULL,
  email            TEXT,
  reply_requested  INTEGER NOT NULL DEFAULT 0,
  status           TEXT    NOT NULL DEFAULT 'unread' CHECK(status IN ('unread','read','replied','archived')),
  country          TEXT,
  ip_address       TEXT,
  os               TEXT,
  browser          TEXT,
  device_type      TEXT,
  user_agent       TEXT,
  app_version      TEXT,
  created_at       TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at       TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_feedback_status     ON feedback (status);
CREATE INDEX IF NOT EXISTS idx_feedback_created_at ON feedback (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_feedback_email      ON feedback (email);

-- Reply history — one row per sent reply, so a feedback item can be
-- followed up on more than once.
CREATE TABLE IF NOT EXISTS feedback_replies (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  feedback_id  INTEGER NOT NULL REFERENCES feedback(id),
  reply_body   TEXT    NOT NULL,
  sent_by      TEXT    NOT NULL,
  sent_at      TEXT    NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_feedback_replies_feedback_id ON feedback_replies (feedback_id);

-- Rate limiting for POST /api/feedback (mirrors suggestion_rate_limits).
CREATE TABLE IF NOT EXISTS feedback_rate_limits (
  ip_hash      TEXT PRIMARY KEY,
  count        INTEGER NOT NULL DEFAULT 1,
  window_start TEXT    NOT NULL DEFAULT (datetime('now'))
);
