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
    // Simulates updated partial unique index: ONLY employee sessions are unique per (user_id, session_type)
    if (session_type === 'employee') {
      for (const existing of inMemorySessions.values()) {
        if (existing.user_id === user_id && existing.session_type === 'employee' && existing.is_revoked === 0) {
          const err = new Error('duplicate key value violates unique constraint "idx_sessions_single_active_user"');
          err.code = '23505';
          throw err;
        }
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
    const matches = [];
    for (const row of inMemorySessions.values()) {
      if (row.user_id === params[0] && row.session_type === params[1] && row.is_revoked === 0 && new Date(row.expires_at) > now) {
        matches.push({ ...row });
      }
    }
    return { rowCount: matches.length, rows: matches };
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

describe('Admin Concurrent Session Limit (max 5 admins)', () => {
  let server = null;
  let port = 0;

  after(() => {
    if (server) server.close();
  });

  it('allows 5 different admin devices concurrently, blocks 6th with 409, and keeps employees single-device', async () => {
    assert.strictEqual(sessionService.MAX_ADMIN_CONCURRENT_SESSIONS, 5);
    assert.strictEqual(sessionService.getMaxConcurrentSessions('admin'), 5);
    assert.strictEqual(sessionService.getMaxConcurrentSessions('employee'), 1);

    inMemorySessions.clear();
    authService.loginRateLimiter.hits.clear();

    server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    port = server.address().port;

    const adminTokens = [];
    for (let i = 1; i <= 5; i++) {
      const res = await sendReq(port, '/api/auth/employer/login', 'POST', {
        employer_id: 'ORG-001',
        admin_username: 'aiims_admin',
        admin_password: 'AdminPass@123'
      }, {
        'X-Forwarded-For': `192.168.14.${10 + i}`,
        'User-Agent': `AdminBrowser/${i}.0`
      });
      assert.strictEqual(res.status, 200, `Admin #${i} should succeed, got ${res.status}: ${res.raw}`);
      adminTokens.push(res.body.token);
    }

    // 6th distinct device MUST be rejected with 409
    const sixth = await sendReq(port, '/api/auth/employer/login', 'POST', {
      employer_id: 'ORG-001',
      admin_username: 'aiims_admin',
      admin_password: 'AdminPass@123'
    }, {
      'X-Forwarded-For': '192.168.14.99',
      'User-Agent': 'AdminBrowser/6.0'
    });
    assert.strictEqual(sixth.status, 409);
    assert.strictEqual(sixth.body.code, 'ACTIVE_SESSION_EXISTS');
    assert(sixth.body.error.includes('5'), `Expected limit (5) in error: ${sixth.body.error}`);

    // Re-login from Device #2 succeeds and replaces Device #2's token without exceeding 5 slots
    const relogin2 = await sendReq(port, '/api/auth/employer/login', 'POST', {
      employer_id: 'ORG-001',
      admin_username: 'aiims_admin',
      admin_password: 'AdminPass@123'
    }, {
      'X-Forwarded-For': '192.168.14.12',
      'User-Agent': 'AdminBrowser/2.0'
    });
    assert.strictEqual(relogin2.status, 200);
    assert.strictEqual(inMemorySessions.get(adminTokens[1]).is_revoked, 1);

    // Logging out Device #1 frees a slot so Device #6 can log in
    const logout1 = await sendReq(port, '/api/auth/logout', 'POST', {}, {
      Authorization: `Bearer ${adminTokens[0]}`
    });
    assert.strictEqual(logout1.status, 200);

    const sixthAfterLogout = await sendReq(port, '/api/auth/employer/login', 'POST', {
      employer_id: 'ORG-001',
      admin_username: 'aiims_admin',
      admin_password: 'AdminPass@123'
    }, {
      'X-Forwarded-For': '192.168.14.99',
      'User-Agent': 'AdminBrowser/6.0'
    });
    assert.strictEqual(sixthAfterLogout.status, 200);

    // Employees remain strictly 1 concurrent device
    const emp1 = await sendReq(port, '/api/auth/employee/login', 'POST', {
      employer_id: 'ORG-001',
      login_id: 'EMP-1001',
      password: 'EmpPass@123'
    }, {
      'X-Forwarded-For': '192.168.14.201',
      'User-Agent': 'EmpBrowser/1.0'
    });
    assert.strictEqual(emp1.status, 200);

    const emp2Blocked = await sendReq(port, '/api/auth/employee/login', 'POST', {
      employer_id: 'ORG-001',
      login_id: 'EMP-1001',
      password: 'EmpPass@123'
    }, {
      'X-Forwarded-For': '192.168.14.202',
      'User-Agent': 'EmpBrowser/2.0'
    });
    assert.strictEqual(emp2Blocked.status, 409);
    assert.strictEqual(emp2Blocked.body.code, 'ACTIVE_SESSION_EXISTS');
  });
});
