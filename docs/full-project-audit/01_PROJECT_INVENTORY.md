# 01 — Project & Dependency Inventory

**Project:** AIIMS CDER Fieldworker Attendance & Enterprise Management System (EMS)  
**Workspace:** `/Users/vanimendiratta/Desktop/attendance`  
**Repository:** `vanimendiratta/attendance-fieldworkers-aiims`  

---

## 1. Directory Structure Overview

The project is structured into a root multi-tenant Attendance application and an integrated EMS sub-module.

```
/Users/vanimendiratta/Desktop/attendance
├── .env.example                     # Environment template with all required keys
├── ADMIN_2FA_SECURITY_AUDIT.md      # Security audit report for Admin 2FA
├── GPS_ACCURACY_AND_FIELD_SITE_AUDIT.md # Geolocation verification audit report
├── SESSION_LOGOUT_AND_EXPIRY_AUDIT.md   # Session timeout and logout audit report
├── api/
│   └── index.js                     # Vercel serverless adapter exporting server.js
├── backups/                         # Local backup target directory (.enc.tar.gz archives)
├── deployment/
│   ├── attendance.service           # systemd unit definition for Linux VM
│   ├── backup.sh                    # Automated shell script for Linux cron jobs
│   ├── healthcheck.sh               # Local monitoring probe script
│   └── nginx-attendance.conf        # Production Nginx reverse-proxy configuration
├── docs/                            # Operational documentation and technical audits
│   ├── BACKUP_AND_DISASTER_RECOVERY.md
│   ├── BIOMETRIC_SECURITY.md
│   ├── HOTEL_GPS_VERIFICATION.md
│   ├── SECURE_SIGNUP_AND_LOGIN.md
│   ├── deployment/                  # Production runbooks and checklists
│   ├── ems/                         # EMS-specific specifications and handovers
│   ├── full-project-audit/          # Complete 20-part audit documentation suite
│   ├── security/                    # Pre-Tenable and OWASP assessment reports
│   └── testing/                     # Historical QA runs and remediation records
├── ems/                             # Integrated Employee Management System
│   ├── package.json                 # EMS standalone dependency manifest
│   ├── public/                      # EMS UI assets (HTML, CSS, JS)
│   ├── server/                      # EMS controllers, services, database & routes
│   └── tests/                       # 4 native EMS test suites (22 tests)
├── netlify.toml                     # Netlify static frontend configuration & proxy
├── package.json                     # Root Node.js project manifest & scripts
├── public/                          # Production frontend assets (HTML, CSS, JS)
│   ├── admin.html / admin.js        # Admin Operations Portal
│   ├── index.html / app.js          # Fieldworker Attendance Portal
│   ├── ems_client.js                # Integrated EMS interface inside Admin portal
│   ├── session_timeout.js           # Shared 30-min sliding inactivity manager
│   ├── validation_helper.js         # Client-side input validation suite
│   └── searchable_select.js         # Accessible searchable dropdown component
├── scripts/                         # Build, lint, test, seed, and maintenance tools
│   ├── backup_service.js            # CLI backup generator
│   ├── build.js                     # Production asset verification script
│   ├── lint.js                      # Custom zero-emoji & syntax verification scanner
│   ├── seed.js                      # Database master seeding script
│   ├── supabase-keepalive.js        # Automated Supabase project keep-alive probe
│   ├── test_all.js                  # Master test runner (executes 32 test suites)
│   └── verify_and_restore_backup.js # Backup archive decryptor & verification runner
├── src/                             # Core backend application layer
│   ├── data/                        # India States & Districts mapping dictionary
│   ├── db/                          # Database connection pool & dynamic schema sync
│   ├── middleware/                  # Security headers, CSRF, validation, auth
│   ├── routes/                      # Main API route definitions (90 routes)
│   ├── services/                    # Domain logic (attendance, geo, storage, 2FA)
│   ├── utils/                       # Standardized API response formatters
│   └── validation/                  # Zod request validation schemas
├── storage/                         # Local filesystem storage fallback target
├── supabase/
│   └── migrations/                  # 12 sequential PostgreSQL SQL migrations
├── test/                            # 32 integration & unit test suites
├── uploads/                         # Active photo upload directory (checkins/checkouts)
└── vercel.json                      # Vercel serverless deployment specification
```

---

## 2. Technology Stack & Runtime Profile

