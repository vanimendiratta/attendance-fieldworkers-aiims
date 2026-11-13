# 16 — Prioritized Security & Operational Risk Register

**Project:** AIIMS CDER Fieldworker Attendance & Enterprise Management System (EMS)  
**Workspace:** `/Users/vanimendiratta/Desktop/attendance`  

---

## 1. Risk Register Matrix

| Finding ID | Severity | Title | Affected Module | Potential Impact | Status |
|---|---|---|---|---|---|
| **RISK-01** | **High** | Ephemeral Local Storage Data Loss on Container Restart | Attendance Image Pipeline | Attendance photos stored locally (`storage/`) on Render/Vercel will be lost on container restart if Garage S3 is unconfigured. | **RESOLVED** |
| **RISK-02** | **High** | Development Fallback Keys If Deployed Without Env Secrets | Auth / Backup Services | Using deterministic fallback seed for 2FA or backup encryption reduces security if environment secrets are omitted. | **RESOLVED** |
| **RISK-03** | **Medium** | Netlify API Rewrite Target Mismatch for Render | Frontend Hosting (`netlify.toml`) | Frontend API requests will continue routing to Vercel instead of Render unless `netlify.toml` is updated. | **Action Required** |
| **RISK-04** | **Medium** | Separate SQLite Database Backup Synchronization | EMS Module (`ems.sqlite`) | A point-in-time failure could cause attendance timestamps and leave records to drift by hours if backup schedules desynchronize. | **Controlled** |
| **RISK-05** | **Low** | Synchronous Scrypt Password Hashing Event-Loop Load | Auth Service | High concurrency burst of invalid logins could consume CPU cycles and delay asynchronous I/O briefly. | **Mitigated (Rate Limiting)** |
| **RISK-06** | **Low** | OS-Level GPS Mocking Limitations | Geolocation Capture | Hostile rooted/jailbroken devices can mock OS coordinates; mitigated by mandatory selfie photos and biometric matching. | **Residual Risk** |
| **RISK-07** | **Informational** | Clock Drift Dependency for TOTP Time Steps | Admin 2FA (RFC 6238) | Server clock offset > 30s could reject valid mobile authenticator codes. Mitigated by $\pm 1$ step tolerance and NTP sync. | **Documented** |
| **RISK-08** | **Medium** | S3 Binary Photos Excluded from Backup Tarball | Backup Service | Tarball contains metadata manifest only; mitigated by streaming companion photo archive (`_photos.enc.tar.gz`) and S3 DR tools. | **RESOLVED** |
| **RISK-09** | **Medium** | EMS SQLite Source Path Mismatch in `backup_service.js` | Backup Service | Path points to `ems/server/database/ems.db` instead of `ems/data/ems.sqlite`, causing EMS SQLite backup to be skipped. | **RESOLVED** |
| **RISK-10** | **Low** | Lack of Automated Concurrency Load-Testing Suite | QA / Performance | Throughput claims (1,000 workers / 4,000 punches) are theoretical estimates without empirical k6/load scripts. | **Action Required** |

---

## 2. Detailed Risk Descriptions & Remediation Plans

