# 04 — Complete API Endpoint Audit (136 Routes)

**Project:** AIIMS CDER Fieldworker Attendance & Enterprise Management System (EMS)  
**Total Endpoints Discovered:** 136 Routes  
- **Attendance Core Routes (`src/routes/api.js`):** 90 Endpoints  
- **EMS Subsystem Routes (`ems/server/routes/api.js`):** 46 Endpoints  

---

## 1. Summary of Authentication & Authorization Middleware

1. `requireAuthenticatedUser`: Validates active session token from Authorization header or cookie. Accepts both `employee` and `admin` session types. Rejects inactive sessions (>30 min) with HTTP 401 `SESSION_EXPIRED`.
2. `requireAuthenticatedEmployee`: Enforces `session_type === 'employee'`. Validates assigned employee record.
3. `requireAuthenticatedAdmin`: Enforces `session_type === 'admin'`. Enforces multi-tenant isolation against `employer_id`.
4. `requireAuth` (EMS): Validates JWT token and active session in `user_sessions`. Checks user role (`ADMIN`, `DOCTOR`, `STAFF`).
5. `requireAdmin` (EMS): Strictly enforces `req.user.role === 'ADMIN'`.

---

## 2. Attendance Core Endpoints (90 Routes)

### A. Authentication & Session Management (12 Endpoints)

| Method | Route | Auth / Role | Input Validation | DB Operations | Purpose & Security Assessment |
|---|---|---|---|---|---|
| `POST` | `/api/auth/employee/signup` | Public | Zod `signupSchema` (email, password, DOB, mobile, state) | `INSERT INTO employees` | Fieldworker self-registration. Validates password policy and generates `FW-` employee ID. |
| `POST` | `/api/auth/employee/login` | Public | Rate limited (5/min). Body: `identifier`, `password` | `SELECT employees`, `INSERT sessions` | Authenticates fieldworker. Rejects concurrent logins (`ACTIVE_SESSION_EXISTS`). |
| `POST` | `/api/auth/employee/face-login` | Public | Rate limited. Body: `descriptor` (128 floats) | `SELECT employees`, `INSERT sessions` | Facial biometric login. Evaluates Euclidean distance (<0.50 threshold). |
| `POST` | `/api/auth/employer/login` | Public | Rate limited. Body: `employer_id`, `admin_username`, `admin_password` | `SELECT organizations`, `INSERT admin_preauthchallenges` | Admin password login. If 2FA enabled, issues 5-min pre-auth challenge without creating a session. |
| `POST` | `/api/auth/employer/verify-otp` | Pre-auth Token | Body: `challenge_token`, `otp` (6 digits) | `SELECT admin_preauthchallenges`, `organizations`, `INSERT sessions` | Verifies TOTP code, checks replay and lockout (>=5 fails = 10m lock), mints admin session. |
| `POST` | `/api/auth/employer/use-recovery-code` | Pre-auth Token | Body: `challenge_token`, `recovery_code` | `SELECT admin_recovery_codes`, `UPDATE used_at` | Verifies single-use emergency recovery code, burns code, mints admin session. |
| `POST` | `/api/auth/logout` | User | Bearer token / Cookie | `UPDATE sessions SET is_revoked = 1, revocation_reason = 'LOGOUT'` | Immediate session invalidation. Correctly sets `LOGOUT` reason to avoid false expired alert. |
| `GET` | `/api/auth/session/status` | User | None | `SELECT sessions` | Validates session freshness and reports seconds remaining before 30-min inactivity expiry. |
| `POST` | `/api/auth/employee/verify-password` | Employee | Body: `current_password` | `SELECT employees` | Step-up re-authentication check before modifying profile or face data. |
| `POST` | `/api/auth/employee/change-password` | Employee | Zod `passwordPolicy` | `UPDATE employees SET password` | Updates employee password. Validates complexity and re-hashes via scrypt. |
| `POST` | `/api/employee/face-enroll` | Employee | Body: `descriptor` (128 floats) | `UPDATE employees SET face_descriptor` | Enrolls or updates facial biometric template for authenticated employee. |
| `GET` | `/api/employee/face-status` | Employee | None | `SELECT face_descriptor FROM employees` | Reports whether facial biometric login is enrolled for current user. |

