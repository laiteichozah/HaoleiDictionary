-- ============================================================
-- Migration 012: Per-email daily cap on registration OTP requests.
-- otp_request_rate_limits (migration 010) only throttles bursts from a
-- single IP within a 15-minute window; this adds a second, independent
-- limit keyed on the email address itself, so a single inbox can't be
-- spammed with verification codes by requesting from many different IPs.
-- ============================================================
CREATE TABLE IF NOT EXISTS otp_email_rate_limits (
  email        TEXT PRIMARY KEY,
  count        INTEGER NOT NULL DEFAULT 1,
  window_start TEXT    NOT NULL DEFAULT (datetime('now'))
);
