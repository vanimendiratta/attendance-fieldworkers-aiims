-- Migration 008: Garage S3-Compatible Object Storage & Photo Asset Ledger
-- Tracks Garage S3 buckets, object keys, and immutable photo asset metadata

-- 1. Extend attendance table with storage provider and bucket tracking
ALTER TABLE attendance ADD COLUMN IF NOT EXISTS checkin_storage_provider TEXT DEFAULT 'garage';
ALTER TABLE attendance ADD COLUMN IF NOT EXISTS checkin_bucket_name TEXT;
ALTER TABLE attendance ADD COLUMN IF NOT EXISTS checkout_storage_provider TEXT DEFAULT 'garage';
ALTER TABLE attendance ADD COLUMN IF NOT EXISTS checkout_bucket_name TEXT;

-- 2. Create dedicated attendance_photos ledger for immutable audit trail of stored objects
CREATE TABLE IF NOT EXISTS attendance_photos (
  id TEXT PRIMARY KEY,
  attendance_id TEXT NOT NULL,
  employee_id TEXT NOT NULL,
  employer_id TEXT NOT NULL,
  event_type TEXT NOT NULL, -- 'checkin' or 'checkout'
  storage_provider TEXT NOT NULL DEFAULT 'garage',
  bucket_name TEXT NOT NULL,
  object_key TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  file_size_bytes INTEGER NOT NULL,
  image_width INTEGER NOT NULL,
  image_height INTEGER NOT NULL,
  photo_hash TEXT NOT NULL,
  uploaded_at TIMESTAMPTZ DEFAULT NOW(),
  created_at TIMESTAMPTZ DEFAULT NOW(),
  CONSTRAINT fk_attendance_photos_att FOREIGN KEY (attendance_id) REFERENCES attendance(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_attendance_photos_att_id ON attendance_photos(attendance_id);
CREATE INDEX IF NOT EXISTS idx_attendance_photos_emp_id ON attendance_photos(employee_id);
CREATE INDEX IF NOT EXISTS idx_attendance_photos_key ON attendance_photos(object_key);
CREATE UNIQUE INDEX IF NOT EXISTS idx_attendance_photos_event ON attendance_photos(attendance_id, event_type);

