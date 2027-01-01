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
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        const text = buf.toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch (_) {}
        resolve({ status: res.statusCode, headers: res.headers, json, text, buf });
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

test('absentees endpoints are allowed for read-only verifiers and return accurate data + PDF', async (t) => {
  assert.equal(isReadOnlyAdminRequestAllowed({ method: 'GET', originalUrl: '/api/admin/absentees' }), true);
  assert.equal(isReadOnlyAdminRequestAllowed({ method: 'GET', originalUrl: '/attdnohs/api/admin/absentees/export.pdf?date=2027-01-01' }), true);

  const roPwd = 'VerifierAbs#123';
  const org = {
    id: 'ORG-001',
    name: 'AIIMS',
    timezone: 'Asia/Kolkata',
    admin_username: 'aiims_admin',
    admin_password: hashPwd('SuperAbs#99'),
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
    }
  ];
  const employees = [
    { id: 'EMP-1', employer_id: 'ORG-001', name: 'ansh handa', email: 'a@example.com', phone: '9800000001', department: 'CDER', designation: 'PRS-1', state: 'Delhi', district: 'New Delhi', is_active: 1 },
    { id: 'EMP-2', employer_id: 'ORG-001', name: 'dr geetanjali', email: 'g@example.com', phone: '9800000002', department: 'CDER', designation: 'PRS-1', state: 'Punjab', district: 'Jalandhar', is_active: 1 },
    { id: 'EMP-3', employer_id: 'ORG-001', name: 'bipin kumar', email: 'b@example.com', phone: '9800000003', department: 'CDER', designation: 'PTS-3', state: 'Uttar Pradesh', district: 'Ballia', is_active: 1 }
  ];
  const sessions = [];

  const mockQuery = async (sql, params = []) => {
    const s = String(sql).replace(/\s+/g, ' ').trim();
    if (/FROM organizations/i.test(s)) return { rows: [org], rowCount: 1 };
    if (/FROM admin_accounts/i.test(s)) {
      const target = String(params[1] || '').toLowerCase();
      const match = adminAccounts.find((a) => a.username.toLowerCase() === target);
      return { rows: match ? [match] : [], rowCount: match ? 1 : 0 };
    }
    if (/INSERT INTO sessions/i.test(s)) {
      const [id, session_type, user_id, employer_id, ip_address, user_agent, created_at, expires_at, last_activity] = params;
      sessions.push({ id, session_type, user_id, employer_id, ip_address, user_agent, created_at, expires_at, last_activity, is_revoked: 0 });
      return { rows: [], rowCount: 1 };
    }
    if (/SELECT \* FROM sessions WHERE id = \$1/i.test(s)) {
      const row = sessions.find((x) => x.id === params[0] && x.is_revoked === 0);
      return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
    }
    if (/SELECT id FROM sessions/i.test(s) || /UPDATE sessions/i.test(s)) return { rows: [], rowCount: 0 };
    if (/FROM employees e/i.test(s)) return { rows: employees, rowCount: employees.length };
    if (/SELECT DISTINCT a\.employee_id FROM attendance a/i.test(s)) {
      return { rows: [{ employee_id: 'EMP-1' }], rowCount: 1 };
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

  const login = await request(server, 'POST', '/api/auth/employer/login', {
    body: { employer_id: 'ORG-001', admin_username: 'sakshicder@gmail.com', admin_password: roPwd }
  });
  assert.equal(login.status, 200);
  const headers = { Authorization: `Bearer ${login.json.token}` };

  const res = await request(server, 'GET', '/api/admin/absentees?date=2027-01-01', { headers });
  assert.equal(res.status, 200);
  assert.equal(res.json.total_registered, 3);
  assert.equal(res.json.total_present, 1);
  assert.equal(res.json.total_absent, 2);
  assert.deepEqual(res.json.absentees.map((e) => e.id), ['EMP-2', 'EMP-3']);
  assert.equal(res.json.absentees[0].name, 'Dr. Geetanjali');

  const pdfRes = await request(server, 'GET', '/api/admin/absentees/export.pdf?date=2027-01-01', { headers });
  assert.equal(pdfRes.status, 200);
  assert.equal(pdfRes.headers['content-type'], 'application/pdf');
  const pdfText = pdfRes.buf.toString('latin1');
  assert.ok(pdfText.startsWith('%PDF-1.4\n'));
  assert.ok(pdfText.includes('Not Checked In / Absentees Report'));
});
