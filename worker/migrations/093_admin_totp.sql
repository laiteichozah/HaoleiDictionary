-- Opt-in authenticator MFA. No current accounts are enrolled by this migration.
CREATE TABLE admin_mfa (
 user_id INTEGER PRIMARY KEY REFERENCES admin_users(id) ON DELETE CASCADE,
 secret_cipher TEXT NOT NULL,
 version TEXT NOT NULL,
 enabled_at TEXT NOT NULL,
 last_step INTEGER NOT NULL
);
CREATE TABLE admin_mfa_pending (
 user_id INTEGER PRIMARY KEY REFERENCES admin_users(id) ON DELETE CASCADE,
 secret_cipher TEXT NOT NULL,
 setup_hash TEXT NOT NULL,
 expires_at TEXT NOT NULL,
 attempts INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE admin_mfa_recovery (
 user_id INTEGER NOT NULL REFERENCES admin_users(id) ON DELETE CASCADE,
 code_hash TEXT NOT NULL,
 PRIMARY KEY(user_id,code_hash)
);
CREATE TABLE admin_mfa_challenges (
 challenge_hash TEXT PRIMARY KEY,
 user_id INTEGER NOT NULL REFERENCES admin_users(id) ON DELETE CASCADE,
 version TEXT NOT NULL,
 expires_at TEXT NOT NULL,
 attempts INTEGER NOT NULL DEFAULT 0,
 consumed_at TEXT
);
CREATE INDEX admin_mfa_challenges_user ON admin_mfa_challenges(user_id);
-- Password/status/role changes invalidate unfinished challenges, not enrolled MFA.
CREATE TRIGGER admin_mfa_revoke_pending
AFTER UPDATE OF role,status,password_hash ON admin_users
WHEN OLD.role IS NOT NEW.role OR OLD.status IS NOT NEW.status OR OLD.password_hash IS NOT NEW.password_hash
BEGIN
 DELETE FROM admin_mfa_challenges WHERE user_id=NEW.id;
 DELETE FROM admin_mfa_pending WHERE user_id=NEW.id;
END;
CREATE TRIGGER admin_mfa_cleanup
AFTER DELETE ON admin_users
BEGIN
 DELETE FROM admin_mfa_challenges WHERE user_id=OLD.id;
 DELETE FROM admin_mfa_pending WHERE user_id=OLD.id;
 DELETE FROM admin_mfa_recovery WHERE user_id=OLD.id;
 DELETE FROM admin_mfa WHERE user_id=OLD.id;
END;
CREATE TABLE admin_mfa_limits (
 user_id INTEGER PRIMARY KEY REFERENCES admin_users(id) ON DELETE CASCADE,
 window_start INTEGER NOT NULL,
 count INTEGER NOT NULL
);
CREATE TRIGGER admin_mfa_limit_cleanup
AFTER DELETE ON admin_users
BEGIN DELETE FROM admin_mfa_limits WHERE user_id=OLD.id; END;
