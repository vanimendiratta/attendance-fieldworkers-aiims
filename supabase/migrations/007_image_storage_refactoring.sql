-- Migration 007: Image Storage Refactoring & Metadata
-- Adds metadata tracking columns for file-based attendance photos

ALTER TABLE attendance ADD COLUMN IF NOT EXISTS checkin_photo_path TEXT;
ALTER TABLE attendance ADD COLUMN IF NOT EXISTS checkin_photo_size INTEGER;
ALTER TABLE attendance ADD COLUMN IF NOT EXISTS checkin_photo_width INTEGER;
ALTER TABLE attendance ADD COLUMN IF NOT EXISTS checkin_photo_height INTEGER;
ALTER TABLE attendance ADD COLUMN IF NOT EXISTS checkin_photo_mime TEXT;
ALTER TABLE attendance ADD COLUMN IF NOT EXISTS checkin_photo_format TEXT;

ALTER TABLE attendance ADD COLUMN IF NOT EXISTS checkout_photo_path TEXT;
ALTER TABLE attendance ADD COLUMN IF NOT EXISTS checkout_photo_size INTEGER;
ALTER TABLE attendance ADD COLUMN IF NOT EXISTS checkout_photo_width INTEGER;
ALTER TABLE attendance ADD COLUMN IF NOT EXISTS checkout_photo_height INTEGER;
ALTER TABLE attendance ADD COLUMN IF NOT EXISTS checkout_photo_mime TEXT;
ALTER TABLE attendance ADD COLUMN IF NOT EXISTS checkout_photo_format TEXT;

CREATE INDEX IF NOT EXISTS idx_attendance_checkin_photo_path ON attendance(checkin_photo_path);
CREATE INDEX IF NOT EXISTS idx_attendance_checkout_photo_path ON attendance(checkout_photo_path);