- **Runtime:** Node.js (Engine: `>=22.0.0`, verified running on Node v23.8.0 / Darwin ARM64).
- **Package Manager:** npm (Engine: `>=10.0.0`).
- **Web Application Framework:** Express v5.2.1 (modern Express with native async error handling).
- **Primary Database Engine:** PostgreSQL 16+ via `pg` connection pool (optimized for serverless and long-lived Node processes).
- **Secondary Database Engine:** SQLite 3 via `better-sqlite3` v11.8.1 (used for EMS dynamic rule engine and ledger).
- **Object Storage Client:** AWS SDK for JavaScript v3 (`@aws-sdk/client-s3` and `@aws-sdk/s3-request-presigner`).
- **Image Processing Engine:** Sharp v0.35.5 (libvips C-bindings).
- **Cryptography & Security:** Native Node.js `crypto` module (TOTP, AES-256-GCM, Scrypt, HMAC-SHA1).
- **Validation Engine:** Zod v4.6.7 (strict request body, query, and param parsing).

---

## 3. Comprehensive Dependency Analysis

### A. Root Application Dependencies (`package.json`)

| Dependency | Declared Version | Purpose | Where Used | Security Sensitive? | Actual Usage Status | Notes / Security Audit |
|---|---|---|---|---|---|---|
| `@aws-sdk/client-s3` | `^3.1164.0` | Object storage client | [`src/services/garage_storage_service.js`](file:///Users/vanimendiratta/Desktop/attendance/src/services/garage_storage_service.js) | Yes (Credentials & S3 data) | **Active** | Uses AWS SDK v3 modular imports to minimize memory footprint. Verified S3 compatibility with Garage. |
| `@aws-sdk/s3-request-presigner` | `^3.1164.0` | Generates signed URLs for secure image access | [`src/services/garage_storage_service.js`](file:///Users/vanimendiratta/Desktop/attendance/src/services/garage_storage_service.js) | Yes (Temporal authorization) | **Active** | Generates temporary 15-minute presigned URLs (`GetObjectCommand`). Prevents public bucket exposure. |
| `bcryptjs` | `^2.4.3` | Password hashing for legacy/EMS | [`ems/server/services/AuthService.js`](file:///Users/vanimendiratta/Desktop/attendance/ems/server/services/AuthService.js) | Yes (Credential hashing) | **Active** | Used in EMS. Attendance root uses native `crypto.scryptSync`. No vulnerabilities identified. |
| `better-sqlite3` | `^11.8.1` | Embedded synchronous SQLite driver | [`ems/server/database/db.js`](file:///Users/vanimendiratta/Desktop/attendance/ems/server/database/db.js) | Yes (Direct SQL execution) | **Active** | Powers EMS leave rule calculations and transactional ledgers. Compiled natively without issues. |
| `body-parser` | `^2.3.2` | HTTP body parsing middleware | [`server.js`](file:///Users/vanimendiratta/Desktop/attendance/server.js) | Low | **Active** | Handles URL-encoded and JSON request payloads up to 20MB. |
| `cookie-parser` | `^1.4.7` | Parses cookie headers into `req.cookies` | [`server.js`](file:///Users/vanimendiratta/Desktop/attendance/server.js), [`src/middleware/auth_middleware.js`](file:///Users/vanimendiratta/Desktop/attendance/src/middleware/auth_middleware.js) | Yes (Session extraction) | **Active** | Extracts `attendance_session` cookie for browser-based session verification. |
| `cors` | `^2.8.6` | Cross-Origin Resource Sharing control | [`server.js`](file:///Users/vanimendiratta/Desktop/attendance/server.js) | Yes (Origin protection) | **Active** | Whitelists Netlify production frontend and localhost. Rejects unauthorized origins with HTTP 403. |
| `dotenv` | `^17.4.2` | Loads environment variables from `.env` | [`server.js`](file:///Users/vanimendiratta/Desktop/attendance/server.js) | Yes (Secret loading) | **Active** | Standard configuration management. |
| `express` | `^5.2.1` | Core HTTP routing and middleware framework | Throughout `server.js` and `src/routes/` | Yes (Application surface) | **Active** | Express 5 offers native async error catching, preventing uncaught promise rejections from crashing the process. |
| `jsonwebtoken` | `^9.0.2` | Signs and verifies JWT tokens for EMS | [`ems/server/services/AuthService.js`](file:///Users/vanimendiratta/Desktop/attendance/ems/server/services/AuthService.js) | Yes (Token integrity) | **Active** | Uses HS256 with strict expiration. Verifies `JWT_SECRET` strength on startup. |
| `multer` | `^2.5.0` | Multipart form data upload handler | [`src/routes/api.js`](file:///Users/vanimendiratta/Desktop/attendance/src/routes/api.js) | Yes (File upload gating) | **Active** | Memory-storage buffer mode; validates MIME types before Sharp processing. |
| `nodemailer` | `^10.2.1` | SMTP transport for automated reports | [`src/services/email_service.js`](file:///Users/vanimendiratta/Desktop/attendance/src/services/email_service.js) | Medium (SMTP communication) | **Active** | Dispatches daily attendance CSV backups. Fails closed gracefully if SMTP credentials are unset. |
| `pg` | `^8.13.3` | PostgreSQL client with connection pool | [`src/db/database.js`](file:///Users/vanimendiratta/Desktop/attendance/src/db/database.js) | Yes (Database communication) | **Active** | Configured with parameterized queries ($1, $2), pool error listeners, and custom DATE OID parsers. |
| `sharp` | `^0.35.5` | High-performance image conversion & resizing | [`src/services/image_storage_service.js`](file:///Users/vanimendiratta/Desktop/attendance/src/services/image_storage_service.js) | Yes (Buffer processing) | **Active** | Downscales attendance photos to 1280px, converts to WebP (80% quality), auto-rotates, and strips EXIF. |
| `zod` | `^4.6.7` | Type declaration & schema validation | [`src/validation/schemas.js`](file:///Users/vanimendiratta/Desktop/attendance/src/validation/schemas.js) | Yes (Input sanitization) | **Active** | Validates API payloads across registration, login, attendance punches, and admin configurations. |

### B. DevDependencies (`package.json`)

| Dependency | Declared Version | Purpose | Usage Status | Security Impact |
|---|---|---|---|---|
| `supertest` | `^7.3.1` | HTTP assertions for API test suites | **Active** | Dev-only; used across integration tests. |
| `typescript` | `^7.0.2` | Static type checking via `tsc --noEmit` | **Active** | Dev-only; zero runtime footprint. |

---

## 4. Environment Variables Inventory

| Variable Name | Required / Optional | Purpose | Default / Fallback | Sensitivity |
|---|---|---|---|---|
| `DATABASE_URL` | **Mandatory in Prod** | PostgreSQL connection URI | None (warns in dev) | **Critical** |
| `TEST_DATABASE_URL` | Optional (Testing) | Dedicated test database URI | None (skips DB tests) | **Critical** |
| `DB_POOL_MAX` | Optional | Connection pool maximum size | `2` (prod/serverless) / `10` (dev) | Low |
| `JWT_SECRET` | **Mandatory for EMS** | Symmetric secret for signing EMS JWTs | Dev fallback string | **Critical** |
| `ADMIN_2FA_ENCRYPTION_KEY` | **Mandatory in Prod** | 64-hex char AES-256-GCM encryption key | Seed-derived fallback | **Critical** |
| `BACKUP_ENCRYPTION_KEY` | **Mandatory in Prod** | 64-hex char AES-256-CBC backup key | Seed-derived fallback | **Critical** |
| `GARAGE_ENDPOINT` | Optional | S3 API endpoint for Garage cluster | `http://127.0.0.1:3900` | Medium |
| `GARAGE_ACCESS_KEY_ID` | Optional | Garage S3 Access Key | None | **High** |
| `GARAGE_SECRET_ACCESS_KEY` | Optional | Garage S3 Secret Key | None | **Critical** |
| `GARAGE_BUCKET` | Optional | S3 bucket name for photos | `attendance-photos` | Low |
| `GARAGE_FORCE_PATH_STYLE` | Optional | Path-style S3 addressing | `true` | Low |
| `ALLOWED_ORIGINS` | Optional | CORS allowed web origins list | Netlify + localhost | Medium |
| `PORT` | Optional | HTTP server listening port | `3000` | Low |
| `NODE_ENV` | Optional | Runtime environment flag | `development` | Medium |
| `SMTP_HOST` | Optional | Outgoing SMTP host for backup emails | None | Low |
| `SMTP_PORT` | Optional | Outgoing SMTP port | `465` | Low |
| `SMTP_SECURE` | Optional | Use TLS for SMTP | `true` | Low |
| `SMTP_USER` | Optional | SMTP username | None | **High** |
| `SMTP_PASS` | Optional | SMTP password / App Password | None | **Critical** |
| `BACKUP_EMAIL_RECIPIENT` | Optional | Target email address for backup CSV | None | Medium |

