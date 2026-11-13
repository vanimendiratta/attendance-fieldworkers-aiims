# 17 — Recommended Remediation & Go-Live Roadmap

**Project:** AIIMS CDER Fieldworker Attendance & Enterprise Management System (EMS)  
**Workspace:** `/Users/vanimendiratta/Desktop/attendance`  

---

## 1. Phase 1: Immediate Pre-Go-Live Security Configuration (Day 0)

1. **Mandatory Production Secrets Configuration:**
   - Generate and configure dedicated 32-byte (64 hex characters) encryption keys:
     ```bash
     node -e "console.log('ADMIN_2FA_ENCRYPTION_KEY=' + require('crypto').randomBytes(32).toString('hex'))"
     node -e "console.log('BACKUP_ENCRYPTION_KEY=' + require('crypto').randomBytes(32).toString('hex'))"
     node -e "console.log('JWT_SECRET=' + require('crypto').randomBytes(32).toString('hex'))"
     ```
   - Store these in Render Environment Secrets or production `.env`.
2. **Enforce Storage Object Target:**
   - Configure Garage S3 bucket credentials (`GARAGE_ENDPOINT`, `GARAGE_ACCESS_KEY_ID`, `GARAGE_SECRET_ACCESS_KEY`, `GARAGE_BUCKET`).
   - Run verification test to confirm uploads land in Garage S3 and local storage is not used.
3. **Align Netlify Redirection Target:**
   - Update `netlify.toml` line 8 to redirect `/api/*` to `https://attendance-fieldworkers-aiims.onrender.com/api/:splat` (matching Render backend).
4. **Enforce Startup Gate Checks:**
   - Add `ADMIN_2FA_ENCRYPTION_KEY` and `BACKUP_ENCRYPTION_KEY` to `requiredEnv` check in [`server.js`](file:///Users/vanimendiratta/Desktop/attendance/server.js#L130).

---

## 2. Phase 2: High-Priority Operational Improvements (Weeks 1 – 2)

1. **Host Server Clock Synchronization:**
   - Ensure the Render host or Ubuntu VM runs Network Time Protocol (`chrony` or `systemd-timesyncd`) to guarantee host time drift < 1 second for TOTP accuracy.
2. **Initial Administrator 2FA Enrollment:**
   - Log in with default seed administrator credentials, immediately change admin password to a high-entropy passphrase, and enroll Google/Microsoft Authenticator via **Settings** $\to$ **Enable 2FA**.
   - Download and store the 8 emergency backup recovery codes in the institutional password safe.
3. **Automated Remote Backup Offsite Sync:**
   - Configure an automated cron job or S3 sync to copy nightly `.enc.tar.gz` backup packages from `backups/` to an external secondary institutional cold storage target.

---

## 3. Phase 3: Architectural Enhancements (Months 1 – 3)

1. **Database Consolidation Evaluation (PostgreSQL for EMS):**
   - Evaluate migrating EMS SQLite tables (`leave_ledgers`, `leave_requests`, `leave_rules`) to PostgreSQL.
   - This eliminates the dual-database operational boundary, allows cross-subsystem foreign keys, and unifies transaction boundaries.
2. **Background Job Offloading:**
   - For high concurrent punch volume, evaluate moving Sharp image resizing to a background worker queue (e.g. BullMQ / Redis) so HTTP punch responses return in < 15ms.

---

## 4. Phase 4: Long-Term Scalability & Governance (Months 3 – 6)

1. **Annual Table Partitioning:**
   - Configure PostgreSQL table partitioning on `attendance` by year (`PARTITION BY RANGE (checkin_time)`).
2. **Advanced Anomaly Analytics:**
   - Integrate automated machine-learning distance/speed anomaly detection to automatically flag physically impossible travel times between consecutive punches.