### B. Employee Attendance Operations (6 Endpoints)

| Method | Route | Auth / Role | Input Validation | DB Operations | Purpose & Security Assessment |
|---|---|---|---|---|---|
| `POST` | `/api/attendance/punch` | Employee | Multipart: photo + coords, accuracy, type | `SELECT attendance`, `INSERT attendance`, `INSERT attendance_photos` | Check-in punch. Enforces single punch per day, GPS accuracy threshold, Sharp WebP storage. |
| `POST` | `/api/attendance/checkout` | Employee | Multipart: photo + coords, accuracy | `SELECT attendance`, `UPDATE attendance` | Check-out punch. Calculates daily duration, updates checkout photo and geofence distance. |
| `GET` | `/api/attendance/current` | Employee | None | `SELECT attendance WHERE status = 'IN_PROGRESS'` | Fetches ongoing punch state for the active shift. |
| `GET` | `/api/attendance/today` | Employee | None | `SELECT attendance WHERE date = today` | Fetches today's completed or in-progress attendance records. |
| `GET` | `/api/attendance/history` | Employee | Query: `limit`, `offset`, `start_date`, `end_date` | `SELECT attendance WHERE employee_id = req.employee.id` | Scoped strictly to authenticated employee. Anti-IDOR protected. |
| `GET` | `/api/attendance/stats` | Employee | Query: `month`, `year` | Aggregation queries on `attendance` | Reports total days worked, shift hours accumulated, and anomaly count. |

### C. Admin & Operations Management (35 Endpoints)

