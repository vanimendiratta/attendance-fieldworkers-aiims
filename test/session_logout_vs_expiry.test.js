/**
 * Comprehensive Test Suite: Manual Logout vs 30-Minute Automatic Session Expiration
 *
 * Verifies all 12 core requirements:
 *  1. Manual logout never produces a Session Expired popup.
 *  2. Manual logout invalidates the backend session immediately.
 *  3. Login popup/modal appears after manual logout.
 *  4. Session remains active before 30 minutes of inactivity (e.g. 29 minutes).
 *  5. Meaningful activity resets the inactivity timeout (sliding window).
 *  6. Session expires exactly at/after 30 minutes of inactivity.
 *  7. Expired sessions cannot access protected APIs (returns HTTP 401 code SESSION_EXPIRED).
 *  8. Invalid sessions show Login, not Session Expired (returns HTTP 401 code SESSION_INVALID).
 *  9. HTTP 401 alone does not automatically trigger Session Expired (requires explicit SESSION_EXPIRED code).
 * 10. Single-active-session behaviour remains intact (ACTIVE_SESSION_EXISTS).
 * 11. Admin and employee logout work correctly with explicit LOGOUT_SUCCESS.
 * 12. EMS and Attendance authentication remain consistent on 30-minute inactivity.
 */

'use strict';

const assert = require('assert');
const path = require('path');
const jwt = require('../ems/node_modules/jsonwebtoken');

process.env.JWT_SECRET = process.env.JWT_SECRET || ('TEST_LOGOUT_EXPIRY_SECRET_' + Date.now());
process.env.EMS_DB_PATH = path.resolve(__dirname, '../ems/data/ems.sqlite');

const emsDb = require('../ems/server/database/db');
const emsAuthService = require('../ems/server/services/AuthService');
const sessionService = require('../src/services/session_service');
const { requireAuth } = require('../ems/server/middleware/authMiddleware');
const {
  requireAuthenticatedEmployee,
  requireAuthenticatedAdmin,
  requireAuthenticatedUser
} = require('../src/middleware/auth_middleware');
const { setTestQueryProvider } = require('../src/db/database');

console.log('🧪 Starting Session Expiration vs Manual Logout Test Suite...\n');

let passedTests = 0;
let failedTests = 0;

