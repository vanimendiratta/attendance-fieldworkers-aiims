-- Migration 012: Admin Two-Factor Authentication (TOTP/RFC 6238)
-- Adds TOTP enrollment fields to organizations, creates pre-auth challenges
-- table, and creates recovery codes table.

-- 2FA fields on the organizations (employer admin) table
ALTER TABLE organizations ADD COLUMN IF NOT EXISTS totp_secret_encrypted TEXT DEFAULT NULL;
ALTER TABLE organizations ADD COLUMN IF NOT EXISTS totp_enabled INTEGER NOT NULL DEFAULT 0;
ALTER TABLE organizations ADD COLUMN IF NOT EXISTS totp_pending_secret_encrypted TEXT DEFAULT NULL;
ALTER TABLE organizations ADD COLUMN IF NOT EXISTS totp_last_used_counter BIGINT DEFAULT NULL;
ALTER TABLE organizations ADD COLUMN IF NOT EXISTS otp_failed_attempts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE organizations ADD COLUMN IF NOT EXISTS otp_lockout_until TEXT DEFAULT NULL;

-- Short-lived pre-authentication challenge tokens (5-minute TTL, single-use)
-- Created after password verification; consumed on successful OTP check.
-- Grants ZERO access to any protected API.
CREATE TABLE IF NOT EXISTS admin_preauthchallenges (
    id          TEXT NOT NULL,
    employer_id TEXT NOT NULL,
    admin_username TEXT NOT NULL,
    expires_at  TEXT NOT NULL,
    used        INTEGER NOT NULL DEFAULT 0,
    client_ip   TEXT,
    CONSTRAINT admin_preauthchallenges_pkey PRIMARY KEY (id)
);
CREATE INDEX IF NOT EXISTS idx_preauthchallenges_employer
    ON admin_preauthchallenges (employer_id, used);

-- Recovery codes (hashed, one-time-use)
CREATE TABLE IF NOT EXISTS admin_recovery_codes (
    id          TEXT NOT NULL,
    employer_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    code_hash   TEXT NOT NULL,
    used_at     TEXT DEFAULT NULL,
    created_at  TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT admin_recovery_codes_pkey PRIMARY KEY (id)
);
CREATE INDEX IF NOT EXISTS idx_recovery_codes_employer
    ON admin_recovery_codes (employer_id);

