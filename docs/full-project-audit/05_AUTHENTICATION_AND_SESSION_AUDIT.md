# 05 — Authentication & Session Security Audit

**Project:** AIIMS CDER Fieldworker Attendance & Enterprise Management System (EMS)  
**Workspace:** `/Users/vanimendiratta/Desktop/attendance`  

---

## 1. Authentication Mechanisms Summary

| Method | User Target | Implementation File | Hashing / Verification | Rate Limiting | 2FA Requirement |
|---|---|---|---|---|---|
| **Employee Password** | Fieldworkers | [`src/routes/api.js`](file:///Users/vanimendiratta/Desktop/attendance/src/routes/api.js#L350) | Salted `scrypt` (16-byte salt, 64-byte key) | 5 attempts / min / IP | **None (Excluded by Design)** |
| **Employee Face Login** | Fieldworkers | [`src/routes/api.js`](file:///Users/vanimendiratta/Desktop/attendance/src/routes/api.js#L815) | 128-float Euclidean distance (<0.50) + liveness check | 5 attempts / min / IP | **None (Biometric Direct)** |
| **Admin Password** | Employer Admin | [`src/routes/api.js`](file:///Users/vanimendiratta/Desktop/attendance/src/routes/api.js#L943) | Salted `scrypt` (`authService.verifyPassword`) | 5 attempts / min / IP | **Mandatory Pre-Auth Challenge** |
| **Admin TOTP 2FA** | Employer Admin | [`src/services/totp_service.js`](file:///Users/vanimendiratta/Desktop/attendance/src/services/totp_service.js) | RFC 6238 HMAC-SHA1 + AES-256-GCM secret | 5 fails = 10m lockout | **Mandatory** |
| **Admin Recovery Code** | Employer Admin | [`src/services/totp_service.js`](file:///Users/vanimendiratta/Desktop/attendance/src/services/totp_service.js) | Salted `scrypt` hash (`admin_recovery_codes`) | 5 fails = 10m lockout | **Emergency Single-Use** |
| **EMS Staff Login** | Doctors / Staff / EMS Admin | [`ems/server/controllers/authController.js`](file:///Users/vanimendiratta/Desktop/attendance/ems/server/controllers/authController.js) | `bcryptjs` (Cost factor 10) + HS256 JWT | 10 attempts / 15m | **None (Standard Password)** |

---

## 2. Admin-Only Two-Factor Authentication (2FA) Deep Dive

### Implementation Architecture
The Admin 2FA architecture strictly enforces two-step authentication without breaking or slowing down employee mobile attendance:

```
[ POST /api/auth/employer/login ]
            │
            ▼
[ Password Verification (scrypt) ] ── (Invalid) ──► HTTP 401 Unauthorized
            │
            ▼ (Valid)
[ Check organizations.totp_enabled ]
            │
            ├─► totp_enabled == 0 (Unenrolled) ──► Check Active Session ─► Create Full Session
            │
            ▼ (totp_enabled == 1)
[ Check Account Lockout (otp_lockout_until) ] ── (Locked) ──► HTTP 429 Too Many Requests
            │
            ▼ (Not Locked)
[ Generate Pre-Auth Challenge Token ]
(crypto.randomBytes(32).toString('hex') | TTL: 5 Minutes | Used: 0)
            │
            ▼
[ Return HTTP 200 { requires_2fa: true, challenge_token } ]
(NO session token, NO attendance_session cookie, ZERO API permissions)
            │
            ▼
[ Client Prompts 6-Digit OTP from Authenticator App ]
            │
            ▼
[ POST /api/auth/employer/verify-otp { challenge_token, otp } ]
            │
            ▼
[ Validate Challenge Token in admin_preauthchallenges ]
            │
            ▼
[ Decrypt Base32 TOTP Secret (AES-256-GCM) ]
            │
            ▼
[ Evaluate totpService.verifyTotp(secret, otp, lastUsedCounter) ]
            │
            ├─► Failed / Replayed ──► Increment otp_failed_attempts
            │                         (>= 5 attempts sets lockout_until = now + 10m)
            │                         Return HTTP 401 / 429
            │
            ▼ (Valid)
[ Invalidate Challenge: UPDATE admin_preauthchallenges SET used = 1 ]
[ Update Replay Counter: totp_last_used_counter = verification.counter ]
[ Reset Failed Attempts: otp_failed_attempts = 0, otp_lockout_until = NULL ]
[ Enforce Single Active Session: reject if active admin session exists ]
[ Mint Full Admin Session in sessions Table & Issue Cookie ]
```

### Verified Security Controls:
1. **RFC 6238 Compliance:** 6-digit codes, 30-second time steps, dynamic truncation via HMAC-SHA1.
2. **Encrypted Secrets At Rest:** Encrypted using AES-256-GCM (`ADMIN_2FA_ENCRYPTION_KEY`). Stored format: 12-byte IV + 16-byte authTag + ciphertext. Plaintext is only in memory during generation and verification.
3. **Replay Attack Resistance:** Tracks `totp_last_used_counter`. Re-submitting the same code within the same 30s window is rejected.
4. **Clock-Drift Tolerance:** Checks candidate counter windows $\pm 1$ step (30 seconds) around the current Unix timestamp.
5. **Zero Access via Pre-Auth Tokens:** `admin_preauthchallenges` tokens are rejected by all `requireAuthenticatedAdmin` and `requireAuthenticatedUser` middleware (returns HTTP 401 `SESSION_INVALID`).
6. **Recovery Codes:** 8 cryptographically generated 10-character emergency backup recovery codes (`XXXXX-XXXXX`) stored as scrypt hashes. When used, `used_at` is set to `CURRENT_TIMESTAMP`, preventing code reuse.
7. **Employee Exemption:** Employees use direct password or facial biometric login (`/api/auth/employee/login`, `/face-login`). The 2FA gate applies exclusively to administrative roles.

---

## 3. Session Management & Inactivity Policy

### Intended vs Actual Policy Verification:

| Requirement | Implementation File | Verification Evidence | Status |
|---|---|---|---|
| **Authoritative 30-Min Inactivity Timeout** | [`src/services/session_service.js`](file:///Users/vanimendiratta/Desktop/attendance/src/services/session_service.js#L26) | `INACTIVITY_TIMEOUT_MS = 30 * 60 * 1000`. Backend marks session invalid if `now - last_activity >= 30 mins`. | **Verified** |
| **Sliding Window Activity Tracking** | [`src/middleware/auth_middleware.js`](file:///Users/vanimendiratta/Desktop/attendance/src/middleware/auth_middleware.js#L59) | Meaningful requests trigger `UPDATE sessions SET last_activity = now, expires_at = now + 30m`. Background requests (`x-session-touch: false`) do not update. | **Verified** |
| **Frontend Timer Synchronization** | [`public/session_timeout.js`](file:///Users/vanimendiratta/Desktop/attendance/public/session_timeout.js) | Event listeners on `mousemove`, `mousedown`, `keydown`, `touchstart`, `scroll`. Sliding 30-min timer synchronized with backend. | **Verified** |
| **Manual Logout vs Inactivity Expiration** | [`src/services/session_service.js`](file:///Users/vanimendiratta/Desktop/attendance/src/services/session_service.js#L210), [`public/session_timeout.js`](file:///Users/vanimendiratta/Desktop/attendance/public/session_timeout.js) | Manual logout sets `revocation_reason = 'LOGOUT'`. Displays standard Login modal. Inactivity expiration displays "Session Expired" alert. | **Verified** |
| **Single Active Session Per User** | [`src/services/session_service.js`](file:///Users/vanimendiratta/Desktop/attendance/src/services/session_service.js#L80), [`supabase/migrations/006_single_active_session_index.sql`](file:///Users/vanimendiratta/Desktop/attendance/supabase/migrations/006_single_active_session_index.sql) | Atomic query check before session creation and partial unique index `idx_sessions_single_active_user (user_id, session_type) WHERE is_revoked = 0`. Rejects concurrent login with HTTP 409 `ACTIVE_SESSION_EXISTS`. | **Verified** |
| **EMS Session Consistency** | [`ems/server/database/migrations/006_single_active_session_index.sql`](file:///Users/vanimendiratta/Desktop/attendance/ems/server/database/migrations/006_single_active_session_index.sql) | EMS `user_sessions` enforces matching single-active-session index and 30-min inactivity checks in `authMiddleware.js`. | **Verified** |

---

## 4. Session Invalidation & Attack Resistance

- **Session Fixation:** New random 32-byte hexadecimal session tokens (`crypto.randomBytes(32).toString('hex')`) are minted on every login. Previous tokens are invalidated.
- **Session Hijacking / CSRF:** `attendance_session` cookie is configured with `HttpOnly`, `SameSite=Lax`, and `Secure` (in production). Mutating API requests require matching CSRF header tokens.
- **Multi-Tab Concurrency:** Because session state is backed by the database and synchronized via `localStorage` session keys and `x-session-token`, multi-tab activity extends the single active session transparently across all tabs.

