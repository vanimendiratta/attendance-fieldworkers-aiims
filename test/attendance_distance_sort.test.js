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

test('computeDistanceKm calculates accurate straight-line Haversine distance in km', () => {
  assert.equal(apiRouter.computeDistanceKm(28.5672, 77.2100, 28.5672, 77.2100), 0);
  // Jagraon check-in -> check-out pins (~0.08 km)
  const jagraonKm = apiRouter.computeDistanceKm(30.8109, 75.4779, 30.8116, 75.4776);
  assert.ok(jagraonKm >= 0.07 && jagraonKm <= 0.1, `Expected ~0.08 km, got ${jagraonKm}`);
  // AIIMS Delhi -> India Gate (~5.1 km)
  const delhiKm = apiRouter.computeDistanceKm(28.5672, 77.2100, 28.6129, 77.2295);
  assert.ok(delhiKm >= 5.0 && delhiKm <= 5.8, `Expected ~5.4 km, got ${delhiKm}`);
  // Missing / invalid coordinates return null
  assert.equal(apiRouter.computeDistanceKm(28.5672, 77.2100, null, null), null);
  assert.equal(apiRouter.computeDistanceKm(null, 77.21, 28.56, 77.22), null);
  assert.equal(apiRouter.computeDistanceKm('', '', 28.56, 77.22), null);
  assert.equal(apiRouter.computeDistanceKm('bad', 77.21, 28.56, 77.22), null);
});

test('sortAttendanceByDistance sorts shortest/longest first with nulls always last', () => {
  const sample = [
    { id: 'A', checkin_checkout_distance_km: 12.5 },
    { id: 'B', checkin_checkout_distance_km: null },
    { id: 'C', checkin_checkout_distance_km: 0.08 },
    { id: 'D', checkin_checkout_distance_km: 4.2 }
  ];

  assert.deepEqual(
    apiRouter.sortAttendanceByDistance(sample, 'distance_asc').map((r) => r.id),
    ['C', 'D', 'A', 'B']
  );
  assert.deepEqual(
    apiRouter.sortAttendanceByDistance(sample, 'distance_desc').map((r) => r.id),
    ['A', 'D', 'C', 'B']
  );
  assert.deepEqual(
    apiRouter.sortAttendanceByDistance(sample, 'DEFAULT').map((r) => r.id),
    ['A', 'B', 'C', 'D']
  );
});

test('admin attendance API, detail drawer endpoint, and PDF export include distance km and sorting', async (t) => {
  const adminPwd = 'AdminDistTest#99';
  const org = {
    id: 'ORG-001',
    name: 'AIIMS',
    admin_username: 'aiims_admin',
    admin_password: hashPwd(adminPwd),
    shift_hours: 8.0,
    totp_enabled: 0,
    is_active: 1
  };
  const records = [
    {
      id: 'ATT-LONG',
      employer_id: 'ORG-001',
      employee_id: 'EMP-1',
      employee_name: 'dr tarun sharma',
      department: 'CDER',
      designation: 'PRS-1',
      checkin_server_timestamp: '2026-12-31T06:00:00.000Z',
      checkout_server_timestamp: '2026-12-31T14:00:00.000Z',
      checkin_lat: 28.5672,
      checkin_lng: 77.2100,
      checkout_lat: 28.6500,
      checkout_lng: 77.3100,
      attendance_status: 'COMPLETED',
      work_mode: 'FIELD_WORK'
    },
    {
      id: 'ATT-SHORT',
      employer_id: 'ORG-001',
      employee_id: 'EMP-2',
      employee_name: 'ansh handa',
      department: 'CDER',
      designation: 'PRS-1',
      checkin_server_timestamp: '2026-12-31T06:40:00.000Z',
      checkout_server_timestamp: '2026-12-31T09:08:00.000Z',
      checkin_lat: 30.8109,
      checkin_lng: 75.4779,
      checkout_lat: 30.8116,
      checkout_lng: 75.4776,
      attendance_status: 'COMPLETED',
      work_mode: 'FIELD_WORK'
    },
    {
      id: 'ATT-OPEN',
      employer_id: 'ORG-001',
      employee_id: 'EMP-3',
      employee_name: 'bipin kumar',
      department: 'CDER',
      designation: 'PTS-3',
      checkin_server_timestamp: '2026-12-31T07:00:00.000Z',
      checkout_server_timestamp: null,
      checkin_lat: 31.3260,
      checkin_lng: 75.5762,
      checkout_lat: null,
      checkout_lng: null,
      attendance_status: 'CHECKED_IN',
      work_mode: 'FIELD_WORK'
    }
  ];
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
    if (/SELECT id FROM sessions/i.test(s) || /UPDATE sessions/i.test(s)) return { rows: [], rowCount: 0 };
    if (/FROM organization_holidays/i.test(s)) return { rows: [], rowCount: 0 };
    if (/FROM attendance a .* WHERE a\.id = \$1/i.test(s)) {
      const rec = records.find((r) => r.id === params[0]);
      return { rows: rec ? [{ ...rec }] : [], rowCount: rec ? 1 : 0 };
    }
    if (/FROM attendance a/i.test(s)) {
      return { rows: records.map((r) => ({ ...r })), rowCount: records.length };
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
    body: { employer_id: 'ORG-001', admin_username: 'aiims_admin', admin_password: adminPwd }
  });
  assert.equal(login.status, 200);
  const headers = { Authorization: `Bearer ${login.json.token}` };

  const ascRes = await request(server, 'GET', '/api/admin/attendance?sort_by=distance_asc', { headers });
  assert.equal(ascRes.status, 200);
  assert.deepEqual(ascRes.json.records.map((r) => r.id), ['ATT-SHORT', 'ATT-LONG', 'ATT-OPEN']);
  assert.ok(ascRes.json.records[0].checkin_checkout_distance_km < 0.2);
  assert.ok(ascRes.json.records[1].checkin_checkout_distance_km > 10);
  assert.equal(ascRes.json.records[2].checkin_checkout_distance_km, null);

  const descRes = await request(server, 'GET', '/api/admin/attendance?sort_by=distance_desc', { headers });
  assert.equal(descRes.status, 200);
  assert.deepEqual(descRes.json.records.map((r) => r.id), ['ATT-LONG', 'ATT-SHORT', 'ATT-OPEN']);

  const detailRes = await request(server, 'GET', '/api/admin/attendance/ATT-SHORT', { headers });
  assert.equal(detailRes.status, 200);
  assert.ok(detailRes.json.record.checkin_checkout_distance_km >= 0.07);

  const pdfRes = await request(server, 'GET', '/api/admin/attendance/export.pdf?sort_by=distance_desc', { headers });
  assert.equal(pdfRes.status, 200);
  assert.equal(pdfRes.headers['content-type'], 'application/pdf');
  const pdfText = pdfRes.buf.toString('latin1');
  assert.ok(pdfText.startsWith('%PDF-1.4\n'));
  assert.ok(pdfText.includes('DIST \\(KM\\)'));
});
