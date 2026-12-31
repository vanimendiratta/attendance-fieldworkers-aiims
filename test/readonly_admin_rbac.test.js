'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');
const crypto = require('node:crypto');

const db = require('../src/db/database');
const sessionService = require('../src/services/session_service');
const authService = require('../src/services/auth_service');
const { isReadOnlyAdminRequestAllowed } = require('../src/middleware/auth_middleware');
const apiRouter = require('../src/routes/api');

function hashPwd(pwd) {
  const salt = crypto.randomBytes(16).toString('hex');
  return `scrypt$${salt}$${crypto.scryptSync(pwd, salt, 64).toString('hex')}`;
}

function request(server, method, path, { headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const addr = server.address();
    const payload = body ? JSON.stringify(body) : null;
    const req = http.request({
      hostname: '127.0.0.1',
      port: addr.port,
      path,
      method,
      headers: {
        ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
        ...headers
      }
    }, (res) => {
      let data = '';
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(data); } catch (_) {}
        resolve({ status: res.statusCode, json, text: data });
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

test('isReadOnlyAdminRequestAllowed enforces strict allowlist including subpath', () => {
  const allowed = [
    ['GET', '/api/admin/hotel-stays'],
    ['GET', '/attdnohs/api/admin/hotel-stays?status=ACTIVE'],
    ['GET', '/api/admin/hotel-stays/export.csv'],
    ['GET', '/api/admin/attendance'],
    ['GET', '/attdnohs/api/admin/attendance?limit=50'],
    ['GET', '/api/admin/attendance/export.csv'],
    ['GET', '/api/admin/attendance/ATT-123'],
    ['GET', '/api/admin/employees/EMP-1001/timesheet'],
    ['GET', '/api/admin/employees/EMP-1001/timesheet/export.csv'],
    ['GET', '/api/employees'],
    ['GET', '/api/teams'],
    ['GET', '/api/admin/holidays'],
    ['GET', '/api/auth/session/status'],
    ['POST', '/api/auth/logout']
  ];
  for (const [method, url] of allowed) {
    assert.equal(isReadOnlyAdminRequestAllowed({ method, originalUrl: url }), true, `Expected ALLOW for ${method} ${url}`);
  }

  const denied = [
    ['DELETE', '/api/admin/attendance/ATT-123'],
    ['POST', '/api/admin/attendance/alter'],
    ['POST', '/api/admin/hotel-stays/HS-1/verify-override'],
    ['PUT', '/api/employees/EMP-1001'],
    ['DELETE', '/api/employees/EMP-1001'],
    ['GET', '/api/admin/settings'],
    ['POST', '/api/admin/settings'],
    ['GET', '/api/admin/audit-logs'],
    ['GET', '/api/admin/leaves'],
    ['GET', '/api/admin/backups'],
    ['GET', '/api/admin/redcap/records'],
    ['GET', '/api/admin/attendance/matrix'],
    ['POST', '/api/teams']
  ];
  for (const [method, url] of denied) {
    assert.equal(isReadOnlyAdminRequestAllowed({ method, originalUrl: url }), false, `Expected DENY for ${method} ${url}`);
  }
});

test('read-only verifier admins can log in and only access Attendance, Hotel Stays, and Timesheets', async (t) => {
  const superPwd = 'SuperAdminTest#99';
  const roPwd = 'VerifierTest#123';
  const org = {
    id: 'ORG-001',
    name: 'AIIMS',
    office_name: 'AIIMS, New Delhi',
    admin_username: 'aiims_admin',
    admin_password: hashPwd(superPwd),
    shift_hours: 8.0,
    totp_enabled: 0,
    is_active: 1
  };
  const adminAccounts = [
    {
      id: 'ADM-RO-SAKSHI',
      employer_id: 'ORG-001',
      username: 'sakshicder@gmail.com',
      email: 'sakshicder@gmail.com',
      display_name: 'Sakshi',
      role: 'readonly_verifier',
      permissions: 'attendance:read,hotel_stays:read,timesheets:read',
      password_hash: hashPwd(roPwd),
      is_active: 1
    },
    {
      id: 'ADM-RO-AADITYA',
      employer_id: 'ORG-001',
      username: 'aadityacder@gmail.com',
      email: 'aadityacder@gmail.com',
      display_name: 'Aaditya',
      role: 'readonly_verifier',
      permissions: 'attendance:read,hotel_stays:read,timesheets:read',
      password_hash: hashPwd(roPwd),
      is_active: 1
    },
    {
      id: 'ADM-RO-NAVEEN',
      employer_id: 'ORG-001',
      username: 'naveencder1@gmail.com',
      email: 'naveencder1@gmail.com',
      display_name: 'Naveen',
      role: 'readonly_verifier',
      permissions: 'attendance:read,hotel_stays:read,timesheets:read',
      password_hash: hashPwd(roPwd),
      is_active: 1
    }
  ];

  const sessions = [];
  const mockQuery = async (sql, params = []) => {
    const s = String(sql).replace(/\s+/g, ' ').trim();

    if (/FROM organizations/i.test(s)) {
      return { rows: [org], rowCount: 1 };
    }
    if (/FROM admin_accounts/i.test(s)) {
      const target = String(params[1] || '').toLowerCase();
      const match = adminAccounts.find((a) => a.username.toLowerCase() === target || a.email.toLowerCase() === target);
      return { rows: match ? [match] : [], rowCount: match ? 1 : 0 };
    }
    if (/INSERT INTO sessions/i.test(s)) {
      const [id, session_type, user_id, employer_id, ip_address, user_agent, created_at, expires_at, last_activity] = params;
      sessions.push({ id, token: id, session_type, user_id, employer_id, ip_address, user_agent, created_at, expires_at, last_activity, is_revoked: 0 });
      return { rows: [], rowCount: 1 };
    }
    if (/SELECT \* FROM sessions WHERE id = \$1/i.test(s)) {
      const row = sessions.find((x) => x.id === params[0] && x.is_revoked === 0);
      return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
    }
    if (/UPDATE sessions SET is_revoked = 1/i.test(s)) {
      return { rows: [], rowCount: 0 };
    }
    if (/SELECT id FROM sessions WHERE user_id = \$1 AND session_type = \$2/i.test(s)) {
      const rows = sessions.filter((x) => x.user_id === params[0] && x.session_type === params[1] && x.is_revoked === 0);
      return { rows, rowCount: rows.length };
    }
    if (/UPDATE sessions SET expires_at =/i.test(s)) {
      return { rows: [], rowCount: 1 };
    }
    if (/FROM employee_hotel_stays/i.test(s)) {
      return { rows: [{ id: 'HS-1', employee_id: 'EMP-1', employee_name: 'ansh handa', hotel_name: 'Test Hotel' }], rowCount: 1 };
    }
    if (/FROM attendance a/i.test(s)) {
      return { rows: [], rowCount: 0 };
    }
    if (/FROM organization_holidays/i.test(s)) {
      return { rows: [], rowCount: 0 };
    }
    if (/SELECT COUNT\(\*\)/i.test(s)) {
      return { rows: [{ total: 0 }], rowCount: 1 };
    }
    if (/FROM employees/i.test(s)) {
      return { rows: [], rowCount: 0 };
    }
    return { rows: [], rowCount: 0 };
  };

  db.setTestQueryProvider(mockQuery);
  sessionService.setQueryProvider(mockQuery);

  const app = express();
  app.use(express.json());
  app.use('/api', apiRouter);
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => {
    server.close();
    db.setTestQueryProvider(null);
    sessionService.setQueryProvider(null);
    authService.loginRateLimiter.resetAll?.();
  });

  // 1. All 3 delegated read-only admins can log in
  let sakshiToken = null;
  for (const acct of adminAccounts) {
    const login = await request(server, 'POST', '/api/auth/employer/login', {
      body: { employer_id: 'ORG-001', admin_username: acct.email, admin_password: roPwd }
    });
    assert.equal(login.status, 200, `Login failed for ${acct.email}: ${login.text}`);
    assert.equal(login.json.admin_session.role, 'readonly_verifier');
    assert.equal(login.json.admin_session.is_readonly, true);
    assert.equal(login.json.admin_session.display_name, acct.display_name);
    if (acct.email === 'sakshicder@gmail.com') sakshiToken = login.json.token;
  }

  const roHeaders = { Authorization: `Bearer ${sakshiToken}` };

  // 2. Allowed read-only endpoints return 200
  const statusRes = await request(server, 'GET', '/api/auth/session/status', { headers: roHeaders });
  assert.equal(statusRes.status, 200);
  assert.equal(statusRes.json.isReadOnly, true);
  assert.equal(statusRes.json.role, 'readonly_verifier');

  const staysRes = await request(server, 'GET', '/api/admin/hotel-stays', { headers: roHeaders });
  assert.equal(staysRes.status, 200);
  assert.equal(staysRes.json.stays[0].employee_name, 'Ansh Handa');

  const attRes = await request(server, 'GET', '/api/admin/attendance', { headers: roHeaders });
  assert.equal(attRes.status, 200);

  // 3. Disallowed endpoints return 403 READ_ONLY_FORBIDDEN
  const blockedChecks = [
    ['GET', '/api/admin/settings'],
    ['POST', '/api/admin/settings'],
    ['GET', '/api/admin/audit-logs'],
    ['GET', '/api/admin/leaves'],
    ['DELETE', '/api/employees/EMP-1001'],
    ['PUT', '/api/employees/EMP-1001'],
    ['DELETE', '/api/admin/attendance/ATT-123'],
    ['POST', '/api/admin/attendance/alter'],
    ['POST', '/api/admin/hotel-stays/HS-1/verify-override']
  ];
  for (const [method, url] of blockedChecks) {
    const res = await request(server, method, url, { headers: roHeaders, body: method === 'GET' || method === 'DELETE' ? null : {} });
    assert.equal(res.status, 403, `Expected 403 for ${method} ${url}, got ${res.status}`);
    assert.equal(res.json.code, 'READ_ONLY_FORBIDDEN');
  }

  // 4. Super admin retains full access
  const superLogin = await request(server, 'POST', '/api/auth/employer/login', {
    body: { employer_id: 'ORG-001', admin_username: 'aiims_admin', admin_password: superPwd }
  });
  assert.equal(superLogin.status, 200);
  const superSettings = await request(server, 'GET', '/api/admin/settings', {
    headers: { Authorization: `Bearer ${superLogin.json.token}` }
  });
  assert.equal(superSettings.status, 200);
});
