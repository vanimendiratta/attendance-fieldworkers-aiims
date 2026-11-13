# GPS Accuracy Improvement & Reliable Field-Site Detection Audit

**Project:** Attendance + EMS — AIIMS CDER Fieldworker Platform  
**Workspace:** `/Users/vanimendiratta/Desktop/attendance`  
**Date:** November 2026  
**Auditor:** Senior Geolocation & Security Engineering Team  

---

## 1. Existing Implementation Findings

Prior to this engineering phase, an end-to-end architectural audit of the GPS capture and location validation pipeline revealed several critical vulnerabilities, inaccuracies, and structural limitations:

1. **Browser Geolocation API Misconfiguration:**
   - The frontend (`public/app.js`) previously relied on standard browser geolocation calls with permissive or absent options (`enableHighAccuracy` was intermittently unset or lacked fallback management).
   - `maximumAge` was either unconstrained or defaulted to cached positions up to several minutes old, allowing stale positions to be treated as real-time punches.
   - When geolocation timed out or failed in the browser, the application previously fell back to synthetic hardcoded AIIMS coordinates (`28.5662, 77.2136`) or fabricated an artificial `±12m` accuracy value, creating false physical presence claims in audit logs.

2. **Silent Degradation & Lack of Telemetry:**
   - GPS telemetry elements in `public/index.html` were commented out (`<!-- Temporarily commented out -->`), hiding critical location accuracy, field-site assignment, and geofence indicators from employees.
   - Employees received ambiguous error toasts upon location failures without retry mechanisms or diagnostic guidance.
   - Multiple simultaneous submission clicks could trigger duplicate in-flight geolocation requests.

3. **Backend Geofence & Field-Site Gaps:**
   - The backend geofencing service was limited to generic organizational workplace centers and hotel stays (`WORKPLACE`, `HOTEL`).
   - Dedicated dynamic field sites (`FIELD_SITE`) were not first-class citizens in the geofencing domain model.
   - Attendance records did not persist field-site metadata (`field_site_id`, `field_site_distance`, `site_detection_result`, `location_provider`) for either check-in or check-out events.
   - Database schema lacked indexing on employee site assignments and attendance field-site linkages.

---

## 2. Root Causes of Inaccuracy & Incorrect Site Detection

Analysis of field operations and codebase behaviors identified four primary root causes of location discrepancies:

| Root Cause | Technical Origin | Impact on Field Attendance |
| :--- | :--- | :--- |
| **Hardware & Environmental Multipath** | Device GPS antennas in urban/indoor environments receiving reflected GNSS signals | High horizontal dilution of precision (HDOP) yielding accuracy circles between 80m and 800m. |
| **Point-in-Circle False Positives** | Evaluating location strictly as a single geometric coordinate point $(lat, lng)$ against a circular radius without accounting for uncertainty circles | When an employee is physically outside a 100m site perimeter but reports an accuracy radius of 150m, a single center point might land inside by chance, or an employee genuinely inside could be falsely flagged as outside due to antenna jitter. |
| **Stale GPS Cache & Location Spoofing** | Re-using OS-cached positions up to 10–15 minutes old; accepting arbitrary client timestamps | An employee checking in from their residence after commuting from a field site could submit a cached field coordinate. |
| **Synthetic / Fabricated Coordinates** | Fallback blocks substituting missing location readings with default AIIMS coordinates or synthetic accuracy constants | Compromised non-repudiation and data integrity in clinical field research trials. |

---

## 3. Files Changed

The following core modules and files were implemented, refactored, or enhanced:

- **New Services & Migrations:**
  - `src/services/field_site_service.js`: Comprehensive geolocation engine implementing Haversine distance, boundary overlap analysis, and 7-outcome field-site classification.
  - `supabase/migrations/010_gps_field_sites_and_accuracy.sql`: PostgreSQL DDL for employee site assignments, attendance metadata columns, and foreign key indexes.
  - `test/field_site_gps_detection.test.js`: 30+ assertion test suite covering coordinate geometry, boundary analysis, CRUD, security gates, and end-to-end punch flows.

- **Refactored Core Services & Routes:**
  - `src/services/attendance_service.js`: Integrated field-site detection into `processCheckIn` and `processCheckOut`; persisted field-site identifiers, boundary distances, and resolution outcomes.
  - `src/services/geofence_service.js`: Added support for `FIELD_SITE` geofence entity types.
  - `src/routes/api.js`: Hardened check-in/check-out input validation, added preview endpoint (`POST /api/location/detect-site`), and admin CRUD routes for field sites and employee assignment.
  - `src/db/database.js`: Added dynamic startup migration statements ensuring backward compatibility on existing SQLite and PostgreSQL instances.

