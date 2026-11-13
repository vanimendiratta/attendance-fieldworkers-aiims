/**
 * Automated Test Suite: GPS Accuracy & Reliable Field-Site Detection
 * 
 * Verifies:
 * 1. Haversine distance calculations with known coordinate pairs and boundary cases.
 * 2. GPS accuracy & timestamp freshness validations (rejecting fake, zero, negative, and stale fixes).
 * 3. Field-Site Detection Service (All 7 Standardized Outcomes):
 *    - INSIDE_GEOFENCE
 *    - OUTSIDE_GEOFENCE
 *    - LOW_GPS_ACCURACY
 *    - LOCATION_UNAVAILABLE
 *    - SITE_NOT_CONFIGURED
 *    - SITE_MISMATCH
 *    - LOCATION_VERIFICATION_REQUIRED (Boundary Overlap)
 * 4. Field Site Management CRUD in PostgreSQL (create, list, update, assign, soft-delete).
 * 5. Real-time Field-Site Detection Preview API (`POST /api/location/detect-site`).
 * 6. Backend API Validation & Security for Check-In & Check-Out:
 *    - Invalid coordinates range rejection (HTTP 400)
 *    - Zero or negative accuracy rejection (HTTP 400)
 *    - Stale timestamp rejection (> 15m) (HTTP 400)
 *    - Impersonation prevention (HTTP 403)
 *    - Persistence of field site metadata in attendance records
 *    - Check-in and check-out consistency
 */

'use strict';

const assert = require('assert');
const http   = require('http');
const sharp  = require('sharp');

const testHelper       = require('./test_helper');
const sessionService   = require('../src/services/session_service');
const fieldSiteService = require('../src/services/field_site_service');
const app              = require('../server');

let serverInstance;
let baseUrl;
let empToken;
let adminToken;
let orgId = 'ORG-001';
let empId = 'EMP-1001';

function request(method, pathUrl, body = null, headers = {}) {
  return new Promise((resolve, reject) => {
    const url = new URL(pathUrl, baseUrl);
    const reqHeaders = { 'Content-Type': 'application/json', ...headers };
    const req = http.request(
      {
        hostname: url.hostname,
        port: url.port,
        path: url.pathname + url.search,
        method,
        headers: reqHeaders
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const raw = Buffer.concat(chunks);
          let parsed = null;
          const contentType = res.headers['content-type'] || '';
          if (contentType.includes('application/json')) {
            try { parsed = JSON.parse(raw.toString('utf8')); } catch (_) {}
          }
          resolve({
            status: res.statusCode,
            headers: res.headers,
            body: parsed,
            rawBuffer: raw
          });
        });
      }
    );
    req.on('error', reject);
    if (body) {
      if (typeof body === 'string') {
        req.write(body);
      } else {
        req.write(JSON.stringify(body));
      }
    }
    req.end();
  });
}

async function createGenuinePhotoDataUri(seed = 1) {
  const buf = await sharp({
    create: {
      width: 640,
      height: 480,
      channels: 3,
      background: { r: (seed * 40 + 50) % 255, g: (seed * 70 + 80) % 255, b: (seed * 110 + 30) % 255 }
    }
  }).jpeg().toBuffer();
  return 'data:image/jpeg;base64,' + buf.toString('base64');
}

