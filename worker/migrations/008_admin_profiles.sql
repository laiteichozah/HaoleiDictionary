-- ============================================================
-- Migration 008: Admin profiles (self-service bio) + follow graph
-- ============================================================

-- ── 1. Profile fields on admin_users ───────────────────────────
-- (SQLite's ALTER TABLE ADD COLUMN can't carry a UNIQUE constraint,
-- so uniqueness on username is enforced by the partial index below.)
ALTER TABLE admin_users ADD COLUMN username TEXT;
ALTER TABLE admin_users ADD COLUMN display_name TEXT;
ALTER TABLE admin_users ADD COLUMN avatar_url TEXT;
ALTER TABLE admin_users ADD COLUMN bio TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS idx_admin_users_username ON admin_users(username) WHERE username IS NOT NULL;

-- ── 2. Follow graph (any admin can follow any other admin) ─────
CREATE TABLE IF NOT EXISTS admin_follows (
  follower_id INTEGER NOT NULL,
  followed_id INTEGER NOT NULL,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (follower_id, followed_id),
  FOREIGN KEY (follower_id) REFERENCES admin_users(id) ON DELETE CASCADE,
  FOREIGN KEY (followed_id) REFERENCES admin_users(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_admin_follows_followed ON admin_follows(followed_id);
CREATE INDEX IF NOT EXISTS idx_admin_follows_follower ON admin_follows(follower_id);
