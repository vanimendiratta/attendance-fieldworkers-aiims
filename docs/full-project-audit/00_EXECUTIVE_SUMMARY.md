# 00 — Executive Summary & Production Readiness Assessment

**Project:** AIIMS CDER Fieldworker Attendance & Enterprise Management System (EMS)  
**Evaluator:** Technical Audit Specialist Team  
**Evaluation Date:** November 10, 2026  
**Status:** **READY FOR CONTROLLED STAGED PRODUCTION PILOT** (Subject to Final Secret Key Configuration)

---

## 1. Project Overview & Operational Mission

The AIIMS CDER Attendance & EMS application is a unified web-based workforce management and leave governance platform engineered for fieldworkers, hospital duty staff, researchers, and administrators affiliated with the Centre for Dental Education and Research (CDER) at the All India Institute of Medical Sciences (AIIMS), New Delhi.

The application serves two interconnected missions:
1. **Attendance & Field Geofencing Subsystem (`src/` & `public/`):**
   - High-precision biometric photo capture (front-facing camera) with facial descriptor matching.
   - High-accuracy HTML5 geolocation capture (`enableHighAccuracy: true`, max cached position age 0).
   - Automated field-site resolution against assigned sites, permitted secondary sites, approved hotel stays, and institutional geofences.
   - Multi-tenant employer administration, 46-column audit CSV exports, and immutable event auditing.
2. **Employee Management System (EMS) Subsystem (`ems/`):**
   - A dynamic, rule-based leave management and governance engine.
   - Double-entry transaction ledger tracking all leave credits, debits, lapses, and encashments.
   - Central Civil Services (CCS) Leave Rules implementation, pro-rata mid-year allocations, sandwich rule intervening day calculations, and compensatory off grants for field duty.

---

## 2. Overall Architectural Condition

The application demonstrates senior-level software architecture, disciplined security hardening, and rigorous test coverage. It is not an unverified prototype: it contains 136 production API endpoints, 12 database migrations in PostgreSQL, 7 migrations in SQLite, an automated 32-suite integration test runner, and a full-featured administrative operations portal.

```
┌────────────────────────────────────────────────────────────────────────┐
│                        Client Layer (Browsers)                         │
│  - Fieldworker Portal (public/index.html + app.js)                     │
│  - Admin Operations Portal (public/admin.html + admin.js)              │
│  - EMS Governance Portal (ems/public/index.html + ems_client.js)       │
└───────────────────────────────────┬────────────────────────────────────┘
                                    │ HTTPS (Bearer / Cookie Session)
                                    ▼
┌────────────────────────────────────────────────────────────────────────┐
│                        Express 5.2 Application                         │
│  - Request Context & Tracing (X-Request-Id)                            │
│  - Security Response Headers & Content-Type Spoofing Checks            │
│  - CORS Policy (Netlify / Localhost Whitelist)                         │
│  - CSRF Origin / Header Validation                                     │
│  - Sliding 30-Min Inactivity Session Middleware                        │
│  - Mandatory Admin 2FA Verification Gate                               │
└───────────────────┬────────────────────────────────┬───────────────────┘
                    │                                │
         ┌──────────┴──────────┐          ┌──────────┴──────────┐
         ▼                     ▼          ▼                     ▼
┌──────────────────┐  ┌───────────────┐ ┌───────────────┐  ┌─────────────┐
│  Attendance API  │  │ Image Storage  │ │    EMS API    │  │   Backup    │
│    (90 Routes)   │  │  (Sharp/WebP)  │ │  (46 Routes)  │  │  Scheduler  │
└────────┬─────────┘  └───────┬───────┘ └───────┬───────┘  └──────┬──────┘
         │                    │                 │                 │
         ▼                    ▼                 ▼                 ▼
┌──────────────────┐  ┌───────────────┐ ┌───────────────┐  ┌─────────────┐
│    PostgreSQL    │  │ Garage S3 /   │ │  ems.sqlite   │  │ Encrypted   │
│   (Supabase)     │  │ Local Storage │ │ (Ledger/Rules)│  │ Tarball (.enc)
└──────────────────┘  └───────────────┘ └───────────────┘  └─────────────┘
```

---

## 3. Major Architectural Strengths

1. **Mandatory Admin Two-Factor Authentication (RFC 6238 TOTP):**
   - Admin logins enforce TOTP verification via Google/Microsoft Authenticator.
   - Pre-authentication challenges issue 5-minute restricted tokens that grant **zero access** to protected APIs until verified.
   - Secrets are stored encrypted with AES-256-GCM. Replay attacks are blocked via counter tracking, and brute force is mitigated by an automatic 10-minute lockout after 5 failed attempts.
   - Employees are completely segregated from 2FA overhead.
