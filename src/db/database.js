/**
 * PostgreSQL Database Module — Supabase / pg
 *
 * Replaces better-sqlite3 with the `pg` (node-postgres) connection pool.
 *
 * Rules:
 *  - DATABASE_URL is read only from process.env — never hardcoded.
 *  - DATABASE_URL is never printed to logs.
 *  - All queries are parameterized ($1, $2, … placeholders).
 *  - Pool errors are caught and logged (without credentials).
 *  - Transactions require a manually checked-out client.
 *  - Graceful shutdown releases the pool.
 */

'use strict';

const { Pool, types } = require('pg');
// Return PostgreSQL DATE columns (OID 1082) as exact 'YYYY-MM-DD' strings to prevent timezone shifts
types.setTypeParser(1082, (val) => val);
const crypto   = require('crypto');
const path     = require('path');
const fs       = require('fs');

// ---------------------------------------------------------------------------
// Environment & Configuration Validation
// ---------------------------------------------------------------------------
const isProduction = ['production'].includes(
  (process.env.NODE_ENV || process.env.APP_ENV || '').toLowerCase()
);
const isServerless = Boolean(process.env.VERCEL || process.env.AWS_LAMBDA_FUNCTION_NAME);

const DATABASE_URL = process.env.DATABASE_URL || process.env.TEST_DATABASE_URL;

if (!DATABASE_URL) {
  if (isProduction && !isServerless) {
    console.error('[DB] FATAL: DATABASE_URL environment variable is not set. Cannot start in production without a database connection.');
    process.exit(1);
  } else {
    console.warn('[DB] WARNING: DATABASE_URL is not set. Database queries will fail until it is configured.');
  }
}

// ---------------------------------------------------------------------------
// Connection pool — optimized for serverless (Vercel) & traditional Node
// ---------------------------------------------------------------------------
// In serverless, each concurrent invocation opens a pool; keep max small (1-2) to avoid exhausting Supabase limits
const defaultPoolMax = isServerless ? 1 : (isProduction ? 2 : 10);
const poolMax        = process.env.DB_POOL_MAX ? parseInt(process.env.DB_POOL_MAX, 10) : defaultPoolMax;

const pool = new Pool({
  connectionString: DATABASE_URL,
  // SSL configuration:
  //   - Local PostgreSQL (AIIMS institutional VM loopback: 127.0.0.1 / localhost):
  //     SSL is not used over the loopback interface; ssl:false is correct and safe.
  //   - Supabase cloud: requires SSL; uses rejectUnauthorized=false due to pooler CA chain.
  //   - Remote PostgreSQL (institutional database server or external host):
  //     Certificate verification is ENABLED by default (rejectUnauthorized: true) in production
  //     to prevent MITM attacks. For institutional internal CAs, specify DATABASE_SSL_CA=/path/to/ca.crt
  //     or use NODE_EXTRA_CA_CERTS. To explicitly opt out of verification, set DATABASE_URL_SSL_MODE=no-verify.
  ssl: (() => {
    if (!DATABASE_URL) return false;
    // Local loopback connections (127.0.0.1 or localhost) never use SSL
    if (/[@/](127\.0\.0\.1|localhost)(:|\/|$)/.test(DATABASE_URL)) return false;
    // Supabase cloud requires SSL; uses rejectUnauthorized=false due to pooler CA chain
    if (DATABASE_URL.includes('supabase')) return { rejectUnauthorized: false };
    // Remote database connections:
    if (process.env.DATABASE_URL_SSL_MODE === 'disable') return false;
    if (process.env.DATABASE_URL_SSL_MODE === 'no-verify') return { rejectUnauthorized: false };
    // Remote connections in production default to secure SSL with CA certificate verification enabled
    if (isProduction || process.env.DATABASE_URL_SSL_MODE === 'verify-ca' || process.env.DATABASE_URL_SSL_MODE === 'verify-full') {
      const sslConfig = { rejectUnauthorized: true };
      if (process.env.DATABASE_SSL_CA) {
        try {
          sslConfig.ca = fs.readFileSync(process.env.DATABASE_SSL_CA, 'utf8');
        } catch (e) {
          console.error('[DB] Failed to read DATABASE_SSL_CA file:', e.message);
        }
      }
      return sslConfig;
    }
    return false;
  })(),
  max:                    poolMax,
  idleTimeoutMillis:      isServerless ? 10_000 : 30_000,
  connectionTimeoutMillis: 5_000,
});

pool.on('error', (err) => {
  // Log the error class/message, never the connection string
  console.error('[DB] Pool error (client evicted):', err.message);
});

