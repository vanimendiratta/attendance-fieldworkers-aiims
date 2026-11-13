# 18 — Master Production Readiness Checklist

**Project:** AIIMS CDER Fieldworker Attendance & Enterprise Management System (EMS)  
**Workspace:** `/Users/vanimendiratta/Desktop/attendance`  

---

## 1. Authentication & Identity Gates

- [x] **Scrypt Password Hashing:** Salted `scryptSync` (16-byte random salt, 64-byte derived key).
- [x] **Constant-Time Verification:** `crypto.timingSafeEqual` prevents timing side-channels.
- [x] **Password Complexity Policy:** 8+ chars, uppercase, lowercase, numeric digit, special char.
- [x] **Mandatory Admin 2FA (RFC 6238 TOTP):** Google/Microsoft Authenticator compatible.
- [x] **Encrypted TOTP Secrets:** AES-256-GCM encryption at rest for all 2FA keys.
- [x] **TOTP Replay Defense:** `totp_last_used_counter` prevents code replay attacks.
- [x] **Admin Account Lockout:** 5 consecutive failed OTP attempts trigger 10-minute lockout.
- [x] **One-Time Recovery Codes:** 8 cryptographically hashed emergency codes (`XXXXX-XXXXX`).
- [x] **Pre-Auth Challenge Isolation:** 5-minute pre-auth tokens grant zero access to protected APIs.
- [x] **Employee 2FA Segregation:** Fieldworkers use direct password/biometric login without 2FA friction.
- [x] **Biometric Face Login:** Euclidean distance matching (<0.50) with anti-spoof liveness check.

---

## 2. Session Security & Inactivity Protocol

- [x] **Authoritative 30-Minute Inactivity Timeout:** Backend `verifySessionState` invalidates expired sessions.
- [x] **Sliding Window Activity Tracking:** Meaningful requests touch session; background requests do not.
- [x] **Frontend Inactivity Timer Sync:** `session_timeout.js` synchronizes DOM listeners with backend expiry.
- [x] **Manual Logout Invalidation:** Explicit `revocation_reason = 'LOGOUT'`, shows Login modal.
- [x] **Inactivity Alert Distinction:** Displays "Session Expired" alert exclusively on timeout.
- [x] **Single-Active-Session Concurrency:** Enforced atomically via partial unique database index.
- [x] **Cross-Subsystem Consistency:** EMS `user_sessions` and Attendance `sessions` enforce matching rules.

---

## 3. Geolocation & Geofencing Integrity

- [x] **High-Accuracy Geolocation:** HTML5 API configured with `enableHighAccuracy: true`.
- [x] **Stale Cache Rejection:** `maximumAge: 0` forces fresh device satellite acquisition.
- [x] **Accuracy Threshold Enforcement:** Rejects coordinates with accuracy > `max_gps_accuracy_m`.
- [x] **Haversine Distance Calculation:** Server-side Great-Circle distance evaluation.
- [x] **Field-Site Detection Hierarchy:** Evaluates assigned site $\to$ secondary permitted sites $\to$ hotel permits.
- [x] **Enforcement Policy:** Supports `STRICT_BLOCK` (403) and `ALLOW_WITH_FLAG` (audit alert).
- [x] **Hotel Stay Geofence Verification:** Matches mobile attendance against authorized hotel permits.

---

## 4. Photo Processing & Garage S3 Storage

- [x] **Sharp WebP Pipeline:** Constrains dimensions to 1280px max, converts to WebP (80% quality).
- [x] **EXIF Metadata Stripping:** Eliminates sensitive device and location metadata from image bytes.
- [x] **SHA-256 Cryptographic Hash:** Recorded in database for tamper verification and deduplication.
- [x] **Garage S3 Cluster Integration:** Uses AWS SDK v3 with path-style addressing.
- [x] **Zero Public Bucket Access:** Bucket is fully private.
- [x] **Presigned URL Retrieval (Anti-IDOR):** 15-minute temporary signed URLs issued only after admin auth.
- [x] **Hybrid Disk Fallback:** Graceful fallback to `./storage/` during local offline testing.

---

## 5. Three-Tier Validation Suite

- [x] **Tier 1 Client-Side Validation:** `validation_helper.js` handles real-time regex and loading states.
- [x] **Tier 2 Server-Side Validation:** Zod v4 schemas enforce types, ranges, regex, and bounds on all endpoints.
- [x] **Tier 3 Database Constraints:** `NOT NULL`, `CHECK`, `UNIQUE`, and `FOREIGN KEY` constraints.
- [x] **Single Punch Per Day Enforcement:** Rejects duplicate check-in punches on the same calendar day.
- [x] **Sequential Check-Out Enforcement:** Requires existing in-progress check-in.
- [x] **Indian States & Districts Dictionary:** Restricts state and district selections to official mappings.

---

## 6. Automated Backup & Disaster Recovery

- [x] **Automated Nightly Full Backups:** Schedules complete multi-database backup at 23:55 local time.
- [x] **Weekly Downloadable Verified Packages:** Available to authorized administrators.
- [x] **Dual-Database Inclusion:** Dumps PostgreSQL schema/tables and copies SQLite `ems.sqlite`.
- [x] **S3 Object Manifest Inventory:** Records all Garage S3 photos and SHA-256 checksums.
- [x] **AES-256-CBC Encryption:** Encrypts archives at rest before saving to `backups/`.
- [x] **Automated Restoration Verification:** Decrypts and tests restoration in isolated DB before logging success.
- [x] **Retention Policy:** 30-day automated pruning of aged backup files.

---

## 7. Security Hardening & HTTP Headers

- [x] **Enterprise Security Headers:** HSTS (1 yr), CSP, X-Frame-Options (DENY), X-Content-Type-Options.
- [x] **CORS Protection:** Whitelists Netlify production frontend, Render domain, and localhost.
- [x] **CSRF Protection:** Validates custom request headers on mutating HTTP verbs.
- [x] **Error Masking:** Generic error codes returned in production; stack traces suppressed.
- [x] **Tenant Isolation:** Enforces multi-tenant query separation by `employer_id`.
- [x] **Immutable Security Audit Log:** Records administrative actions, timesheet overrides, and 2FA events.

---

## 8. Code Quality & Test Verification

- [x] **Syntax Validation:** 73 JavaScript files compile cleanly with 0 errors.
- [x] **Informal Symbols Scanner:** 18 UI assets scanned with 0 emojis or informal symbols.
- [x] **Static Type Checking:** `npx tsc --noEmit` verified with 0 errors.
- [x] **Root Test Suite:** 32 test suites execute via `scripts/test_all.js` with **32 PASSED | 0 FAILED**.
- [x] **EMS Test Suite:** 4 native test suites execute via `npm test` in `ems/` with **22 PASSED | 0 FAILED**.