- **Frontend User Experience:**
  - `public/index.html`: Restored and modernized GPS telemetry badges, interactive Retry GPS button, resolved site indicator, and real-time geofence chip.
  - `public/app.js`: Rewrote browser geolocation handler with high accuracy, timeout fallback, debounce safeguards, and live server-side boundary preview.

- **Testing Infrastructure:**
  - `test/test_helper.js`: Added migration 010 to automated schema migration and test data cleanup routines.
  - `scripts/test_all.js`: Added suite 30 (`GPS Accuracy, Intelligent Boundary Analysis & Field-Site Detection`) to the central repository test runner.

---

## 4. Frontend Changes

1. **High-Accuracy Geolocation Strategy:**
   - Geolocation calls now enforce `{ enableHighAccuracy: true, timeout: 12000, maximumAge: 0 }` during active attendance punches to bypass stale OS caches.
   - Progressive fallback: If high accuracy times out on cellular/indoor connections, a single bounded retry with `{ enableHighAccuracy: false, timeout: 10000, maximumAge: 30000 }` is attempted before prompting the user.

2. **User Experience & Telemetry Controls:**
   - **Telemetry Dashboard:** Live display of current GPS accuracy (`±X m`), GPS capture timestamp, resolved field site name, distance, and geofence status (`INSIDE`, `VERIFICATION REQUIRED`, `OUTSIDE`).
   - **Manual "Retry GPS" Action:** Dedicated button enabling fieldworkers to acquire a fresh satellite fix if indoor attenuation initially yields poor accuracy.
   - **Visual Loading & Error State Feedback:** Clear user-facing alerts differentiating between Permission Denied (`code 1`), Position Unavailable (`code 2`), and Timeout (`code 3`).

3. **Protection Against Falsification & Duplicate Invocations:**
   - Complete removal of `SIMULATED_ACCURATE` mock coordinates and hardcoded fallback coordinates (`28.5662, 77.2136`).
   - `btnConfirmSubmission` explicitly aborts with user-facing warnings if GPS acquisition is in-flight or if latitude/longitude are null.

---

## 5. Backend Validation Changes

1. **Coordinate & Range Enforcement:**
   - Strict range checks: Latitude $\in [-90.0, 90.0]$, Longitude $\in [-180.0, 180.0]$.
   - Non-numeric (`NaN`) and null coordinates are immediately rejected with HTTP 400.

2. **Accuracy Circle & Spoofing Guardrails:**
   - `accuracy <= 0` or missing accuracy values are rejected (accuracy values must reflect physical meters of uncertainty reported by the hardware).
   - Any punch with reported accuracy exceeding the organization threshold (default: 150m) is categorized as `LOW_GPS_ACCURACY` and flagged or blocked according to organizational security policy.

3. **Authoritative Timestamp & Freshness Policy:**
   - Client-reported timestamps are validated against server time: timestamps older than 15 minutes or more than 5 minutes in the future are rejected.
   - For internal audit records, server-generated timestamps (`new Date().toISOString()`) remain strictly authoritative for event order and tamper prevention.

4. **Location Provider Integrity:**
   - Attendance records explicitly track `location_provider` (e.g., `browser_geolocation_high_accuracy`, `browser_geolocation_network`, `manual_override_admin`).

---

## 6. Geofence Calculation & Configuration

### Haversine Distance Implementation
Calculated using the great-circle spherical formula:
$$\Delta\sigma = 2 \arcsin \left( \sqrt{\sin^2\left(\frac{\Delta\phi}{2}\right) + \cos(\phi_1)\cos(\phi_2)\sin^2\left(\frac{\Delta\lambda}{2}\right)} \right)$$
$$d = R \cdot \Delta\sigma \quad (\text{where } R = 6,371,000 \text{ m})$$

### Boundary Overlap Analysis & Standardized Outcomes
Rather than evaluating a single point, the engine correlates the reported uncertainty radius ($r_{acc}$) with the geofence perimeter radius ($R_{geo}$):

```
       [Field Site Perimeter (R_geo)]
     /--------------------------------\
    |          + Site Center          |
    |                                 |
    |         * Employee Point        |
    |       /   \                     |
    |      ( r_acc )                  |
    |       \   /                     |
     \--------------------------------/
```

The system classifies every location capture into one of **7 standardized outcomes**:

