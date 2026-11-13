-- ===========================================================================
-- Migration 011: Add revocation_reason to sessions
-- Distinguishes manual logout, inactivity timeout, and credential revocation
-- ===========================================================================

ALTER TABLE sessions ADD COLUMN IF NOT EXISTS revocation_reason VARCHAR(64) DEFAULT NULL;

CREATE INDEX IF NOT EXISTS idx_sessions_revocation_reason 
ON sessions (is_revoked, revocation_reason);