// ---------------------------------------------------------------------------
// Schema Synchronization — ensures missing columns and tables exist
// ---------------------------------------------------------------------------
let schemaEnsured = false;
let schemaPromise = null;

async function ensureSchema() {
  if (schemaEnsured) return;
  if (!schemaPromise) {
    schemaPromise = (async () => {
      const statements = [
        // 1. Critical Employee Columns (ensures Signup works immediately)
        `ALTER TABLE employees ADD COLUMN IF NOT EXISTS dob DATE`,
        `ALTER TABLE employees ADD COLUMN IF NOT EXISTS updated_at TEXT`,
        `ALTER TABLE employees ADD COLUMN IF NOT EXISTS password_reset_enabled INTEGER DEFAULT 0`,
        `ALTER TABLE employees ADD COLUMN IF NOT EXISTS password_reset_jti TEXT`,
        `ALTER TABLE employees ADD COLUMN IF NOT EXISTS password_reset_expires_at TEXT`,

        // 2. Attendance schema extensions
        `ALTER TABLE attendance ADD COLUMN IF NOT EXISTS punch_location_type TEXT DEFAULT 'FIELD_SITE'`,
        `ALTER TABLE attendance ADD COLUMN IF NOT EXISTS hotel_stay_id TEXT`,
        `ALTER TABLE attendance ADD COLUMN IF NOT EXISTS hotel_name TEXT`,
        `ALTER TABLE attendance ADD COLUMN IF NOT EXISTS hotel_room TEXT`,
        `ALTER TABLE attendance ADD COLUMN IF NOT EXISTS hotel_phone TEXT`,
        `ALTER TABLE attendance ADD COLUMN IF NOT EXISTS location_place_name TEXT`,
        `ALTER TABLE attendance ADD COLUMN IF NOT EXISTS location_place_type TEXT`,
        `ALTER TABLE attendance ADD COLUMN IF NOT EXISTS exact_coordinates_url TEXT`,
        `ALTER TABLE attendance ADD COLUMN IF NOT EXISTS is_regularized INTEGER DEFAULT 0`,
        `ALTER TABLE attendance ADD COLUMN IF NOT EXISTS regularized_by TEXT`,
        `ALTER TABLE attendance ADD COLUMN IF NOT EXISTS regularization_notes TEXT`,
        `ALTER TABLE attendance ADD COLUMN IF NOT EXISTS checkin_photo_path TEXT`,
        `ALTER TABLE attendance ADD COLUMN IF NOT EXISTS checkin_photo_size INTEGER`,
        `ALTER TABLE attendance ADD COLUMN IF NOT EXISTS checkin_photo_width INTEGER`,
        `ALTER TABLE attendance ADD COLUMN IF NOT EXISTS checkin_photo_height INTEGER`,
        `ALTER TABLE attendance ADD COLUMN IF NOT EXISTS checkin_photo_mime TEXT`,
        `ALTER TABLE attendance ADD COLUMN IF NOT EXISTS checkin_photo_format TEXT`,
        `ALTER TABLE attendance ADD COLUMN IF NOT EXISTS checkout_photo_path TEXT`,
        `ALTER TABLE attendance ADD COLUMN IF NOT EXISTS checkout_photo_size INTEGER`,
        `ALTER TABLE attendance ADD COLUMN IF NOT EXISTS checkout_photo_width INTEGER`,
        `ALTER TABLE attendance ADD COLUMN IF NOT EXISTS checkout_photo_height INTEGER`,
        `ALTER TABLE attendance ADD COLUMN IF NOT EXISTS checkout_photo_mime TEXT`,
        `ALTER TABLE attendance ADD COLUMN IF NOT EXISTS checkout_photo_format TEXT`,
        `CREATE INDEX IF NOT EXISTS idx_attendance_checkin_photo_path ON attendance(checkin_photo_path)`,
        `CREATE INDEX IF NOT EXISTS idx_attendance_checkout_photo_path ON attendance(checkout_photo_path)`,
        `ALTER TABLE attendance ADD COLUMN IF NOT EXISTS checkin_storage_provider TEXT DEFAULT 'garage'`,
        `ALTER TABLE attendance ADD COLUMN IF NOT EXISTS checkin_bucket_name TEXT`,
        `ALTER TABLE attendance ADD COLUMN IF NOT EXISTS checkout_storage_provider TEXT DEFAULT 'garage'`,
        `ALTER TABLE attendance ADD COLUMN IF NOT EXISTS checkout_bucket_name TEXT`,

        // GPS Accuracy & Field Site Geofence Columns (Migration 010)
        `ALTER TABLE employees ADD COLUMN IF NOT EXISTS assigned_site_id TEXT`,
        `CREATE INDEX IF NOT EXISTS idx_employees_assigned_site ON employees (assigned_site_id)`,
        `ALTER TABLE attendance ADD COLUMN IF NOT EXISTS field_site_id TEXT`,
        `ALTER TABLE attendance ADD COLUMN IF NOT EXISTS field_site_distance NUMERIC(10, 2)`,
        `ALTER TABLE attendance ADD COLUMN IF NOT EXISTS site_detection_result TEXT`,
        `ALTER TABLE attendance ADD COLUMN IF NOT EXISTS location_provider TEXT`,
        `ALTER TABLE attendance ADD COLUMN IF NOT EXISTS checkout_field_site_id TEXT`,
        `ALTER TABLE attendance ADD COLUMN IF NOT EXISTS checkout_field_site_distance NUMERIC(10, 2)`,
        `ALTER TABLE attendance ADD COLUMN IF NOT EXISTS checkout_site_detection_result TEXT`,
        `ALTER TABLE attendance ADD COLUMN IF NOT EXISTS checkout_location_provider TEXT`,
        `CREATE INDEX IF NOT EXISTS idx_attendance_site_result ON attendance (site_detection_result)`,
        `CREATE INDEX IF NOT EXISTS idx_attendance_field_site ON attendance (field_site_id)`,

        // Dedicated attendance_photos ledger
        `CREATE TABLE IF NOT EXISTS attendance_photos (
          id TEXT PRIMARY KEY,
          attendance_id TEXT NOT NULL,
          employee_id TEXT NOT NULL,
          employer_id TEXT NOT NULL,
          event_type TEXT NOT NULL,
          storage_provider TEXT NOT NULL DEFAULT 'garage',
          bucket_name TEXT NOT NULL,
          object_key TEXT NOT NULL,
          mime_type TEXT NOT NULL,
          file_size_bytes INTEGER NOT NULL,
          image_width INTEGER NOT NULL,
          image_height INTEGER NOT NULL,
          photo_hash TEXT NOT NULL,
          uploaded_at TIMESTAMPTZ DEFAULT NOW(),
          created_at TIMESTAMPTZ DEFAULT NOW()
        )`,
        `CREATE INDEX IF NOT EXISTS idx_attendance_photos_att_id ON attendance_photos(attendance_id)`,
        `CREATE INDEX IF NOT EXISTS idx_attendance_photos_emp_id ON attendance_photos(employee_id)`,
        `CREATE INDEX IF NOT EXISTS idx_attendance_photos_key ON attendance_photos(object_key)`,
        `CREATE UNIQUE INDEX IF NOT EXISTS idx_attendance_photos_event ON attendance_photos(attendance_id, event_type)`,

        // System Backups Ledger
        `CREATE TABLE IF NOT EXISTS system_backups (
          id TEXT PRIMARY KEY,
          backup_type TEXT NOT NULL,
          filename TEXT NOT NULL,
          filepath TEXT NOT NULL,
          file_size_bytes BIGINT NOT NULL,
          checksum_sha256 TEXT NOT NULL,
          encrypted BOOLEAN DEFAULT TRUE,
          encryption_algorithm TEXT DEFAULT 'aes-256-gcm',
          status TEXT NOT NULL DEFAULT 'COMPLETED',
          verified BOOLEAN DEFAULT FALSE,
          verification_tested_at TIMESTAMPTZ,
          verification_details JSONB,
          manifest JSONB,
          error_message TEXT,
          created_at TIMESTAMPTZ DEFAULT NOW()
        )`,
        `CREATE INDEX IF NOT EXISTS idx_system_backups_type ON system_backups(backup_type)`,
        `CREATE INDEX IF NOT EXISTS idx_system_backups_created ON system_backups(created_at DESC)`,
        `CREATE INDEX IF NOT EXISTS idx_system_backups_verified ON system_backups(verified)`,

        // 3. Organization Holidays
        `CREATE TABLE IF NOT EXISTS organization_holidays (
          id TEXT PRIMARY KEY,
          employer_id TEXT NOT NULL,
          holiday_date DATE NOT NULL,
          name TEXT NOT NULL,
          holiday_type TEXT DEFAULT 'GAZETTED',
          created_at TIMESTAMPTZ DEFAULT NOW(),
          UNIQUE(employer_id, holiday_date)
        )`,

        // 4. Employee Hotel Stays
        `CREATE TABLE IF NOT EXISTS employee_hotel_stays (
          id TEXT PRIMARY KEY,
          employer_id TEXT NOT NULL,
          employee_id TEXT NOT NULL,
          hotel_name TEXT NOT NULL,
          room_number TEXT,
          hotel_address TEXT NOT NULL,
          hotel_phone TEXT,
          checkin_date DATE NOT NULL,
          checkout_date DATE,
          booking_ref TEXT,
          hotel_lat NUMERIC(10, 7),
          hotel_lng NUMERIC(10, 7),
          hotel_accuracy NUMERIC(10, 2),
          gps_capture_timestamp TIMESTAMPTZ,
          verification_status TEXT DEFAULT 'PENDING',
          verification_timestamp TIMESTAMPTZ,
          verified_place_name TEXT,
          verified_address TEXT,
          distance_meters NUMERIC(10, 2),
          place_id TEXT,
          verification_notes TEXT,
          is_manual_override BOOLEAN DEFAULT FALSE,
          stay_status TEXT DEFAULT 'ACTIVE',
          notes TEXT,
          created_at TIMESTAMPTZ DEFAULT NOW(),
          updated_at TIMESTAMPTZ DEFAULT NOW()
        )`,

        // 5. Employee Leaves
        `CREATE TABLE IF NOT EXISTS employee_leaves (
          id TEXT PRIMARY KEY,
          employer_id TEXT NOT NULL,
          employee_id TEXT NOT NULL,
          leave_date DATE NOT NULL,
          leave_type TEXT NOT NULL DEFAULT 'UNMARKED_ABSENCE',
          status TEXT NOT NULL DEFAULT 'PENDING',
          reason TEXT,
          applied_by TEXT DEFAULT 'SYSTEM_ABSENCE',
          admin_remarks TEXT,
          regularized_attendance_id TEXT,
          created_at TIMESTAMPTZ DEFAULT NOW(),
          updated_at TIMESTAMPTZ DEFAULT NOW(),
          UNIQUE(employer_id, employee_id, leave_date)
        )`,
        `CREATE INDEX IF NOT EXISTS idx_employee_leaves_emp_date ON employee_leaves(employer_id, leave_date)`,
        `CREATE INDEX IF NOT EXISTS idx_employee_leaves_emp_id ON employee_leaves(employee_id)`,
        `CREATE INDEX IF NOT EXISTS idx_employee_leaves_status ON employee_leaves(status)`,

        // 6. Rate Limits table & column
        `CREATE TABLE IF NOT EXISTS auth_rate_limits (
          rate_key TEXT NOT NULL,
          timestamp BIGINT NOT NULL
        )`,
        `CREATE INDEX IF NOT EXISTS idx_rate_limits_key_ts ON auth_rate_limits (rate_key, timestamp)`,
        `ALTER TABLE auth_rate_limits ALTER COLUMN timestamp TYPE BIGINT`,

        // 7. Employee Unique Indexes
        `CREATE UNIQUE INDEX IF NOT EXISTS idx_employees_email_lower ON employees (LOWER(TRIM(email)))`,
        `CREATE UNIQUE INDEX IF NOT EXISTS idx_employees_phone_unique ON employees (phone) WHERE phone IS NOT NULL AND phone != ''`,

        // 8. Geofences
        `CREATE TABLE IF NOT EXISTS geofences (
          id TEXT PRIMARY KEY,
          employer_id TEXT NOT NULL,
          name TEXT NOT NULL,
          geofence_type TEXT NOT NULL DEFAULT 'WORKPLACE',
          latitude NUMERIC(10, 7) NOT NULL,
          longitude NUMERIC(10, 7) NOT NULL,
          radius_meters NUMERIC(10, 2) NOT NULL DEFAULT 150.00,
          policy TEXT NOT NULL DEFAULT 'ALLOW_WITH_FLAG',
          address TEXT,
          is_active INTEGER NOT NULL DEFAULT 1,
          created_at TIMESTAMPTZ DEFAULT NOW(),
          updated_at TIMESTAMPTZ DEFAULT NOW()
        )`,
        `CREATE INDEX IF NOT EXISTS idx_geofences_employer ON geofences (employer_id, is_active)`,
        `CREATE INDEX IF NOT EXISTS idx_geofences_type ON geofences (employer_id, geofence_type, is_active)`,
        `ALTER TABLE geofences ADD COLUMN IF NOT EXISTS state TEXT`,
        `ALTER TABLE geofences ADD COLUMN IF NOT EXISTS district TEXT`,

        // 9. Location & State Normalization
        `UPDATE employees SET state = 'Delhi' WHERE state IS NOT NULL AND (state ILIKE '%delhi%' OR state ILIKE '%nct%' OR state = 'DL')`,
        `UPDATE attendance SET state = 'Delhi' WHERE state IS NOT NULL AND (state ILIKE '%delhi%' OR state ILIKE '%nct%' OR state = 'DL')`,
        `UPDATE teams SET state = 'Delhi' WHERE state IS NOT NULL AND (state ILIKE '%delhi%' OR state ILIKE '%nct%' OR state = 'DL')`,
        `UPDATE external_sync_records SET state = 'Delhi' WHERE state ILIKE '%delhi%' OR state ILIKE '%nct%' OR state = 'DL'`,

        // 10. Sessions Single Active User Index (employees remain strictly single-session; admins allow up to 5 concurrent sessions)
        `DROP INDEX IF EXISTS idx_sessions_single_active_user`,
        `CREATE UNIQUE INDEX IF NOT EXISTS idx_sessions_single_active_user
         ON sessions (user_id, session_type)
         WHERE is_revoked = 0 AND session_type = 'employee'`,

        // 11. Sessions Revocation Reason (distinguish logout vs inactivity)
        `ALTER TABLE sessions ADD COLUMN IF NOT EXISTS revocation_reason VARCHAR(64) DEFAULT NULL`,
        `CREATE INDEX IF NOT EXISTS idx_sessions_revocation_reason ON sessions (is_revoked, revocation_reason)`,

        // 12. Admin Two-Factor Authentication (TOTP/RFC 6238)
        `ALTER TABLE organizations ADD COLUMN IF NOT EXISTS totp_secret_encrypted TEXT DEFAULT NULL`,
        `ALTER TABLE organizations ADD COLUMN IF NOT EXISTS totp_enabled INTEGER NOT NULL DEFAULT 0`,
        `ALTER TABLE organizations ADD COLUMN IF NOT EXISTS totp_pending_secret_encrypted TEXT DEFAULT NULL`,
        `ALTER TABLE organizations ADD COLUMN IF NOT EXISTS totp_last_used_counter BIGINT DEFAULT NULL`,
        `ALTER TABLE organizations ADD COLUMN IF NOT EXISTS otp_failed_attempts INTEGER NOT NULL DEFAULT 0`,
        `ALTER TABLE organizations ADD COLUMN IF NOT EXISTS otp_lockout_until TEXT DEFAULT NULL`,
        `CREATE TABLE IF NOT EXISTS admin_preauthchallenges (
            id TEXT NOT NULL,
            employer_id TEXT NOT NULL,
            admin_username TEXT NOT NULL,
            expires_at TEXT NOT NULL,
            used INTEGER NOT NULL DEFAULT 0,
            client_ip TEXT,
            CONSTRAINT admin_preauthchallenges_pkey PRIMARY KEY (id)
        )`,
        `CREATE INDEX IF NOT EXISTS idx_preauthchallenges_employer ON admin_preauthchallenges (employer_id, used)`,
        `CREATE TABLE IF NOT EXISTS admin_recovery_codes (
            id TEXT NOT NULL,
            employer_id TEXT NOT NULL,
            code_hash TEXT NOT NULL,
            used_at TEXT DEFAULT NULL,
            created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
            CONSTRAINT admin_recovery_codes_pkey PRIMARY KEY (id)
        )`,
        `CREATE INDEX IF NOT EXISTS idx_recovery_codes_employer ON admin_recovery_codes (employer_id)`,
        `CREATE TABLE IF NOT EXISTS admin_accounts (
            id TEXT NOT NULL,
            employer_id TEXT NOT NULL,
            username TEXT NOT NULL,
            email TEXT NOT NULL,
            display_name TEXT NOT NULL,
            role TEXT NOT NULL DEFAULT 'readonly_verifier',
            permissions TEXT NOT NULL DEFAULT 'attendance:read,hotel_stays:read,timesheets:read',
            password_hash TEXT NOT NULL,
            is_active INTEGER NOT NULL DEFAULT 1,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            CONSTRAINT admin_accounts_pkey PRIMARY KEY (id),
            CONSTRAINT admin_accounts_employer_username_key UNIQUE (employer_id, username),
            CONSTRAINT admin_accounts_employer_email_key UNIQUE (employer_id, email)
        )`,
        `CREATE INDEX IF NOT EXISTS idx_admin_accounts_employer_active ON admin_accounts (employer_id, is_active)`
      ];

      for (const stmt of statements) {
        try {
          await pool.query(stmt);
        } catch (err) {
          console.warn('[DB] Schema sync notice:', err.message, `(${stmt.slice(0, 50).replace(/\\s+/g, ' ')}...)`);
        }
      }
      schemaEnsured = true;
    })();
  }
  return schemaPromise;
}