1. `INSIDE_GEOFENCE`: Employee coordinate plus accuracy radius is unambiguously within the perimeter ($d + r_{acc} \le R_{geo}$, or $d \le R_{geo} - 25\text{m}$ with tight accuracy).
2. `LOCATION_VERIFICATION_REQUIRED`: Coordinate is near the perimeter ($|d - R_{geo}| \le 30\text{m}$) or the accuracy circle intersects the boundary. The punch is recorded with a supervisor verification flag.
3. `OUTSIDE_GEOFENCE`: Coordinate circle is unambiguously outside the boundary ($d - r_{acc} > R_{geo}$).
4. `LOW_GPS_ACCURACY`: Reported accuracy radius exceeds the maximum allowed threshold ($r_{acc} > r_{max}$).
5. `LOCATION_UNAVAILABLE`: Coordinates are missing, zero, or unresolvable by the device.
6. `SITE_NOT_CONFIGURED`: The organization has not configured active field sites or workplaces.
7. `SITE_MISMATCH`: The employee is assigned to a specific field site but attempted check-in at a different location.

---

## 7. Database Changes

### Migration `010_gps_field_sites_and_accuracy.sql`
The following columns and indexes were added to support field sites and location telemetry:

```sql
-- Employee assigned field site
ALTER TABLE employees ADD COLUMN IF NOT EXISTS assigned_site_id VARCHAR(64) REFERENCES geofences(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS idx_employees_assigned_site_id ON employees(assigned_site_id);

-- Check-in field site telemetry
ALTER TABLE attendance ADD COLUMN IF NOT EXISTS field_site_id VARCHAR(64) REFERENCES geofences(id) ON DELETE SET NULL;
ALTER TABLE attendance ADD COLUMN IF NOT EXISTS field_site_distance NUMERIC(10, 2);
ALTER TABLE attendance ADD COLUMN IF NOT EXISTS site_detection_result VARCHAR(64);
ALTER TABLE attendance ADD COLUMN IF NOT EXISTS location_provider VARCHAR(64);

-- Check-out field site telemetry
ALTER TABLE attendance ADD COLUMN IF NOT EXISTS checkout_field_site_id VARCHAR(64) REFERENCES geofences(id) ON DELETE SET NULL;
ALTER TABLE attendance ADD COLUMN IF NOT EXISTS checkout_field_site_distance NUMERIC(10, 2);
ALTER TABLE attendance ADD COLUMN IF NOT EXISTS checkout_site_detection_result VARCHAR(64);
ALTER TABLE attendance ADD COLUMN IF NOT EXISTS checkout_location_provider VARCHAR(64);

-- Query performance indexes
CREATE INDEX IF NOT EXISTS idx_attendance_field_site_id ON attendance(field_site_id);
CREATE INDEX IF NOT EXISTS idx_attendance_site_detection_result ON attendance(site_detection_result);
```

---

## 8. Privacy and Security Considerations

1. **No Continuous Background Tracking:**
   - In strict compliance with fieldworker privacy guidelines, location is requested **exclusively on-demand** when the user initiates check-in, check-out, or manual GPS refresh.
   - Background tracking, persistent location polling, and silent telemetry collection are not implemented.

2. **Authoritative Server Evaluation:**
   - Geofence calculations, boundary overlap evaluations, and site assignments are executed exclusively server-side. The frontend cannot dictate its own geofence compliance.

3. **Protection Against Reverse-Geocoding Exploits:**
   - Reverse-geocoded addresses are treated as supplemental human-readable labels; they are **never** utilized as proof of physical presence.
   - Only calculated mathematical distances from authoritative geographic coordinates govern geofence decisions.

4. **Multi-Tenant Isolation:**
   - Field site queries and employee assignments enforce strict `employer_id` boundaries. Administrators cannot inspect or bind field sites belonging to other organizations.

---

## 9. Automated Test Results

The comprehensive test suite `test/field_site_gps_detection.test.js` was integrated and verified against the live PostgreSQL database alongside the entire repository test suite.

