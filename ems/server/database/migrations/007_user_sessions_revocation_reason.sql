-- 007_user_sessions_revocation_reason.sql
-- Add revocation_reason to user_sessions for distinguishing logout vs inactivity
ALTER TABLE user_sessions ADD COLUMN revocation_reason TEXT DEFAULT NULL;

