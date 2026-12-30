-- ============================================================
-- Migration 010: Email-verified registration (OTP) + self-service
-- forgot-password rate limiting.
-- ============================================================

-- One-time codes proving an email address is real and reachable before an
-- admin_users row is created. Not tied to a user id (none exists yet) — keyed
-- by email instead, one active (unconsumed) row expected per email at a time.
CREATE TABLE IF NOT EXISTS registration_otps (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email TEXT NOT NULL,
  name TEXT,
  otp_hash TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  verified_at DATETIME,
  consumed_at DATETIME,
  expires_at DATETIME NOT NULL,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_registration_otps_email ON registration_otps(email);

-- Rate limiting for POST /api/auth/request-otp (mirrors suggestion_rate_limits).
CREATE TABLE IF NOT EXISTS otp_request_rate_limits (
  ip_hash      TEXT PRIMARY KEY,
  count        INTEGER NOT NULL DEFAULT 1,
  window_start TEXT    NOT NULL DEFAULT (datetime('now'))
);

-- Rate limiting for POST /api/auth/forgot-password.
CREATE TABLE IF NOT EXISTS forgot_password_rate_limits (
  ip_hash      TEXT PRIMARY KEY,
  count        INTEGER NOT NULL DEFAULT 1,
  window_start TEXT    NOT NULL DEFAULT (datetime('now'))
);
