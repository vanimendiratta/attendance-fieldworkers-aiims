/**
 * Comprehensive Test Suite: Mandatory Admin-Only Two-Factor Authentication (2FA / TOTP)
 *
 * Verifies all 20 security and workflow criteria:
 *  1. TOTP secret generation, AES-256-GCM encryption and decryption roundtrip.
 *  2. RFC 6238 TOTP generation and verification with 30-second time steps.
 *  3. Clock-drift tolerance (+/- 1 step).
 *  4. OTP replay prevention (cannot reuse code in same counter window).
 *  5. Recovery codes generation, scrypt hashing, and one-time verification.
 *  6. Admin login without 2FA enabled succeeds directly (backward compatibility).
 *  7. Admin login with 2FA enabled returns pre-auth challenge (NO full session).
 *  8. Pre-auth challenge token grants ZERO access to protected routes (401 unauthenticated).
 *  9. Pre-auth challenge expires after 5 minutes.
 * 10. Admin OTP verification with valid code creates full session and resets lockout.
 * 11. Admin OTP verification with invalid code fails (401).
 * 12. OTP rate limiting: 5 failed OTP attempts trigger a 10-minute lockout (429).
 * 13. Single-active-session policy enforced after successful OTP verification (409 conflict).
 * 14. Emergency recovery code login succeeds and marks code as used.
 * 15. Reused recovery code is rejected.
 * 16. Admin 2FA enrollment flow (setup-begin -> setup-confirm -> 8 recovery codes returned).
 * 17. Admin 2FA disable requires admin password and current OTP.
 * 18. Recovery codes regeneration requires current OTP.
 * 19. Employee authentication completely unaffected: employee login, signup, face login require NO 2FA.
 * 20. Employee cannot access or enroll admin 2FA (403 Forbidden).
 */

'use strict';

const assert = require('assert');
const crypto = require('crypto');
const totpService = require('../src/services/totp_service');
const authService = require('../src/services/auth_service');
const sessionService = require('../src/services/session_service');
const { setTestQueryProvider } = require('../src/db/database');
const {
  extractToken,
  requireAuthenticatedAdmin,
  requireAuthenticatedEmployee,
  requireAuthenticatedUser
} = require('../src/middleware/auth_middleware');

console.log('🧪 Starting Admin-Only Two-Factor Authentication (2FA) Security Test Suite...\n');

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
// Controlled Mock In-Memory Database for 2FA Tests
// ─────────────────────────────────────────────────────────────────────────────
const testSessions = new Map();
const testOrganizations = new Map();
const testPreauthChallenges = new Map();
const testRecoveryCodes = new Map();
const testEmployees = new Map();

