# AIIMS CDER Attendance & EMS System — Backup & Disaster Recovery Runbook

This document defines the automated backup strategy, retention policies, cryptographic verification protocols, and step-by-step restoration procedures for the AIIMS CDER Attendance and EMS system.

---

## 1. Automated Backup Architecture

```
  ┌────────────────────────────────────────────────────────────────────────┐
  │                           Automated Backup Service                      │
  │                     (Triggered nightly via cron / daemon)              │
  └───────────────────────────────────┬────────────────────────────────────┘
                                      │
            ┌─────────────────────────┼─────────────────────────┐
            ▼                         ▼                         ▼
   ┌─────────────────┐       ┌─────────────────┐       ┌─────────────────┐
   │ PostgreSQL Data │       │ SQLite (EMS)    │       │ Garage S3 Photo │
   │ & Table Dumps   │       │ Database Dumps  │       │ Object Manifest │
   └────────┬────────┘       └────────┬────────┘       └────────┬────────┘
            │                         │                         │
            └─────────────────────────┼─────────────────────────┘
                                      ▼
                      ┌───────────────────────────────┐
                      │ POSIX USTAR Tarball Packaging │
                      │      + GZIP Compression       │
                      └───────────────┬───────────────┘
                                      ▼
                      ┌───────────────────────────────┐
                      │    AES-256-GCM Encryption     │
                      │  Key: BACKUP_ENCRYPTION_KEY   │
                      └───────────────┬───────────────┘
                                      ▼
                      ┌───────────────────────────────┐
                      │  Output: .enc.tar.gz + SHA256 │
                      │  Automated Test-Restoration   │
                      └───────────────────────────────┘
```

### Components Included in Every Backup
1. **PostgreSQL Database:** All active application tables (`organizations`, `employees`, `attendance`, `attendance_photos`, `sessions`, `teams`, `geofence_zones`, `employee_hotel_stays`, `organization_holidays`, `employee_leaves`, `audit_logs`).
2. **SQLite Database:** Complete SQLite database file for the EMS leave governance module (`ems.db`).
3. **Database Migrations:** All versioned SQL migrations (`supabase/migrations/*.sql`).
4. **Garage S3 Photo Manifest:** Complete immutable audit ledger of photographs (`photos_manifest.json`), mapping every employee attendance record to its S3 object key, SHA-256 hash, and dimensions.
5. **Configuration Manifest:** Sanitized system runtime parameters and feature flags (excluding plain-text passwords or secret keys).

---

## 2. Retention Policy

- **Daily Backups:** Retained for **7 days**. Backups older than 7 days are automatically pruned by the retention manager.
- **Weekly Backups:** Generated every Sunday night, retained for **4 weeks** (28 days).
- **Storage Location:** Configurable via `BACKUP_STORAGE_DIR` (defaults to `./backups` on disk).

---

## 3. Cryptographic Security & Integrity

- **Encryption Algorithm:** `AES-256-GCM` (Galois/Counter Mode).
- **Format:** `[12-byte random IV] + [16-byte authentication tag] + [Ciphertext]`.
- **Integrity Validation:** A separate `.sha256` checksum file is generated for every archive to detect transmission corruption or tampering before decryption.
- **Access Restrictions:** Backup archives are stored outside the public web root and can only be downloaded by authenticated administrators over TLS with Anti-IDOR validation.

---

## 4. Operational Commands & Automation

### Automated Nightly Cron Setup (Linux)
Add the following entries to the system crontab (`crontab -e`):

```bash
# Nightly Daily Backup at 01:00 AM IST
0 1 * * * cd /opt/attendance && /usr/bin/node scripts/backup_service.js --daily >> /var/log/attendance_backup.log 2>&1

# Weekly Backup Package every Sunday at 02:00 AM IST
0 2 * * 0 cd /opt/attendance && /usr/bin/node scripts/backup_service.js --weekly >> /var/log/attendance_backup.log 2>&1
```

### Manual Backup Trigger (CLI)
```bash
# Trigger a daily backup with verification
node scripts/backup_service.js --daily

# Trigger a weekly backup package
node scripts/backup_service.js --weekly
```

### Administrative REST Endpoints
- **List Backups:** `GET /api/admin/backups` (Requires Admin Bearer Token)
- **Trigger Backup:** `POST /api/admin/backups/trigger` (`{ "type": "daily" | "weekly" }`)
- **Download Encrypted Archive:** `GET /api/admin/backups/download/:id`

---

## 5. Disaster Recovery & Restoration Procedures

In the event of total server hardware failure, follow this step-by-step restoration guide:

### Step 1: Provision Clean Server Environment
```bash
# Clone application repository and install production dependencies
git clone <repo-url> /opt/attendance
cd /opt/attendance
npm install --production
cd ems && npm rebuild && cd ..
```

### Step 2: Configure Environment Variables
Copy `.env.example` to `.env` and set:
- `DATABASE_URL` (target PostgreSQL database)
- `BACKUP_ENCRYPTION_KEY` (or the original `JWT_SECRET` used to encrypt the backup)
- `GARAGE_*` (S3 object storage credentials)

### Step 3: Run Integrity & Verification Test
```bash
node scripts/verify_and_restore_backup.js /path/to/backup_weekly_2026-11-09.enc.tar.gz
```

### Step 4: Full System Restore
1. **Decrypt and unpack the archive:**
   ```node
   node -e "
     const fs = require('fs');
     const zlib = require('zlib');
     const { decryptBuffer, unpackTar } = require('./src/services/backup_service');
     const enc = fs.readFileSync('backups/your_backup.enc.tar.gz');
     const tar = zlib.gunzipSync(decryptBuffer(enc));
     const files = unpackTar(tar);
     fs.writeFileSync('/tmp/postgres_restore.sql', files['database/postgres_dump.sql']);
     if (files['database/ems_sqlite.db']) fs.writeFileSync('ems/server/database/ems.db', files['database/ems_sqlite.db']);
   "
   ```

2. **Execute PostgreSQL database restore:**
   ```bash
   psql "$DATABASE_URL" < /tmp/postgres_restore.sql
   ```

3. **Verify Application Health:**
   ```bash
   npm run build
   node server.js
   curl http://localhost:3000/api/health
   ```

