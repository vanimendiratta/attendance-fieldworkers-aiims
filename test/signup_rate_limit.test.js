'use strict';

const assert = require('assert');
const http = require('http');
const { describe, it, after } = require('node:test');

// Isolated in-memory DB stub so the HTTP rate-limit contract can be verified without an external DB
const db = require('../src/db/database');
const insertedEmployees = [];
let seqCounter = 100;

db.setTestQueryProvider(async (sql, params = []) => {
  const s = String(sql);
  if (s.includes('SELECT COUNT(*) AS cnt') || s.includes('FROM auth_rate_limits')) {
    // Force fallback to RateLimiter in-memory store for deterministic unit verification
    throw new Error('use memory limiter');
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
        is_active: 1
      }]
    };
  }
  if (s.includes('LOWER(TRIM(email))')) {
    const targetEmail = params[0];
    const hit = insertedEmployees.find((e) => e.email === targetEmail);
    return { rows: hit ? [{ id: hit.id }] : [] };
  }
  if (s.includes('FROM employees WHERE phone')) {
    const targetPhone = params[0];
    const hit = insertedEmployees.find((e) => e.phone === targetPhone);
    return { rows: hit ? [{ id: hit.id }] : [] };
  }
  if (s.includes('INSERT INTO employee_sequences') || s.includes('SELECT id FROM employees WHERE UPPER')) {
    seqCounter++;
    return { rows: s.includes('RETURNING') ? [{ last_seq: seqCounter }] : [] };
  }
  if (s.includes('INSERT INTO employees')) {
    const [id, employerId, name, dob, email, phone] = params;
    if (email && email.includes('simulate_db_conflict')) {
      const err = new Error('duplicate key value violates unique constraint');
      err.code = '23505';
      err.detail = 'Key (email)=(dup) already exists.';
      throw err;
    }
    insertedEmployees.push({
      id,
      employer_id: employerId,
      name,
      dob,
      email,
      phone,
      department: 'CDER',
      designation: 'PRS-1',
      is_active: 1
    });
    return { rows: [] };
  }
  if (s.includes('FROM employees e LEFT JOIN teams')) {
    const hit = insertedEmployees.find((e) => e.id === params[0]);
    return { rows: hit ? [{ ...hit, team_name: 'Direct Assignment' }] : [] };
  }
  if (s.includes('FROM sessions')) {
    return { rows: [] };
  }
  if (s.includes('INSERT INTO sessions')) {
    return { rows: [] };
  }
  return { rows: [] };
});
db.initSeed = async () => {};

const authService = require('../src/services/auth_service');
const app = require('../server');

function postSignup(port, ipHeader, payload) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify(payload);
    const req = http.request({
      host: '127.0.0.1',
      port,
      path: '/api/auth/employee/signup',
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
        ...(ipHeader ? { 'X-Forwarded-For': ipHeader } : {})
      }
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch (_) {}
        resolve({ status: res.statusCode, headers: res.headers, body: json });
      });
    });
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

describe('Per-IP Account Creation Rate Limit (max 2 accounts / 15 min)', () => {
  let server = null;
  let port = 0;

  after(() => {
    if (server) server.close();
  });

  it('configures 15-minute window and max 2 accounts on signupCreationRateLimiter', () => {
    assert.strictEqual(authService.signupCreationRateLimiter.windowMs, 15 * 60 * 1000);
    assert.strictEqual(authService.signupCreationRateLimiter.maxRequests, 2);
    assert.strictEqual(
      authService.getClientIp({ headers: { 'x-forwarded-for': '::ffff:203.0.113.5, 127.0.0.1' } }),
      '203.0.113.5'
    );
  });

  it('allows 2 accounts per IP in 15 min, excludes validation/DB failures, and blocks 3rd with HTTP 429', async () => {
    authService.signupRateLimiter.hits.clear();
    authService.signupCreationRateLimiter.hits.clear();

    server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    port = server.address().port;

    const ipA = '198.51.100.10';
    const ipB = '198.51.100.11';

    // Invalid attempt (weak password) does NOT consume creation quota
    const badRes = await postSignup(port, ipA, {
      name: 'Invalid User',
      dob: '1992-05-10',
      email: 'bad1.cder@aiims.edu',
      phone: '9811000001',
      password: 'weak'
    });
    assert.strictEqual(badRes.status, 400);

    // DB 23505 conflict rolls back quota
    const conflictRes = await postSignup(port, ipA, {
      name: 'Conflict User',
      dob: '1992-05-10',
      email: 'simulate_db_conflict.cder@aiims.edu',
      phone: '9811000002',
      password: 'ValidPassword@123'
    });
    assert.strictEqual(conflictRes.status, 409);

    // Account #1 succeeds
    const res1 = await postSignup(port, ipA, {
      name: 'Field Worker 1',
      dob: '1992-05-10',
      email: 'fw1.cder@aiims.edu',
      phone: '9811000003',
      password: 'ValidPassword@123'
    });
    assert.strictEqual(res1.status, 201);

    // Account #2 succeeds (from IPv6-mapped form of same IPv4)
    const res2 = await postSignup(port, `::ffff:${ipA}`, {
      name: 'Field Worker 2',
      dob: '1993-06-11',
      email: 'fw2.cder@aiims.edu',
      phone: '9811000004',
      password: 'ValidPassword@123'
    });
    assert.strictEqual(res2.status, 201);

    // Account #3 from same IP within 15 min is blocked with 429
    const res3 = await postSignup(port, ipA, {
      name: 'Field Worker 3',
      dob: '1994-07-12',
      email: 'fw3.cder@aiims.edu',
      phone: '9811000005',
      password: 'ValidPassword@123'
    });
    assert.strictEqual(res3.status, 429);
    assert.strictEqual(res3.body.code, 'SIGNUP_RATE_LIMIT_EXCEEDED');
    assert(res3.headers['retry-after'], 'Retry-After header must be set');
    assert(res3.body.error.includes('2 accounts'), 'Error message explains 2-account limit');

    // Different IP still has full 2-account quota
    const resOtherIp = await postSignup(port, ipB, {
      name: 'Other IP Worker',
      dob: '1994-07-12',
      email: 'fw4.cder@aiims.edu',
      phone: '9811000006',
      password: 'ValidPassword@123'
    });
    assert.strictEqual(resOtherIp.status, 201);
  });
});