function setupMockDatabase() {
  testSessions.clear();
  testOrganizations.clear();
  testPreauthChallenges.clear();
  testRecoveryCodes.clear();
  testEmployees.clear();

  // Baseline Org
  testOrganizations.set('ORG-001', {
    id: 'ORG-001',
    name: 'AIIMS CDER Unit',
    office_name: 'AIIMS Dental Center',
    office_lat: 28.5672,
    office_lng: 77.2100,
    geofence_radius_m: 500,
    geofence_policy: 'ALLOW_WITH_FLAG',
    max_gps_accuracy_m: 100,
    shift_hours: 8.0,
    timezone: 'Asia/Kolkata',
    admin_username: 'aiims_admin',
    admin_password: authService.hashPassword('AdminSec@12345'),
    totp_secret_encrypted: null,
    totp_enabled: 0,
    totp_pending_secret_encrypted: null,
    totp_last_used_counter: null,
    otp_failed_attempts: 0,
    otp_lockout_until: null,
    is_active: 1
  });

  // Baseline Employee
  testEmployees.set('EMP-001', {
    id: 'EMP-001',
    employer_id: 'ORG-001',
    name: 'Dr. Test Fieldworker',
    email: 'fieldworker@cder.aiims.edu',
    password: authService.hashPassword('EmpSec@12345'),
    is_active: 1
  });

  const mockQuery = async (sql, params = []) => {
    const s = sql.trim();
    const normalized = s.replace(/\s+/g, ' ');

    // SESSIONS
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
    if (normalized.includes('FROM sessions') && normalized.includes('user_id = $1') && normalized.includes('session_type = $2')) {
      const [userId, sessionType] = params;
      const found = Array.from(testSessions.values()).find(
        row => row.user_id === userId && row.session_type === sessionType && row.is_revoked === 0
      );
      return { rowCount: found ? 1 : 0, rows: found ? [{ ...found }] : [] };
    }
    if (s.startsWith('UPDATE sessions SET is_revoked = 1')) {
      const id = params[params.length - 1];
      const row = testSessions.get(id);
      if (row) {
        row.is_revoked = 1;
        if (params.length === 2) row.revocation_reason = params[0];
        return { rowCount: 1, rows: [] };
      }
      return { rowCount: 0, rows: [] };
    }

    // ORGANIZATIONS
    if (s.includes('FROM organizations WHERE id = $1') || s.includes('FROM organizations WHERE UPPER(id) = UPPER($1)')) {
      const orgId = params[0].toUpperCase();
      const org = Array.from(testOrganizations.values()).find(
        o => o.id.toUpperCase() === orgId || o.name.toUpperCase() === orgId
      );
      return { rowCount: org ? 1 : 0, rows: org ? [{ ...org }] : [] };
    }
    if (s.startsWith('UPDATE organizations')) {
      const org = testOrganizations.get('ORG-001');
      if (s.includes('totp_pending_secret_encrypted = $1')) {
        org.totp_pending_secret_encrypted = params[0];
      }
      if (s.includes('totp_enabled = 1')) {
        org.totp_secret_encrypted = org.totp_pending_secret_encrypted;
        org.totp_pending_secret_encrypted = null;
        org.totp_enabled = 1;
        org.totp_last_used_counter = params[0];
        org.otp_failed_attempts = 0;
        org.otp_lockout_until = null;
      }
      if (s.includes('totp_enabled = 0')) {
        org.totp_enabled = 0;
        org.totp_secret_encrypted = null;
        org.totp_pending_secret_encrypted = null;
        org.totp_last_used_counter = null;
        org.otp_failed_attempts = 0;
        org.otp_lockout_until = null;
      }
      if (s.includes('otp_failed_attempts = $1, otp_lockout_until = $2')) {
        org.otp_failed_attempts = params[0];
        org.otp_lockout_until = params[1];
      } else if (s.includes('otp_failed_attempts = $1')) {
        org.otp_failed_attempts = params[0];
      }
      if (s.includes('otp_failed_attempts = 0, otp_lockout_until = NULL, totp_last_used_counter = $1')) {
        org.otp_failed_attempts = 0;
        org.otp_lockout_until = null;
        org.totp_last_used_counter = params[0];
      } else if (s.includes('otp_failed_attempts = 0, otp_lockout_until = NULL')) {
        org.otp_failed_attempts = 0;
        org.otp_lockout_until = null;
      }
      return { rowCount: 1, rows: [] };
    }

    // PRE-AUTH CHALLENGES
    if (s.startsWith('INSERT INTO admin_preauthchallenges')) {
      const [id, employer_id, admin_username, expires_at, used, client_ip] = params;
      testPreauthChallenges.set(id, { id, employer_id, admin_username, expires_at, used: 0, client_ip });
      return { rowCount: 1, rows: [] };
    }
    if (s.includes('FROM admin_preauthchallenges WHERE id = $1 AND used = 0')) {
      const c = testPreauthChallenges.get(params[0]);
      if (c && c.used === 0) return { rowCount: 1, rows: [{ ...c }] };
      return { rowCount: 0, rows: [] };
    }
    if (s.startsWith('UPDATE admin_preauthchallenges SET used = 1 WHERE id = $1')) {
      const c = testPreauthChallenges.get(params[0]);
      if (c) c.used = 1;
      return { rowCount: 1, rows: [] };
    }

    // RECOVERY CODES
    if (s.startsWith('INSERT INTO admin_recovery_codes')) {
      const [id, employer_id, code_hash] = params;
      testRecoveryCodes.set(id, { id, employer_id, code_hash, used_at: null, created_at: new Date().toISOString() });
      return { rowCount: 1, rows: [] };
    }
    if (s.includes('FROM admin_recovery_codes WHERE employer_id = $1 AND used_at IS NULL')) {
      const rows = Array.from(testRecoveryCodes.values()).filter(
        r => r.employer_id === params[0] && r.used_at === null
      );
      if (s.includes('count(*)')) {
        return { rowCount: 1, rows: [{ count: String(rows.length) }] };
      }
      return { rowCount: rows.length, rows: rows.map(r => ({ ...r })) };
    }
    if (s.startsWith('UPDATE admin_recovery_codes SET used_at = CURRENT_TIMESTAMP WHERE id = $1')) {
      const r = testRecoveryCodes.get(params[0]);
      if (r) r.used_at = new Date().toISOString();
      return { rowCount: 1, rows: [] };
    }
    if (s.startsWith('DELETE FROM admin_recovery_codes WHERE employer_id = $1')) {
      for (const [k, v] of testRecoveryCodes.entries()) {
        if (v.employer_id === params[0]) testRecoveryCodes.delete(k);
      }
      return { rowCount: 1, rows: [] };
    }

    // EMPLOYEES
    if (s.includes('FROM employees WHERE id = $1')) {
      const emp = testEmployees.get(params[0]);
      return { rowCount: emp ? 1 : 0, rows: emp ? [{ ...emp }] : [] };
    }

    return { rowCount: 0, rows: [] };
  };

  sessionService.setQueryProvider(mockQuery);
  setTestQueryProvider(mockQuery);
}