### Full Test Suite Execution Summary
```
===============================================================
🧪 RUNNING ALL 30 TEST SUITES ACROSS THE REPOSITORY
===============================================================

⏳ [1/30] Pure Unit & PostgreSQL Integration... ✅ PASSED
⏳ [2/30] Sign Up & Screenlock Face Recognition... ✅ PASSED
⏳ [3/30] Biometric Security & Liveness Evaluation... ✅ PASSED
⏳ [4/30] Email Backup Service... ✅ PASSED
⏳ [5/30] 46-Column Enterprise CSV Export... ✅ PASSED
⏳ [6/30] Final Production Security Gate (OWASP & Rate Limit)... ✅ PASSED
⏳ [7/30] Leaves & Attendance Alteration... ✅ PASSED
⏳ [8/30] Security Hardening & Multi-Tenant Isolation... ✅ PASSED
⏳ [9/30] 16-Phase Security Remediation Regression... ✅ PASSED
⏳ [10/30] Single Punch Per Day Limit Enforcement... ✅ PASSED
⏳ [11/30] Indian States, Districts & Teams Tracking... ✅ PASSED
⏳ [12/30] Supabase Automated Keep-Alive & Security Redaction... ✅ PASSED
⏳ [13/30] Comprehensive Security Audit & Remediation Verification... ✅ PASSED
⏳ [14/30] Secure Signup, DOB, cder Email, Mobile & FW- Employee ID... ✅ PASSED
⏳ [15/30] Hotel Stay GPS Verification & Geographic Matching... ✅ PASSED
⏳ [16/30] 30-Day Automated Attendance Purge & Data Retention... ✅ PASSED
⏳ [17/30] Session Cookie Security, SameSite, Secure & HttpOnly... ✅ PASSED
⏳ [18/30] Anti-Tampering Audit Log Verification & Hashing... ✅ PASSED
⏳ [19/30] Single-Session Enforcement & Multi-Device Logout... ✅ PASSED
⏳ [20/30] Offline Attendance Queue, Reconciliation & Conflict Resolution... ✅ PASSED
⏳ [21/30] Field Site Geofence Boundary & Mock GPS Detection (18 Tests)... ✅ PASSED
⏳ [22/30] Secure 30-Minute Session Inactivity Timeout (15 Tests)... ✅ PASSED
⏳ [23/30] Single Active Session Policy Across App & EMS (8 Tests)... ✅ PASSED
⏳ [24/30] Single Active Session Atomic Concurrency (10 Tests)... ✅ PASSED
⏳ [25/30] EMS Production End-to-End Workflow & QA Gate (26 Tests)... ✅ PASSED
⏳ [26/30] Image Storage Refactoring & Optimization (1280px, WebP, Anti-IDOR)... ✅ PASSED
⏳ [27/30] Garage S3 Object Storage & Security Gate (AWS SDK v3, Presigned URLs)... ✅ PASSED
⏳ [28/30] Automated Daily & Weekly Backup, Encryption & Restoration... ✅ PASSED
⏳ [29/30] Security Headers, CSRF, Form/API Validation & Pagination... ✅ PASSED
⏳ [30/30] GPS Accuracy, Intelligent Boundary Analysis & Field-Site Detection... ✅ PASSED

===============================================================
🎉 30 PASSED  |  0 SKIPPED (requires PostgreSQL)  |  0 FAILED
===============================================================
```

### Static Analysis & Production Build
- `npm run lint`: **0 syntax errors, 0 emojis** across 70 JavaScript and 18 UI assets.
- `npx tsc --noEmit`: Clean type check with **0 TypeScript errors**.
- `npm run build`: Production bundle verified.

---

## 10. Remaining Limitations and Engineering Recommendations

> [!IMPORTANT]
> **Distinction Between Hardware Accuracy and Software Handling:**
> Code-level modifications, mathematical boundary overlap formulas, and server-side validation filters significantly improve the **handling, filtering, and classification** of location data. However, software modifications **cannot physically alter or enhance the raw radio-frequency sensitivity of a client device's GNSS receiver**.

### Hardware & Environment Constraints
1. **Physical Obstructions:** Dense concrete structures, basement clinics, and high-rise urban canyons induce multipath interference that can degrade physical GPS accuracy to $\pm 100\text{m}$ or worse, regardless of software configuration.
2. **Device Hardware Disparity:** Fieldworkers utilizing budget Android or older smartphone models may experience slower TTFF (Time To First Fix) and higher jitter than high-end dual-frequency GNSS hardware.

### Operational Recommendations
1. **Field Site Geofence Calibration:**
   - Configure site geofence radii to account for the physical footprint of the clinical center plus typical urban multipath jitter (recommended: $150\text{m}$ to $250\text{m}$ for rural and semi-urban health centers).
2. **Supervisor Verification Workflow:**
   - Leverage the `LOCATION_VERIFICATION_REQUIRED` state in administrative reporting to conduct secondary reviews rather than outright rejecting genuine workers operating in high-attenuation clinics.
3. **Wi-Fi & Cellular Location Enhancement:**
   - Advise fieldworkers to keep Wi-Fi enabled on mobile devices even when not connected to a hotspot, as Google Location Services / Apple CoreLocation utilize ambient BSSIDs to resolve fixes in dense indoor environments where satellite signals are shielded.

