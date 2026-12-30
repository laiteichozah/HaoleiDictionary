-- ============================================================
-- Migration 013: Admin contribution badges.
-- Badges are auto-awarded (computed against audit_logs/feedback_replies/
-- tenure whenever a profile is viewed) and persisted here so the earned
-- date is stable once unlocked. The catalog of badges lives in code
-- (BADGE_DEFINITIONS in worker.js), not in this table.
-- ============================================================

-- admin_users never tracked *when* an account was approved, only when it
-- was requested (created_at) — needed for tenure-based badges. Existing
-- approved accounts are backfilled to created_at as the closest available
-- signal; approve/unban stamp it going forward and never overwrite it.
ALTER TABLE admin_users ADD COLUMN approved_at DATETIME;
UPDATE admin_users SET approved_at = created_at WHERE status = 'approved' AND approved_at IS NULL;

CREATE TABLE IF NOT EXISTS admin_badges (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id    INTEGER NOT NULL REFERENCES admin_users(id),
  badge_key  TEXT    NOT NULL,
  earned_at  TEXT    NOT NULL DEFAULT (datetime('now')),
  UNIQUE(user_id, badge_key)
);

CREATE INDEX IF NOT EXISTS idx_admin_badges_user ON admin_badges (user_id);