// ---------------------------------------------------------------------------
// Public query helper — use for all non-transactional queries
// ---------------------------------------------------------------------------
let testQueryProvider = null;

function setTestQueryProvider(fn) {
  testQueryProvider = fn;
}

/**
 * Execute a parameterized SQL query.
 * @param {string} text      — SQL string using $1, $2 … placeholders
 * @param {Array}  [params]  — Bound parameter values
 * @returns {Promise<import('pg').QueryResult>}
 */
async function query(text, params) {
  if (testQueryProvider) {
    return testQueryProvider(text, params);
  }

  if (!DATABASE_URL) {
    const missingErr = new Error('[DB] DATABASE_URL environment variable is not configured. Please set DATABASE_URL in Vercel project environment variables.');
    console.error(missingErr.message);
    throw missingErr;
  }
  if (!schemaEnsured) {
    await ensureSchema().catch(() => {});
  }
  try {
    return await pool.query(text, params);
  } catch (err) {
    // Redact any credential that may have leaked into error messages
    const safeMessage = err.message
      ? err.message.replace(/postgresql:\/\/[^\s]*/gi, 'postgresql://***')
      : 'Unknown database error';
    console.error(`[DB] Query error: ${safeMessage} (SQL: ${String(text).slice(0, 100).replace(/\s+/g, ' ')})`);
    const wrappedErr = new Error(`[DB] Query error: ${safeMessage}`);
    wrappedErr.code    = err.code;
    wrappedErr.detail  = err.detail;
    wrappedErr.hint    = err.hint;
    throw wrappedErr;
  }
}