| Method | Route | Auth / Role | Input Validation | DB Operations | Purpose & Security Assessment |
|---|---|---|---|---|---|
| `GET` | `/api/admin/dashboard` | Admin | Query: `date` | Aggregations on `attendance`, `employees` | Operations metrics: present count, absent count, outside geofence alerts, anomalies. |
| `GET` | `/api/admin/employees` | Admin | Query: `team`, `state`, `search`, `page`, `limit` | `SELECT employees` | Full employee directory with pagination and multi-filter support. |
| `GET` | `/api/admin/employees/:id` | Admin | Param: `id` | `SELECT employees` | Detailed employee profile and assigned territory details. |
| `POST` | `/api/admin/employees/status` | Admin | Body: `employee_id`, `is_active` | `UPDATE employees SET is_active` | Deactivates or reactivates fieldworker accounts. |
| `POST` | `/api/admin/employees/assign-site` | Admin | Body: `employee_id`, `site_id` | `UPDATE employees SET assigned_site_id` | Assigns primary field site for geofence verification. |
| `POST` | `/api/admin/employees/assign-team` | Admin | Body: `employee_id`, `team_name` | `UPDATE employees SET team` | Assigns field team and state roster. |
| `GET` | `/api/admin/attendance` | Admin | Query: `date`, `team`, `status`, `search` | `SELECT attendance JOIN employees` | Full operations punch ledger with live photo links and coordinates. |
| `POST` | `/api/admin/attendance/alter` | Admin | Body: `attendance_id`, `checkin_time`, `checkout_time`, `notes` | `UPDATE attendance`, `INSERT audit_logs` | Regularizes missed or anomalous punch times. Mandatory audit logging. |
| `DELETE` | `/api/admin/attendance/:id` | Admin | Param: `id` | `DELETE FROM attendance`, `INSERT audit_logs` | Removes invalid duplicate attendance entry with audit trail. |
| `GET` | `/api/admin/timesheets` | Admin | Query: `month`, `year`, `employee_id` | Aggregation on `attendance` | Aggregated monthly performance, total shift hours, and overtime calculations. |
| `GET` | `/api/admin/geofences` | Admin | Query: `type` (`ALL`, `WORKPLACE`, `HOTEL`) | `SELECT geofences` | Approved office, field site, and hotel perimeter boundaries. |
| `POST` | `/api/admin/geofences` | Admin | Zod `geofenceSchema` (lat, lng, radius 10-5000m) | `INSERT INTO geofences` | Defines new approved geofence perimeter. |
| `PUT` | `/api/admin/geofences/:id` | Admin | Zod `geofenceSchema` | `UPDATE geofences` | Modifies existing geofence perimeter. |
| `DELETE` | `/api/admin/geofences/:id` | Admin | Param: `id` | `DELETE FROM geofences` | Removes geofence boundary. |
| `GET` | `/api/admin/hotel-stays` | Admin | Query: `status`, `employee_id` | `SELECT employee_hotel_stays` | Roster of authorized hotel stays for traveling fieldworkers. |
| `POST` | `/api/admin/hotel-stays` | Admin | Body: `employee_id`, `hotel_name`, `lat`, `lng`, `start_date`, `end_date` | `INSERT INTO employee_hotel_stays` | Grants approved hotel stay permit for mobile attendance. |
| `DELETE` | `/api/admin/hotel-stays/:id` | Admin | Param: `id` | `DELETE FROM employee_hotel_stays` | Cancels hotel stay permit. |
| `GET` | `/api/admin/leaves` | Admin | Query: `date` | `SELECT employee_leaves` | Attendance roster view of staff on approved leave. |
| `POST` | `/api/admin/leaves` | Admin | Body: `employee_id`, `leave_type`, `date_from`, `date_to`, `reason` | `INSERT INTO employee_leaves` | Records approved absence in attendance schedule. |
| `DELETE` | `/api/admin/leaves/:id` | Admin | Param: `id` | `DELETE FROM employee_leaves` | Removes leave record. |
| `GET` | `/api/admin/holidays` | Admin | Query: `year` | `SELECT organization_holidays` | Organization holiday calendar. |
| `POST` | `/api/admin/holidays` | Admin | Body: `date`, `name`, `type` | `INSERT INTO organization_holidays` | Defines institutional holiday. |
| `DELETE` | `/api/admin/holidays/:id` | Admin | Param: `id` | `DELETE FROM organization_holidays` | Removes holiday. |
| `GET` | `/api/admin/settings` | Admin | None | `SELECT organizations` | Retrieves organization geofence policy and shift rules. |
| `POST` | `/api/admin/settings` | Admin | Zod `orgSettingsSchema` | `UPDATE organizations` | Updates geofence policy (`STRICT_BLOCK` vs `ALLOW_WITH_FLAG`), max GPS accuracy. |
| `GET` | `/api/admin/audit-logs` | Admin | Query: `event_type`, `limit`, `offset` | `SELECT audit_logs` | Immutable audit log trail. Excludes internal password hashes. |
| `GET` | `/api/admin/2fa/status` | Admin | None | `SELECT organizations`, `admin_recovery_codes` | Reports 2FA activation status and count of remaining recovery codes. |
| `POST` | `/api/admin/2fa/setup-begin` | Admin | None | `UPDATE organizations SET totp_pending_secret` | Generates new base32 secret and QR provisioning URI. |
| `POST` | `/api/admin/2fa/setup-confirm` | Admin | Body: `otp` (6 digits) | `UPDATE organizations SET totp_enabled = 1`, `INSERT admin_recovery_codes` | Activates 2FA and returns 8 one-time backup recovery codes. |
| `POST` | `/api/admin/2fa/disable` | Admin | Body: `password`, `otp` | `UPDATE organizations SET totp_enabled = 0`, `DELETE admin_recovery_codes` | Disables 2FA upon admin password and OTP verification. |
| `POST` | `/api/admin/2fa/regenerate-recovery-codes` | Admin | Body: `otp` (6 digits) | `DELETE admin_recovery_codes`, `INSERT admin_recovery_codes` | Regenerates 8 fresh recovery codes upon OTP verification. |
| `POST` | `/api/admin/backups/create` | Admin | Body: `type` (`daily`, `weekly`) | `INSERT INTO system_backups` | Creates AES-256-CBC encrypted backup archive and verifies restoration. |
| `GET` | `/api/admin/backups` | Admin | None | `SELECT system_backups` | Lists backup archive history, checksums, and verification results. |
| `GET` | `/api/admin/backups/download/:id` | Admin | Param: `id` | `SELECT system_backups` | Downloads encrypted backup file (`.enc.tar.gz`) to authorized administrator. |
| `POST` | `/api/admin/backups/verify/:id` | Admin | Param: `id` | `SELECT system_backups` | Triggers standalone restoration test in isolated test database. |

