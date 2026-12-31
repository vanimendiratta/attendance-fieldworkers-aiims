'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');
const crypto = require('node:crypto');

const db = require('../src/db/database');
const sessionService = require('../src/services/session_service');
const authService = require('../src/services/auth_service');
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

test('admin-approved JWT password reset flow enforces one-time token and stores scrypt hash', async (t) => {
  const adminPwd = 'AdminResetTest#99';
  const org = {
    id: 'ORG-001',
    name: 'AIIMS',
    admin_username: 'aiims_admin',
    admin_password: hashPwd(adminPwd),
    totp_enabled: 0,
    is_active: 1
  };
  const emp = {
    id: 'FW-RESET1',
    employer_id: 'ORG-001',
    name: 'ansh handa',
    email: 'ansh@example.com',
    password: hashPwd('OldPass@123'),
    is_active: 1,
    password_reset_enabled: 0,
    password_reset_jti: null,
    password_reset_expires_at: null
  };
  const sessions = [];

  const mockQuery = async (sql, params = []) => {
    const s = String(sql).replace(/\s+/g, ' ').trim();
    if (/FROM organizations/i.test(s)) return { rows: [org], rowCount: 1 };
    if (/INSERT INTO sessions/i.test(s)) {
      const [id, session_type, user_id, employer_id, ip_address, user_agent, created_at, expires_at, last_activity] = params;
      sessions.push({ id, session_type, user_id, employer_id, ip_address, user_agent, created_at, expires_at, last_activity, is_revoked: 0 });
      return { rows: [], rowCount: 1 };
    }
    if (/SELECT \* FROM sessions WHERE id = \$1/i.test(s)) {
      const row = sessions.find((x) => x.id === params[0] && x.is_revoked === 0);
      return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
    }
    if (/SELECT id FROM sessions/i.test(s) || /UPDATE sessions/i.test(s)) {
      return { rows: [], rowCount: 0 };
    }
    if (/SELECT id, name, employer_id FROM employees/i.test(s)) {
      return { rows: params[0] === emp.id ? [emp] : [], rowCount: params[0] === emp.id ? 1 : 0 };
    }
    if (/SET password_reset_enabled = 1/i.test(s)) {
      emp.password_reset_enabled = 1;
      emp.password_reset_jti = params[0];
      emp.password_reset_expires_at = params[1];
      return { rows: [], rowCount: 1 };
    }
    if (/FROM employees WHERE employer_id = \$1 AND \(UPPER\(id\)/i.test(s)) {
      const id = String(params[1] || '').toLowerCase();
      const match = id === emp.id.toLowerCase() || id === emp.email.toLowerCase();
      return { rows: match ? [emp] : [], rowCount: match ? 1 : 0 };
    }
    if (/FROM employees WHERE id = \$1 AND employer_id = \$2/i.test(s)) {
      return { rows: params[0] === emp.id ? [emp] : [], rowCount: params[0] === emp.id ? 1 : 0 };
    }
    if (/SET password = \$1, password_reset_enabled = 0/i.test(s)) {
      emp.password = params[0];
      emp.password_reset_enabled = 0;
      emp.password_reset_jti = null;
      emp.password_reset_expires_at = null;
      return { rows: [], rowCount: 1 };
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

  // 1. Before admin approval, reset is NOT allowed
  const preCheck = await request(server, 'POST', '/api/auth/employee/password-reset/check', {
    body: { employer_id: 'ORG-001', identifier: emp.id }
  });
  assert.equal(preCheck.status, 200);
  assert.equal(preCheck.json.reset_allowed, false);

  // 2. Admin logs in and clicks Reset Password
  const adminLogin = await request(server, 'POST', '/api/auth/employer/login', {
    body: { employer_id: 'ORG-001', admin_username: 'aiims_admin', admin_password: adminPwd }
  });
  assert.equal(adminLogin.status, 200);

  const enableRes = await request(server, 'POST', `/api/admin/employees/${emp.id}/enable-password-reset`, {
    headers: { Authorization: `Bearer ${adminLogin.json.token}` }
  });
  assert.equal(enableRes.status, 200);
  assert.equal(emp.password_reset_enabled, 1);

  // 3. Employee checks Forgot Password and receives signed JWT
  const checkRes = await request(server, 'POST', '/api/auth/employee/password-reset/check', {
    body: { employer_id: 'ORG-001', identifier: emp.email }
  });
  assert.equal(checkRes.status, 200);
  assert.equal(checkRes.json.reset_allowed, true);
  assert.equal(typeof checkRes.json.reset_token, 'string');
  assert.equal(checkRes.json.reset_token.split('.').length, 3); // Valid JWT shape

  // 4. Mismatched confirm password rejected
  const mismatchRes = await request(server, 'POST', '/api/auth/employee/password-reset/complete', {
    body: { reset_token: checkRes.json.reset_token, new_password: 'NewPass@2026!', confirm_password: 'Different@2026!' }
  });
  assert.equal(mismatchRes.status, 400);

  // 5. Valid reset updates password as scrypt hash and consumes one-time flag
  const completeRes = await request(server, 'POST', '/api/auth/employee/password-reset/complete', {
    body: { reset_token: checkRes.json.reset_token, new_password: 'NewPass@2026!', confirm_password: 'NewPass@2026!' }
  });
  assert.equal(completeRes.status, 200);
  assert.ok(emp.password.startsWith('scrypt$'));
  assert.ok(!emp.password.includes('NewPass@2026!'));
  assert.equal(authService.verifyPassword('NewPass@2026!', emp.password), true);
  assert.equal(emp.password_reset_enabled, 0);

  // 6. Replaying same JWT is rejected
  const replayRes = await request(server, 'POST', '/api/auth/employee/password-reset/complete', {
    body: { reset_token: checkRes.json.reset_token, new_password: 'Another@2026!', confirm_password: 'Another@2026!' }
  });
  assert.equal(replayRes.status, 403);
});