### RISK-01: Ephemeral Local Storage Data Loss on Container Restart
- **Severity:** High
- **Affected Module:** Photo Ingestion & Storage (`src/services/image_storage_service.js`, `garage_storage_service.js`).
- **Description:** When Garage S3 credentials (`GARAGE_ACCESS_KEY_ID`, `GARAGE_SECRET_ACCESS_KEY`) are missing, images are saved to local filesystem (`./storage/` or `./uploads/`). On platforms like Render (without persistent disks) or Vercel, local storage is ephemeral and reset on redeploy or restart.
- **Evidence:** [`src/services/garage_storage_service.js`](file:///Users/vanimendiratta/Desktop/attendance/src/services/garage_storage_service.js#L35): `if (!process.env.GARAGE_ACCESS_KEY_ID) return false;` falling back to local disk.
- **Impact:** Loss of historical punch photographs upon container recycling.
- **Recommended Correction:** In production, treat Garage S3 credentials as **mandatory**. Abort startup or flag a critical alert if Garage S3 is unconfigured when `NODE_ENV=production`.
- **Testing Required:** Deploy test container, upload punch photo, reboot container, verify image retrieval.

---

### RISK-02: Development Fallback Keys If Deployed Without Environment Secrets
- **Severity:** High
- **Affected Module:** Admin 2FA ([`src/services/totp_service.js`](file:///Users/vanimendiratta/Desktop/attendance/src/services/totp_service.js)) & Automated Backup ([`src/services/backup_service.js`](file:///Users/vanimendiratta/Desktop/attendance/src/services/backup_service.js)).
- **Description:** For seamless local offline development and test execution, both services derive deterministic fallback encryption keys if `ADMIN_2FA_ENCRYPTION_KEY` or `BACKUP_ENCRYPTION_KEY` are unset.
- **Evidence:** `totp_service.js`: `const seed = (process.env.DATABASE_URL || 'attendance_dev_totp_fallback_key') + 'admin2fa';`
- **Impact:** An administrator deploying to production without setting environment variables would have secrets encrypted with a predictable key.
- **Recommended Correction:** Add `ADMIN_2FA_ENCRYPTION_KEY` and `BACKUP_ENCRYPTION_KEY` to the `requiredEnv` check in [`server.js`](file:///Users/vanimendiratta/Desktop/attendance/server.js#L130) so production startup fails immediately if they are missing.
- **Testing Required:** Start server with `NODE_ENV=production` without keys, verify refusal to boot.

---

### RISK-03: Netlify API Rewrite Target Mismatch for Render
- **Severity:** Medium
- **Affected Module:** Frontend Deployment ([`netlify.toml`](file:///Users/vanimendiratta/Desktop/attendance/netlify.toml)).
- **Description:** `netlify.toml` line 8 specifies `to = "https://attendance-fieldworkers-aiims.vercel.app/api/:splat"`. If the application is hosted on Render (`https://attendance-fieldworkers-aiims.onrender.com`), API requests will continue routing to Vercel.
- **Impact:** Data written on Vercel backend would not reflect on Render, or vice versa.
- **Recommended Correction:** Update redirect target in `netlify.toml` to point to the active Render backend URL.
- **Testing Required:** Check network inspector on Netlify preview deployment to confirm backend endpoint origin.

---

### RISK-08: S3 Binary Photos Excluded from Backup Tarball
- **Severity:** Medium
- **Affected Module:** Automated Backup Engine ([`src/services/backup_service.js`](file:///Users/vanimendiratta/Desktop/attendance/src/services/backup_service.js)).
- **Description:** The automated backup process creates an inventory manifest of S3 photo objects (`garage/photos_manifest.json`) but does not stream raw image binaries into the tarball to prevent ballooning backup file size and running out of server disk space.
- **Evidence:** `backup_service.js#L273`: bundles `photos_manifest.json` containing keys and digests.
- **Impact:** If the Garage S3 object store experiences catastrophic data loss, the backup archive cannot restore image files on its own.
- **Recommended Correction:** Establish bucket-level cross-region replication or a daily S3 sync job to offsite storage.
- **Testing Required:** Run disaster recovery drill with an empty S3 bucket and document restoration boundaries.

---

### RISK-09: EMS SQLite Source Path Mismatch in `backup_service.js`
- **Severity:** Medium
- **Affected Module:** Automated Backup Engine ([`src/services/backup_service.js`](file:///Users/vanimendiratta/Desktop/attendance/src/services/backup_service.js#L237)).
- **Description:** `backup_service.js` checks for `ems/server/database/ems.db` instead of the actual SQLite file location `ems/data/ems.sqlite`.
- **Evidence:** Line 237: `path.join(this.rootDir, 'ems', 'server', 'database', 'ems.db')`.
- **Impact:** Nightly backup tarballs omit the EMS SQLite database because `hasEmsDb` evaluates to `false`.
- **Recommended Correction:** Update path in `backup_service.js` to `path.join(this.rootDir, 'ems', 'data', 'ems.sqlite')`.
- **Testing Required:** Trigger backup and verify `sqlite/ems.sqlite` is present inside the unpacked archive.

---

### RISK-10: Lack of Automated Concurrency Load-Testing Suite
- **Severity:** Low / Operational
- **Affected Module:** Quality Assurance & Performance ([`docs/full-project-audit/12_PERFORMANCE_AND_SCALABILITY.md`](file:///Users/vanimendiratta/Desktop/attendance/docs/full-project-audit/12_PERFORMANCE_AND_SCALABILITY.md)).
- **Description:** Capacity claims of 1,000 active staff and 4,000 daily punches are theoretical architectural calculations without empirical k6, Artillery, or Autocannon test scripts.
- **Evidence:** Codebase scan reveals 0 load-test scripts.
- **Impact:** Unknown degradation profile under extreme simultaneous morning check-in spikes (e.g., 200 punches in 30 seconds).
- **Recommended Correction:** Create automated k6 or Autocannon scripts in `scripts/load_test/`.
- **Testing Required:** Execute load test against staging instance with 100 concurrent virtual users.

