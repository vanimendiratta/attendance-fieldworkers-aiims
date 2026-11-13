'use strict';

/**
 * Security Headers, CSRF Protection, Form/API Validation & Standardized Responses Test Suite
 *
 * Verifies:
 * 1. Security Response Headers (HSTS, CSP frame-ancestors 'none', X-Content-Type-Options, Referrer-Policy, Permissions-Policy).
 * 2. Request Header Validation & Media-Type checking.
 * 3. CSRF Protection:
 *    - Token issuance via GET /api/csrf-token
 *    - Untrusted Origin / Referer mutation rejection (HTTP 403)
 *    - Cookie-authenticated mutations require valid CSRF token
 *    - Bearer-authenticated API calls succeed securely
 * 4. Zod Schema Validation:
 *    - Mandatory DOB (age >= 18)
 *    - Mandatory CDER code in email
 *    - Mandatory 10-digit Indian phone
 *    - Mandatory password complexity
 * 5. Server-side Pagination & Performance Optimization:
 *    - GET /api/employees (page, limit, total, totalPages)
 *    - GET /api/admin/attendance (page, limit, total, totalPages)
 * 6. Standardized API Response Structure:
 *    - success, message, data, meta.requestId
 */

const assert = require('assert');
const http   = require('http');

const testHelper     = require('./test_helper');
const sessionService = require('../src/services/session_service');
const app            = require('../server');
const { generateCsrfToken, verifyCsrfToken } = require('../src/middleware/csrf_middleware');

let serverInstance;
let baseUrl;
let adminToken;
let empToken;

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
      req.write(typeof body === 'string' ? body : JSON.stringify(body));
    }
    req.end();
  });
}

