# Walkthrough: Shifts Page Removal & Dedicated Individual Hotel Stay Pages

## 1. What Changed & Why

1. **Complete Removal of Fixed Shifts View**:
   - Because this attendance application is exclusively for outstation field work assignments (such as teams traveling across state territories and districts like Jammu & Kashmir), fixed office shift hours (9 AM - 5 PM) do not apply.
   - **Admin Portal**:
     - Removed `Shifts` (`#navShifts`) from the sidebar navigation.
     - Removed `<section id="viewShifts">` from the DOM.
     - Updated route mappings in `switchView` and `handleHashRoute` in `public/admin.js`.

2. **Decoupled Hotel Section from Check-In / Check-Out Punch Card**:
   - Removed the hotel selection toggle, hotel info banners, and modal launch buttons from inside the attendance card (`#cardTodayAttendance`).
   - The Check-In / Check-Out punch screen is now clean and uncluttered, focusing purely on duty modes (Field Work vs Official Transit), territory selection, live camera verification, and real-time telemetry.

3. **Dedicated Hotel Stay Page for Field Workers (`#panelHotelStay`)**:
   - Added a top segmented navigation bar on the employee portal:
     - `[ Attendance Punch ]` (`#tabNavPunch`)
     - `[ Hotel Stay ]` (`#tabNavHotel`)
   - Also integrated with the mobile bottom navigation bar (`[Punch]` and `[Hotel Stay]`).
   - **Active Lodging Status Card**:
     - Displays current active hotel name, room number, reception desk phone (with tap-to-call link), full address & landmarks, stay duration, and a 1-click **Satellite GPS Google Maps Link**.
     - Provides a **"Check Out of Hotel"** button that sends a `POST /api/employee/hotel-stay/checkout` request to complete the lodging stay when the field worker checks out.
   - **Direct Lodging Registration & Update Form**:
     - Embedded directly on the page (no pop-up modals): Hotel / Guest House Name, Room Number, Reception Phone, Full Address & Landmark, Check-in & Expected Checkout Dates, Notes, and a **"Capture Current GPS"** button to lock in the hotel's exact satellite coordinates.

4. **Dedicated Hotel Stays Page in Admin Dashboard (`#viewHotelStays`)**:
   - Replaced the Shifts section in the Admin sidebar with a dedicated **Hotel Stays** directory (`#navHotelStays`).
   - **Summary Metrics**:
     - Total Lodgings Recorded
     - Active Hotel Stays
     - Field Workers in Outstation Lodging
   - **Directory & Filters**:
     - Search by worker name, hotel name, room number, or city.
     - Filter by Stay Status (`Active Lodgings Only`, `Completed Stays`, `All Stays`).
     - Real-time Satellite Google Maps pins for every hotel location.
     - Quick **"View Timesheet"** button connecting directly to the worker's cumulative timesheet breakdown.

---

## 2. Verification & Quality Results

### Production Linter & Zero-Emoji Scanner (`scripts/lint.js`)
```
--- Running Production Linter & UI Quality Scanner ---
✓ Validated syntax across 32 JavaScript files without errors.
✓ Scanned 10 public UI assets: 0 emojis or informal symbols found.
🎉 LINT PASSED: Clean syntax, zero emojis, senior-level code quality.
```

### Git Synchronization
- **Branch**: `main`
- **Baseline Commit**: `0574af1` - `feat: remove shifts page, decouple hotel from checkin/checkout card into individual dedicated page`
- **Remote**: `origin main` (`vanimendiratta/attendance-fieldworkers-aiims`)

---

## 3. Production Security, Subpath Proxy, Geolocation & Signup Rate-Limit Updates

### Summary of Recent Changes (`2ebcbc1` through `10c244f`)