2. **Authoritative Sliding 30-Minute Inactivity Session Engine:**
   - Both backend session verification (`verifySessionState`) and frontend listener (`session_timeout.js`) adhere strictly to the 30-minute inactivity rule.
   - Meaningful user activity resets the clock; background polling does not extend sessions.
   - Manual logout invalidates backend sessions immediately (`revocation_reason = 'LOGOUT'`), correctly triggering the login popup rather than the "Session Expired" notification.
   - Single active session per user is strictly enforced in both subsystems.
3. **Automated Enterprise Backup and Verification Engine:**
   - Automated nightly full system backups archive PostgreSQL tables, the EMS SQLite database, schema migrations, Garage S3 manifests, and application files into AES-256-CBC encrypted `.enc.tar.gz` archives.
   - SHA-256 checksums are verified before and after packaging. Every backup run includes automated isolated restore testing.
4. **Resilient Geolocation and Geofencing Logic:**
   - HTML5 Geolocation enforces high accuracy and rejects stale positions.
   - Backend Haversine calculations strictly verify reported distance against assigned field site coordinates and configured geofence policies (`STRICT_BLOCK` vs `ALLOW_WITH_FLAG`).
5. **High-Performance Image Pipeline (Sharp WebP & Garage S3):**
   - Uploaded photos are constrained to 1280px max dimensions, converted to WebP with 80% compression, auto-rotated, and stripped of metadata.
   - Storage uses AWS SDK v3 connecting to an S3-compatible Garage object storage cluster with 15-minute presigned URLs, eliminating direct public bucket exposure.
6. **Zero Emojis & Clean UI:**
   - Both frontend portals use unified SVG iconography and pass automated linting with zero informal symbols.

---

## 4. Identified Architectural Discrepancies & Risks

| ID | Category | Finding | Impact | Severity |
|---|---|---|---|---|
| **GAP-01** | Architecture | **Dual Database Architecture:** Attendance uses PostgreSQL 16 via `pg`, while EMS operates on SQLite (`ems.sqlite`). | Requires independent backup coordination and prevents cross-database SQL joins or foreign keys between employees and leave requests. | **Medium** |
| **GAP-02** | Configuration | **Fallback Secrets in Development:** Fallback encryption keys exist when `ADMIN_2FA_ENCRYPTION_KEY` or `BACKUP_ENCRYPTION_KEY` are unset. | Safe for local testing, but catastrophic if deployed to production without defining these in environment secrets. | **High** |
| **GAP-03** | Frontend/Hosting | **Netlify SPA Redirection vs Serverless API:** `netlify.toml` proxies `/api/*` to Vercel, while `server.js` is designed for direct Render or systemd execution. | Deploying to Render requires updating DNS or frontend origin pointers so requests route directly to Render. | **Medium** |
| **GAP-04** | Storage | **Local Storage Hybrid Fallback:** If Garage S3 environment variables are absent, images fall back to `./uploads/`. | In serverless or ephemeral container deployments (Render without persistent disk), local uploads would be lost on container restart unless Garage S3 is configured. | **High** |

---

## 5. Production Readiness Verdict

### **Verdict: READY FOR STAGED PILOT DEPLOYMENT**

The codebase meets high security, architectural, and quality standards:
- **Linting:** 73 JavaScript files and 18 UI assets scanned — 0 syntax errors, 0 emojis.
- **Build:** Asset pipeline and runtime dependencies verified clean.
- **TypeScript:** Type verification passes without compilation errors.
- **Test Suite:** **32/32 Test Suites Passing (100%)** covering unit, integration, concurrency, security gates, 2FA, GPS, backups, and EMS workflows.

### Mandatory Pre-Go-Live Prerequisites:
1. Provision and set the production environment secrets in Render/VM:
   - `DATABASE_URL`: Production Supabase/PostgreSQL connection string.
   - `JWT_SECRET`: High-entropy 64-character random string for EMS tokens.
   - `ADMIN_2FA_ENCRYPTION_KEY`: 64-character hex string (32 bytes) for AES-256-GCM TOTP secrets.
   - `BACKUP_ENCRYPTION_KEY`: 64-character hex string (32 bytes) for AES-256-CBC backup archives.
   - `GARAGE_ENDPOINT`, `GARAGE_ACCESS_KEY_ID`, `GARAGE_SECRET_ACCESS_KEY`, `GARAGE_BUCKET`: Valid Garage S3 cluster credentials.
2. Initialize and seed the primary organization credentials using strong passwords (`npm run seed`).
3. Ensure server clock synchronization (NTP) on host servers for accurate TOTP time-step evaluation.

