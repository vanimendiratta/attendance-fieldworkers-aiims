# Session Expiration vs Manual Logout Architecture Audit

**Project:** AIIMS CDER Attendance + EMS  
**Workspace:** `/Users/vanimendiratta/Desktop/attendance`  
**Date:** November 2026  
**Auditor:** Senior Authentication and Session Management Architecture Team  

---

## 1. Executive Summary & Root Cause Analysis

### The Underlying Issue
Prior to this remediation, manual user logout and automatic inactivity expiration were coupled and conflated across both client-side and server-side components:

1. **Client-Side Conflation in `SessionTimeoutManager`:**
   - In `public/session_timeout.js`, the method `triggerSessionExpiration(reason)` was invoked for both inactivity timeouts and manual logout events (`reason === 'logout'`).
   - When an employee clicked "Logout" in `public/app.js` or an administrator clicked "Logout" in `public/admin.js`, both handlers invoked `window.SessionTimeoutManager.expireNow('logout')`.
   - `triggerSessionExpiration` unconditionally injected the in-app modal `#cder-session-expired-modal` with title **"Session Expired"** into the DOM, showing the message *"You have logged out in another tab"* or *"Your session expired due to inactivity"*.
   - Concurrently, `app.js` and `admin.js` opened their respective login modals (`DOM.loginModal.classList.add('active')` / `showAdminLoginModal()`), causing **both the Login popup and the Session Expired popup to appear simultaneously**.

2. **Cross-Tab Synchronization False Positive:**
   - When a user logged out, a `storage` event with key `attendance_session_logout_event` was broadcast to other browser tabs.
   - The receiving tabs listened on this key and executed `triggerSessionExpiration('logout')`, forcing the Session Expired modal to pop up in all other tabs even though the user intentionally clicked Logout.

3. **Indiscriminate HTTP 401 Error Handling:**
   - Backend auth middleware (`src/middleware/auth_middleware.js` and `ems/server/middleware/authMiddleware.js`) returned `code: 'SESSION_EXPIRED'` indiscriminately for all unauthenticated or invalid session cases, including:
     - Missing tokens (`UNAUTHENTICATED`)
     - Revoked sessions resulting from manual logout (`SESSION_INVALID`)
     - Fabricated or tampered tokens (`SESSION_INVALID`)
   - Client wrappers such as `adminFetch()` caught HTTP 401 and displayed `SessionTimeoutManager.showExpiredModal()` for *every* 401 response without inspecting explicit backend error codes.

---

## 2. Architectural Session Lifecycle: Manual Logout vs Automatic Expiration

| Lifecycle Dimension | Manual Logout | Automatic Inactivity Expiration |
| :--- | :--- | :--- |
| **Trigger Origin** | Intentional user action (clicks "Logout" button) | Unattended idle client exceeding **30 minutes (1,800,000 ms)** |
| **Backend State** | Session marked `is_revoked = 1, revocation_reason = 'LOGOUT'` | Session marked `is_revoked = 1, revocation_reason = 'INACTIVITY'` |
| **API Response Code** | HTTP 200 `{ success: true, code: 'LOGOUT_SUCCESS' }` | Subsequent requests return HTTP 401 `{ code: 'SESSION_EXPIRED' }` |
| **Subsequent API Calls** | Return HTTP 401 `{ code: 'SESSION_INVALID' }` | Return HTTP 401 `{ code: 'SESSION_EXPIRED' }` |
| **Client Local Storage** | Clears tokens, user data, and `LAST_ACTIVE` timestamp | Clears tokens, user data, and `LAST_ACTIVE` timestamp |
| **Cross-Tab Broadcast** | Broadcasts `STORAGE_KEYS.LOGOUT_EVENT` | Broadcasts `STORAGE_KEYS.EXPIRE_EVENT` |
| **Other Open Tabs** | Clear session, close protected views, show normal Login | Clear session, close protected views, show Session Expired modal |
| **In-App Modal Display** | **NEVER** displays Session Expired modal; shows Login popup directly | **Displays Session Expired modal** requiring re-authentication |
| **Sliding Window** | N/A (Session terminated) | Active user interaction (`mousemove`, `keydown`, `click`, etc.) slides window +30 mins |

---

## 3. Backend Changes

### A. Database Migration: `revocation_reason`
- **Migration `011_session_revocation_reason.sql`**: Added `revocation_reason VARCHAR(64)` column and index `idx_sessions_revocation_reason ON sessions (is_revoked, revocation_reason)` to the PostgreSQL `sessions` table.
- Added automatic column migration to SQLite `user_sessions` table in `ems/server/database/db.js` and `ems/server/database/migrations/007_user_sessions_revocation_reason.sql`.