1. **Server-Side Auth Gate for Portal HTML & Scripts (`2ebcbc1`)**:
   - Split unauthenticated login pages ([public/login.html](file:///Users/vanimendiratta/Desktop/attendance/public/login.html), [public/login.js](file:///Users/vanimendiratta/Desktop/attendance/public/login.js), [public/admin-login.html](file:///Users/vanimendiratta/Desktop/attendance/public/admin-login.html), [public/admin-login.js](file:///Users/vanimendiratta/Desktop/attendance/public/admin-login.js)) from authenticated portals ([public/index.html](file:///Users/vanimendiratta/Desktop/attendance/public/index.html), [public/admin.html](file:///Users/vanimendiratta/Desktop/attendance/public/admin.html)).
   - Added session validation in [server.js](file:///Users/vanimendiratta/Desktop/attendance/server.js) with `Cache-Control: no-store` so unauthenticated users receive only login HTML and `401` on `app.js`, `admin.js`, and `ems_client.js`.

2. **Strict Security Headers & CORS Allowlist (`c335a98`)**:
   - Enforced strict CORS origin allowlisting via `isTrustedOrigin` and `Strict-Transport-Security` (HSTS) in [src/middleware/security_headers.js](file:///Users/vanimendiratta/Desktop/attendance/src/middleware/security_headers.js).
   - Configured `cors` middleware in [server.js](file:///Users/vanimendiratta/Desktop/attendance/server.js) to reject untrusted origins cleanly instead of reflecting arbitrary origins.

3. **Subpath Deployment Support (`/attdnohs/`) Coexisting with REDCap (`da2a3bf`)**:
   - Added [src/utils/base_path.js](file:///Users/vanimendiratta/Desktop/attendance/src/utils/base_path.js) and subpath middleware in [server.js](file:///Users/vanimendiratta/Desktop/attendance/server.js) supporting `APP_BASE_PATH` (`.env`) and `X-Forwarded-Prefix`, plus `HOST` bind support (`HOST=127.0.0.1`) so Apache proxies **only** `/attdnohs/` without affecting REDCap's `/` or `/api/`.
   - Added [public/base_path.js](file:///Users/vanimendiratta/Desktop/attendance/public/base_path.js) and converted HTML/CSS/JS asset links, redirects, photo URLs, CSV export URLs, and EMS portal routes ([ems/public/js/api.js](file:///Users/vanimendiratta/Desktop/attendance/ems/public/js/api.js), [ems/public/js/session_timeout.js](file:///Users/vanimendiratta/Desktop/attendance/ems/public/js/session_timeout.js)) to resolve cleanly both at root `/` and under `/attdnohs/`.
   - Scoped `attendance_session` and `XSRF-TOKEN` cookies using `getCookiePath(req)` in [src/routes/api.js](file:///Users/vanimendiratta/Desktop/attendance/src/routes/api.js) and added `https://nohs.aiims.edu.in` / `http://nohs.aiims.edu.in` to `DEFAULT_ALLOWED_ORIGINS`.

4. **Automatic CSRF Token Handling & Legacy Cookie Cleanup (`b5fbebd`)**:
   - Updated [public/base_path.js](file:///Users/vanimendiratta/Desktop/attendance/public/base_path.js) and [ems/public/js/api.js](file:///Users/vanimendiratta/Desktop/attendance/ems/public/js/api.js) to fetch `/api/csrf-token` and attach `X-CSRF-Token` automatically on non-Bearer mutating requests (with one-time refresh retry on `CSRF_TOKEN_INVALID`), and bumped script query versions (`base_path.js?v=2`).
   - Updated `setSessionCookie` in [src/routes/api.js](file:///Users/vanimendiratta/Desktop/attendance/src/routes/api.js) to purge legacy `Path=/` `attendance_session` cookies when issuing subpath cookies.
   - Aligned Origin/Referer checks in [src/middleware/csrf_middleware.js](file:///Users/vanimendiratta/Desktop/attendance/src/middleware/csrf_middleware.js) to use `isTrustedOrigin`.

5. **Adaptive Browser Geolocation Fallback & Config Endpoint Fix (`9ccacb1`, `88c98ae`, `471d50f`)**:
   - Added `acquireBrowserPosition()` in [public/app.js](file:///Users/vanimendiratta/Desktop/attendance/public/app.js) (`app.js?v=24`) to attempt high-accuracy GPS (`timeout: 6000`) and fall back automatically on timeout/unavailable errors to standard browser geolocation (`enableHighAccuracy: false`, `maximumAge: 300000`–`600000` ms within the server's 15-minute freshness window), while refreshing location asynchronously via `startGpsWatch()`.
   - Fixed `loadEmployerConfig()` in [public/app.js](file:///Users/vanimendiratta/Desktop/attendance/public/app.js) to call `/api/organization` (`data.organization`) instead of non-existent `/api/config`.
   - Added [docs/deployment/VM_OPERATIONS_AND_REDCAP_BACKUP_GUIDE.md](file:///Users/vanimendiratta/Desktop/attendance/docs/deployment/VM_OPERATIONS_AND_REDCAP_BACKUP_GUIDE.md) and regenerated [AIIMS_Attendance_Setup_Guide.pdf](file:///Users/vanimendiratta/Desktop/attendance/AIIMS_Attendance_Setup_Guide.pdf) with `https://nohs.aiims.edu.in/attdnohs/`.

6. **Per-IP Account Creation Rate Limit (`10c244f`)**:
   - Added `getClientIp(req)` (normalizing `X-Forwarded-For` and `::ffff:` IPv4-mapped addresses) and `signupCreationRateLimiter` (15-minute window, max 2 created accounts per IP) in [src/services/auth_service.js](file:///Users/vanimendiratta/Desktop/attendance/src/services/auth_service.js), serialized per IP with PostgreSQL `pg_advisory_xact_lock` plus in-memory fallback and `checkStatus()` / `rollbackLast()` helpers.
   - Enforced the 2-account/15-minute per-IP cap in `POST /api/auth/employee/signup` inside [src/routes/api.js](file:///Users/vanimendiratta/Desktop/attendance/src/routes/api.js) (returning HTTP `429` `SIGNUP_RATE_LIMIT_EXCEEDED` with `Retry-After` header, without penalizing validation or DB conflict errors).
   - Added automated verification in [test/signup_rate_limit.test.js](file:///Users/vanimendiratta/Desktop/attendance/test/signup_rate_limit.test.js).

7. **Typed `"delete"` Confirmation on Employee Profile Deletion (`d90632a`)**:
   - Extended [public/confirm_modal.js](file:///Users/vanimendiratta/Desktop/attendance/public/confirm_modal.js) (`confirm_modal.js?v=2`) and [public/tokens.css](file:///Users/vanimendiratta/Desktop/attendance/public/tokens.css) with optional `requireTypedConfirmation` input verification (`Type "delete" to permanently confirm employee deletion:`), keeping Escape/Cancel dismissal functional while the confirm action button remains locked until `"delete"` is typed.
   - Enabled `requireTypedConfirmation: 'delete'` on `handleDeleteEmployee` in [public/admin.js](file:///Users/vanimendiratta/Desktop/attendance/public/admin.js) (`admin.js?v=15`), and verified in [test/confirm_modal.test.js](file:///Users/vanimendiratta/Desktop/attendance/test/confirm_modal.test.js).

8. **Employee Check-Out Confirmation Dialog**:
   - Added a `showConfirmModal` confirmation prompt (`"Are you sure you want to check out?"`) in [public/app.js](file:///Users/vanimendiratta/Desktop/attendance/public/app.js) (`app.js?v=25`) before opening the live camera capture modal for check-out, preventing accidental shift closure.

### Verification Summary (Verified on Current Code)
- `node scripts/lint.js`
- `node test/confirm_modal.test.js` (`9/9` passing)
- `node --test test/signup_rate_limit.test.js` (`2/2` passing with in-memory DB stub)
