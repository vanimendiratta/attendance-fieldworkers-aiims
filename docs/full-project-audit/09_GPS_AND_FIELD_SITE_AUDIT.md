# 09 — GPS Accuracy & Field-Site Detection Audit

**Project:** AIIMS CDER Fieldworker Attendance & Enterprise Management System (EMS)  
**Workspace:** `/Users/vanimendiratta/Desktop/attendance`  

---

## 1. Browser Geolocation API Capture Architecture

The client-side location capture logic is implemented in [`public/app.js`](file:///Users/vanimendiratta/Desktop/attendance/public/app.js):

### High-Accuracy Geolocation Configuration:
```javascript
const geoOptions = {
  enableHighAccuracy: true,  // Forces device hardware GPS rather than IP/cell tower lookup
  timeout: 15000,            // 15 seconds acquisition timeout
  maximumAge: 0              // Disallows cached coordinates; requires fresh reading
};
```

### Key Functional Behaviors Verified:
1. **Stale Cache Rejection:** Setting `maximumAge: 0` ensures the device hardware does not return cached coordinates from earlier app sessions or previous geographic locations.
2. **Retry Mechanism:** If the initial GPS lock reports accuracy exceeding the maximum allowable threshold (`max_gps_accuracy_m`, default 100m) or encounters a transient timeout (`TIMEOUT`), the application prompts the user with an intuitive "Retry GPS" control and attempts re-acquisition with exponential backoff.
3. **Graceful Permission Handling:** Explicit user-facing error dialogs distinguish between:
   - `PERMISSION_DENIED`: Informs user how to enable location permissions in browser settings.
   - `POSITION_UNAVAILABLE`: Advises user to move outdoors or check device location service.
   - `TIMEOUT`: Prompts manual retry due to weak satellite visibility.
4. **Concurrency Protection:** In-flight acquisition locks prevent simultaneous overlapping location queries when a user repeatedly taps the punch button.

---

## 2. Server-Side Distance Calculation & Haversine Formula

All spatial evaluations are conducted authoritatively on the backend in [`src/services/geofence_service.js`](file:///Users/vanimendiratta/Desktop/attendance/src/services/geofence_service.js) using the Great-Circle Haversine formula:

$$\Delta\sigma = 2 \arcsin \left( \sqrt{ \sin^2\left(\frac{\Delta\phi}{2}\right) + \cos\phi_1 \cos\phi_2 \sin^2\left(\frac{\Delta\lambda}{2}\right) } \right)$$

$$d = R \cdot \Delta\sigma \quad (\text{where } R = 6{,}371{,}000 \text{ meters})$$

```javascript
function haversineDistance(lat1, lon1, lat2, lon2) {
  const R = 6371e3; // Earth radius in meters
  const toRad = deg => (deg * Math.PI) / 180;
  const phi1 = toRad(lat1);
  const phi2 = toRad(lat2);
  const deltaPhi = toRad(lat2 - lat1);
  const deltaLambda = toRad(lon2 - lon1);

  const a = Math.sin(deltaPhi / 2) * Math.sin(deltaPhi / 2) +
            Math.cos(phi1) * Math.cos(phi2) *
            Math.sin(deltaLambda / 2) * Math.sin(deltaLambda / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return Math.round(R * c);
}
```

---

## 3. Field-Site Detection & Geofence Policy Hierarchy

When a fieldworker submits a punch, [`src/services/field_site_service.js`](file:///Users/vanimendiratta/Desktop/attendance/src/services/field_site_service.js) resolves site presence through a strict hierarchical evaluation:

```
[ Captured Coordinates & Reported Accuracy (A) ]
                      │
                      ▼
[ Check Accuracy: A <= max_gps_accuracy_m? ] ── (No) ──► REJECT: GPS Accuracy Too Low
                      │
                      ▼ (Yes)
[ Is Employee on Approved Hotel Stay Permit? ] ── (Yes) ──► Match Hotel Stay Geofence
                      │
                      ▼ (No)
[ Evaluate Assigned Field Site (assigned_site_id) ]
                      │
                      ├─► Distance <= Geofence Radius ──► Status: MATCHED_ASSIGNED_SITE
                      │
                      ▼ (Outside Assigned Site)
[ Evaluate Permitted Secondary Sites in geofences ]
                      │
                      ├─► Distance <= Geofence Radius ──► Status: MATCHED_PERMITTED_SITE
                      │
                      ▼ (Outside All Sites)
[ Organization Geofence Enforcement Policy ]
                      │
                      ├─► STRICT_BLOCK ──► HTTP 403 Forbidden (Blocked)
                      │
                      └─► ALLOW_WITH_FLAG ──► Accepted (site_detection_result = 'OUTSIDE_SITE', Audit Alert)
```

### Stored Location Information for Every Attendance Record:
1. `latitude` (`numeric(10, 6)`)
2. `longitude` (`numeric(10, 6)`)
3. `accuracy` (`numeric(10, 2)`) — Reported hardware accuracy in meters.
4. `gps_capture_timestamp` (`timestamptz`) — Timestamp captured by device GPS.
5. `field_site_id` (`text`) — ID of matched or nearest field site.
6. `field_site_distance` (`numeric(10, 2)`) — Calculated distance in meters.
7. `site_detection_result` (`text`) — Status classification.
8. `location_provider` (`text`) — Sensor type (`GPS`, `NETWORK`).

---

## 4. GPS Spoofing Limitations & Reality

### What Browser GPS Guarantees:
- Validates the geographic coordinates reported by the client browser operating system against configured boundaries.
- Rejects stale coordinates and excessive geometric dilution of precision.

### What Browser GPS Cannot Guarantee Alone:
- Operating system-level mock location apps or rooted/jailbroken devices can inject fabricated latitude/longitude into the HTML5 Geolocation API.
- Browser GPS proves coordinate values reported by the OS, **not physical presence against a hostile OS-level spoofer**.

### Countermeasures in AIIMS CDER Attendance:
- **Biometric Photo Co-Validation:** Every punch requires a front-camera selfie. The selfie is timestamped, converted to WebP, and permanently bound to the GPS coordinates and SHA-256 hash.
- **Biometric Face Verification:** Confirms the face matches the registered fieldworker.
- **Immutable Audit Logging:** Captures IP address and User-Agent alongside coordinates to detect anomalous proxy or multi-location jumps.