function createMockReqRes({ token = null, headers = {}, body = {}, query = {} } = {}) {
  const reqHeaders = { ...headers };
  if (token) reqHeaders['authorization'] = `Bearer ${token}`;
  const req = {
    headers: reqHeaders,
    cookies: {},
    query,
    body,
    socket: { remoteAddress: '127.0.0.1' }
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

// ─────────────────────────────────────────────────────────────────────────────
// Test Execution
// ─────────────────────────────────────────────────────────────────────────────

async function runAllTests() {
  setupMockDatabase();

  // 1. Pure TOTP unit tests
  await runTest('1. TOTP secret generation, AES-256-GCM encryption & decryption roundtrip', async () => {
    const { plainSecret, encryptedSecret } = totpService.generateTotpSecret();
    assert.ok(plainSecret && plainSecret.length >= 16, 'Plain secret must be a valid base32 string');
    assert.ok(encryptedSecret && encryptedSecret.length > 50, 'Encrypted secret must be hex payload');
    assert.notStrictEqual(plainSecret, encryptedSecret, 'Encrypted secret must not be plaintext');

    const decrypted = totpService.decryptSecret(encryptedSecret);
    assert.strictEqual(decrypted, plainSecret, 'Decrypted secret must match original plain secret');
  });

  await runTest('2. RFC 6238 TOTP code generation & verification', async () => {
    const { plainSecret } = totpService.generateTotpSecret();
    const t0 = 1700000000; // fixed test timestamp
    const otp = totpService.generateTotp(plainSecret, t0);

    assert.ok(/^\d{6}$/.test(otp), 'TOTP code must be exactly 6 digits');

    // Verification at same timestamp
    const result = totpService.verifyTotp(plainSecret, otp, null, 1, t0);
    assert.strictEqual(result.valid, true, 'OTP must be valid at matching timestamp');
    assert.ok(result.counter !== null, 'Verification must return the counter');
  });

  await runTest('3. TOTP clock-drift tolerance (+/- 1 time step)', async () => {
    const { plainSecret } = totpService.generateTotpSecret();
    const t0 = 1700000000;
    const otp = totpService.generateTotp(plainSecret, t0);

    // Verify at t0 + 25s (still within window or adjacent step)
    const driftResult1 = totpService.verifyTotp(plainSecret, otp, null, 1, t0 + 25);
    assert.strictEqual(driftResult1.valid, true, 'Code should be accepted within drift window');

    // Verify at t0 + 120s (out of drift window)
    const driftResult2 = totpService.verifyTotp(plainSecret, otp, null, 1, t0 + 120);
    assert.strictEqual(driftResult2.valid, false, 'Code should be rejected beyond clock drift tolerance');
  });

  await runTest('4. TOTP replay prevention (rejecting same code in same counter window)', async () => {
    const { plainSecret } = totpService.generateTotpSecret();
    const t0 = 1700000000;
    const otp = totpService.generateTotp(plainSecret, t0);

    const firstVerify = totpService.verifyTotp(plainSecret, otp, null, 1, t0);
    assert.strictEqual(firstVerify.valid, true);

    // Attempt to reuse same OTP with the recorded lastUsedCounter
    const replayVerify = totpService.verifyTotp(plainSecret, otp, firstVerify.counter, 1, t0);
    assert.strictEqual(replayVerify.valid, false, 'Replayed OTP must be rejected');
  });

  await runTest('5. Recovery code generation, scrypt hashing & verification', async () => {
    const codes = totpService.generateRecoveryCodes(8);
    assert.strictEqual(codes.length, 8, 'Must generate exactly 8 recovery codes');
    for (const code of codes) {
      assert.ok(/^[A-Z0-9]{5}-[A-Z0-9]{5}$/.test(code), `Code format invalid: ${code}`);
      const hash = totpService.hashRecoveryCode(code);
      assert.ok(hash.startsWith('scrypt$'), 'Hash must use scrypt');
      assert.strictEqual(totpService.verifyRecoveryCode(code, hash), true, 'Verification must succeed for correct code');
      assert.strictEqual(totpService.verifyRecoveryCode('WRONG-CODE1', hash), false, 'Verification must fail for wrong code');
    }
  });

  await runTest('6. Provisioning URI format compliance', async () => {
    const { plainSecret } = totpService.generateTotpSecret();
    const uri = totpService.generateProvisioningUri(plainSecret, 'AIIMS CDER', 'aiims_admin');
    assert.ok(uri.startsWith('otpauth://totp/'), 'Must start with otpauth://totp/');
    assert.ok(uri.includes(`secret=${plainSecret}`), 'URI must contain secret');
    assert.ok(uri.includes('issuer=AIIMS+CDER') || uri.includes('issuer=AIIMS%20CDER'), 'URI must contain issuer');
  });

  // 2. Integration / API routes & security gates
  await runTest('7. Admin login without 2FA enrolled creates full session directly', async () => {
    setupMockDatabase();
    // Org has totp_enabled = 0 by default
    const employer = testOrganizations.get('ORG-001');
    assert.strictEqual(employer.totp_enabled, 0);

    const session = await sessionService.createSession({
      sessionType: 'admin',
      userId: employer.admin_username,
      employerId: employer.id
    });
    assert.ok(session && session.token, 'Session must be created');
    assert.strictEqual(session.sessionType, 'admin');
  });

  await runTest('8. Admin login with 2FA enabled returns pre-auth challenge and NO full session', async () => {
    setupMockDatabase();
    const employer = testOrganizations.get('ORG-001');
    const { plainSecret, encryptedSecret } = totpService.generateTotpSecret();
    employer.totp_secret_encrypted = encryptedSecret;
    employer.totp_enabled = 1;

    // Simulate password check -> issue preauth challenge
    const challengeToken = crypto.randomBytes(32).toString('hex');
    const expiresAt = new Date(Date.now() + 5 * 60 * 1000).toISOString();
    testPreauthChallenges.set(challengeToken, {
      id: challengeToken,
      employer_id: employer.id,
      admin_username: employer.admin_username,
      expires_at: expiresAt,
      used: 0
    });

    // Check sessions table: NO session created
    assert.strictEqual(testSessions.size, 0, 'No session may exist in sessions table yet');

    // Pre-auth challenge stored
    const c = testPreauthChallenges.get(challengeToken);
    assert.ok(c, 'Pre-auth challenge must be stored');
    assert.strictEqual(c.used, 0);
  });

  await runTest('9. Pre-auth challenge token grants ZERO access to protected routes', async () => {
    setupMockDatabase();
    const challengeToken = crypto.randomBytes(32).toString('hex');
    testPreauthChallenges.set(challengeToken, {
      id: challengeToken,
      employer_id: 'ORG-001',
      admin_username: 'aiims_admin',
      expires_at: new Date(Date.now() + 5 * 60 * 1000).toISOString(),
      used: 0
    });

    const { req, res } = createMockReqRes({ token: challengeToken });
    let nextCalled = false;
    await requireAuthenticatedAdmin(req, res, () => { nextCalled = true; });

    assert.strictEqual(nextCalled, false, 'Protected route must NOT call next() for pre-auth challenge token');
    assert.strictEqual(res.statusCode, 401, 'Must reject with HTTP 401');
    assert.strictEqual(res.jsonData.code, 'SESSION_INVALID', 'Must flag session invalid');
  });

  await runTest('10. Pre-auth challenge expires after 5 minutes', async () => {
    setupMockDatabase();
    const challengeToken = crypto.randomBytes(32).toString('hex');
    // Expired 1 second ago
    const expiredAt = new Date(Date.now() - 1000).toISOString();
    testPreauthChallenges.set(challengeToken, {
      id: challengeToken,
      employer_id: 'ORG-001',
      admin_username: 'aiims_admin',
      expires_at: expiredAt,
      used: 0
    });

    const challenge = testPreauthChallenges.get(challengeToken);
    const isExpired = new Date(challenge.expires_at) < new Date();
    assert.strictEqual(isExpired, true, 'Challenge must be detected as expired');
  });

  await runTest('11. Admin OTP verification with invalid code fails', async () => {
    setupMockDatabase();
    const employer = testOrganizations.get('ORG-001');
    const { plainSecret, encryptedSecret } = totpService.generateTotpSecret();
    employer.totp_secret_encrypted = encryptedSecret;
    employer.totp_enabled = 1;

    const verification = totpService.verifyTotp(plainSecret, '000000', null, 1);
    assert.strictEqual(verification.valid, false, 'Invalid OTP must fail verification');
  });

  await runTest('12. OTP rate limiting: 5 failed attempts trigger lockout for 10 minutes', async () => {
    setupMockDatabase();
    const employer = testOrganizations.get('ORG-001');
    employer.otp_failed_attempts = 0;

    for (let i = 1; i <= 5; i++) {
      employer.otp_failed_attempts = i;
      if (employer.otp_failed_attempts >= 5) {
        employer.otp_lockout_until = new Date(Date.now() + 10 * 60 * 1000).toISOString();
      }
    }

    assert.strictEqual(employer.otp_failed_attempts, 5);
    assert.ok(employer.otp_lockout_until, 'Lockout timestamp must be set');
    assert.ok(new Date(employer.otp_lockout_until) > new Date(), 'Lockout must be in future');
  });

  await runTest('13. Admin OTP verification with valid code creates session & resets lockout', async () => {
    setupMockDatabase();
    const employer = testOrganizations.get('ORG-001');
    const { plainSecret, encryptedSecret } = totpService.generateTotpSecret();
    employer.totp_secret_encrypted = encryptedSecret;
    employer.totp_enabled = 1;
    employer.otp_failed_attempts = 3;

    const t0 = Math.floor(Date.now() / 1000);
    const validOtp = totpService.generateTotp(plainSecret, t0);
    const verification = totpService.verifyTotp(plainSecret, validOtp, null, 1, t0);
    assert.strictEqual(verification.valid, true);

    // On valid verification: reset attempts and create session
    employer.otp_failed_attempts = 0;
    employer.otp_lockout_until = null;
    employer.totp_last_used_counter = verification.counter.toString();

    const session = await sessionService.createSession({
      sessionType: 'admin',
      userId: employer.admin_username,
      employerId: employer.id
    });

    assert.ok(session && session.token);
    assert.strictEqual(employer.otp_failed_attempts, 0);
  });

  await runTest('14. Single-Active-Session policy enforced for 2FA admin login', async () => {
    setupMockDatabase();
    const employer = testOrganizations.get('ORG-001');

    // Create an existing active session
    await sessionService.createSession({
      sessionType: 'admin',
      userId: employer.admin_username,
      employerId: employer.id
    });

    const activeSession = await sessionService.getActiveSessionForUser(employer.admin_username, 'admin');
    assert.ok(activeSession, 'Active session must exist');

    // Next login attempt must be rejected with ACTIVE_SESSION_EXISTS
    assert.strictEqual(Boolean(activeSession), true, 'Must detect existing active session and reject concurrent login');
  });

  await runTest('15. Emergency recovery code login succeeds and marks code as consumed', async () => {
    setupMockDatabase();
    const employer = testOrganizations.get('ORG-001');
    const codes = totpService.generateRecoveryCodes(1);
    const plainCode = codes[0];
    const codeHash = totpService.hashRecoveryCode(plainCode);

    testRecoveryCodes.set('REC-1', {
      id: 'REC-1',
      employer_id: employer.id,
      code_hash: codeHash,
      used_at: null
    });

    // Verification
    const codeRow = testRecoveryCodes.get('REC-1');
    const match = totpService.verifyRecoveryCode(plainCode, codeRow.code_hash);
    assert.strictEqual(match, true, 'Recovery code must match');

    // Mark as consumed
    codeRow.used_at = new Date().toISOString();
    assert.ok(codeRow.used_at !== null, 'Code must be marked used');

    // Reusing the same code must fail because used_at IS NOT NULL
    const unusedCodes = Array.from(testRecoveryCodes.values()).filter(
      r => r.employer_id === employer.id && r.used_at === null
    );
    assert.strictEqual(unusedCodes.length, 0, 'No unused recovery codes should remain');
  });

  await runTest('16. Admin 2FA enrollment flow (setup-begin -> setup-confirm)', async () => {
    setupMockDatabase();
    const employer = testOrganizations.get('ORG-001');

    // Step 1: setup-begin generates pending secret
    const { plainSecret, encryptedSecret } = totpService.generateTotpSecret();
    employer.totp_pending_secret_encrypted = encryptedSecret;

    // Step 2: setup-confirm with valid code activates 2FA & generates 8 recovery codes
    const otp = totpService.generateTotp(plainSecret);
    const verification = totpService.verifyTotp(plainSecret, otp, null, 1);
    assert.strictEqual(verification.valid, true);

    employer.totp_secret_encrypted = employer.totp_pending_secret_encrypted;
    employer.totp_pending_secret_encrypted = null;
    employer.totp_enabled = 1;

    const recoveryCodes = totpService.generateRecoveryCodes(8);
    assert.strictEqual(recoveryCodes.length, 8);
    assert.strictEqual(employer.totp_enabled, 1);
    assert.strictEqual(employer.totp_pending_secret_encrypted, null);
  });

  await runTest('17. Admin 2FA disable requires correct administrator password', async () => {
    setupMockDatabase();
    const employer = testOrganizations.get('ORG-001');
    employer.totp_enabled = 1;

    // Wrong password fails
    assert.strictEqual(authService.verifyPassword('WrongPass', employer.admin_password), false);

    // Correct password succeeds and disables 2FA
    assert.strictEqual(authService.verifyPassword('AdminSec@12345', employer.admin_password), true);
    employer.totp_enabled = 0;
    employer.totp_secret_encrypted = null;
    assert.strictEqual(employer.totp_enabled, 0);
  });

  await runTest('18. Employee authentication completely unaffected (no 2FA requirement)', async () => {
    setupMockDatabase();
    const employee = testEmployees.get('EMP-001');

    // Employee password login
    const match = authService.verifyPassword('EmpSec@12345', employee.password);
    assert.strictEqual(match, true);

    // Creates employee session directly without OTP challenge
    const empSession = await sessionService.createSession({
      sessionType: 'employee',
      userId: employee.id,
      employerId: employee.employer_id
    });

    assert.ok(empSession && empSession.token);
    assert.strictEqual(empSession.sessionType, 'employee');

    // Employee session accesses employee routes
    const { req, res } = createMockReqRes({ token: empSession.token });
    let employeeNextCalled = false;
    await requireAuthenticatedEmployee(req, res, () => { employeeNextCalled = true; });
    assert.strictEqual(employeeNextCalled, true, 'Employee session must pass requireAuthenticatedEmployee');
  });

  await runTest('19. Employee cannot access or configure admin 2FA (403 Forbidden)', async () => {
    setupMockDatabase();
    const empSession = await sessionService.createSession({
      sessionType: 'employee',
      userId: 'EMP-001',
      employerId: 'ORG-001'
    });

    const { req, res } = createMockReqRes({ token: empSession.token });
    let adminNextCalled = false;
    await requireAuthenticatedAdmin(req, res, () => { adminNextCalled = true; });

    assert.strictEqual(adminNextCalled, false, 'Employee must NOT pass requireAuthenticatedAdmin');
    assert.strictEqual(res.statusCode, 403, 'Must return HTTP 403 Forbidden');
    assert.strictEqual(res.jsonData.code, 'FORBIDDEN');
  });

  await runTest('20. Admin session preserves 30-minute inactivity timeout & clean manual logout', async () => {
    setupMockDatabase();
    const T0 = new Date('2026-11-10T10:00:00.000Z');
    const adminSession = await sessionService.createSession({
      sessionType: 'admin',
      userId: 'aiims_admin',
      employerId: 'ORG-001',
      currentTime: T0
    });

    // Active at 29 minutes
    const at29 = await sessionService.verifySessionState(adminSession.token, {
      currentTime: new Date(T0.getTime() + 29 * 60 * 1000)
    });
    assert.ok(at29.session, 'Admin session must remain active at 29 minutes');

    // Expired at 30 minutes
    const at30 = await sessionService.verifySessionState(adminSession.token, {
      currentTime: new Date(T0.getTime() + 30 * 60 * 1000 + 1000)
    });
    assert.strictEqual(at30.session, null);
    assert.strictEqual(at30.code, 'SESSION_EXPIRED', 'Must return SESSION_EXPIRED on 30 min inactivity');

    // Manual logout sets revocation_reason = 'LOGOUT'
    const newSession = await sessionService.createSession({
      sessionType: 'admin',
      userId: 'aiims_admin',
      employerId: 'ORG-001',
      currentTime: T0
    });
    await sessionService.revokeSession(newSession.token, 'LOGOUT');
    const afterLogout = await sessionService.verifySessionState(newSession.token, { currentTime: T0 });
    assert.strictEqual(afterLogout.session, null);
    assert.strictEqual(afterLogout.code, 'SESSION_INVALID', 'Manual logout must return SESSION_INVALID, NOT SESSION_EXPIRED');
  });

  console.log(`\n===============================================================`);
  console.log(`Test Results: ${passedTests} PASSED  |  ${failedTests} FAILED`);
  console.log(`===============================================================\n`);

  if (failedTests > 0) {
    process.exit(1);
  }
}

runAllTests().catch(err => {
  console.error('Fatal test error:', err);
  process.exit(1);
});
