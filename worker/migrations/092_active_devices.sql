-- Additive device metadata. Existing sessions retain their authentication tokens.
ALTER TABLE admin_sessions ADD COLUMN public_id TEXT;
ALTER TABLE admin_sessions ADD COLUMN device_label TEXT;
ALTER TABLE admin_sessions ADD COLUMN browser_label TEXT;
ALTER TABLE admin_sessions ADD COLUMN country_code TEXT;
UPDATE admin_sessions SET public_id = lower(hex(randomblob(16))) WHERE public_id IS NULL;
CREATE UNIQUE INDEX idx_admin_sessions_public_id ON admin_sessions(public_id);
CREATE INDEX idx_admin_sessions_user_active ON admin_sessions(user_id, expires_at);
-- Compatibility with pre-feature code issuing a session, including local test helpers.
CREATE TRIGGER admin_sessions_fill_public_id
AFTER INSERT ON admin_sessions WHEN NEW.public_id IS NULL
BEGIN UPDATE admin_sessions SET public_id = lower(hex(randomblob(16))) WHERE token_hash = NEW.token_hash; END;
