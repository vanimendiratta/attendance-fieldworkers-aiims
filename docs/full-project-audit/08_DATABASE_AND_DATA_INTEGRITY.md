# 08 — Database & Data Integrity Audit

**Project:** AIIMS CDER Fieldworker Attendance & Enterprise Management System (EMS)  
**Workspace:** `/Users/vanimendiratta/Desktop/attendance`  

---

## 1. Dual-Database Architecture Analysis

The repository operates on a hybrid dual-database architecture:
1. **PostgreSQL (Primary Attendance Database):** Managed via the `pg` connection pool in [`src/db/database.js`](file:///Users/vanimendiratta/Desktop/attendance/src/db/database.js). Connects to a cloud-hosted Supabase PostgreSQL 16 instance or local PostgreSQL during testing.
2. **SQLite (EMS Database):** Managed via `better-sqlite3` in [`ems/server/database/db.js`](file:///Users/vanimendiratta/Desktop/attendance/ems/server/database/db.js). Stores the dynamic leave rule configuration, leave request workflows, and double-entry transaction ledger in `ems/data/ems.sqlite`.

---

## 2. PostgreSQL Schema & Migration Catalog (`supabase/migrations/`)

| Migration File | Title & Scope | Key DDL & Schema Changes | Status |
|---|---|---|---|
| `001_initial_schema.sql` | Foundational Attendance Schema | Created `organizations`, `employees`, `attendance`, `geofences`, `sessions`, `audit_logs` | Applied & Verified |
| `002_leaves_and_regularization.sql` | Attendance Alterations & Roster Leaves | Created `employee_leaves`, added `is_regularized`, `regularized_by`, `regularization_notes` | Applied & Verified |
| `003_secure_signup_fields.sql` | Mandatory Fieldworker Verification | Added `dob DATE`, `phone TEXT`, `emergency_contact`, unique index on `email` | Applied & Verified |
| `004_hotel_gps_verification.sql` | Authorized Hotel Geofences | Created `employee_hotel_stays` with place name, verification notes, and GPS accuracy | Applied & Verified |
| `005_standardize_delhi_and_geofencing.sql` | Territory & Geofencing Standardization | Standardized Delhi NCT coordinates and geofence radius defaults | Applied & Verified |
| `006_single_active_session_index.sql` | Single-Active-Session Concurrency Index | Added partial unique index `idx_sessions_single_active_user (user_id, session_type) WHERE is_revoked = 0` | Applied & Verified |
| `007_image_storage_refactoring.sql` | WebP Photo Metadata & Dimensions | Added `checkin_photo_size`, `width`, `height`, `mime`, `format` to `attendance` | Applied & Verified |
| `008_garage_s3_storage.sql` | Garage S3 Object Storage Schema | Created `attendance_photos` table, added `storage_provider` and `bucket_name` | Applied & Verified |
| `009_system_backups.sql` | Automated Backup Tracking | Created `system_backups` table tracking filename, checksum, type, and verification status | Applied & Verified |
| `010_gps_field_sites_and_accuracy.sql` | Field-Site Detection & Distance | Added `assigned_site_id`, `field_site_distance`, `site_detection_result`, `location_provider` | Applied & Verified |
| `011_session_revocation_reason.sql` | Session Invalidation Distinction | Added `revocation_reason VARCHAR(64)` to `sessions` to distinguish `LOGOUT` from `INACTIVITY_TIMEOUT` | Applied & Verified |
| `012_admin_2fa.sql` | Mandatory Admin Two-Factor Auth | Added `totp_secret_encrypted`, `totp_enabled`, lockout fields; created `admin_preauthchallenges` and `admin_recovery_codes` | Applied & Verified |

### Dynamic Schema Synchronization (`ensureSchema` in `src/db/database.js`):
To prevent runtime failures if new migration columns are missing in un-migrated development or test environments, [`src/db/database.js`](file:///Users/vanimendiratta/Desktop/attendance/src/db/database.js#L99-L315) executes an idempotent `ensureSchema()` sequence upon connection pool initialization.

---

## 3. SQLite EMS Schema & Migration Catalog (`ems/server/database/migrations/`)

| Migration File | Purpose & Contents |
|---|---|
| `001_initial_schema.sql` | Created core EMS tables: `users`, `departments`, `designations`, `leave_types`, `leave_rules`, `leave_ledgers`, `leave_requests`, `leave_request_dates`, `holidays`, `weekly_offs`, `audit_logs`, `notifications`. |
| `002_field_worker_history.sql` | Created `field_worker_history` to track dynamic doctor/staff field assignment periods. |
| `003_cder_policy_and_schema.sql` | Seeded CDER-specific CCS leave rules and pro-rata calculation formulas. |
| `004_field_location.sql` | Added field assignment location text columns to leave requests. |
| `005_user_sessions.sql` | Created `user_sessions` table with token, user ID, expiry, and last activity tracking. |
| `006_single_active_session_index.sql` | Added unique index `idx_user_sessions_single_active (user_id) WHERE is_active = 1` for EMS concurrency. |
| `007_user_sessions_revocation_reason.sql` | Added `revocation_reason` to `user_sessions` for manual logout vs inactivity tracking. |

---

## 4. Referential Integrity, Constraints & Indexing

### PostgreSQL Indexes & Constraints:
- **Primary Keys:** Every table enforces a synthetic or UUID primary key (`id TEXT PRIMARY KEY`).
- **Unique Constraints:**
  - `employees.email`: Unique constraint ensures single registration per institutional email.
  - `sessions(user_id, session_type) WHERE is_revoked = 0`: Partial unique index guarantees atomic enforcement of the Single-Active-Session policy at the database engine level.
  - `admin_preauthchallenges(id)`: Primary key index ensures single-use challenge lookup.
- **Foreign Keys:**
  - `employees.employer_id REFERENCES organizations(id) ON DELETE RESTRICT`: Protects against orphaned employees if an organization is deleted.
  - `admin_recovery_codes.employer_id REFERENCES organizations(id) ON DELETE CASCADE`: Automatically cleans up recovery codes if an organization is purged.
- **Indexes for Fast Lookups:**
  - `idx_attendance_employee_date`: Indexed on `(employee_id, checkin_time DESC)` for instant timesheet retrieval.
  - `idx_sessions_token_revoked`: Indexed on `(id, is_revoked, expires_at)` for high-throughput session authentication.
  - `idx_geofences_employer`: Indexed on `employer_id` for multi-tenant boundary checks.

### SQLite Transactional Integrity (Double-Entry Ledger):
- The EMS `LeaveLedgerService` uses synchronous SQLite transactions (`db.transaction(...)`).
- When a leave request is approved, a debit record is inserted into `leave_ledgers` and the cached running balance is re-calculated atomically within the same database transaction.
- If any step fails, the transaction rolls back cleanly, guaranteeing zero balance drift.