### B. Session Service (`src/services/session_service.js` & `ems/server/services/AuthService.js`)
- **`verifySessionState(token, options)`**:
  - Validates session state against the authoritative server clock and 30-minute inactivity limit.
  - Distinguishes three authoritative states:
    1. `VALID`: Session active and elapsed inactivity $< 30$ minutes. If `options.touch !== false`, slides expiration window: `last_activity = now, expires_at = now + 30m`.
    2. `SESSION_EXPIRED`: Elapsed inactivity $\ge 30$ minutes or `revocation_reason === 'INACTIVITY'`. Revokes session in DB with reason `INACTIVITY`.
    3. `SESSION_INVALID`: Session revoked via `LOGOUT`, tampered, non-existent, or corrupted.
- **`revokeSession(token, reason = 'LOGOUT')`**:
  - Stores explicit revocation reason (`'LOGOUT'`, `'INACTIVITY'`, `'CREDENTIAL_CHANGE'`).
- **`lookupSession(token)`**:
  - Safe inspection helper for capturing employee and organization identifiers during logout audit logging before revocation.

### C. Authentication Middleware (`src/middleware/auth_middleware.js` & `ems/server/middleware/authMiddleware.js`)
- Audited `requireAuthenticatedEmployee`, `requireAuthenticatedAdmin`, and `requireAuthenticatedUser`:
  - When token is missing $\rightarrow$ returns HTTP 401 with `code: 'UNAUTHENTICATED'`.
  - When session is revoked via logout or invalid $\rightarrow$ returns HTTP 401 with `code: 'SESSION_INVALID'`.
  - When session has expired due to 30 minutes of inactivity $\rightarrow$ returns HTTP 401 with `code: 'SESSION_EXPIRED'`.
- Background request safety:
  - Background polling or sync requests sending `X-Background-Request: true` or `X-Session-Touch: false` do not slide or touch the session's `last_activity`.

### D. Logout & Status Routes (`src/routes/api.js` & `ems/server/controllers/authController.js`)
- `POST /api/auth/logout`:
  - Revokes session with `reason = 'LOGOUT'`.
  - Clears `attendance_session` cookie (`Max-Age=0`).
  - Emits HTTP 200 `{ success: true, message: 'Logged out successfully.', code: 'LOGOUT_SUCCESS' }`.
- `GET /api/auth/session/status`:
  - Returns `{ success: true, authenticated: true, sessionType, userId, expiresAt, lastActivity, code: 'SESSION_VALID' }`.

---

## 4. Frontend Changes

### A. Session Timeout Manager (`public/session_timeout.js`)
1. **Separation of Events:**
   - Separated `STORAGE_KEYS.LOGOUT_EVENT` and `STORAGE_KEYS.EXPIRE_EVENT`.
   - Introduced `handleManualLogout()`:
     - Resets `isExpiredState = false`.
     - Clears local storage auth tokens (`apex_employee_session`, `apex_employer_admin_session`, `ems_token`, `ems_user`, `attendance_session_last_active`).
     - Removes any existing `#cder-session-expired-modal` from the DOM.
     - Broadcasts `LOGOUT_EVENT` to other tabs.
     - Invokes `currentConfig.onLogout` callback to render the normal Login popup.
     - **Guarantees that the Session Expired modal is NEVER displayed.**
2. **Backward-Compatible `expireNow(reason)`:**
   - Routed `expireNow('logout')` directly to `handleManualLogout()`.
3. **Multi-Tab Listener:**
   - `e.key === STORAGE_KEYS.LOGOUT_EVENT` $\rightarrow$ triggers `handleManualLogout()` (closes views, shows login, no expired popup).
   - `e.key === STORAGE_KEYS.EXPIRE_EVENT` $\rightarrow$ triggers `triggerSessionExpiration('inactivity')` (shows Session Expired modal).
   - `e.key === STORAGE_KEYS.LAST_ACTIVE` $\rightarrow$ updates `lastReportedTime` to reset sliding inactivity timer across all tabs.
4. **Server Validation Interceptor:**
   - When `validateWithServer()` receives HTTP 401:
     - If `data.code === 'SESSION_EXPIRED'` $\rightarrow$ shows Session Expired modal.
     - If `data.code === 'SESSION_INVALID'` or `data.code === 'UNAUTHENTICATED'` $\rightarrow$ calls `handleManualLogout()`, displaying the login prompt cleanly.

