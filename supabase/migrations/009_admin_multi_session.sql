-- 009_admin_multi_session.sql
-- Allow up to 5 concurrent active administrator sessions (enforced in session_service.js)
-- while keeping employee accounts strictly limited to 1 active session at the database level.

DROP INDEX IF EXISTS idx_sessions_single_active_user;

CREATE UNIQUE INDEX IF NOT EXISTS idx_sessions_single_active_user
ON sessions (user_id, session_type)
WHERE is_revoked = 0 AND session_type = 'employee';