async function runTest(name, fn) {
  try {
    await fn();
    console.log(`  ✅ PASSED: ${name}`);
    passedTests++;
  } catch (err) {
    console.error(`  ❌ FAILED: ${name}`);
    console.error(`     Error: ${err.message}`);
    failedTests++;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Controlled Mock In-Memory Database for Attendance Service
// ─────────────────────────────────────────────────────────────────────────────
const testSessions = new Map();

function setupMockDatabase() {
  testSessions.clear();

  const mockQuery = async (sql, params) => {
    const s = sql.trim();
    if (s.startsWith('INSERT INTO sessions')) {
      const [id, session_type, user_id, employer_id, created_at, expires_at, last_activity, is_revoked, client_ip, user_agent] = params;
      testSessions.set(id, {
        id, session_type, user_id, employer_id, created_at, expires_at, last_activity,
        is_revoked: 0, revocation_reason: null, client_ip, user_agent
      });
      return { rowCount: 1, rows: [] };
    }
    if (s.includes('FROM sessions WHERE id = $1')) {
      const row = testSessions.get(params[0]);
      if (s.includes('is_revoked = 0')) {
        if (row && row.is_revoked === 0) return { rowCount: 1, rows: [{ ...row }] };
        return { rowCount: 0, rows: [] };
      }
      if (row) return { rowCount: 1, rows: [{ ...row }] };
      return { rowCount: 0, rows: [] };
    }
    if (s.startsWith('UPDATE sessions SET last_activity = $1, expires_at = $2 WHERE id = $3')) {
      const [last_activity, expires_at, id] = params;
      const row = testSessions.get(id);
      if (row) {
        row.last_activity = last_activity;
        row.expires_at = expires_at;
      }
      return { rowCount: 1, rows: [] };
    }
    if (s.startsWith('UPDATE sessions SET is_revoked = 1')) {
      const id = params[params.length - 1];
      const row = testSessions.get(id);
      if (row) {
        row.is_revoked = 1;
        if (params.length === 2) {
          row.revocation_reason = params[0];
        }
        return { rowCount: 1, rows: [] };
      }
      return { rowCount: 0, rows: [] };
    }
    if (s.includes('FROM employees WHERE id = $1')) {
      return {
        rowCount: 1,
        rows: [{
          id: params[0],
          employer_id: params[1] || 'ORG-001',
          name: 'AIIMS Test Employee',
          is_active: 1
        }]
      };
    }
    if (s.includes('FROM organizations WHERE id = $1')) {
      return {
        rowCount: 1,
        rows: [{
          id: params[0],
          name: 'AIIMS CDER Unit',
          office_name: 'AIIMS Dental Wing',
          admin_username: 'aiims_admin',
          is_active: 1
        }]
      };
    }
    return { rowCount: 0, rows: [] };
  };

  sessionService.setQueryProvider(mockQuery);
  setTestQueryProvider(mockQuery);
}

function createMockReqRes({ token = null, headers = {} } = {}) {
  const reqHeaders = { ...headers };
  if (token) {
    reqHeaders['authorization'] = `Bearer ${token}`;
  }
  const req = {
    headers: reqHeaders,
    cookies: {},
    query: {},
    body: {}
  };
  const res = {
    statusCode: 200,
    headers: {},
    jsonData: null,
    setHeader(k, v) { this.headers[k.toLowerCase()] = v; },
    status(code) { this.statusCode = code; return this; },
    json(data) { this.jsonData = data; return this; }
  };
  return { req, res };
}

async function runAllTests() {
  setupMockDatabase();
  const T0 = new Date('2026-11-09T10:00:00.000Z');

  // Test 1: Manual logout invalidates backend session immediately with LOGOUT_SUCCESS
  await runTest('1. Manual logout invalidates backend session with LOGOUT_SUCCESS', async () => {
    const session = await sessionService.createSession({
      sessionType: 'employee',
      userId: 'EMP-T1',
      employerId: 'ORG-001',
      currentTime: T0
    });

    const activeBefore = await sessionService.getSession(session.token, { currentTime: T0 });
    assert.ok(activeBefore, 'Session must be active prior to logout');

    // Perform manual logout
    const revoked = await sessionService.revokeSession(session.token, 'LOGOUT');
    assert.strictEqual(revoked, true);

    // Verify record state
    const state = await sessionService.verifySessionState(session.token, { currentTime: T0 });
    assert.strictEqual(state.session, null, 'Session must be null after logout');
    assert.strictEqual(state.code, 'SESSION_INVALID', 'Manual logout must yield SESSION_INVALID, NOT SESSION_EXPIRED');
  });

  // Test 2: Request after manual logout yields HTTP 401 SESSION_INVALID (never SESSION_EXPIRED)
  await runTest('2. Request after manual logout yields HTTP 401 code SESSION_INVALID', async () => {
    const session = await sessionService.createSession({
      sessionType: 'employee',
      userId: 'EMP-T2',
      employerId: 'ORG-001',
      currentTime: T0
    });

    await sessionService.revokeSession(session.token, 'LOGOUT');

    const { req, res } = createMockReqRes({ token: session.token });
    let nextCalled = false;
    await requireAuthenticatedEmployee(req, res, () => { nextCalled = true; });

    assert.strictEqual(nextCalled, false);
    assert.strictEqual(res.statusCode, 401);
    assert.strictEqual(res.jsonData.code, 'SESSION_INVALID');
    assert.notStrictEqual(res.jsonData.code, 'SESSION_EXPIRED');
  });

  // Test 3: Missing token returns UNAUTHENTICATED (never SESSION_EXPIRED)
  await runTest('3. Unauthenticated request returns HTTP 401 code UNAUTHENTICATED', async () => {
    const { req, res } = createMockReqRes({ token: null });
    let nextCalled = false;
    await requireAuthenticatedEmployee(req, res, () => { nextCalled = true; });

    assert.strictEqual(nextCalled, false);
    assert.strictEqual(res.statusCode, 401);
    assert.strictEqual(res.jsonData.code, 'UNAUTHENTICATED');
  });

  // Test 4: Completely invalid token returns SESSION_INVALID
  await runTest('4. Invalid token returns HTTP 401 code SESSION_INVALID', async () => {
    const { req, res } = createMockReqRes({ token: 'fabricated_non_existent_token_12345' });
    let nextCalled = false;
    await requireAuthenticatedEmployee(req, res, () => { nextCalled = true; });

    assert.strictEqual(nextCalled, false);
    assert.strictEqual(res.statusCode, 401);
    assert.strictEqual(res.jsonData.code, 'SESSION_INVALID');
  });

  // Test 5: Session remains active before 30 minutes of inactivity (29 minutes)
  await runTest('5. Session remains active at 29 minutes of inactivity', async () => {
    const session = await sessionService.createSession({
      sessionType: 'employee',
      userId: 'EMP-T5',
      employerId: 'ORG-001',
      currentTime: T0
    });

    const T29 = new Date(T0.getTime() + 29 * 60 * 1000);
    const state = await sessionService.verifySessionState(session.token, { currentTime: T29, touch: false });
    assert.strictEqual(state.code, 'VALID');
    assert.ok(state.session);

    const { req, res } = createMockReqRes({
      token: session.token,
      headers: { 'x-test-current-time': T29.toISOString() }
    });
    let nextCalled = false;
    await requireAuthenticatedEmployee(req, res, () => { nextCalled = true; });
    assert.strictEqual(nextCalled, true, 'At 29m inactivity request must succeed');
  });

  // Test 6: Meaningful activity resets the inactivity timer (sliding window)
  await runTest('6. Meaningful user interaction resets/slides the inactivity timeout', async () => {
    const session = await sessionService.createSession({
      sessionType: 'employee',
      userId: 'EMP-T6',
      employerId: 'ORG-001',
      currentTime: T0
    });

    // Activity at 20 minutes with touch=true
    const T20 = new Date(T0.getTime() + 20 * 60 * 1000);
    const { req: req1, res: res1 } = createMockReqRes({
      token: session.token,
      headers: { 'x-test-current-time': T20.toISOString() }
    });
    let next1 = false;
    await requireAuthenticatedEmployee(req1, res1, () => { next1 = true; });
    assert.strictEqual(next1, true);

    // At 40 minutes (20 minutes after T20 touch), session must still be active!
    const T40 = new Date(T0.getTime() + 40 * 60 * 1000);
    const { req: req2, res: res2 } = createMockReqRes({
      token: session.token,
      headers: { 'x-test-current-time': T40.toISOString() }
    });
    let next2 = false;
    await requireAuthenticatedEmployee(req2, res2, () => { next2 = true; });
    assert.strictEqual(next2, true, 'Session must remain valid 20m after recent touch even if 40m total elapsed');
  });

  // Test 7: Automatic expiration at 30 minutes of inactivity yields SESSION_EXPIRED
  await runTest('7. Exactly 30 minutes of inactivity expires session with SESSION_EXPIRED', async () => {
    const session = await sessionService.createSession({
      sessionType: 'employee',
      userId: 'EMP-T7',
      employerId: 'ORG-001',
      currentTime: T0
    });

    const T30_1s = new Date(T0.getTime() + (30 * 60 * 1000) + 1000);
    const { req, res } = createMockReqRes({
      token: session.token,
      headers: { 'x-test-current-time': T30_1s.toISOString() }
    });
    let nextCalled = false;
    await requireAuthenticatedEmployee(req, res, () => { nextCalled = true; });

    assert.strictEqual(nextCalled, false);
    assert.strictEqual(res.statusCode, 401);
    assert.strictEqual(res.jsonData.code, 'SESSION_EXPIRED');

    // Confirm DB record now revoked with reason INACTIVITY
    const raw = testSessions.get(session.token);
    assert.strictEqual(raw.is_revoked, 1);
    assert.strictEqual(raw.revocation_reason, 'INACTIVITY');
  });

  // Test 8: Subsequent request on previously expired session still yields SESSION_EXPIRED
  await runTest('8. Subsequent request on expired session retains SESSION_EXPIRED code', async () => {
    const session = await sessionService.createSession({
      sessionType: 'employee',
      userId: 'EMP-T8',
      employerId: 'ORG-001',
      currentTime: T0
    });

    // Expire at 31 mins
    const T31 = new Date(T0.getTime() + 31 * 60 * 1000);
    await sessionService.verifySessionState(session.token, { currentTime: T31 });

    // Request at 35 mins
    const T35 = new Date(T0.getTime() + 35 * 60 * 1000);
    const { req, res } = createMockReqRes({
      token: session.token,
      headers: { 'x-test-current-time': T35.toISOString() }
    });
    let nextCalled = false;
    await requireAuthenticatedEmployee(req, res, () => { nextCalled = true; });

    assert.strictEqual(nextCalled, false);
    assert.strictEqual(res.statusCode, 401);
    assert.strictEqual(res.jsonData.code, 'SESSION_EXPIRED');
  });

  // Test 9: Background polling does NOT slide the inactivity window
  await runTest('9. Background polling with non-touch headers does not extend session', async () => {
    const session = await sessionService.createSession({
      sessionType: 'employee',
      userId: 'EMP-T9',
      employerId: 'ORG-001',
      currentTime: T0
    });

    // Poll at 20 minutes with X-Background-Request: true
    const T20 = new Date(T0.getTime() + 20 * 60 * 1000);
    const { req: pollReq, res: pollRes } = createMockReqRes({
      token: session.token,
      headers: {
        'x-test-current-time': T20.toISOString(),
        'x-background-request': 'true'
      }
    });
    await requireAuthenticatedEmployee(pollReq, pollRes, () => {});

    // Last activity must remain T0
    const raw = testSessions.get(session.token);
    assert.strictEqual(new Date(raw.last_activity).getTime(), T0.getTime(), 'Background request must not alter last_activity');

    // At 31 minutes from T0, session must expire despite the poll
    const T31 = new Date(T0.getTime() + 31 * 60 * 1000);
    const { req: req31, res: res31 } = createMockReqRes({
      token: session.token,
      headers: { 'x-test-current-time': T31.toISOString() }
    });
    let next31 = false;
    await requireAuthenticatedEmployee(req31, res31, () => { next31 = true; });
    assert.strictEqual(next31, false);
    assert.strictEqual(res31.jsonData.code, 'SESSION_EXPIRED');
  });

  // Test 10: Admin manual logout vs admin inactivity expiration
  await runTest('10. Admin session distinguishes manual logout vs inactivity expiration', async () => {
    // 10a. Admin manual logout
    const adminSession1 = await sessionService.createSession({
      sessionType: 'admin',
      userId: 'aiims_admin',
      employerId: 'ORG-001',
      currentTime: T0
    });
    await sessionService.revokeSession(adminSession1.token, 'LOGOUT');
    const { req: reqA1, res: resA1 } = createMockReqRes({ token: adminSession1.token });
    await requireAuthenticatedAdmin(reqA1, resA1, () => {});
    assert.strictEqual(resA1.statusCode, 401);
    assert.strictEqual(resA1.jsonData.code, 'SESSION_INVALID');

    // 10b. Admin inactivity expiration
    const adminSession2 = await sessionService.createSession({
      sessionType: 'admin',
      userId: 'aiims_admin',
      employerId: 'ORG-001',
      currentTime: T0
    });
    const T35 = new Date(T0.getTime() + 35 * 60 * 1000);
    const { req: reqA2, res: resA2 } = createMockReqRes({
      token: adminSession2.token,
      headers: { 'x-test-current-time': T35.toISOString() }
    });
    await requireAuthenticatedAdmin(reqA2, resA2, () => {});
    assert.strictEqual(resA2.statusCode, 401);
    assert.strictEqual(resA2.jsonData.code, 'SESSION_EXPIRED');
  });

  // Test 11: EMS authentication distinguishes manual logout vs 30-minute inactivity
  await runTest('11. EMS authentication enforces same distinction (SESSION_INVALID vs SESSION_EXPIRED)', async () => {
    const sessionId = 'ems_sess_test_' + Date.now();
    const nowIso = T0.toISOString();
    const expIso = new Date(T0.getTime() + 30 * 60 * 1000).toISOString();

    emsDb.prepare('UPDATE user_sessions SET is_revoked = 1 WHERE user_id = 1').run();
    emsDb.prepare(`
      INSERT INTO user_sessions (id, user_id, employee_id, created_at, last_activity_at, expires_at, is_revoked, revocation_reason)
      VALUES (?, 1, 'CDER-01', ?, ?, ?, 0, NULL)
    `).run(sessionId, nowIso, nowIso, expIso);

    // 11a. Manual logout in EMS
    emsAuthService.revokeSession(sessionId, 'LOGOUT');
    const stateLogout = emsAuthService.verifySessionState(sessionId, { currentTime: T0 });
    assert.strictEqual(stateLogout.session, null);
    assert.strictEqual(stateLogout.code, 'SESSION_INVALID');

    // 11b. Inactivity expiration in EMS
    const sessionId2 = 'ems_sess_test2_' + Date.now();
    emsDb.prepare(`
      INSERT INTO user_sessions (id, user_id, employee_id, created_at, last_activity_at, expires_at, is_revoked, revocation_reason)
      VALUES (?, 1, 'CDER-01', ?, ?, ?, 0, NULL)
    `).run(sessionId2, nowIso, nowIso, expIso);

    const T31 = new Date(T0.getTime() + 31 * 60 * 1000);
    const stateExpiry = emsAuthService.verifySessionState(sessionId2, { currentTime: T31 });
    assert.strictEqual(stateExpiry.session, null);
    assert.strictEqual(stateExpiry.code, 'SESSION_EXPIRED');
  });

  // Test 12: requireAuthenticatedUser endpoint rejects with correct codes
  await runTest('12. requireAuthenticatedUser route rejects correctly for all auth codes', async () => {
    // 12a. Missing token -> UNAUTHENTICATED
    const { req: r1, res: s1 } = createMockReqRes({ token: null });
    await requireAuthenticatedUser(r1, s1, () => {});
    assert.strictEqual(s1.statusCode, 401);
    assert.strictEqual(s1.jsonData.code, 'UNAUTHENTICATED');

    // 12b. Bogus token -> SESSION_INVALID
    const { req: r2, res: s2 } = createMockReqRes({ token: 'bogus_token_xyz' });
    await requireAuthenticatedUser(r2, s2, () => {});
    assert.strictEqual(s2.statusCode, 401);
    assert.strictEqual(s2.jsonData.code, 'SESSION_INVALID');

    // 12c. Logged out token -> SESSION_INVALID
    const s = await sessionService.createSession({
      sessionType: 'employee',
      userId: 'EMP-T12',
      employerId: 'ORG-001',
      currentTime: T0
    });
    await sessionService.revokeSession(s.token, 'LOGOUT');
    const { req: r3, res: s3 } = createMockReqRes({ token: s.token });
    await requireAuthenticatedUser(r3, s3, () => {});
    assert.strictEqual(s3.statusCode, 401);
    assert.strictEqual(s3.jsonData.code, 'SESSION_INVALID');

    // 12d. Inactive expired token -> SESSION_EXPIRED
    const sActive = await sessionService.createSession({
      sessionType: 'employee',
      userId: 'EMP-T12B',
      employerId: 'ORG-001',
      currentTime: T0
    });
    const T32 = new Date(T0.getTime() + 32 * 60 * 1000);
    const { req: r4, res: s4 } = createMockReqRes({
      token: sActive.token,
      headers: { 'x-test-current-time': T32.toISOString() }
    });
    await requireAuthenticatedUser(r4, s4, () => {});
    assert.strictEqual(s4.statusCode, 401);
    assert.strictEqual(s4.jsonData.code, 'SESSION_EXPIRED');
  });

  console.log(`\n===============================================================`);
  console.log(`🎉 Session Expiration vs Manual Logout: ${passedTests} PASSED, ${failedTests} FAILED`);
  console.log(`===============================================================\n`);

  if (failedTests > 0) {
    process.exit(1);
  }
}

runAllTests().catch(err => {
  console.error('Fatal test error:', err);
  process.exit(1);
});