// ---------------------------------------------------------------------------
// Seed helper — hashes a password with scrypt
// ---------------------------------------------------------------------------
function hashPassword(password) {
  const salt       = crypto.randomBytes(16).toString('hex');
  const derivedKey = crypto.scryptSync(password, salt, 64);
  return `scrypt$${salt}$${derivedKey.toString('hex')}`;
}

// ---------------------------------------------------------------------------
// Application seed — upsert ORG-001 and initialize sequences
// Safe one-time setup mechanism.
// In production, ADMIN_PASSWORD must be provided via environment variable.
// ---------------------------------------------------------------------------
async function initSeed() {
  const orgId = 'ORG-001';

  // Check if org already exists
  const existingOrg = await query(
    'SELECT id, admin_password FROM organizations WHERE id = $1',
    [orgId]
  );

  const officeLatEnv  = parseFloat(process.env.OFFICE_LAT  || '28.5672');
  const officeLngEnv  = parseFloat(process.env.OFFICE_LNG  || '77.2100');
  const officeNameEnv = process.env.OFFICE_NAME  || 'AIIMS, New Delhi';
  const orgNameEnv    = process.env.ORG_NAME     || 'AIIMS';
  const adminUser     = process.env.ADMIN_USERNAME || 'aiims_admin';
  const adminPassRaw  = process.env.ADMIN_PASSWORD || 'AiimsAdmin@123';

  if (existingOrg.rows.length === 0) {
    // First boot — insert with scrypt-hashed password
    const hashedAdmin = hashPassword(adminPassRaw);
    await query(
      `INSERT INTO organizations (
         id, name, office_name, office_lat, office_lng,
         geofence_radius_m, geofence_policy, max_gps_accuracy_m,
         shift_hours, timezone, admin_username, admin_password, is_active, updated_at
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
       ON CONFLICT (id) DO NOTHING`,
      [
        orgId, orgNameEnv, officeNameEnv, officeLatEnv, officeLngEnv,
        500, 'ALLOW_WITH_FLAG', 500,
        8.0, 'Asia/Kolkata', adminUser, hashedAdmin, 1,
        new Date().toISOString()
      ]
    );
    console.log('[DB] Organization ORG-001 seeded successfully.');
  } else {
    // Upgrade legacy plaintext admin password to scrypt hash if needed
    const stored = existingOrg.rows[0].admin_password;
    if (stored && !stored.startsWith('scrypt$')) {
      const upgraded = hashPassword(stored);
      await query(
        'UPDATE organizations SET admin_password = $1, updated_at = $2 WHERE id = $3',
        [upgraded, new Date().toISOString(), orgId]
      );
      console.log('[DB] Admin password upgraded to scrypt hash.');
    }
  }

  // Ensure sequence row exists for EMP-XXXX generation
  await query(
    `INSERT INTO employee_sequences (employer_id, last_seq)
     VALUES ($1, 1000)
     ON CONFLICT (employer_id) DO NOTHING`,
    [orgId]
  );

  // Ensure organization_holidays table exists
  await query(`
    CREATE TABLE IF NOT EXISTS organization_holidays (
      id TEXT PRIMARY KEY,
      employer_id TEXT NOT NULL,
      holiday_date DATE NOT NULL,
      name TEXT NOT NULL,
      holiday_type TEXT DEFAULT 'GAZETTED',
      created_at TIMESTAMPTZ DEFAULT NOW(),
      UNIQUE(employer_id, holiday_date)
    )
  `);

  // Seed standard gazetted / national holidays for ORG-001
  const defaultHolidays = [
    { date: '2026-01-26', name: 'Republic Day', type: 'NATIONAL' },
    { date: '2026-03-04', name: 'Holi', type: 'GAZETTED' },
    { date: '2026-03-21', name: 'Id-ul-Fitr', type: 'GAZETTED' },
    { date: '2026-04-03', name: 'Good Friday', type: 'GAZETTED' },
    { date: '2026-04-14', name: 'Dr. B.R. Ambedkar Jayanti', type: 'GAZETTED' },
    { date: '2026-05-27', name: 'Id-ul-Zuha (Bakrid)', type: 'GAZETTED' },
    { date: '2026-08-15', name: 'Independence Day', type: 'NATIONAL' },
    { date: '2026-10-02', name: 'Mahatma Gandhi Jayanti', type: 'NATIONAL' },
    { date: '2026-10-20', name: 'Dussehra (Vijay Dashami)', type: 'GAZETTED' },
    { date: '2026-11-08', name: 'Diwali (Deepavali)', type: 'GAZETTED' },
    { date: '2026-12-25', name: 'Christmas Day', type: 'GAZETTED' }
  ];

  for (const h of defaultHolidays) {
    const hId = `HOL-${orgId}-${h.date}`;
    await query(
      `INSERT INTO organization_holidays (id, employer_id, holiday_date, name, holiday_type)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (employer_id, holiday_date) DO NOTHING`,
      [hId, orgId, h.date, h.name, h.type]
    );
  }

  // Ensure employee_hotel_stays table exists
  await query(`
    CREATE TABLE IF NOT EXISTS employee_hotel_stays (
      id TEXT PRIMARY KEY,
      employer_id TEXT NOT NULL,
      employee_id TEXT NOT NULL,
      hotel_name TEXT NOT NULL,
      room_number TEXT,
      hotel_address TEXT NOT NULL,
      hotel_phone TEXT,
      checkin_date DATE NOT NULL,
      checkout_date DATE,
      booking_ref TEXT,
      hotel_lat NUMERIC(10, 7),
      hotel_lng NUMERIC(10, 7),
      stay_status TEXT DEFAULT 'ACTIVE',
      notes TEXT,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW()
    )
  `);

  await query(`
    ALTER TABLE employee_hotel_stays ADD COLUMN IF NOT EXISTS hotel_accuracy NUMERIC(10, 2);
    ALTER TABLE employee_hotel_stays ADD COLUMN IF NOT EXISTS gps_capture_timestamp TIMESTAMPTZ;
    ALTER TABLE employee_hotel_stays ADD COLUMN IF NOT EXISTS verification_status TEXT DEFAULT 'PENDING';
    ALTER TABLE employee_hotel_stays ADD COLUMN IF NOT EXISTS verification_timestamp TIMESTAMPTZ;
    ALTER TABLE employee_hotel_stays ADD COLUMN IF NOT EXISTS verified_place_name TEXT;
    ALTER TABLE employee_hotel_stays ADD COLUMN IF NOT EXISTS verified_address TEXT;
    ALTER TABLE employee_hotel_stays ADD COLUMN IF NOT EXISTS distance_meters NUMERIC(10, 2);
    ALTER TABLE employee_hotel_stays ADD COLUMN IF NOT EXISTS place_id TEXT;
    ALTER TABLE employee_hotel_stays ADD COLUMN IF NOT EXISTS verification_notes TEXT;
    ALTER TABLE employee_hotel_stays ADD COLUMN IF NOT EXISTS is_manual_override BOOLEAN DEFAULT FALSE;
  `);

  // Ensure attendance table has location classification & hotel stay columns
  await query(`
    ALTER TABLE attendance ADD COLUMN IF NOT EXISTS punch_location_type TEXT DEFAULT 'FIELD_SITE';
    ALTER TABLE attendance ADD COLUMN IF NOT EXISTS hotel_stay_id TEXT;
    ALTER TABLE attendance ADD COLUMN IF NOT EXISTS hotel_name TEXT;
    ALTER TABLE attendance ADD COLUMN IF NOT EXISTS hotel_room TEXT;
    ALTER TABLE attendance ADD COLUMN IF NOT EXISTS hotel_phone TEXT;
    ALTER TABLE attendance ADD COLUMN IF NOT EXISTS location_place_name TEXT;
    ALTER TABLE attendance ADD COLUMN IF NOT EXISTS location_place_type TEXT;
    ALTER TABLE attendance ADD COLUMN IF NOT EXISTS exact_coordinates_url TEXT;
    ALTER TABLE attendance ADD COLUMN IF NOT EXISTS is_regularized INTEGER DEFAULT 0;
    ALTER TABLE attendance ADD COLUMN IF NOT EXISTS regularized_by TEXT;
    ALTER TABLE attendance ADD COLUMN IF NOT EXISTS regularization_notes TEXT;
  `);

  // Ensure employee_leaves table exists for tracking field absentees & leaves
  await query(`
    CREATE TABLE IF NOT EXISTS employee_leaves (
      id TEXT PRIMARY KEY,
      employer_id TEXT NOT NULL,
      employee_id TEXT NOT NULL,
      leave_date DATE NOT NULL,
      leave_type TEXT NOT NULL DEFAULT 'UNMARKED_ABSENCE',
      status TEXT NOT NULL DEFAULT 'PENDING',
      reason TEXT,
      applied_by TEXT DEFAULT 'SYSTEM_ABSENCE',
      admin_remarks TEXT,
      regularized_attendance_id TEXT,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW(),
      UNIQUE(employer_id, employee_id, leave_date)
    )
  `);

  await query(`
    CREATE INDEX IF NOT EXISTS idx_employee_leaves_emp_date ON employee_leaves(employer_id, leave_date);
    CREATE INDEX IF NOT EXISTS idx_employee_leaves_emp_id ON employee_leaves(employee_id);
    CREATE INDEX IF NOT EXISTS idx_employee_leaves_status ON employee_leaves(status);
  `);

  // Seed delegated read-only verifier admin accounts (DEO & Project Managers)
  const readOnlyAdmins = [
    {
      id: 'ADM-RO-SAKSHI',
      email: 'sakshicder@gmail.com',
      displayName: 'Sakshi',
      envPwd: process.env.ADMIN_PWD_SAKSHI,
      defaultHash: 'scrypt$f3966a2d47722dbb8742f2ad2f0bb251$ebb9987bec82e1662751ec1970681b89f9e033665497bd47df7befd90b784736059f88b148ed37e723ae79b7869b9edcc97b6d47fd43a6b75054372a0177abc4'
    },
    {
      id: 'ADM-RO-AADITYA',
      email: 'aadityacder@gmail.com',
      displayName: 'Aaditya',
      envPwd: process.env.ADMIN_PWD_AADITYA,
      defaultHash: 'scrypt$c0d81d27613cacaac5651848b0b5d455$2a84275e65b34ee85cef9716d64f7bb0c26c62cc5726c3babb1694a6a87b671b9aa73fbbfe9c16e382104ace0b336b812ae1be346e59e18f48a937b2fb8cb878'
    },
    {
      id: 'ADM-RO-NAVEEN',
      email: 'naveencder1@gmail.com',
      displayName: 'Naveen',
      envPwd: process.env.ADMIN_PWD_NAVEEN,
      defaultHash: 'scrypt$ac5da38b5cfc972d2d5246c01ee36d51$bc536b0265d44eaa58b77e02799acc028649fde4b0661a3d8fc9c62672e7de1eb64b9c9ef53b0bd548bf8f6aa2ebb9afa62a10c571e0e862030c08430272f4b1'
    }
  ];

  for (const acct of readOnlyAdmins) {
    const pwdHash = acct.envPwd ? hashPassword(String(acct.envPwd)) : acct.defaultHash;
    await query(
      `INSERT INTO admin_accounts (id, employer_id, username, email, display_name, role, permissions, password_hash, is_active)
       VALUES ($1, $2, $3, $4, $5, 'readonly_verifier', 'attendance:read,hotel_stays:read,timesheets:read', $6, 1)
       ON CONFLICT (employer_id, username) DO NOTHING`,
      [acct.id, orgId, acct.email, acct.email, acct.displayName, pwdHash]
    );
  }

  console.log('[DB] Seed complete with official holidays, hotel stay tracking, leaves roster, and read-only verifier admins.');
}

// ---------------------------------------------------------------------------
// Graceful shutdown
// ---------------------------------------------------------------------------
async function closePool() {
  await pool.end();
  console.log('[DB] Connection pool closed.');
}

// Only register process signal listeners in long-running processes (not in serverless environments)
if (!isServerless) {
  process.on('SIGTERM', async () => {
    console.log('[DB] SIGTERM received — draining pool…');
    await closePool();
    process.exit(0);
  });

  process.on('SIGINT', async () => {
    console.log('[DB] SIGINT received — draining pool…');
    await closePool();
    process.exit(0);
  });
}

// ---------------------------------------------------------------------------
// Exports
// ---------------------------------------------------------------------------
module.exports = { query, pool, initSeed, closePool, setTestQueryProvider };
