'use strict';

const assert = require('assert');
const http = require('http');
const { describe, it, after } = require('node:test');

const db = require('../src/db/database');
const authService = require('../src/services/auth_service');
const sessionService = require('../src/services/session_service');

const empHash = authService.hashPassword('EmpPass@123');
const admHash = authService.hashPassword('AdminPass@123');
const inMemorySessions = new Map();

const queryImpl = async (sql, params = []) => {
  const s = String(sql).trim().replace(/\s+/g, ' ');

  if (s.includes('FROM auth_rate_limits') || s.includes('SELECT COUNT(*) AS cnt FROM auth_rate_limits')) {
    throw new Error('use memory rate limiter');
  }

  if (s.includes('FROM organizations')) {
    return {
      rows: [{
        id: 'ORG-001',
        name: 'AIIMS',
        office_name: 'AIIMS CDER',
        office_lat: 28.5672,
        office_lng: 77.21,
        geofence_radius_m: 150,
        shift_hours: 8,
        admin_username: 'aiims_admin',
        admin_password: admHash,
        totp_enabled: 0,
        is_active: 1
      }]
    };
  }

  if (s.includes('FROM employees e') || s.includes('FROM employees WHERE')) {
    return {
      rows: [{
        id: 'EMP-1001',
        employer_id: 'ORG-001',
        name: 'Test Employee',
        email: 'emp1.cder@aiims.edu',
        phone: '9811000001',
        password: empHash,
        is_active: 1,
        team_name: 'Team A'
      }]
    };
  }

  if (s.startsWith('INSERT INTO sessions')) {
    const [id, session_type, user_id, employer_id, created_at, expires_at, last_activity, client_ip, user_agent] = params;
    for (const existing of inMemorySessions.values()) {
      if (existing.user_id === user_id && existing.session_type === session_type && existing.is_revoked === 0) {
        const err = new Error('duplicate key value violates unique constraint "idx_sessions_single_active_user"');
        err.code = '23505';
        throw err;
      }
    }
    inMemorySessions.set(id, {
      id, session_type, user_id, employer_id, created_at, expires_at, last_activity,
      is_revoked: 0, client_ip, user_agent, revocation_reason: null
    });
    return { rowCount: 1, rows: [] };
  }

  if (s.includes('FROM sessions WHERE user_id = $1 AND session_type = $2 AND is_revoked = 0')) {
    const now = params[2] ? new Date(params[2]) : new Date();
    for (const row of inMemorySessions.values()) {
      if (row.user_id === params[0] && row.session_type === params[1] && row.is_revoked === 0 && new Date(row.expires_at) > now) {
        return { rowCount: 1, rows: [{ ...row }] };
      }
    }
    return { rowCount: 0, rows: [] };
  }

  if (s.includes('FROM sessions WHERE id = $1 AND is_revoked = 0')) {
    const row = inMemorySessions.get(params[0]);
    return row && row.is_revoked === 0 ? { rowCount: 1, rows: [{ ...row }] } : { rowCount: 0, rows: [] };
  }

  if (s.includes('SELECT * FROM sessions WHERE id = $1')) {
    const row = inMemorySessions.get(params[0]);
    return row ? { rowCount: 1, rows: [{ ...row }] } : { rowCount: 0, rows: [] };
  }

  if (s.startsWith('UPDATE sessions SET is_revoked = 1, revocation_reason = $1 WHERE id = $2')) {
    const [reason, id] = params;
    const row = inMemorySessions.get(id);
    if (row) {
      row.is_revoked = 1;
      row.revocation_reason = reason;
      return { rowCount: 1, rows: [] };
    }
    return { rowCount: 0, rows: [] };
  }

  if (s.startsWith('UPDATE sessions SET is_revoked = 1 WHERE id = $1')) {
    const row = inMemorySessions.get(params[0]);
    if (row) {
      row.is_revoked = 1;
      return { rowCount: 1, rows: [] };
    }
    return { rowCount: 0, rows: [] };
  }

  if (s.startsWith('UPDATE sessions SET is_revoked = 1 WHERE user_id = $1 AND session_type = $2')) {
    const [userId, sessionType, expCutoff, inactCutoff] = params;
    let count = 0;
    for (const row of inMemorySessions.values()) {
      if (row.user_id === userId && row.session_type === sessionType && row.is_revoked === 0) {
        if (row.expires_at <= expCutoff || row.last_activity <= inactCutoff) {
          row.is_revoked = 1;
          count++;
        }
      }
    }
    return { rowCount: count, rows: [] };
  }

  return { rowCount: 0, rows: [] };
};

db.setTestQueryProvider(queryImpl);
db.initSeed = async () => {};
sessionService.setQueryProvider(queryImpl);

const app = require('../server');

