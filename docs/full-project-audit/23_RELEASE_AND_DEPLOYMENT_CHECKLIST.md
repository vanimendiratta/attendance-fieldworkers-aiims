# 23 — Release and Deployment Checklist

**Project:** AIIMS CDER Fieldworker Attendance & Enterprise Management System (EMS)  
**Workspace:** `/Users/vanimendiratta/Desktop/attendance`  
**Target Repository:** `vanimendiratta/attendance-fieldworkers-aiims`  
**Target Branch:** `main`  
**Date:** November 13, 2026  

---

## 1. Pre-Deployment Configuration Checklist

Before initiating production deployment on Render, ensure the following environment variables are securely configured in the hosting environment dashboard:

### Mandatory Production Secrets:

| Variable Name | Required Format / Minimum Standard | Purpose |
|---|---|---|
| `NODE_ENV` | `production` | Enables production security gates, secure cookies, and disables local disk fallback |
| `DATABASE_URL` | `postgresql://user:pass@host:5432/dbname?sslmode=require` | Primary PostgreSQL database connection string |
| `JWT_SECRET` | Cryptographically random string (min 32 characters) | Signs and verifies session JWTs and tokens |
| `ADMIN_2FA_ENCRYPTION_KEY` | Exactly 64-character hexadecimal string (32 bytes) | AES-256-GCM encryption key for Admin TOTP secrets |
| `BACKUP_ENCRYPTION_KEY` | Cryptographically random string (min 32 characters) | AES-256-GCM encryption key for nightly system backups |
| `GARAGE_ENDPOINT` | Valid URI (e.g. `https://garage.your-domain.internal:3900`) | S3-compatible Garage distributed object storage endpoint |
| `GARAGE_ACCESS_KEY_ID` | Alphanumeric string (min 4 characters) | Garage S3 access key |
| `GARAGE_SECRET_ACCESS_KEY`| Alphanumeric string (min 16 characters) | Garage S3 secret key |
| `GARAGE_BUCKET` | S3 bucket name (e.g. `attendance-photos`) | Private bucket for attendance and employee photos |
| `GARAGE_FORCE_PATH_STYLE` | `true` | Required for path-style addressing with Garage S3 |

---

## 2. Database Migration Execution Sequence

### Step 1: PostgreSQL Migrations (Supabase / Render Postgres)
Execute the 12 schema migrations located in [`supabase/migrations/`](file:///Users/vanimendiratta/Desktop/attendance/supabase/migrations/) sequentially:
```bash
001_initial_schema.sql
002_leaves_and_regularization.sql
003_secure_signup_fields.sql
004_hotel_gps_verification.sql
005_standardize_delhi_and_geofencing.sql
006_single_active_session_index.sql
007_image_storage_refactoring.sql
008_garage_s3_storage.sql
009_system_backups.sql
010_gps_field_sites_and_accuracy.sql
011_session_revocation_reason.sql
012_admin_2fa.sql
```

### Step 2: EMS SQLite Migrations
The Express server automatically verifies and executes EMS migrations at boot ([`server.js#L76`](file:///Users/vanimendiratta/Desktop/attendance/server.js#L76)):
```bash
ems/server/database/migrations/001_initial_schema.sql
ems/server/database/migrations/002_leave_rules.sql
ems/server/database/migrations/003_double_entry_ledger.sql
ems/server/database/migrations/004_pro_rata_support.sql
ems/server/database/migrations/005_field_workers_and_rules.sql
ems/server/database/migrations/006_sandwich_rules.sql
ems/server/database/migrations/007_user_sessions_revocation_reason.sql
```

---

## 3. Web Service & Reverse Proxy Configuration

### 1. Render Deployment (`render.yaml` or Web Service Dashboard):
- **Build Command:** `npm install && npm run build`
- **Start Command:** `npm start` (runs `node server.js`)
- **Health Check Path:** `/health` (returns `HTTP 200 {"status":"ok"}`)
- **Auto-Deploy:** Enabled on branch `main`

### 2. Netlify Frontend Proxy Alignment:
If hosting frontend assets on Netlify, inspect [`netlify.toml`](file:///Users/vanimendiratta/Desktop/attendance/netlify.toml) and align the redirect target to your active Render web service URL:
```toml
[[redirects]]
  from = "/api/*"
  to = "https://your-active-render-service.onrender.com/api/:splat"
  status = 200
  force = true
```

---

## 4. Post-Deployment Verification Runbook

Immediately after container boot in production:

1. **Verify Startup Configuration Gate:**
   - Check application startup logs: ensure `[ConfigValidator] All required production environment variables verified successfully.` is logged.
   - If any secret is missing, `server.js` halts immediately with exit code 1 to prevent insecure operation.

2. **Verify Storage Bucket Privacy:**
   - Execute an unauthenticated HTTP GET request against the raw bucket path:
     `curl -I https://garage.your-domain.internal:3900/attendance-photos/test.webp`
   - Must return **`HTTP 403 Forbidden`**.

3. **Verify Admin 2FA Enrollment:**
   - Log in as administrative user.
   - Scan QR code with Google Authenticator or Microsoft Authenticator.
   - Input 6-digit TOTP code and confirm session issuance.

4. **Verify Field Worker Check-in & Photo Ingestion:**
   - Log in as test field worker on mobile browser.
   - Trigger camera punch with device GPS.
   - Confirm photo is processed with Sharp (WebP, EXIF stripped) and uploaded to Garage S3.
   - Confirm photo is retrievable via 15-minute presigned URL or authorized proxy stream.

5. **Verify Automated Backup Ledger:**
   - Open Admin portal and trigger a verified backup via `POST /api/admin/backups/trigger`.
   - Confirm archive is encrypted with AES-256-GCM Format V2 and status records as `COMPLETED`.