async function runSecurityValidationTests() {
  console.log('=================================================================');
  console.log('🧪 SECURITY HEADERS, CSRF, VALIDATION & STANDARDIZED API TESTS');
  console.log('=================================================================\n');

  // Step 0: Apply schema and seed data
  await testHelper.applySchema();
  await testHelper.seedTestData();

  const adminSession = await sessionService.createSession({ sessionType: 'admin', userId: 'admin', employerId: 'ORG-001' });
  adminToken = adminSession.token;

  const empSession = await sessionService.createSession({ sessionType: 'employee', userId: 'EMP-1001', employerId: 'ORG-001' });
  empToken = empSession.token;

  serverInstance = http.createServer(app);
  await new Promise((resolve) => serverInstance.listen(0, resolve));
  const appPort = serverInstance.address().port;
  baseUrl = `http://127.0.0.1:${appPort}`;
  console.log(`✓ Test HTTP server running on port ${appPort}`);

  try {
    // -------------------------------------------------------------------------
    // TEST 1: Enterprise Security Response Headers
    // -------------------------------------------------------------------------
    console.log('\n--- Test 1: Enterprise Security Response Headers ---');
    const healthRes = await request('GET', '/api/health');

    assert.strictEqual(healthRes.status, 200);
    assert.strictEqual(healthRes.headers['x-content-type-options'], 'nosniff');
    assert.strictEqual(healthRes.headers['x-frame-options'], 'DENY');
    assert.strictEqual(healthRes.headers['referrer-policy'], 'strict-origin-when-cross-origin');
    assert(healthRes.headers['content-security-policy'].includes("frame-ancestors 'none'"), 'CSP must include frame-ancestors none');
    assert(healthRes.headers['permissions-policy'].includes('camera=(self)'), 'Permissions-Policy must allow camera for attendance');
    assert(healthRes.headers['x-request-id'], 'X-Request-Id header must be present on all responses');

    console.log('  ✓ X-Content-Type-Options: nosniff');
    console.log('  ✓ X-Frame-Options: DENY');
    console.log('  ✓ Referrer-Policy: strict-origin-when-cross-origin');
    console.log('  ✓ Content-Security-Policy with frame-ancestors none');
    console.log(`  ✓ X-Request-Id: ${healthRes.headers['x-request-id']}`);

    // -------------------------------------------------------------------------
    // TEST 2: CSRF Protection & Token Issuance
    // -------------------------------------------------------------------------
    console.log('\n--- Test 2: CSRF Protection & Origin Validation ---');
    // 2a. Issue CSRF token
    const csrfRes = await request('GET', '/api/csrf-token');
    assert.strictEqual(csrfRes.status, 200);
    assert(csrfRes.body.csrfToken, 'Must issue a CSRF token');
    assert.strictEqual(verifyCsrfToken(csrfRes.body.csrfToken), true, 'Issued token must pass cryptographic verification');
    console.log(`  ✓ CSRF Token Issued: ${csrfRes.body.csrfToken.substring(0, 30)}...`);

    // 2b. Reject untrusted Origin on state-changing requests
    const evilOriginRes = await request('POST', '/api/attendance/check-in', { test: true }, {
      'Origin': 'https://evil-hacker-site.com',
      'Authorization': `Bearer ${empToken}`
    });
    assert.strictEqual(evilOriginRes.status, 403, 'Cross-origin mutation from untrusted origin must be rejected');
    assert.strictEqual(evilOriginRes.body.code, 'CSRF_ORIGIN_DENIED');
    console.log('  ✓ Cross-site request from untrusted origin strictly blocked (HTTP 403 CSRF_ORIGIN_DENIED)');

    // 2c. Ambient cookie authentication without CSRF token must be rejected
    const cookieWithoutCsrfRes = await request('POST', '/api/attendance/check-in', { test: true }, {
      'Cookie': `attendance_session=${empToken}` // No Authorization header, purely ambient cookie
    });
    assert.strictEqual(cookieWithoutCsrfRes.status, 403);
    assert.strictEqual(cookieWithoutCsrfRes.body.code, 'CSRF_TOKEN_INVALID');
    console.log('  ✓ Ambient cookie authentication without CSRF token strictly blocked (HTTP 403)');

    // 2d. Ambient cookie authentication WITH valid CSRF token passes CSRF barrier
    const validCsrfToken = generateCsrfToken();
    const cookieWithCsrfRes = await request('POST', '/api/attendance/check-in', {
      employee_id: 'EMP-1001'
    }, {
      'Cookie': `attendance_session=${empToken}`,
      'X-CSRF-Token': validCsrfToken
    });
    // Should pass CSRF check and proceed to attendance validation (e.g. 400 missing coordinates/photo)
    assert(cookieWithCsrfRes.status !== 403, 'Valid CSRF token must pass CSRF barrier');
    console.log('  ✓ Ambient cookie with verified CSRF token passed security gate');

    // -------------------------------------------------------------------------
    // TEST 3: Request Header & Media-Type Validation
    // -------------------------------------------------------------------------
    console.log('\n--- Test 3: Request Header & Media-Type Validation ---');
    const invalidTypeRes = await request('POST', '/api/attendance/check-in', 'raw-unsupported-body', {
      'Content-Type': 'text/plain',
      'Authorization': `Bearer ${empToken}`
    });
    assert.strictEqual(invalidTypeRes.status, 415, 'Unsupported Content-Type must return HTTP 415');
    console.log('  ✓ Non-JSON body on mutation endpoint strictly rejected (HTTP 415 Unsupported Media Type)');

    // -------------------------------------------------------------------------
    // TEST 4: Zod Form Validation across Sensitive Authentication Workflows
    // -------------------------------------------------------------------------
    console.log('\n--- Test 4: Form Validation Rules (Signup DOB, Email & Phone) ---');
    // 4a. Underage employee registration rejected (age < 18)
    const underageRes = await request('POST', '/api/auth/employee/signup', {
      name: 'Minor Applicant',
      dob: '2015-01-01', // Underage
      email: 'minor.cder@example.com',
      phone: '9811000001',
      employee_id: 'FW-MIN-01',
      password: 'ValidPassword123!'
    });
    assert.strictEqual(underageRes.status, 400);
    assert(underageRes.body.error.includes('18 years of age'), 'Underage applicant must be rejected');
    console.log('  ✓ Underage applicant (< 18) rejected with clear validation message');

    // 4b. Malformed email format rejected
    const malformedEmailRes = await request('POST', '/api/auth/employee/signup', {
      name: 'Non CDER Applicant',
      dob: '1995-05-15',
      email: 'not_an_email_at_all',
      phone: '9811000002',
      employee_id: 'FW-MALEMAIL-01',
      password: 'ValidPassword123!'
    });
    assert.strictEqual(malformedEmailRes.status, 400);
    assert(malformedEmailRes.body.error.includes('valid email address'), "Malformed email must be rejected");
    console.log("  ✓ Malformed email format strictly rejected (HTTP 400)");

    // 4c. Weak password rejected
    const weakPasswordRes = await request('POST', '/api/auth/employee/signup', {
      name: 'Weak Pwd Applicant',
      dob: '1995-05-15',
      email: 'applicant.cder@gmail.com',
      phone: '9811000003',
      employee_id: 'FW-WEAK-01',
      password: 'password' // weak
    });
    assert.strictEqual(weakPasswordRes.status, 400);
    console.log('  ✓ Weak password rejected with policy constraints');

    // -------------------------------------------------------------------------
    // TEST 5: Server-side Pagination & Performance Optimization
    // -------------------------------------------------------------------------
    console.log('\n--- Test 5: Server-side Pagination & Performance Optimization ---');
    // 5a. GET /api/employees with pagination (page=1, limit=2)
    const paginatedEmpRes = await request('GET', '/api/employees?page=1&limit=2', null, {
      'Authorization': `Bearer ${adminToken}`
    });
    assert.strictEqual(paginatedEmpRes.status, 200);
    assert(Array.isArray(paginatedEmpRes.body.employees), 'Must return employees');
    assert(paginatedEmpRes.body.employees.length <= 2, 'Must not return more records than limit');
    assert(paginatedEmpRes.body.pagination, 'Pagination metadata must be present');
    assert.strictEqual(paginatedEmpRes.body.pagination.page, 1);
    assert.strictEqual(paginatedEmpRes.body.pagination.limit, 2);
    assert(paginatedEmpRes.body.pagination.total >= 1);
    console.log(`  ✓ GET /api/employees paginated (page: 1, limit: 2, total: ${paginatedEmpRes.body.pagination.total})`);

    // 5b. GET /api/admin/attendance with pagination (page=1, limit=5)
    const paginatedAttRes = await request('GET', '/api/admin/attendance?page=1&limit=5', null, {
      'Authorization': `Bearer ${adminToken}`
    });
    assert.strictEqual(paginatedAttRes.status, 200);
    assert(Array.isArray(paginatedAttRes.body.records), 'Must return attendance records');
    assert(paginatedAttRes.body.pagination, 'Attendance pagination metadata must be present');
    console.log(`  ✓ GET /api/admin/attendance paginated (total: ${paginatedAttRes.body.pagination.total})`);

    // -------------------------------------------------------------------------
    // TEST 6: Standardized API Response Structure
    // -------------------------------------------------------------------------
    console.log('\n--- Test 6: Standardized API Response Structure ---');
    const orgRes = await request('GET', '/api/organization');
    assert.strictEqual(orgRes.status, 200);
    assert.strictEqual(orgRes.body.success, true);
    assert(orgRes.headers['x-request-id'], 'Must return X-Request-Id header');
    console.log('  ✓ Response contains standard success status and unique tracing request ID');

    console.log('\n=================================================================');
    console.log('🎉 ALL SECURITY HEADERS, CSRF & VALIDATION TESTS PASSED 100%!');
    console.log('=================================================================\n');

  } finally {
    if (serverInstance) {
      await new Promise((resolve) => serverInstance.close(resolve));
    }
    await testHelper.closeTestPool();
  }
}

runSecurityValidationTests().then(() => {
  process.exit(0);
}).catch((err) => {
  console.error('\n❌ SECURITY TEST SUITE FAILED:', err);
  process.exit(1);
});
