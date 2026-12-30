-- Additive schema. Existing verified codes without proof cannot register; request fresh code.
ALTER TABLE registration_otps ADD COLUMN proof_hash TEXT;
-- Prevent removal of final approved Super Admin, including concurrent changes.
CREATE TRIGGER admin_last_approved_guard_update
BEFORE UPDATE OF role, status ON admin_users
WHEN OLD.role = 'admin' AND OLD.status = 'approved'
 AND (NEW.role <> 'admin' OR NEW.status <> 'approved')
 AND NOT EXISTS (SELECT 1 FROM admin_users WHERE id <> OLD.id AND role = 'admin' AND status = 'approved')
BEGIN SELECT RAISE(ABORT, 'last_approved_admin'); END;
CREATE TRIGGER admin_last_approved_guard_delete
BEFORE DELETE ON admin_users
WHEN OLD.role = 'admin' AND OLD.status = 'approved'
 AND NOT EXISTS (SELECT 1 FROM admin_users WHERE id <> OLD.id AND role = 'admin' AND status = 'approved')
BEGIN SELECT RAISE(ABORT, 'last_approved_admin'); END;
-- Changes revoke sessions and reset capabilities atomically with account changes.
CREATE TRIGGER admin_security_revoke
AFTER UPDATE OF role, status, password_hash ON admin_users
WHEN OLD.role IS NOT NEW.role OR OLD.status IS NOT NEW.status OR OLD.password_hash IS NOT NEW.password_hash
BEGIN
 DELETE FROM admin_sessions WHERE user_id = NEW.id;
 UPDATE admin_password_tokens SET used_at = COALESCE(used_at, strftime('%Y-%m-%dT%H:%M:%fZ','now'))
 WHERE user_id = NEW.id AND used_at IS NULL;
END;
-- Explicit cleanup even when caller's foreign-key enforcement differs.
CREATE TRIGGER admin_security_cleanup
AFTER DELETE ON admin_users
BEGIN
 DELETE FROM admin_sessions WHERE user_id = OLD.id;
 DELETE FROM admin_password_tokens WHERE user_id = OLD.id;
 DELETE FROM admin_follows WHERE follower_id = OLD.id OR followed_id = OLD.id;
END;