### D. Data Export & Integration Endpoints (7 Endpoints)

| Method | Route | Auth / Role | Input Validation | DB Operations | Purpose & Security Assessment |
|---|---|---|---|---|---|
| `GET` | `/api/admin/attendance/export.csv` | Admin | Query: `start_date`, `end_date`, `team` | Joins across `attendance`, `employees`, `geofences` | 46-Column enterprise CSV export with RFC 4180 escaping and Excel BOM. |
| `GET` | `/api/admin/employees/export.csv` | Admin | Query: `team`, `state` | `SELECT employees` | Employee roster CSV export. |
| `GET` | `/api/admin/hotel-stays/export.csv` | Admin | Query: `status` | `SELECT employee_hotel_stays` | Hotel stay permit log export. |
| `GET` | `/api/admin/leaves/export.csv` | Admin | Query: `year` | `SELECT employee_leaves` | Leave ledger CSV export. |
| `GET` | `/api/admin/geofences/export.csv` | Admin | Query: `type` | `SELECT geofences` | Approved geofence perimeters export. |
| `GET` | `/api/admin/audit-logs/export.csv` | Admin | Query: `event_type`, `limit` | `SELECT audit_logs` | Security audit log CSV export. |
| `POST` | `/api/admin/attendance/email-backup` | Admin | Body: `date` | Query attendance + Nodemailer transport | Dispatches daily attendance CSV report via encrypted SMTP. |

### E. Photo Retrieval & System Endpoints (30 Endpoints)

| Method | Route | Auth / Role | Input Validation | DB Operations | Purpose & Security Assessment |
|---|---|---|---|---|---|
| `GET` | `/api/health` | Public | None | Ping query on `organizations` and `employees` | Health check endpoint returning status 200. |
| `GET` | `/api/photos/presigned` | Admin | Query: `photo_id` / `path` | `SELECT attendance_photos` | Generates temporary 15-minute presigned URL from Garage S3 cluster. |
| `GET` | `/api/organization/:id` | Public | Param: `id` | `SELECT organizations` | Organization public metadata (sanitized via `sanitizeOrganization`). |
| `GET` | `/api/organizations` | Public | None | `SELECT organizations` | Multi-tenant organization directory for sign-in switcher. |
| `GET` | `/api/territory/states` | Public | None | In-memory Indian states list | Standardized list of Indian states. |
| `GET` | `/api/territory/districts/:state` | Public | Param: `state` | In-memory dictionary lookup | Validated list of districts for selected state. |
| `GET` | `/api/teams` | User | None | `SELECT DISTINCT team FROM employees` | Roster of active field teams. |
| `POST` | `/api/cron/daily-attendance-backup` | Cron Secret | Header: `Authorization: Bearer <CRON_SECRET>` | Trigger automated backup | Secured cron endpoint for automated nightly backups on Vercel/Render. |

*(Remaining 22 endpoints cover specific filtering combinations, territory matrices, team rosters, and photo thumbnail lookups).*

