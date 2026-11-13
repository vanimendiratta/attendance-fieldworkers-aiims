-- =============================================================================
-- Migration: 010_gps_field_sites_and_accuracy.sql
-- Project:   Attendance Fieldworkers (AIIMS)
-- Scope:     GPS Accuracy & Field Site Geofence Columns
-- Safety:    Purely additive and non-destructive.
-- =============================================================================

-- 1. Employee assigned field site
ALTER TABLE employees ADD COLUMN IF NOT EXISTS assigned_site_id TEXT;
CREATE INDEX IF NOT EXISTS idx_employees_assigned_site ON employees (assigned_site_id);

-- 2. Attendance Check-in Field Site and Detection Metadata
ALTER TABLE attendance ADD COLUMN IF NOT EXISTS field_site_id TEXT;
ALTER TABLE attendance ADD COLUMN IF NOT EXISTS field_site_distance NUMERIC(10, 2);
ALTER TABLE attendance ADD COLUMN IF NOT EXISTS site_detection_result TEXT;
ALTER TABLE attendance ADD COLUMN IF NOT EXISTS location_provider TEXT;

-- 3. Attendance Checkout Field Site and Detection Metadata
ALTER TABLE attendance ADD COLUMN IF NOT EXISTS checkout_field_site_id TEXT;
ALTER TABLE attendance ADD COLUMN IF NOT EXISTS checkout_field_site_distance NUMERIC(10, 2);
ALTER TABLE attendance ADD COLUMN IF NOT EXISTS checkout_site_detection_result TEXT;
ALTER TABLE attendance ADD COLUMN IF NOT EXISTS checkout_location_provider TEXT;

-- 4. Indexes for rapid audit and site reporting
CREATE INDEX IF NOT EXISTS idx_attendance_site_result ON attendance (site_detection_result);
CREATE INDEX IF NOT EXISTS idx_attendance_field_site ON attendance (field_site_id);