async function runTestSuite() {
  console.log('🧪 Starting GPS Accuracy & Field-Site Detection Test Suite...\n');

  await testHelper.applySchema();
  await testHelper.seedTestData();

  // Create clean employee & admin sessions
  const empSession = await sessionService.createSession({
    sessionType: 'employee',
    userId: empId,
    employerId: orgId
  });
  empToken = empSession.token;

  const adminSession = await sessionService.createSession({
    sessionType: 'admin',
    userId: 'admin',
    employerId: orgId
  });
  adminToken = adminSession.token;

  await new Promise((resolve) => {
    serverInstance = app.listen(0, '127.0.0.1', () => {
      const addr = serverInstance.address();
      baseUrl = `http://127.0.0.1:${addr.port}`;
      resolve();
    });
  });

  try {
    // =========================================================================
    // SECTION 1: Haversine Distance Calculations & Known Coordinate Pairs
    // =========================================================================
    console.log('--- Section 1: Haversine Distance Calculations ---');

    // 1a. Same coordinate pair = 0 meters
    const distZero = fieldSiteService.calculateHaversineDistance(28.5672, 77.2100, 28.5672, 77.2100);
    assert.strictEqual(distZero, 0, 'Same coordinates must yield 0 distance');
    console.log('  ✓ Zero distance verified for identical coordinates');

    // 1b. AIIMS Main Gate (28.5672, 77.2100) to Safdarjung Hospital (28.5685, 77.2065) ~ 370m
    const distSafdarjung = fieldSiteService.calculateHaversineDistance(28.5672, 77.2100, 28.5685, 77.2065);
    assert(distSafdarjung >= 360 && distSafdarjung <= 385, `AIIMS to Safdarjung distance should be ~370m, got ${distSafdarjung}m`);
    console.log(`  ✓ AIIMS to Safdarjung Hospital distance verified: ${distSafdarjung}m`);

    // 1c. AIIMS Main Gate (28.5672, 77.2100) to AIIMS Dental Wing (28.5675, 77.2105) ~ 60m
    const distDental = fieldSiteService.calculateHaversineDistance(28.5672, 77.2100, 28.5675, 77.2105);
    assert(distDental >= 50 && distDental <= 70, `AIIMS to Dental Wing distance should be ~60m, got ${distDental}m`);
    console.log(`  ✓ Short-range distance precision verified: ${distDental}m`);

    // 1d. Equator 1-degree longitude difference ~ 111.19 km
    const distEquator = fieldSiteService.calculateHaversineDistance(0.0, 0.0, 0.0, 1.0);
    assert(distEquator >= 111000 && distEquator <= 111500, `1 degree equator distance should be ~111.2km, got ${distEquator}m`);
    console.log(`  ✓ Planetary-scale Haversine precision verified: ${distEquator}m`);

    // =========================================================================
    // SECTION 2: GPS Accuracy & Timestamp Freshness Validation
    // =========================================================================
    console.log('\n--- Section 2: GPS Accuracy & Timestamp Validation ---');

    // 2a. Valid accuracy
    const accValid = fieldSiteService.validateAccuracy(15.5, 150);
    assert.strictEqual(accValid.valid, true);
    assert.strictEqual(accValid.accuracy, 15.5);
    console.log('  ✓ Valid accuracy (15.5m <= 150m) accepted');

    // 2b. Negative accuracy rejected
    const accNegative = fieldSiteService.validateAccuracy(-5.0, 150);
    assert.strictEqual(accNegative.valid, false);
    console.log('  ✓ Negative accuracy strictly rejected');

    // 2c. Zero accuracy rejected (treated as uncalibrated or fabricated)
    const accZero = fieldSiteService.validateAccuracy(0, 150);
    assert.strictEqual(accZero.valid, false);
    console.log('  ✓ Zero accuracy rejected (fabricated/uncalibrated)');

    // 2d. Excessive inaccuracy (> maxAllowedAccuracy)
    const accTooHigh = fieldSiteService.validateAccuracy(350, 150);
    assert.strictEqual(accTooHigh.valid, false);
    assert(accTooHigh.error.includes('too low'));
    console.log('  ✓ Inaccuracy exceeding threshold strictly rejected');

    // 2e. Timestamp freshness: fresh timestamp accepted
    const freshTs = new Date().toISOString();
    const freshCheck = fieldSiteService.validateTimestampFreshness(freshTs, 15 * 60 * 1000);
    assert.strictEqual(freshCheck.valid, true);
    console.log('  ✓ Fresh timestamp accepted');

    // 2f. Stale timestamp (captured 25 minutes ago) rejected
    const staleTs = new Date(Date.now() - 25 * 60 * 1000).toISOString();
    const staleCheck = fieldSiteService.validateTimestampFreshness(staleTs, 15 * 60 * 1000);
    assert.strictEqual(staleCheck.valid, false);
    assert(staleCheck.error.includes('Stale GPS'));
    console.log('  ✓ Stale timestamp (> 15m) strictly rejected');

    // =========================================================================
    // SECTION 3: Field Site Management CRUD (Database)
    // =========================================================================
    console.log('\n--- Section 3: Field Site Management CRUD in PostgreSQL ---');

    // Clean up test field sites
    await testHelper.query(`DELETE FROM geofences WHERE employer_id = $1 AND geofence_type = 'FIELD_SITE'`, [orgId]);

    // 3a. Create Field Site 1 (Kidwai Nagar Field Centre)
    const site1 = await fieldSiteService.createFieldSite({
      employerId: orgId,
      name: 'Kidwai Nagar Field Centre',
      latitude: 28.5714,
      longitude: 77.2132,
      radiusMeters: 200,
      policy: 'STRICT_BLOCK',
      address: 'Kidwai Nagar, South Delhi'
    });
    assert(site1.id, 'Created site must have an ID');
    assert.strictEqual(site1.name, 'Kidwai Nagar Field Centre');
    assert.strictEqual(site1.geofence_type, 'FIELD_SITE');
    console.log('  ✓ Field Site 1 created in PostgreSQL:', site1.id);

    // 3b. Create Field Site 2 (Safdarjung Community Health Post)
    const site2 = await fieldSiteService.createFieldSite({
      employerId: orgId,
      name: 'Safdarjung Health Post',
      latitude: 28.5685,
      longitude: 77.2065,
      radiusMeters: 150,
      policy: 'ALLOW_WITH_FLAG',
      address: 'Ring Road, Safdarjung'
    });
    assert(site2.id);
    console.log('  ✓ Field Site 2 created in PostgreSQL:', site2.id);

    // 3c. List Field Sites
    const siteList = await fieldSiteService.listFieldSites(orgId);
    assert(siteList.length >= 2, 'Should list at least 2 active field sites');
    console.log(`  ✓ Field sites successfully listed (count: ${siteList.length})`);

    // 3d. Update Field Site
    const updatedSite = await fieldSiteService.updateFieldSite(site1.id, orgId, {
      name: 'Kidwai Nagar Primary Centre',
      radiusMeters: 250
    });
    assert.strictEqual(updatedSite.name, 'Kidwai Nagar Primary Centre');
    assert.strictEqual(parseFloat(updatedSite.radius_meters), 250);
    console.log('  ✓ Field site successfully updated');

    // 3e. Assign Employee to Site 1
    const assignRes = await fieldSiteService.assignEmployeeSite(empId, site1.id, orgId);
    assert.strictEqual(assignRes.assigned_site_id, site1.id);
    console.log(`  ✓ Employee ${empId} successfully assigned to site ${site1.id}`);

    // =========================================================================
    // SECTION 4: Field-Site Detection (All 7 Standardized Outcomes)
    // =========================================================================
    console.log('\n--- Section 4: All 7 Field-Site Detection Outcomes ---');

    // 4a. Outcome: INSIDE_GEOFENCE
    // Standing 35m from Kidwai Nagar Centre with ±10m accuracy (radius is 250m)
    const resInside = await fieldSiteService.detectFieldSite({
      latitude: 28.5716,
      longitude: 77.2134,
      accuracy: 10,
      employerId: orgId,
      employeeId: empId,
      assignedSiteId: site1.id
    });
    assert.strictEqual(resInside.result, fieldSiteService.RESULTS.INSIDE_GEOFENCE);
    assert.strictEqual(resInside.allowed, true);
    assert.strictEqual(resInside.isInside, true);
    assert.strictEqual(resInside.siteId, site1.id);
    console.log('  ✓ INSIDE_GEOFENCE verified (employee inside assigned field site perimeter)');

    // 4b. Outcome: OUTSIDE_GEOFENCE
    // Standing 800m away with good accuracy under STRICT_BLOCK
    const resOutside = await fieldSiteService.detectFieldSite({
      latitude: 28.5600,
      longitude: 77.2100,
      accuracy: 12,
      employerId: orgId,
      employeeId: empId,
      assignedSiteId: site1.id
    });
    assert.strictEqual(resOutside.result, fieldSiteService.RESULTS.OUTSIDE_GEOFENCE);
    assert.strictEqual(resOutside.allowed, false, 'STRICT_BLOCK outside must not be allowed');
    assert.strictEqual(resOutside.isInside, false);
    console.log('  ✓ OUTSIDE_GEOFENCE verified (strictly blocked outside assigned perimeter)');

    // 4c. Outcome: LOW_GPS_ACCURACY
    // Accuracy exceeds maxAllowedAccuracy (250m > 150m)
    const resLowAcc = await fieldSiteService.detectFieldSite({
      latitude: 28.5714,
      longitude: 77.2132,
      accuracy: 250,
      employerId: orgId,
      employeeId: empId,
      assignedSiteId: site1.id,
      maxAllowedAccuracy: 150
    });
    assert.strictEqual(resLowAcc.result, fieldSiteService.RESULTS.LOW_GPS_ACCURACY);
    assert.strictEqual(resLowAcc.allowed, false);
    console.log('  ✓ LOW_GPS_ACCURACY verified (unreliable reading rejected)');

    // 4d. Outcome: LOCATION_UNAVAILABLE
    // Null/undefined coordinates
    const resMissing = await fieldSiteService.detectFieldSite({
      latitude: null,
      longitude: undefined,
      accuracy: 10,
      employerId: orgId
    });
    assert.strictEqual(resMissing.result, fieldSiteService.RESULTS.LOCATION_UNAVAILABLE);
    assert.strictEqual(resMissing.allowed, false);
    console.log('  ✓ LOCATION_UNAVAILABLE verified for null/missing coordinates');

    // 4e. Outcome: SITE_NOT_CONFIGURED
    // Querying for non-existent employer
    const resNoSite = await fieldSiteService.detectFieldSite({
      latitude: 28.5714,
      longitude: 77.2132,
      accuracy: 10,
      employerId: 'ORG-UNCONFIGURED-999'
    });
    assert.strictEqual(resNoSite.result, fieldSiteService.RESULTS.SITE_NOT_CONFIGURED);
    console.log('  ✓ SITE_NOT_CONFIGURED verified when employer has no geofences');

    // 4f. Outcome: SITE_MISMATCH
    // Employee assigned to Site 1 (Kidwai Nagar), but standing at Site 2 (Safdarjung)
    const resMismatch = await fieldSiteService.detectFieldSite({
      latitude: 28.5685, // Safdarjung Health Post coordinates
      longitude: 77.2065,
      accuracy: 10,
      employerId: orgId,
      employeeId: empId,
      assignedSiteId: site1.id
    });
    assert.strictEqual(resMismatch.result, fieldSiteService.RESULTS.SITE_MISMATCH);
    assert.strictEqual(resMismatch.allowed, false);
    console.log('  ✓ SITE_MISMATCH verified (employee present at a different site than assigned)');

    // 4g. Outcome: LOCATION_VERIFICATION_REQUIRED (Boundary Overlap)
    // Standing near boundary (distance 245m, radius 250m) with error circle of ±25m spanning outside boundary
    const resBoundary = await fieldSiteService.detectFieldSite({
      latitude: 28.5735,
      longitude: 77.2132,
      accuracy: 30, // circle spans across 250m radius boundary
      employerId: orgId,
      employeeId: empId,
      assignedSiteId: site1.id,
      boundaryToleranceMeters: 25
    });
    assert.strictEqual(resBoundary.result, fieldSiteService.RESULTS.LOCATION_VERIFICATION_REQUIRED);
    assert.strictEqual(resBoundary.verificationRequired, true);
    console.log('  ✓ LOCATION_VERIFICATION_REQUIRED verified (accuracy circle spans geofence boundary)');

    // =========================================================================
    // SECTION 5: Real-Time Field-Site Detection Preview API
    // =========================================================================
    console.log('\n--- Section 5: Real-Time Preview API (/api/location/detect-site) ---');

    // 5a. Authenticated employee previews their location
    const previewRes = await request('POST', '/api/location/detect-site', {
      latitude: 28.5714,
      longitude: 77.2132,
      accuracy: 12.0
    }, {
      'Authorization': `Bearer ${empToken}`
    });
    assert.strictEqual(previewRes.status, 200);
    assert.strictEqual(previewRes.body.success, true);
    assert(previewRes.body.result);
    assert(previewRes.body.siteName);
    console.log(`  ✓ Field-site detection preview returned: ${previewRes.body.result} (${previewRes.body.siteName})`);

    // 5b. Missing coordinates returns 400
    const invalidPreview = await request('POST', '/api/location/detect-site', {}, {
      'Authorization': `Bearer ${empToken}`
    });
    assert.strictEqual(invalidPreview.status, 400);
    console.log('  ✓ Missing coordinates in preview strictly rejected (HTTP 400)');

    // =========================================================================
    // SECTION 6: Backend Security & Validation for Check-In & Check-Out
    // =========================================================================
    console.log('\n--- Section 6: Backend Security & Validation for Attendance ---');

    // 6a. Missing latitude / longitude returns 400
    const missingCoordsCheckin = await request('POST', '/api/attendance/check-in', {
      photo: await createGenuinePhotoDataUri(1),
      accuracy: 10.0
    }, {
      'Authorization': `Bearer ${empToken}`
    });
    assert.strictEqual(missingCoordsCheckin.status, 400);
    console.log('  ✓ Missing GPS coordinates on check-in rejected (HTTP 400)');

    // 6b. Invalid latitude out of range (-95) returns 400
    const invalidLatCheckin = await request('POST', '/api/attendance/check-in', {
      photo: await createGenuinePhotoDataUri(2),
      latitude: -95.0,
      longitude: 77.2100,
      accuracy: 10.0
    }, {
      'Authorization': `Bearer ${empToken}`
    });
    assert.strictEqual(invalidLatCheckin.status, 400);
    console.log('  ✓ Out-of-range latitude (-95) rejected (HTTP 400)');

    // 6c. Zero or negative accuracy returns 400
    const zeroAccCheckin = await request('POST', '/api/attendance/check-in', {
      photo: await createGenuinePhotoDataUri(3),
      latitude: 28.5714,
      longitude: 77.2132,
      accuracy: 0
    }, {
      'Authorization': `Bearer ${empToken}`
    });
    assert.strictEqual(zeroAccCheckin.status, 400);
    console.log('  ✓ Zero accuracy on check-in strictly rejected (HTTP 400)');

    // 6d. Stale timestamp (> 15 minutes) returns 400
    const staleCheckin = await request('POST', '/api/attendance/check-in', {
      photo: await createGenuinePhotoDataUri(4),
      latitude: 28.5714,
      longitude: 77.2132,
      accuracy: 15.0,
      client_timestamp: new Date(Date.now() - 30 * 60 * 1000).toISOString()
    }, {
      'Authorization': `Bearer ${empToken}`
    });
    assert.strictEqual(staleCheckin.status, 400);
    assert(staleCheckin.body.error.includes('stale'));
    console.log('  ✓ Stale GPS timestamp (> 15m) strictly rejected (HTTP 400)');

    // 6e. Impersonation prevention: submitting another employee's ID returns 403
    const impersonationRes = await request('POST', '/api/attendance/check-in', {
      employee_id: 'EMP-OTHER-999',
      photo: await createGenuinePhotoDataUri(5),
      latitude: 28.5714,
      longitude: 77.2132,
      accuracy: 15.0
    }, {
      'Authorization': `Bearer ${empToken}`
    });
    assert.strictEqual(impersonationRes.status, 403);
    console.log('  ✓ Impersonation attempt with forged employee_id blocked (HTTP 403)');

    // 6f. Valid Check-in inside assigned field site persists all metadata
    // Unassign employee site for clean unrestricted check-in, and clear prior attendance
    await testHelper.query('UPDATE employees SET assigned_site_id = NULL WHERE id = $1', [empId]);
    await testHelper.query('DELETE FROM breaks WHERE attendance_id IN (SELECT id FROM attendance WHERE employee_id = $1)', [empId]);
    await testHelper.query('DELETE FROM attendance WHERE employee_id = $1', [empId]);

    const validCheckin = await request('POST', '/api/attendance/check-in', {
      photo: await createGenuinePhotoDataUri(6),
      latitude: 28.5714,
      longitude: 77.2132,
      accuracy: 12.0,
      client_timestamp: new Date().toISOString(),
      location_provider: 'gps_hardware'
    }, {
      'Authorization': `Bearer ${empToken}`
    });
    if (validCheckin.status !== 200) {
      console.error('validCheckin failed with:', validCheckin.status, validCheckin.body);
    }
    assert.strictEqual(validCheckin.status, 200);
    assert.strictEqual(validCheckin.body.success, true);
    assert.strictEqual(validCheckin.body.attendance.attendance_status, 'CHECKED_IN');
    assert.strictEqual(validCheckin.body.attendance.location_provider, 'gps_hardware');
    assert(validCheckin.body.attendance.site_detection_result != null);
    console.log('  ✓ Valid check-in succeeded and persisted field site & provider metadata');

    // 6g. Valid Check-Out verifies coordinates and updates metadata
    const validCheckout = await request('POST', '/api/attendance/check-out', {
      photo: await createGenuinePhotoDataUri(7),
      latitude: 28.5714,
      longitude: 77.2132,
      accuracy: 14.0,
      client_timestamp: new Date().toISOString(),
      location_provider: 'gps_hardware'
    }, {
      'Authorization': `Bearer ${empToken}`
    });
    assert.strictEqual(validCheckout.status, 200);
    assert.strictEqual(validCheckout.body.success, true);
    assert.strictEqual(validCheckout.body.attendance.attendance_status, 'COMPLETED');
    assert.strictEqual(validCheckout.body.attendance.checkout_location_provider, 'gps_hardware');
    console.log('  ✓ Valid checkout succeeded and recorded checkout field site telemetry');

    console.log('\n===============================================================');
    console.log('🎉 ALL GPS ACCURACY & FIELD-SITE DETECTION TESTS PASSED (100%)');
    console.log('===============================================================');
  } finally {
    try {
      await testHelper.query("DELETE FROM geofences WHERE employer_id = $1 AND geofence_type = 'FIELD_SITE'", [orgId]);
      await testHelper.query('UPDATE employees SET assigned_site_id = NULL WHERE id = $1', [empId]);
    } catch (_) {}
    if (serverInstance) {
      await new Promise((resolve) => serverInstance.close(resolve));
    }
  }
}

if (require.main === module) {
  runTestSuite().then(() => {
    process.exit(0);
  }).catch((err) => {
    console.error('❌ Test suite error:', err);
    process.exit(1);
  });
}

module.exports = { runTestSuite };