### B. Employee Attendance Frontend (`public/app.js`)
- `DOM.btnLogoutEmployee` handler:
  - Invokes `POST /api/auth/logout`.
  - Clears employee session memory and local storage.
  - Calls `window.SessionTimeoutManager.handleManualLogout()`.
  - Activates `DOM.loginModal` in clean state.
- `setupLoggedInState`:
  - Registers both `onExpired` and `onLogout` callbacks in `SessionTimeoutManager.init`.
- `fetchCurrentAttendance`:
  - Inspects `data.code === 'SESSION_EXPIRED'` on HTTP 401 before rendering any expiration modal.

### C. Administrator Portal (`public/admin.js`)
- `handleAdminLogout`:
  - Invokes `POST /api/auth/logout`.
  - Clears `currentEmployerSession`.
  - Calls `window.SessionTimeoutManager.handleManualLogout()`.
  - Displays `showAdminLoginModal()` without any expiration popup.
- `adminFetch(url, options)`:
  - Inspects `data.code === 'SESSION_EXPIRED'`.
  - If expired due to inactivity $\rightarrow$ calls `SessionTimeoutManager.showExpiredModal()`.
  - If `SESSION_INVALID` or `UNAUTHENTICATED` $\rightarrow$ calls `showAdminLoginModal()` directly.

### D. EMS Client (`public/ems_client.js`)
- In `EmsClient.request()`:
  - Attaches `err.code = data.code`.
  - Only displays `SessionTimeoutManager.showExpiredModal()` if `res.status === 401 && data.code === 'SESSION_EXPIRED'`.

---

## 5. Attendance and EMS Compatibility

Both Attendance and EMS share unified session validation semantics:
- **Shared PostgreSQL Database**: Attendance and EMS both authenticate against the central `sessions` table.
- **Unified 30-Minute Inactivity**: Both backend services enforce identical 1,800,000 ms sliding timeouts.
- **Synchronized Cross-Tab State**: Logging out in Attendance logs out EMS tabs without displaying an expiration modal; an inactivity timeout in EMS triggers the expiration modal across all related Attendance tabs.

---

## 6. Automated Test Results

### A. Dedicated Suite: `test/session_logout_vs_expiry.test.js`
All 12 required test scenarios passed with 100% compliance:
```
🧪 Starting Session Expiration vs Manual Logout Test Suite...

  ✅ PASSED: 1. Manual logout invalidates backend session with LOGOUT_SUCCESS
  ✅ PASSED: 2. Request after manual logout yields HTTP 401 code SESSION_INVALID
  ✅ PASSED: 3. Unauthenticated request returns HTTP 401 code UNAUTHENTICATED
  ✅ PASSED: 4. Invalid token returns HTTP 401 code SESSION_INVALID
  ✅ PASSED: 5. Session remains active at 29 minutes of inactivity
  ✅ PASSED: 6. Meaningful user interaction resets/slides the inactivity timeout
  ✅ PASSED: 7. Exactly 30 minutes of inactivity expires session with SESSION_EXPIRED
  ✅ PASSED: 8. Subsequent request on expired session retains SESSION_EXPIRED code
  ✅ PASSED: 9. Background polling with non-touch headers does not extend session
  ✅ PASSED: 10. Admin session distinguishes manual logout vs inactivity expiration
  ✅ PASSED: 11. EMS authentication enforces same distinction (SESSION_INVALID vs SESSION_EXPIRED)
  ✅ PASSED: 12. requireAuthenticatedUser route rejects correctly for all auth codes

===============================================================
🎉 Session Expiration vs Manual Logout: 12 PASSED, 0 FAILED
===============================================================
```

### B. Full Repository Regression Run
```
===============================================================
🧪 RUNNING ALL 31 TEST SUITES ACROSS THE REPOSITORY
===============================================================

🎉 31 PASSED  |  0 SKIPPED  |  0 FAILED
```

- **Linter (`npm run lint`)**: Passed cleanly across 71 JavaScript files and 18 UI assets (0 syntax errors, 0 emojis).
- **TypeScript (`npx tsc --noEmit`)**: Clean typecheck (0 errors).
- **Build (`npm run build`)**: Verified production bundle.

---

## 7. Remaining Limitations & Operational Recommendations

1. **Hardware Clock Drift on Offline Clients:**
   - In rare cases where a client device's system clock is manually adjusted backward by several hours while disconnected, server timestamps remain authoritative upon the next online API request.
2. **Third-Party Browser Extensions:**
   - Certain privacy extensions that block `localStorage` access across tabs may prevent cross-tab broadcast events; each tab in that scenario relies on its own active sliding timer and focus/visibility server verification.