function sendReq(port, pathUrl, method, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const payload = body ? JSON.stringify(body) : null;
    const req = http.request({
      host: '127.0.0.1',
      port,
      path: pathUrl,
      method,
      headers: {
        ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
        ...headers
      }
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(raw); } catch (_) {}
        resolve({ status: res.statusCode, headers: res.headers, body: json, raw });
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

describe('Same-Device Re-Login & Logout Session Continuity', () => {
  let server = null;
  let port = 0;

  after(() => {
    if (server) server.close();
  });

  it('allows employee & admin re-login on same device after tab close or logout while blocking different devices', async () => {
    inMemorySessions.clear();
    authService.loginRateLimiter.hits.clear();

    server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    port = server.address().port;

    const desktopHeaders = {
      'X-Forwarded-For': '192.168.14.50',
      'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X) Chrome/131.0.0.0 Safari/537.36'
    };
    const phoneHeaders = {
      'X-Forwarded-For': '192.168.14.99',
      'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Mobile Safari'
    };

    // 1. Employee login on Desktop
    const emp1 = await sendReq(port, '/api/auth/employee/login', 'POST', {
      employer_id: 'ORG-001',
      login_id: 'EMP-1001',
      password: 'EmpPass@123'
    }, desktopHeaders);
    assert.strictEqual(emp1.status, 200);
    assert(emp1.body.token);

    // 2. Concurrent login from Phone (different device) MUST be blocked with 409
    const empPhoneBlocked = await sendReq(port, '/api/auth/employee/login', 'POST', {
      employer_id: 'ORG-001',
      login_id: 'EMP-1001',
      password: 'EmpPass@123'
    }, phoneHeaders);
    assert.strictEqual(empPhoneBlocked.status, 409);
    assert.strictEqual(empPhoneBlocked.body.code, 'ACTIVE_SESSION_EXISTS');

    // 3. Employee closes tab (cookie lost, no logout) and re-logs in from SAME Desktop -> succeeds
    const empSameDeviceReopen = await sendReq(port, '/api/auth/employee/login', 'POST', {
      employer_id: 'ORG-001',
      login_id: 'EMP-1001',
      password: 'EmpPass@123'
    }, desktopHeaders);
    assert.strictEqual(empSameDeviceReopen.status, 200, `Expected 200 on same-device relogin, got ${empSameDeviceReopen.status}: ${empSameDeviceReopen.raw}`);
    assert(empSameDeviceReopen.body.token);
    assert.notStrictEqual(empSameDeviceReopen.body.token, emp1.body.token);
    assert.strictEqual(inMemorySessions.get(emp1.body.token).is_revoked, 1);

    // 4. Employee logs out cleanly via Cookie + CSRF token and immediately logs in again -> succeeds
    const csrfRes = await sendReq(port, '/api/csrf-token', 'GET', null, desktopHeaders);
    assert.strictEqual(csrfRes.status, 200);
    const empLogout = await sendReq(port, '/api/auth/logout', 'POST', {}, {
      ...desktopHeaders,
      Cookie: `attendance_session=${empSameDeviceReopen.body.token}`,
      'X-CSRF-Token': csrfRes.body.csrfToken
    });
    assert.strictEqual(empLogout.status, 200);
    assert.strictEqual(inMemorySessions.get(empSameDeviceReopen.body.token).is_revoked, 1);

    const empAfterLogout = await sendReq(port, '/api/auth/employee/login', 'POST', {
      employer_id: 'ORG-001',
      login_id: 'EMP-1001',
      password: 'EmpPass@123'
    }, desktopHeaders);
    assert.strictEqual(empAfterLogout.status, 200);

    // 5. Admin login on Desktop
    const adm1 = await sendReq(port, '/api/auth/employer/login', 'POST', {
      employer_id: 'ORG-001',
      admin_username: 'aiims_admin',
      admin_password: 'AdminPass@123'
    }, desktopHeaders);
    assert.strictEqual(adm1.status, 200);
    assert(adm1.body.token);

    // 6. Admin login from Phone (different device) MUST be blocked with 409
    const admPhoneBlocked = await sendReq(port, '/api/auth/employer/login', 'POST', {
      employer_id: 'ORG-001',
      admin_username: 'aiims_admin',
      admin_password: 'AdminPass@123'
    }, phoneHeaders);
    assert.strictEqual(admPhoneBlocked.status, 409);
    assert.strictEqual(admPhoneBlocked.body.code, 'ACTIVE_SESSION_EXISTS');

    // 7. Admin closes tab (no logout) and re-logs in from SAME Desktop -> succeeds
    const admSameDeviceReopen = await sendReq(port, '/api/auth/employer/login', 'POST', {
      employer_id: 'ORG-001',
      admin_username: 'aiims_admin',
      admin_password: 'AdminPass@123'
    }, desktopHeaders);
    assert.strictEqual(admSameDeviceReopen.status, 200);
    assert(admSameDeviceReopen.body.token);
    assert.notStrictEqual(admSameDeviceReopen.body.token, adm1.body.token);

    // 8. Admin logs out and immediately logs in again -> succeeds
    const admLogout = await sendReq(port, '/api/auth/logout', 'POST', {}, {
      ...desktopHeaders,
      Authorization: `Bearer ${admSameDeviceReopen.body.token}`
    });
    assert.strictEqual(admLogout.status, 200);

    const admAfterLogout = await sendReq(port, '/api/auth/employer/login', 'POST', {
      employer_id: 'ORG-001',
      admin_username: 'aiims_admin',
      admin_password: 'AdminPass@123'
    }, desktopHeaders);
    assert.strictEqual(admAfterLogout.status, 200);
  });
});