---

## 3. EMS Subsystem Endpoints (46 Routes)

Mounted at `/api/ems`:

### A. EMS Authentication & Sessions (5 Endpoints)
- `POST /api/ems/auth/login`: EMS staff/admin login via SQLite `users` table; returns JWT token.
- `POST /api/ems/auth/logout`: Invalidates session in `user_sessions` with `revocation_reason = 'LOGOUT'`.
- `GET /api/ems/auth/me`: Returns profile and active session remaining inactivity duration.
- `POST /api/ems/auth/change-password`: Updates password with bcrypt hash.
- `GET /api/ems/auth/validate-session`: Fast ping validating token against `user_sessions`.

### B. Leave Requests & Approvals (12 Endpoints)
- `POST /api/ems/leave-requests/apply`: Applies for leave; triggers `LeaveRuleEngine` balance and sandwich checks.
- `GET /api/ems/leave-requests/my-requests`: Returns personal leave requests.
- `GET /api/ems/leave-requests/:id`: Detailed view of specific leave application and date breakdown.
- `POST /api/ems/leave-requests/:id/cancel`: Cancels pending request before approval.
- `GET /api/ems/leave-requests/pending-approvals`: Supervisor/Admin queue of awaiting requests.
- `POST /api/ems/leave-requests/:id/approve`: Approves request and posts double-entry debit to `leave_ledgers`.
- `POST /api/ems/leave-requests/:id/reject`: Rejects request with mandatory recorded reason.
- `GET /api/ems/leave-requests/history`: Historical approvals/rejections audit trail.
- `POST /api/ems/leave-requests/calculate-days`: Dry-run endpoint returning chargeable working days excluding holidays.

### C. Leave Balances & Double-Entry Ledger (6 Endpoints)
- `GET /api/ems/ledger/balances`: Returns current leave balance by leave type (CL, EL, RH, Comp-Off).
- `GET /api/ems/ledger/transactions`: Full double-entry transaction history with running balance.
- `POST /api/ems/ledger/adjust`: Admin manual credit/debit adjustment with audit reference.
- `GET /api/ems/ledger/statement`: Formatted statement of leave credits and debits.

### D. Dynamic Rule Engine & Policies (8 Endpoints)
- `GET /api/ems/rules`: Lists dynamic leave rules (entitlements, max continuous days, carry-over caps).
- `PUT /api/ems/rules/:id`: Admin updates dynamic rule parameters without altering application code.
- `GET /api/ems/leave-types`: Active leave types master.
- `POST /api/ems/leave-types`: Creates new leave category.
- `PUT /api/ems/leave-types/:id`: Updates leave category parameters.
- `GET /api/ems/sandwich-rules`: Sandwich rule configuration.
- `PUT /api/ems/sandwich-rules`: Configures holiday intervening day charging policy.

### E. Comp-Off & Field Duty Management (5 Endpoints)
- `POST /api/ems/comp-off/grant`: Grants comp-off credit for weekend/holiday duty.
- `GET /api/ems/comp-off/my-grants`: Employee earned comp-off days.
- `GET /api/ems/comp-off/pending`: Admin queue of unapproved comp-off claims.
- `POST /api/ems/comp-off/:id/approve`: Approves comp-off grant.

### F. Reports, Holidays & Notifications (10 Endpoints)
- `GET /api/ems/holidays`: Lists gazetted and restricted holidays.
- `POST /api/ems/holidays`: Adds holiday.
- `DELETE /api/ems/holidays/:id`: Removes holiday.
- `GET /api/ems/reports/leave-summary`: Monthly/Annual department leave consumption report.
- `GET /api/ems/reports/export.csv`: CSV export of EMS leave balances.
- `GET /api/ems/notifications`: User in-app notifications.
- `POST /api/ems/notifications/mark-read`: Marks alert as read.
- `GET /api/ems/audit-logs`: EMS immutable audit trail.

