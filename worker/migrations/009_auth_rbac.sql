-- ============================================================
-- Migration 009: Password login + sessions + approval workflow +
-- expanded RBAC role vocabulary. Replaces Cloudflare Access as the
-- identity/authentication layer for the admin dashboard.
-- ============================================================

-- ── 1. Rebuild admin_users: expanded roles + status + password ──
-- SQLite can't alter a CHECK constraint in place, so the table is rebuilt.
-- Role mapping for existing accounts: super_admin -> admin,
-- senior_reviewer -> manager, reviewer -> reviewer, anything else -> viewer.
-- Status: previously is_active=1 -> approved, is_active=0 -> banned.
CREATE TABLE admin_users_new (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email TEXT UNIQUE NOT NULL,
  role TEXT NOT NULL CHECK(role IN ('viewer','translator','reviewer','editor','manager','admin')),
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','rejected','banned')),
  password_hash TEXT,
  password_set_at DATETIME,
  username TEXT,
  display_name TEXT,
  avatar_url TEXT,
  bio TEXT,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

INSERT INTO admin_users_new (id, email, role, status, username, display_name, avatar_url, bio, created_at)
SELECT
  id,
  email,
  CASE role
    WHEN 'super_admin' THEN 'admin'
    WHEN 'senior_reviewer' THEN 'manager'
    WHEN 'reviewer' THEN 'reviewer'
    ELSE 'viewer'
  END,
  CASE WHEN is_active = 1 THEN 'approved' ELSE 'banned' END,
  NULLIF(username, 'null'),
  NULLIF(display_name, 'null'),
  NULLIF(avatar_url, 'null'),
  NULLIF(bio, 'null'),
  created_at
FROM admin_users;

DROP TABLE admin_users;
ALTER TABLE admin_users_new RENAME TO admin_users;

CREATE INDEX IF NOT EXISTS idx_admin_users_email ON admin_users(email);
CREATE INDEX IF NOT EXISTS idx_admin_users_status ON admin_users(status);
CREATE UNIQUE INDEX IF NOT EXISTS idx_admin_users_username ON admin_users(username) WHERE username IS NOT NULL;

-- ── 2. Sessions (cookie-based login) ────────────────────────────
CREATE TABLE IF NOT EXISTS admin_sessions (
  token_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  expires_at DATETIME NOT NULL,
  last_seen_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  user_agent TEXT,
  FOREIGN KEY (user_id) REFERENCES admin_users(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_admin_sessions_user ON admin_sessions(user_id);
CREATE INDEX IF NOT EXISTS idx_admin_sessions_expires ON admin_sessions(expires_at);

-- ── 3. One-time password-set / reset tokens ─────────────────────
-- Used both to bootstrap existing accounts (that never had a password
-- because Cloudflare Access handled identity) and for admin-initiated
-- resets, since this project has no transactional email sending.
CREATE TABLE IF NOT EXISTS admin_password_tokens (
  token_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL,
  expires_at DATETIME NOT NULL,
  used_at DATETIME,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (user_id) REFERENCES admin_users(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_admin_password_tokens_user ON admin_password_tokens(user_id);

-- ── 4. Login rate limiting (mirrors suggestion_rate_limits) ─────
CREATE TABLE IF NOT EXISTS admin_login_rate_limits (
  ip_hash TEXT PRIMARY KEY,
  count INTEGER NOT NULL DEFAULT 1,
  window_start TEXT NOT NULL DEFAULT (datetime('now'))
);
