-- Migration 009: Automated Daily & Weekly System Backups Ledger

CREATE TABLE IF NOT EXISTS system_backups (
  id VARCHAR(64) PRIMARY KEY,
  backup_type VARCHAR(32) NOT NULL, -- 'daily', 'weekly', 'manual'
  filename VARCHAR(255) NOT NULL,
  filepath VARCHAR(512) NOT NULL,
  file_size_bytes BIGINT NOT NULL,
  checksum_sha256 VARCHAR(64) NOT NULL,
  encrypted BOOLEAN DEFAULT TRUE,
  encryption_algorithm VARCHAR(32) DEFAULT 'aes-256-gcm',
  status VARCHAR(32) NOT NULL DEFAULT 'COMPLETED', -- 'IN_PROGRESS', 'COMPLETED', 'FAILED'
  verified BOOLEAN DEFAULT FALSE,
  verification_tested_at TIMESTAMPTZ,
  verification_details JSONB,
  manifest JSONB,
  error_message TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_system_backups_type ON system_backups(backup_type);
CREATE INDEX IF NOT EXISTS idx_system_backups_created ON system_backups(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_system_backups_verified ON system_backups(verified);

