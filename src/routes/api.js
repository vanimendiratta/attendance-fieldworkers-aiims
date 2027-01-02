'use strict';

const express        = require('express');
const router         = express.Router();
const crypto         = require('crypto');
const fs             = require('fs');
const jwt            = require('jsonwebtoken');
const { query, initSeed } = require('../db/database');
const attendanceService = require('../services/attendance_service');
const imageStorageService = require('../services/image_storage_service');
const garageStorage  = require('../services/garage_storage_service');
const geoService     = require('../services/geo_service');
const sqlSyncClient  = require('../services/sql_sync_client');
const teamService    = require('../services/team_service');
const biometricService = require('../services/biometric_service');
const { STATE_DISTRICTS_MAP, getAllStates, getDistrictsForState, matchStateAndDistrict, validateStateAndDistrict, normalizeStateName } = require('../data/india_states_districts');
const authService    = require('../services/auth_service');
const sessionService = require('../services/session_service');
const storageService = require('../services/storage_service');
const emailService   = require('../services/email_service');
const geofenceService = require('../services/geofence_service');
const fieldSiteService = require('../services/field_site_service');
const hotelVerificationService = require('../services/hotel_verification_service');
const csvService = require('../services/csv_service');
const pdfService = require('../services/pdf_service');
const totpService = require('../services/totp_service');
const { formatPersonName, normalizeNameFields } = require('../utils/name_format');
const {
  extractToken,
  extractAllCookieTokens,
  requireAuthenticatedEmployee,
  requireAuthenticatedAdmin,
  requireAuthenticatedUser
} = require('../middleware/auth_middleware');

// ---------------------------------------------------------------------------
// Environment helpers
// ---------------------------------------------------------------------------
function isProductionEnvironment() {
  const env = (process.env.NODE_ENV || process.env.APP_ENV || '').toLowerCase().trim();
  return env === 'production';
}

function shouldUseSecureCookie(req) {
  if (!isProductionEnvironment() || !req) return false;
  if (req.secure) return true;
  const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  if (proto === 'https') return true;
  const origin = String(req.headers['origin'] || '').toLowerCase();
  return origin.startsWith('https://');
}

const { getCookiePath } = require('../utils/base_path');

function setSessionCookie(res, req, token) {
  const cookiePath = getCookiePath(req);
  const secureFlag = shouldUseSecureCookie(req) ? '; Secure' : '';
  const mainCookie = `attendance_session=${token}; Path=${cookiePath}; Max-Age=900; HttpOnly; SameSite=Lax${secureFlag}`;
  if (cookiePath !== '/') {
    // Clear any legacy root-scoped session cookie so it cannot shadow the subpath cookie
    res.setHeader('Set-Cookie', [
      `attendance_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secureFlag}`,
      mainCookie
    ]);
    return;
  }
  res.setHeader('Set-Cookie', mainCookie);
}

function collectPresentedTokens(req) {
  const set = new Set();
  const primary = extractToken(req);
  if (primary) set.add(primary);
  for (const t of extractAllCookieTokens(req)) {
    if (t) set.add(t);
  }
  return Array.from(set);
}

function handleApiError(res, req, err, defaultMsg = 'Internal server error') {
  if (err && (err.code === 'ACTIVE_SESSION_EXISTS' || err.status === 409)) {
    return res.status(409).json({
      success: false,
      code: 'ACTIVE_SESSION_EXISTS',
      error: err.message || 'This account is already logged in on another device. Please log out from that device before logging in here.'
    });
  }
  const safeMsg = (err && err.message) ? String(err.message) : (typeof err === 'string' ? err : defaultMsg);
  console.error(`[API ERROR ${req.method} ${req.originalUrl || req.url}]:`, safeMsg);
  return res.status(500).json({ success: false, error: safeMsg });
}

function sanitizeOrganization(org) {
  if (!org || typeof org !== 'object') return null;
  const {
    admin_password: _pwd,
    totp_secret_encrypted: _totpSec,
    totp_pending_secret_encrypted: _totpPending,
    ...safeOrg
  } = org;
  return safeOrg;
}

// ---------------------------------------------------------------------------
// Health check endpoint
// ---------------------------------------------------------------------------
router.get('/health', async (req, res) => {
  try {
    const orgs = await query('SELECT count(*) as count FROM organizations');
    const emps = await query('SELECT count(*) as count FROM employees');
    res.json({
      status: 'healthy',
      database: 'connected',
      organizations: parseInt(orgs.rows[0].count, 10),
      employees: parseInt(emps.rows[0].count, 10),
      serverTime: new Date().toISOString()
    });
  } catch (err) {
    const isProd = isProductionEnvironment();
    res.status(500).json({
      status: 'unhealthy',
      database: 'error',
      error: isProd ? 'Database service temporarily unavailable.' : err.message
    });
  }
});

// ---------------------------------------------------------------------------
// CSRF Token Provider Endpoint
// ---------------------------------------------------------------------------
router.get('/csrf-token', (req, res) => {
  const { generateCsrfToken } = require('../middleware/csrf_middleware');
  const sessionId = req.session ? (req.session.id || req.session.user_id) : 'anon';
  const token = generateCsrfToken(sessionId);
  res.cookie('XSRF-TOKEN', token, {
    path: getCookiePath(req),
    sameSite: 'lax',
    secure: shouldUseSecureCookie(req),
    httpOnly: false
  });
  res.json({ success: true, csrfToken: token });
});

function isDemoBypassAllowed() {
  const nodeEnv    = (process.env.NODE_ENV || '').toLowerCase().trim();
  const appEnv     = (process.env.APP_ENV  || '').toLowerCase().trim();
  const allowBypass = (process.env.ALLOW_DEMO_BYPASS || '').toLowerCase().trim();
  if (nodeEnv === 'production' || appEnv === 'production') return false;
  const isExplicitNonProd = nodeEnv === 'development' || nodeEnv === 'test' || appEnv === 'development' || appEnv === 'test';
  if (!isExplicitNonProd) return false;
  return allowBypass === 'true';
}

function resolveEmployerId(req) {
  return req.employerId || req.headers['x-employer-id'] || req.query.employer_id || req.body?.employer_id || 'ORG-001';
}

async function resolveEmployee(req) {
  if (req.employee) return req.employee;
  const empId = req.headers['x-employee-id'] || req.query.employee_id || req.body?.employee_id;
  if (!empId) return null;
  const result = await query('SELECT * FROM employees WHERE id = $1', [empId]);
  return result.rows[0] || null;
}

// ---------------------------------------------------------------------------
// 1. Organization Details & Policy
// ---------------------------------------------------------------------------
router.get('/organization', async (req, res) => {
  try {
    const employerId = resolveEmployerId(req);
    let result = await query('SELECT * FROM organizations WHERE id = $1', [employerId]);
    if (result.rows.length === 0 && employerId === 'ORG-001') {
      await initSeed();
      result = await query('SELECT * FROM organizations WHERE id = $1', [employerId]);
    }
    const org    = result.rows[0];
    if (!org) return res.status(404).json({ error: 'Organization not found' });
    const safeOrg = sanitizeOrganization(org);
    res.json({ success: true, organization: safeOrg });
  } catch (err) { return handleApiError(res, req, err); }
});

// ---------------------------------------------------------------------------
// 2. All Organizations (multi-tenant switcher)
// ---------------------------------------------------------------------------
router.get('/organizations', async (req, res) => {
  try {
    let result = await query(
      'SELECT id, name, office_name, office_lat, office_lng, geofence_radius_m, max_gps_accuracy_m, timezone FROM organizations WHERE is_active = 1',
      []
    );
    if (result.rows.length === 0) {
      await initSeed();
      result = await query(
        'SELECT id, name, office_name, office_lat, office_lng, geofence_radius_m, max_gps_accuracy_m, timezone FROM organizations WHERE is_active = 1',
        []
      );
    }
    res.json({ success: true, organizations: result.rows });
  } catch (err) { return handleApiError(res, req, err); }
});

// ---------------------------------------------------------------------------
// 3. Employee List (filtered by authenticated employer_id with server-side pagination & search)
// ---------------------------------------------------------------------------
router.get('/employees', requireAuthenticatedAdmin, async (req, res) => {
  try {
    const employerId = req.employerId;
    const { page, limit, search, status, designation, state, district, start_date, end_date } = req.query;

    const params = [employerId];
    let sql = `
      SELECT e.id, e.employer_id, e.name, e.email, e.department, e.designation, e.is_admin, e.is_active,
             e.team_id, e.state, e.district, e.created_at,
             e.password_reset_enabled, e.password_reset_expires_at,
             COALESCE(t.name, 'Unassigned') AS team_name
      FROM employees e
      LEFT JOIN teams t ON e.team_id = t.id
      WHERE e.employer_id = $1
    `;

    if (status === 'active') {
      sql += ' AND e.is_active = 1';
    } else if (status === 'inactive') {
      sql += ' AND e.is_active = 0';
    }

    if (designation && designation !== 'ALL') {
      params.push(designation);
      sql += ` AND LOWER(COALESCE(e.designation, '')) = LOWER($${params.length})`;
    }
    if (state && state !== 'ALL') {
      params.push(state);
      sql += ` AND LOWER(COALESCE(e.state, '')) = LOWER($${params.length})`;
    }
    if (district && district !== 'ALL') {
      params.push(district);
      sql += ` AND LOWER(COALESCE(e.district, '')) = LOWER($${params.length})`;
    }
    if (start_date) {
      params.push(start_date);
      sql += ` AND e.created_at::date >= $${params.length}::date`;
    }
    if (end_date) {
      params.push(end_date);
      sql += ` AND e.created_at::date <= $${params.length}::date`;
    }

    if (search && typeof search === 'string' && search.trim()) {
      params.push(`%${search.trim().toLowerCase()}%`);
      const n = params.length;
      sql += ` AND (LOWER(e.name) LIKE $${n} OR LOWER(e.id) LIKE $${n} OR LOWER(e.email) LIKE $${n} OR LOWER(e.department) LIKE $${n} OR LOWER(COALESCE(e.designation, '')) LIKE $${n})`;
    }

    // Determine total before pagination
    const countRes = await query(`SELECT COUNT(*) as total FROM (${sql}) AS count_sub`, params);
    const totalCount = parseInt(countRes.rows[0]?.total || 0, 10);

    sql += ' ORDER BY e.name ASC';

    const pageNum = parseInt(page, 10);
    const limitNum = parseInt(limit, 10);
    if (!isNaN(pageNum) && !isNaN(limitNum) && pageNum > 0 && limitNum > 0) {
      const offset = (pageNum - 1) * limitNum;
      params.push(limitNum);
      sql += ` LIMIT $${params.length}`;
      params.push(offset);
      sql += ` OFFSET $${params.length}`;
    }

    const result = await query(sql, params);
    const normalizedEmployees = result.rows.map(normalizeNameFields);
    const paginationMeta = (!isNaN(pageNum) && !isNaN(limitNum)) ? {
      page: pageNum,
      limit: limitNum,
      total: totalCount,
      totalPages: Math.ceil(totalCount / limitNum)
    } : {
      total: totalCount
    };

    res.json({
      success: true,
      employees: normalizedEmployees,
      data: { employees: normalizedEmployees, pagination: paginationMeta },
      pagination: paginationMeta
    });
  } catch (err) { return handleApiError(res, req, err); }
});

// ---------------------------------------------------------------------------
// 3b. Delete Employee (Cascades child records cleanly)
// ---------------------------------------------------------------------------
router.delete('/employees/:id', requireAuthenticatedAdmin, async (req, res) => {
  try {
    const employerId = req.employerId;
    const empId      = req.params.id;
    const empRes     = await query(
      'SELECT id, name, employer_id FROM employees WHERE id = $1 AND employer_id = $2',
      [empId, employerId]
    );
    const employee = empRes.rows[0];
    if (!employee) {
      return res.status(404).json({ success: false, error: 'Employee not found for this employer organization.' });
    }

    // Revoke any active sessions
    await sessionService.revokeUserSessions(empId);

    // Clean up dependent child records to prevent foreign key constraint violations
    await query('DELETE FROM breaks WHERE attendance_id IN (SELECT id FROM attendance WHERE employee_id = $1)', [empId]);
    await query('DELETE FROM external_sync_records WHERE employee_id = $1', [empId]);
    await query('DELETE FROM attendance WHERE employee_id = $1', [empId]);
    await query('DELETE FROM employees WHERE id = $1 AND employer_id = $2', [empId, employerId]);

    const clientIp  = req.headers['x-forwarded-for'] || req.socket.remoteAddress || '127.0.0.1';
    const userAgent = req.headers['user-agent'] || 'Unknown';
    attendanceService.logAudit('EMPLOYEE_DELETED', empId, employerId, 'DELETE_EMPLOYEE', 'SUCCESS', { employee_name: employee.name }, clientIp, userAgent);

    res.json({ success: true, message: `Employee ${employee.name} (${empId}) and all associated records permanently deleted.` });
  } catch (err) { return handleApiError(res, req, err); }
});

// ---------------------------------------------------------------------------
// 3c. Update Employee Profile
// ---------------------------------------------------------------------------
router.put('/employees/:id', requireAuthenticatedAdmin, async (req, res) => {
  try {
    const employerId = req.employerId;
    const empId      = req.params.id;
    const { name, department, designation, team_id, is_active, password } = req.body || {};

    const empRes = await query(
      'SELECT * FROM employees WHERE id = $1 AND employer_id = $2',
      [empId, employerId]
    );
    if (empRes.rows.length === 0) {
      return res.status(404).json({ success: false, error: 'Employee not found.' });
    }

    const current = empRes.rows[0];
    const newName = name !== undefined ? formatPersonName(name) : formatPersonName(current.name);
    const newDept = department !== undefined ? String(department).trim() : current.department;
    const newDesig = designation !== undefined ? String(designation).trim() : current.designation;
    const newTeam = team_id !== undefined ? team_id : current.team_id;
    const newActive = is_active !== undefined ? (is_active ? 1 : 0) : current.is_active;

    let newPasswordHash = current.password;
    let passwordChanged = false;
    if (password !== undefined && String(password).trim() !== '') {
      const passwordStr = String(password).trim();
      const policyCheck = authService.validatePasswordPolicy(passwordStr);
      if (!policyCheck.valid) {
        return res.status(400).json({ success: false, error: policyCheck.error });
      }
      newPasswordHash = authService.hashPassword(passwordStr);
      passwordChanged = true;
    }

    let newState = current.state;
    let newDistrict = current.district;
    if (req.body.is_central_team === true) {
      newState = 'Central Team';
      newDistrict = null;
    } else if (req.body.state !== undefined) {
      if (req.body.state && String(req.body.state).trim()) {
        const stateCheck = validateStateAndDistrict(req.body.state, req.body.district !== undefined ? req.body.district : current.district);
        if (!stateCheck.valid) {
          return res.status(400).json({ success: false, error: stateCheck.error });
        }
        newState = stateCheck.state;
        newDistrict = stateCheck.district;
      } else {
        newState = null;
        newDistrict = null;
      }
    } else if (req.body.district !== undefined) {
      if (req.body.district && String(req.body.district).trim()) {
        const stateCheck = validateStateAndDistrict(current.state, req.body.district);
        if (!stateCheck.valid) {
          return res.status(400).json({ success: false, error: stateCheck.error });
        }
        newState = stateCheck.state;
        newDistrict = stateCheck.district;
      } else {
        newDistrict = null;
      }
    }

    const locationChanged = (
      String(newState || '').trim().toLowerCase() !== String(current.state || '').trim().toLowerCase() ||
      String(newDistrict || '').trim().toLowerCase() !== String(current.district || '').trim().toLowerCase()
    );

    let resolvedTeam = newTeam;
    if (req.body.is_central_team === true) {
      const centralTeam = await teamService.ensureCentralTeam(employerId);
      if (centralTeam) {
        newState = centralTeam.state;
        newDistrict = centralTeam.district;
        resolvedTeam = centralTeam.id;
      }
    } else if (req.body.is_central_team === false && current.state === 'Central Team' && newState && newDistrict && newState !== 'Central Team') {
      const autoTeam = await teamService.ensureAutoTeamForLocation(employerId, newState, newDistrict).catch(() => null);
      resolvedTeam = autoTeam ? autoTeam.id : null;
    } else if ((locationChanged || !resolvedTeam) && newState && newDistrict && newState !== 'Central Team') {
      const autoTeam = await teamService.ensureAutoTeamForLocation(employerId, newState, newDistrict).catch(() => null);
      if (autoTeam) resolvedTeam = autoTeam.id;
    }

    await query(
      `UPDATE employees
       SET name = $1, department = $2, designation = $3, team_id = $4, is_active = $5, state = $6, district = $7, password = $8, updated_at = $9
       WHERE id = $10 AND employer_id = $11`,
      [newName, newDept, newDesig, resolvedTeam, newActive, newState, newDistrict, newPasswordHash, new Date().toISOString(), empId, employerId]
    );

    if (passwordChanged) {
      // Revoke any active sessions so employee must re-authenticate with the new password
      await query(`UPDATE sessions SET is_revoked = 1 WHERE user_id = $1 AND session_type = 'employee'`, [empId]).catch(() => {});

      // Sync updated password to EMS SQLite users table if user exists there
      try {
        const emsDb = require('../../ems/server/database/db');
        const bcrypt = require('bcryptjs');
        emsDb.prepare('UPDATE users SET password_hash = ?, must_change_password = 0, updated_at = CURRENT_TIMESTAMP WHERE employee_id = ?').run(
          bcrypt.hashSync(String(password).trim(), 10),
          empId
        );
      } catch (emsErr) {
        // Non-blocking if EMS SQLite is not initialized or user not registered in EMS
      }

      const clientIp = req.headers['x-forwarded-for'] || req.socket.remoteAddress || '127.0.0.1';
      const userAgent = req.headers['user-agent'] || 'Unknown';
      attendanceService.logAudit('ADMIN_PASSWORD_RESET', empId, employerId, 'EMPLOYEE_PASSWORD_RESET', 'SUCCESS', { employee_name: newName }, clientIp, userAgent);
    }

    res.json({
      success: true,
      message: passwordChanged ? 'Employee profile and password updated successfully.' : 'Employee profile updated successfully.'
    });
  } catch (err) { return handleApiError(res, req, err); }
});

// ---------------------------------------------------------------------------
// 3d. Admin: Enable One-Time Password Reset Access (JWT-Secured Flow)
// ---------------------------------------------------------------------------
function getPasswordResetJwtSecret() {
  return process.env.PASSWORD_RESET_JWT_SECRET
    || process.env.JWT_SECRET
    || process.env.SESSION_SECRET
    || crypto.createHash('sha256').update(String(process.env.DATABASE_URL || 'aiims-attendance-reset-key')).digest('hex');
}

router.post('/admin/employees/:id/enable-password-reset', requireAuthenticatedAdmin, async (req, res) => {
  try {
    const employerId = req.employerId;
    const empId = req.params.id;

    const empRes = await query(
      'SELECT id, name, employer_id FROM employees WHERE id = $1 AND employer_id = $2',
      [empId, employerId]
    );
    const employee = empRes.rows[0];
    if (!employee) {
      return res.status(404).json({ success: false, error: 'Employee not found.' });
    }

    const jti = crypto.randomUUID ? crypto.randomUUID() : crypto.randomBytes(16).toString('hex');
    const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(); // 24 hours

    await query(
      `UPDATE employees
          SET password_reset_enabled = 1,
              password_reset_jti = $1,
              password_reset_expires_at = $2,
              updated_at = $3
        WHERE id = $4 AND employer_id = $5`,
      [jti, expiresAt, new Date().toISOString(), empId, employerId]
    );

    // Revoke active sessions so employee must sign in again after resetting
    await sessionService.revokeUserSessions(empId).catch(() => {});

    const clientIp = req.headers['x-forwarded-for'] || req.socket.remoteAddress || '127.0.0.1';
    const userAgent = req.headers['user-agent'] || 'Unknown';
    attendanceService.logAudit(
      'ADMIN_PASSWORD_RESET_ENABLED',
      empId,
      employerId,
      'ENABLE_PASSWORD_RESET',
      'SUCCESS',
      { employee_name: employee.name, expires_at: expiresAt },
      clientIp,
      userAgent
    );

    res.json({
      success: true,
      employee_id: empId,
      expires_at: expiresAt,
      message: `Password reset access enabled for ${formatPersonName(employee.name)} (${empId}). They can now use "Forgot Password" on the login page to set a new password.`
    });
  } catch (err) {
    return handleApiError(res, req, err);
  }
});

// ---------------------------------------------------------------------------
// 3e. Employee: Forgot Password — Check Reset Access & Issue Short-Lived JWT
// ---------------------------------------------------------------------------
router.post('/auth/employee/password-reset/check', authService.rateLimitMiddleware(authService.loginRateLimiter, 'Password Reset Check'), async (req, res) => {
  try {
    const { employer_id, identifier } = req.body || {};
    const cleanOrg = String(employer_id || 'ORG-001').trim();
    const cleanId = String(identifier || '').trim();

    if (!cleanId) {
      return res.status(400).json({ success: false, error: 'Please enter your Employee ID or registered email address.' });
    }

    const empRes = await query(
      `SELECT id, employer_id, name, email, is_active,
              password_reset_enabled, password_reset_jti, password_reset_expires_at
         FROM employees
        WHERE employer_id = $1
          AND (UPPER(id) = UPPER($2) OR LOWER(email) = LOWER($2))
        LIMIT 1`,
      [cleanOrg, cleanId]
    );
    const emp = empRes.rows[0];

    const isEnabled = emp
      && emp.is_active
      && Number(emp.password_reset_enabled) === 1
      && emp.password_reset_jti
      && emp.password_reset_expires_at
      && new Date(emp.password_reset_expires_at).getTime() > Date.now();

    if (!isEnabled) {
      return res.json({
        success: true,
        reset_allowed: false,
        message: 'Password reset access is not currently enabled for this account. Please contact your Administrator to request password reset access.'
      });
    }

    const resetToken = jwt.sign(
      {
        sub: emp.id,
        org: emp.employer_id,
        jti: emp.password_reset_jti,
        purpose: 'password_reset'
      },
      getPasswordResetJwtSecret(),
      { algorithm: 'HS256', expiresIn: '15m' }
    );

    res.json({
      success: true,
      reset_allowed: true,
      reset_token: resetToken,
      employee_id: emp.id,
      employee_name: formatPersonName(emp.name),
      message: 'Password reset access verified. Please enter and confirm your new password.'
    });
  } catch (err) {
    return handleApiError(res, req, err);
  }
});

// ---------------------------------------------------------------------------
// 3f. Employee: Complete Password Reset (Verify JWT + Save scrypt Hash)
// ---------------------------------------------------------------------------
router.post('/auth/employee/password-reset/complete', authService.rateLimitMiddleware(authService.loginRateLimiter, 'Password Reset Complete'), async (req, res) => {
  try {
    const { reset_token, new_password, confirm_password } = req.body || {};

    if (!reset_token || !new_password || !confirm_password) {
      return res.status(400).json({ success: false, error: 'Reset token, new password, and confirm password are required.' });
    }
    if (String(new_password) !== String(confirm_password)) {
      return res.status(400).json({ success: false, error: 'New password and confirm password do not match.' });
    }

    const policyCheck = authService.validatePasswordPolicy(String(new_password));
    if (!policyCheck.valid) {
      return res.status(400).json({ success: false, error: policyCheck.error });
    }

    let payload;
    try {
      payload = jwt.verify(String(reset_token), getPasswordResetJwtSecret(), { algorithms: ['HS256'] });
    } catch (_) {
      return res.status(401).json({ success: false, error: 'Reset session expired or invalid. Please click Forgot Password again.' });
    }

    if (!payload || payload.purpose !== 'password_reset' || !payload.sub || !payload.org || !payload.jti) {
      return res.status(401).json({ success: false, error: 'Invalid password reset token.' });
    }

    const empRes = await query(
      `SELECT id, employer_id, name, password_reset_enabled, password_reset_jti, password_reset_expires_at
         FROM employees
        WHERE id = $1 AND employer_id = $2
        LIMIT 1`,
      [payload.sub, payload.org]
    );
    const emp = empRes.rows[0];
    const stillValid = emp
      && Number(emp.password_reset_enabled) === 1
      && emp.password_reset_jti === payload.jti
      && emp.password_reset_expires_at
      && new Date(emp.password_reset_expires_at).getTime() > Date.now();

    if (!stillValid) {
      return res.status(403).json({
        success: false,
        error: 'Password reset access has expired or was already used. Please contact your Administrator.'
      });
    }

    const newHash = authService.hashPassword(String(new_password));
    await query(
      `UPDATE employees
          SET password = $1,
              password_reset_enabled = 0,
              password_reset_jti = NULL,
              password_reset_expires_at = NULL,
              updated_at = $2
        WHERE id = $3 AND employer_id = $4`,
      [newHash, new Date().toISOString(), emp.id, emp.employer_id]
    );

    // Revoke any existing sessions after password change
    await sessionService.revokeUserSessions(emp.id).catch(() => {});

    // Non-blocking sync to EMS SQLite users table if present
    try {
      const emsDb = require('../../ems/server/database/db');
      const bcrypt = require('bcryptjs');
      emsDb.prepare('UPDATE users SET password_hash = ?, must_change_password = 0, updated_at = CURRENT_TIMESTAMP WHERE employee_id = ?').run(
        bcrypt.hashSync(String(new_password), 10),
        emp.id
      );
    } catch (_) {}

    const clientIp = req.headers['x-forwarded-for'] || req.socket.remoteAddress || '127.0.0.1';
    const userAgent = req.headers['user-agent'] || 'Unknown';
    attendanceService.logAudit(
      'EMPLOYEE_PASSWORD_RESET_COMPLETED',
      emp.id,
      emp.employer_id,
      'PASSWORD_RESET',
      'SUCCESS',
      { employee_name: emp.name },
      clientIp,
      userAgent
    );

    res.json({
      success: true,
      message: 'Your password has been updated securely. You can now sign in with your new password.'
    });
  } catch (err) {
    return handleApiError(res, req, err);
  }
});

// ---------------------------------------------------------------------------
// 4. Employee Login
// ---------------------------------------------------------------------------
router.post('/auth/employee/login', authService.rateLimitMiddleware(authService.loginRateLimiter, 'Login'), async (req, res) => {
  try {
    const { employer_id, login_id, employee_id, password } = req.body || {};
    const effectiveLoginId = String(login_id || employee_id || '').trim();
    const rawXForwarded    = req.headers['x-forwarded-for'];
    const clientIp         = (typeof rawXForwarded === 'string' ? rawXForwarded.split(',')[0].trim() : null) || req.socket?.remoteAddress || '127.0.0.1';
    const userAgent        = req.headers['user-agent'] || 'Unknown';

    if (!employer_id) return res.status(400).json({ success: false, error: 'Employer ID is required.' });
    if (!effectiveLoginId || !password) return res.status(400).json({ success: false, error: 'Both Employee ID/Email and Password are required.' });

    const cleanOrgId = String(employer_id).trim();
    let employerRes = await query(
      'SELECT * FROM organizations WHERE UPPER(id) = UPPER($1) OR UPPER(name) = UPPER($1)',
      [cleanOrgId]
    );
    if (employerRes.rows.length === 0 && (cleanOrgId.toUpperCase() === 'ORG-001' || cleanOrgId.toUpperCase() === 'AIIMS')) {
      await initSeed();
      employerRes = await query(
        'SELECT * FROM organizations WHERE UPPER(id) = UPPER($1) OR UPPER(name) = UPPER($1)',
        [cleanOrgId]
      );
    }
    const employer = employerRes.rows[0];
    if (!employer) {
      attendanceService.logAudit('AUTH_FAILED_ORG_NOT_FOUND', null, cleanOrgId, 'EMPLOYEE_LOGIN', 'BLOCKED', { login_id: effectiveLoginId }, clientIp, userAgent);
      return res.status(401).json({ success: false, error: 'Invalid Employee ID or password.' });
    }

    let digitsOnly = effectiveLoginId.replace(/\D/g, '');
    if (digitsOnly.length === 12 && digitsOnly.startsWith('91')) digitsOnly = digitsOnly.slice(2);
    else if (digitsOnly.length === 11 && digitsOnly.startsWith('0')) digitsOnly = digitsOnly.slice(1);

    const empRes = await query(
      `SELECT e.*, COALESCE(t.name, 'Unassigned') AS team_name
       FROM employees e
       LEFT JOIN teams t ON e.team_id = t.id
       WHERE e.employer_id = $1 AND (
         UPPER(TRIM(e.id)) = UPPER($2)
         OR LOWER(TRIM(e.email)) = LOWER($2)
         OR TRIM(COALESCE(e.phone, '')) = $2
         OR ($3 <> '' AND LENGTH($3) >= 10 AND REPLACE(REPLACE(REPLACE(COALESCE(e.phone, ''), ' ', ''), '-', ''), '+91', '') = $3)
       )`,
      [employer.id, effectiveLoginId, digitsOnly]
    );
    const employee = empRes.rows[0];

    if (!employee) {
      attendanceService.logAudit('AUTH_FAILED_USER_NOT_FOUND', null, employer.id, 'EMPLOYEE_LOGIN', 'BLOCKED', { login_id: effectiveLoginId }, clientIp, userAgent);
      return res.status(401).json({ success: false, error: 'Invalid Employee ID or password.' });
    }

    const isMatch = authService.verifyPassword(password, employee.password) ||
      (employee.pin && authService.verifyPassword(password, employee.pin));
    if (!isMatch) {
      attendanceService.logAudit('AUTH_FAILED_INVALID_PASSWORD', employee.id, employer.id, 'EMPLOYEE_LOGIN', 'BLOCKED', { login_id: effectiveLoginId }, clientIp, userAgent);
      return res.status(401).json({ success: false, error: 'Invalid Employee ID or password.' });
    }

    // Auto-upgrade legacy plain password to scrypt
    if (employee.password && !employee.password.startsWith('scrypt$')) {
      try {
        const newHash = authService.hashPassword(password);
        await query('UPDATE employees SET password = $1 WHERE id = $2', [newHash, employee.id]);
      } catch (_) {}
    }

    if (!employee.is_active) {
      attendanceService.logAudit('AUTH_FAILED_INACTIVE', employee.id, employer.id, 'EMPLOYEE_LOGIN', 'BLOCKED', {}, clientIp, userAgent);
      return res.status(403).json({ success: false, error: 'Account is deactivated. Please contact your employer administrator.' });
    }

    attendanceService.logAudit('EMPLOYEE_LOGIN_SUCCESS', employee.id, employer.id, 'EMPLOYEE_LOGIN', 'SUCCESS', {}, clientIp, userAgent);

    // Single-Active-Session Policy: replace same-device stale session (tab close / cookie mismatch),
    // while strictly blocking concurrent logins from any different device.
    const session = await sessionService.acquireSessionForLogin({
      sessionType: 'employee',
      userId: employee.id,
      employerId: employer.id,
      clientIp,
      userAgent,
      presentedTokens: collectPresentedTokens(req)
    });

    setSessionCookie(res, req, session.token);

    const { password: _, pin: __, face_descriptor: ___, face_photo: ____, ...safeEmployee } = employee;
    safeEmployee.name = formatPersonName(safeEmployee.name);
    const { admin_password: _____, ...safeEmployer } = employer;

    res.json({ success: true, token: session.token, message: `Welcome back, ${safeEmployee.name}!`, employee: safeEmployee, employer: safeEmployer });
  } catch (err) { return handleApiError(res, req, err); }
});

// ---------------------------------------------------------------------------
// Employee Registration Validation Helpers (DOB, Email 'cder', Mobile, Short ID)
// ---------------------------------------------------------------------------
const EMPLOYEE_ID_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';

function validateDateOfBirth(dob) {
  if (!dob || typeof dob !== 'string' || !dob.trim()) {
    return { valid: false, error: 'Date of Birth is required.' };
  }
  const trimmed = dob.trim();
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
  if (!match) {
    return { valid: false, error: 'Date of Birth must be in YYYY-MM-DD format.' };
  }
  const year = parseInt(match[1], 10);
  const month = parseInt(match[2], 10);
  const day = parseInt(match[3], 10);

  if (year < 1900) {
    return { valid: false, error: 'Date of Birth must be after year 1900.' };
  }
  if (month < 1 || month > 12) {
    return { valid: false, error: 'Date of Birth contains an invalid month.' };
  }
  if (day < 1 || day > 31) {
    return { valid: false, error: 'Date of Birth contains an invalid day.' };
  }

  // Validate calendar days in month (handles leap years)
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  if (day > daysInMonth) {
    return { valid: false, error: 'Date of Birth contains an impossible calendar date.' };
  }

  const parsedDate = new Date(Date.UTC(year, month - 1, day));
  const now = new Date();
  const todayUtc = new Date(Date.UTC(now.getFullYear(), now.getMonth(), now.getDate()));

  if (parsedDate > todayUtc) {
    return { valid: false, error: 'Date of Birth cannot be in the future.' };
  }

  // Minimum workforce age requirement (18 years)
  let age = now.getFullYear() - year;
  const m = now.getMonth() - (month - 1);
  if (m < 0 || (m === 0 && now.getDate() < day)) age--;
  if (age < 18) {
    return { valid: false, error: 'Employee must be at least 18 years of age.' };
  }

  return {
    valid: true,
    dob: `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`
  };
}

function validateAndNormalizeEmail(email) {
  if (!email || typeof email !== 'string' || !email.trim()) {
    return { valid: false, error: 'Email address is required.' };
  }
  const trimmed = email.trim();
  const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  if (!emailRegex.test(trimmed)) {
    return { valid: false, error: 'Please enter a valid email address.' };
  }
  return { valid: true, email: trimmed.toLowerCase() };
}

function normalizeMobileNumber(phone) {
  if (!phone || typeof phone !== 'string' || !phone.trim()) {
    return { valid: false, error: 'Mobile number is required.' };
  }
  const trimmed = phone.trim();
  let cleaned = trimmed.replace(/[\s\-\(\)\.]/g, '');
  if (cleaned.startsWith('+91')) {
    cleaned = cleaned.slice(3);
  } else if (cleaned.startsWith('0') && cleaned.length === 11) {
    cleaned = cleaned.slice(1);
  } else if (cleaned.startsWith('91') && cleaned.length === 12) {
    cleaned = cleaned.slice(2);
  }
  if (!/^[6-9]\d{9}$/.test(cleaned)) {
    return { valid: false, error: 'Please enter a valid 10-digit mobile number.' };
  }
  return { valid: true, phone: cleaned };
}

async function generateShortEmployeeId(maxRetries = 50) {
  for (let attempt = 0; attempt < maxRetries; attempt++) {
    const randomBuffer = crypto.randomBytes(6);
    let code = '';
    for (let i = 0; i < 6; i++) {
      code += EMPLOYEE_ID_ALPHABET[randomBuffer[i] % EMPLOYEE_ID_ALPHABET.length];
    }
    const candidateId = `FW-${code}`;
    const checkRes = await query('SELECT 1 FROM employees WHERE UPPER(TRIM(id)) = $1', [candidateId]);
    if (checkRes.rows.length === 0) {
      return candidateId;
    }
  }
  throw new Error('Failed to generate a unique Employee ID after 50 attempts. Please try again.');
}

async function generateEmployeeId(employerId = 'ORG-001') {
  return await generateShortEmployeeId();
}

// Signed, short-lived token binding a server-generated Employee ID to the signup form.
// The client can display the ID but cannot choose one: unsigned/forged/expired IDs are ignored.
const ID_TOKEN_TTL_MS = 30 * 60 * 1000;
function getIdTokenSecret() {
  return process.env.ID_TOKEN_SECRET || process.env.SESSION_SECRET ||
    crypto.createHash('sha256').update('empid:' + (process.env.DATABASE_URL || process.env.TEST_DATABASE_URL || 'local')).digest('hex');
}
function signEmployeeIdToken(id, exp) {
  const mac = crypto.createHmac('sha256', getIdTokenSecret()).update(`${id}.${exp}`).digest('hex');
  return `${exp}.${mac}`;
}
function verifyEmployeeIdToken(id, token) {
  if (typeof id !== 'string' || typeof token !== 'string') return false;
  if (!/^FW-[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{6}$/.test(id)) return false;
  const [expStr, mac] = token.split('.');
  const exp = Number(expStr);
  if (!Number.isFinite(exp) || exp < Date.now() || !mac) return false;
  const expected = signEmployeeIdToken(id, exp).split('.')[1];
  const a = Buffer.from(mac, 'hex'), b = Buffer.from(expected, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

router.get('/auth/employee/next-id', authService.rateLimitMiddleware(authService.signupRateLimiter, 'Signup'), async (req, res) => {
  try {
    const id = await generateShortEmployeeId();
    const exp = Date.now() + ID_TOKEN_TTL_MS;
    res.json({ success: true, employee_id: id, id_token: signEmployeeIdToken(id, exp) });
  } catch (err) { return handleApiError(res, req, err); }
});

// ---------------------------------------------------------------------------
// 4a-pre. Check Employee ID availability (kept for admin / compatibility)
// ---------------------------------------------------------------------------
router.get('/auth/employee/check-id', async (req, res) => {
  try {
    const { employee_id } = req.query;
    if (!employee_id || !employee_id.trim()) {
      return res.status(400).json({ success: false, error: 'employee_id is required.' });
    }
    const trimmedId = employee_id.trim().toUpperCase();
    const result = await query('SELECT id, name FROM employees WHERE UPPER(id) = $1', [trimmedId]);
    const existing = result.rows[0];
    if (existing) {
      return res.json({ success: true, available: false, error: `Employee ID '${existing.id}' is already registered. Please use a different ID.` });
    }
    return res.json({ success: true, available: true });
  } catch (err) { return handleApiError(res, req, err); }
});

// ---------------------------------------------------------------------------
// 4a. Employee Sign Up
// ---------------------------------------------------------------------------
function sendSignupRateLimitError(res, retryAfterSeconds) {
  const safeRetry = Math.max(1, retryAfterSeconds || 900);
  const waitMinutes = Math.max(1, Math.ceil(safeRetry / 60));
  res.set('Retry-After', String(safeRetry));
  return res.status(429).json({
    success: false,
    code: 'SIGNUP_RATE_LIMIT_EXCEEDED',
    retry_after_seconds: safeRetry,
    error: `Account creation limit reached: Only ${authService.signupCreationRateLimiter.maxRequests} accounts can be created from a single IP address in 15 minutes. Please try again in ${waitMinutes} minute(s).`
  });
}

router.post('/auth/employee/signup', authService.rateLimitMiddleware(authService.signupRateLimiter, 'Signup'), async (req, res) => {
  try {
    const {
      name, dob, email, phone, employee_id, id_token,
      employer_id = 'ORG-001', department = 'CDER', designation = 'PRS-1',
      state, district, password, face_photo, face_descriptor
    } = req.body;

    const clientIp      = req.headers['x-forwarded-for'] || req.socket.remoteAddress || '127.0.0.1';
    const userAgent     = req.headers['user-agent'] || 'Unknown';
    const creationIpKey = `ip:${authService.getClientIp(req)}`;

    // Enforce per-IP account creation cap (max 2 accounts per IP in 15 minutes)
    const preQuota = await authService.signupCreationRateLimiter.checkStatus(creationIpKey);
    if (!preQuota.allowed) {
      return sendSignupRateLimitError(res, preQuota.retryAfterSeconds);
    }

    if (!name || !name.trim()) return res.status(400).json({ success: false, error: 'Full Name is required.' });

    const policyCheck = authService.validatePasswordPolicy(password);
    if (!policyCheck.valid) return res.status(400).json({ success: false, error: policyCheck.error });

    // State / district validation
    let finalState = null;
    let finalDistrict = null;
    if (state && String(state).trim()) {
      const stateValidation = validateStateAndDistrict(state, district);
      if (!stateValidation.valid) {
        return res.status(400).json({ success: false, error: stateValidation.error });
      }
      finalState = stateValidation.state;
      finalDistrict = stateValidation.district;
    } else if (district && String(district).trim()) {
      return res.status(400).json({ success: false, error: 'State must be specified when district is provided.' });
    }

    // 1. Mandatory Date of Birth (DOB) Validation
    const dobCheck = validateDateOfBirth(dob);
    if (!dobCheck.valid) {
      return res.status(400).json({ success: false, error: dobCheck.error });
    }

    // 2. Mandatory Email Validation with 'cder' code requirement & normalization
    const emailCheck = validateAndNormalizeEmail(email);
    if (!emailCheck.valid) {
      return res.status(400).json({ success: false, error: emailCheck.error });
    }

    // 3. Mandatory Mobile Number Validation & 10-digit normalization
    const phoneCheck = normalizeMobileNumber(phone);
    if (!phoneCheck.valid) {
      return res.status(400).json({ success: false, error: phoneCheck.error });
    }

    const cleanOrgId = String(employer_id || 'ORG-001').trim();
    let orgRes = await query('SELECT * FROM organizations WHERE UPPER(id) = UPPER($1) OR UPPER(name) = UPPER($1)', [cleanOrgId]);
    if (orgRes.rows.length === 0) {
      await initSeed();
      orgRes = await query('SELECT * FROM organizations WHERE UPPER(id) = UPPER($1) OR UPPER(name) = UPPER($1)', [cleanOrgId]);
    }
    const employer = orgRes.rows[0] || (await query('SELECT * FROM organizations WHERE id = $1', ['ORG-001'])).rows[0];
    if (!employer) return res.status(404).json({ success: false, error: 'Employer organization not found.' });

    const effectiveOrgId = employer.id;

    // Check duplicate email (case-insensitive)
    const existingEmailRes = await query(
      'SELECT id FROM employees WHERE LOWER(TRIM(email)) = $1',
      [emailCheck.email]
    );
    if (existingEmailRes.rows.length > 0) {
      return res.status(409).json({
        success: false,
        error: 'An account with this email address already exists. Please sign in or use a different email.'
      });
    }

    // Check duplicate mobile number
    const existingPhoneRes = await query(
      'SELECT id FROM employees WHERE phone = $1',
      [phoneCheck.phone]
    );
    if (existingPhoneRes.rows.length > 0) {
      return res.status(409).json({
        success: false,
        error: 'An account with this mobile number already exists. Please sign in or use a different number.'
      });
    }

    // Automatically generate short, unique Employee ID (e.g. FW-7K4P2M)
    let newEmpId = null;
    if (verifyEmployeeIdToken(employee_id, id_token)) {
      const taken = await query('SELECT 1 FROM employees WHERE UPPER(TRIM(id)) = $1', [employee_id]);
      if (taken.rows.length === 0) newEmpId = employee_id;
    }
    if (!newEmpId) newEmpId = await generateShortEmployeeId();

    // Resolve matching team
    let teamId = null;
    if (finalState && finalDistrict) {
      const teamRes = await query(
        'SELECT id FROM teams WHERE employer_id = $1 AND state = $2 AND district = $3 LIMIT 1',
        [effectiveOrgId, finalState, finalDistrict]
      );
      if (teamRes.rows.length > 0) {
        teamId = teamRes.rows[0].id;
      } else {
        const stateTeamRes = await query(
          'SELECT id FROM teams WHERE employer_id = $1 AND state = $2 LIMIT 1',
          [effectiveOrgId, finalState]
        );
        if (stateTeamRes.rows.length > 0) teamId = stateTeamRes.rows[0].id;
      }
    }

    const now = new Date().toISOString();
    let descriptorToSave = null;
    let hasFaceEnrolled  = 0;

    if (face_descriptor && Array.isArray(face_descriptor) && face_descriptor.length >= 32) {
      descriptorToSave = JSON.stringify(face_descriptor);
      hasFaceEnrolled  = 1;
    }

    const hashedPassword = authService.hashPassword(password);

    let effectiveTeamId = teamId || null;
    if (!effectiveTeamId && finalState && finalDistrict) {
      const autoTeam = await teamService.ensureAutoTeamForLocation(effectiveOrgId, finalState, finalDistrict).catch(() => null);
      if (autoTeam) effectiveTeamId = autoTeam.id;
    }

    const quotaAllowed = await authService.signupCreationRateLimiter.isAllowed(creationIpKey);
    if (!quotaAllowed) {
      const currentQuota = await authService.signupCreationRateLimiter.checkStatus(creationIpKey);
      return sendSignupRateLimitError(res, currentQuota.retryAfterSeconds);
    }

    try {
      await query(
        `INSERT INTO employees
           (id, employer_id, name, dob, email, phone, department, designation,
            pin, password, face_photo, face_descriptor, face_enrolled,
            is_active, is_admin, team_id, state, district, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19)`,
        [
          newEmpId, effectiveOrgId, formatPersonName(name), dobCheck.dob, emailCheck.email,
          phoneCheck.phone,
          department ? department.trim() : 'CDER',
          designation ? designation.trim() : 'PRS-1',
          '1234', hashedPassword,
          null, descriptorToSave, hasFaceEnrolled,
          1, 0, effectiveTeamId, finalState || null, finalDistrict || null, now
        ]
      );
    } catch (dbErr) {
      await authService.signupCreationRateLimiter.rollbackLast(creationIpKey);
      // Safe uniqueness conflict handling (handles concurrency race conditions)
      if (dbErr.code === '23505') {
        const detail = (dbErr.detail || '').toLowerCase();
        const msg = (dbErr.message || '').toLowerCase();
        if (detail.includes('email') || msg.includes('idx_employees_email_lower') || msg.includes('employees_email')) {
          return res.status(409).json({
            success: false,
            error: 'An account with this email address already exists. Please sign in or use a different email.'
          });
        }
        if (detail.includes('phone') || msg.includes('idx_employees_phone_unique')) {
          return res.status(409).json({
            success: false,
            error: 'An account with this mobile number already exists. Please sign in or use a different number.'
          });
        }
        if (detail.includes('id') || msg.includes('employees_pkey')) {
          return res.status(409).json({
            success: false,
            error: 'Employee ID generation collision encountered. Please retry registration.'
          });
        }
      }
      throw dbErr;
    }

    attendanceService.logAudit('EMPLOYEE_SIGNUP_SUCCESS', newEmpId, effectiveOrgId, 'EMPLOYEE_SIGNUP', 'SUCCESS', {
      name: name.trim(), email: emailCheck.email, department: department ? department.trim() : 'CDER', face_enrolled: hasFaceEnrolled
    }, clientIp, userAgent);

    const createdRes = await query(
      `SELECT e.*, COALESCE(t.name, 'Direct Assignment') AS team_name
       FROM employees e LEFT JOIN teams t ON e.team_id = t.id WHERE e.id = $1`,
      [newEmpId]
    );
    const createdEmployee = createdRes.rows[0];

    const { password: _, pin: __, face_descriptor: ___, ...safeEmployee } = createdEmployee;
    safeEmployee.name = formatPersonName(safeEmployee.name);
    const { admin_password: ____, ...safeEmployer } = employer;

    // Single-Active-Session Policy: newly registered employee cannot have a prior session,
    // but guard defensively in case of duplicate signup attempts.
    const existingSignupSession = await sessionService.getActiveSessionForUser(safeEmployee.id, 'employee');
    if (existingSignupSession) {
      return res.status(409).json({
        success: false,
        code: 'ACTIVE_SESSION_EXISTS',
        error: 'This account is already logged in on another device. Please log out from that device before logging in here.'
      });
    }

    const session = await sessionService.createSession({
      sessionType: 'employee', userId: safeEmployee.id, employerId: safeEmployee.employer_id, clientIp, userAgent
    });

    setSessionCookie(res, req, session.token);
    res.status(201).json({
      success: true,
      token: session.token,
      employee_id: newEmpId,
      message: `Account created successfully! Your unique Employee ID is: ${newEmpId}. Please save or remember this ID to sign in.`,
      employee: safeEmployee,
      employer: safeEmployer
    });
  } catch (err) { return handleApiError(res, req, err); }
});

// ---------------------------------------------------------------------------
// 4b. Employee Face Login
// ---------------------------------------------------------------------------
router.post('/auth/employee/face-login', authService.rateLimitMiddleware(authService.faceRateLimiter, 'Face Unlock'), async (req, res) => {
  try {
    const { employer_id, face_descriptor, mock_employee_id, employee_id, login_id } = req.body || {};
    const clientIp  = req.headers['x-forwarded-for'] || req.socket.remoteAddress || '127.0.0.1';
    const userAgent = req.headers['user-agent'] || 'Unknown';

    let candidateDescriptor = face_descriptor;

    if (mock_employee_id) {
      if (!isDemoBypassAllowed()) {
        return res.status(403).json({ success: false, error: 'Demo quick-unlock is disabled in production / unauthorized environments.' });
      }
      const demoRes = await query('SELECT * FROM employees WHERE id = $1', [mock_employee_id]);
      const demoEmp = demoRes.rows[0];
      if (demoEmp && demoEmp.face_descriptor) {
        candidateDescriptor = demoEmp.face_descriptor;
      }
    }

    if (typeof candidateDescriptor === 'string') {
      try {
        candidateDescriptor = JSON.parse(candidateDescriptor);
      } catch {}
    }

    if (!candidateDescriptor || !Array.isArray(candidateDescriptor) || candidateDescriptor.length < 32) {
      return res.status(400).json({ success: false, error: 'No face biometric signature detected. Please look directly into the camera viewfinder.' });
    }

    const specificId = (employee_id || login_id || '').trim() || null;
    const matchResult = await biometricService.matchFaceToEmployee(candidateDescriptor, employer_id, undefined, specificId);

    if (!matchResult.match) {
      attendanceService.logAudit('AUTH_FAILED_FACE_MISMATCH', null, employer_id || 'UNKNOWN', 'FACE_UNLOCK', 'BLOCKED', { bestScore: matchResult.bestScore }, clientIp, userAgent);
      return res.status(401).json({
        success: false,
        error: matchResult.error || 'Face biometrics not recognized. If you have not enrolled your face, please sign in with ID and password.'
      });
    }

    const matchedEmp = matchResult.employee;
    const employerRes = await query('SELECT * FROM organizations WHERE id = $1', [matchedEmp.employer_id]);
    const employer = employerRes.rows[0];

    attendanceService.logAudit('EMPLOYEE_FACE_LOGIN_SUCCESS', matchedEmp.id, matchedEmp.employer_id, 'FACE_UNLOCK', 'SUCCESS', { confidence: matchResult.confidence }, clientIp, userAgent);

    // Single-Active-Session Policy: replace same-device stale session, block different-device logins.
    const session = await sessionService.acquireSessionForLogin({
      sessionType: 'employee',
      userId: matchedEmp.id,
      employerId: matchedEmp.employer_id,
      clientIp,
      userAgent,
      presentedTokens: collectPresentedTokens(req)
    });

    setSessionCookie(res, req, session.token);
    matchedEmp.name = formatPersonName(matchedEmp.name);
    const { admin_password: _, ...safeEmployer } = employer;
    res.json({ success: true, token: session.token, message: `Face recognized! Welcome back, ${matchedEmp.name}.`, employee: matchedEmp, employer: safeEmployer, confidence: matchResult.confidence });
  } catch (err) { return handleApiError(res, req, err); }
});

// ---------------------------------------------------------------------------
// 4c. Enroll Face (authenticated)
// ---------------------------------------------------------------------------
router.post('/auth/employee/enroll-face', requireAuthenticatedUser, async (req, res) => {
  try {
    const { employee_id, face_photo, face_descriptor } = req.body;
    let targetEmployeeId = null;

    if (req.userType === 'employee') {
      if (employee_id && String(employee_id).trim() !== req.employee.id) {
        return res.status(403).json({ success: false, error: 'Forbidden: You can only enroll Face ID for your own employee account.' });
      }
      targetEmployeeId = req.employee.id;
    } else if (req.userType === 'admin') {
      if (!employee_id) return res.status(400).json({ success: false, error: 'Employee ID is required.' });
      const targetRes = await query('SELECT * FROM employees WHERE id = $1 AND employer_id = $2', [employee_id, req.employerId]);
      if (targetRes.rows.length === 0) return res.status(404).json({ success: false, error: 'Employee not found in your organization.' });
      targetEmployeeId = targetRes.rows[0].id;
    }

    const empRes = await query('SELECT * FROM employees WHERE id = $1', [targetEmployeeId]);
    if (empRes.rows.length === 0) return res.status(404).json({ success: false, error: 'Employee not found.' });
    const employee = empRes.rows[0];

    await biometricService.enrollEmployeeFace(targetEmployeeId, face_photo, face_descriptor);
    res.json({ success: true, message: `Biometric Face ID successfully enrolled for ${employee.name}!` });
  } catch (err) { res.status(500).json({ success: false, error: isProductionEnvironment() ? 'Internal server error' : err.message }); }
});

// ---------------------------------------------------------------------------
// 4d. Demo Face Recognition Credentials
// ---------------------------------------------------------------------------
router.get('/auth/demo-face-credentials', async (req, res) => {
  try {
    if (!isDemoBypassAllowed()) {
      return res.status(403).json({ success: false, error: 'Demo credentials endpoint is disabled in production / unauthorized environments.' });
    }
    const result = await query(
      `SELECT e.id, e.name, e.department, e.designation, e.employer_id, o.name AS employer_name, e.face_enrolled
       FROM employees e
       JOIN organizations o ON e.employer_id = o.id
       WHERE e.is_active = 1
       ORDER BY e.id ASC LIMIT 6`,
      []
    );
    res.json({ success: true, demoEmployees: result.rows });
  } catch (err) { res.status(500).json({ success: false, error: isProductionEnvironment() ? 'Internal server error' : err.message }); }
});

// ---------------------------------------------------------------------------
// 5. Employer / Admin Login & Two-Factor Authentication (TOTP/RFC 6238)
// ---------------------------------------------------------------------------
router.post('/auth/employer/login', authService.rateLimitMiddleware(authService.loginRateLimiter, 'Employer Login'), async (req, res) => {
  try {
    const { employer_id, admin_username, admin_password } = req.body || {};
    const clientIp  = req.headers['x-forwarded-for'] || req.socket.remoteAddress || '127.0.0.1';
    const userAgent = req.headers['user-agent'] || 'Unknown';

    if (!employer_id || !admin_username || !admin_password) {
      return res.status(400).json({ success: false, error: 'Employer ID, Admin Username, and Admin Password are required.' });
    }

    const cleanOrgId = String(employer_id).trim();
    let orgRes = await query('SELECT * FROM organizations WHERE UPPER(id) = UPPER($1) OR UPPER(name) = UPPER($1)', [cleanOrgId]);
    if (orgRes.rows.length === 0 && (cleanOrgId.toUpperCase() === 'ORG-001' || cleanOrgId.toUpperCase() === 'AIIMS')) {
      await initSeed();
      orgRes = await query('SELECT * FROM organizations WHERE UPPER(id) = UPPER($1) OR UPPER(name) = UPPER($1)', [cleanOrgId]);
    }
    const employer = orgRes.rows[0];
    if (!employer) return res.status(401).json({ success: false, error: 'Invalid Employer Admin credentials.' });

    const cleanUsername = String(admin_username).trim();
    const usernameMatch = employer.admin_username && employer.admin_username.toLowerCase() === cleanUsername.toLowerCase();
    const passwordMatch = usernameMatch && authService.verifyPassword(String(admin_password), employer.admin_password);

    if (!usernameMatch || !passwordMatch) {
      // Check delegated read-only verifier accounts in admin_accounts
      const acctRes = await query(
        `SELECT * FROM admin_accounts
          WHERE employer_id = $1
            AND (LOWER(username) = LOWER($2) OR LOWER(email) = LOWER($2))
          LIMIT 1`,
        [employer.id, cleanUsername]
      );
      const acct = acctRes.rows[0];
      const acctPwdOk = acct && acct.is_active && authService.verifyPassword(String(admin_password), acct.password_hash);

      if (!acctPwdOk) {
        attendanceService.logAudit('ADMIN_AUTH_FAILED', null, employer.id, 'EMPLOYER_LOGIN', 'BLOCKED', { admin_username: cleanUsername }, clientIp, userAgent);
        return res.status(401).json({ success: false, error: 'Invalid Employer Admin credentials.' });
      }

      const role = acct.role || 'readonly_verifier';
      const permissions = String(acct.permissions || 'attendance:read,hotel_stays:read,timesheets:read')
        .split(',')
        .map((p) => p.trim())
        .filter(Boolean);
      const isReadOnly = role === 'readonly_verifier';

      attendanceService.logAudit('ADMIN_LOGIN_SUCCESS', null, employer.id, 'DELEGATED_ADMIN_LOGIN', 'SUCCESS', { admin_username: acct.username, role }, clientIp, userAgent);

      const session = await sessionService.acquireSessionForLogin({
        sessionType: 'admin',
        userId: acct.username,
        employerId: employer.id,
        clientIp,
        userAgent,
        presentedTokens: collectPresentedTokens(req)
      });

      setSessionCookie(res, req, session.token);
      const safeEmployer = sanitizeOrganization(employer);
      return res.json({
        success: true,
        token: session.token,
        message: `Authenticated as ${acct.display_name} (${isReadOnly ? 'Read-Only Verifier' : role})`,
        employer: safeEmployer,
        admin_session: {
          token: session.token,
          employer_id: employer.id,
          admin_username: acct.username,
          display_name: acct.display_name,
          email: acct.email,
          role,
          permissions,
          is_readonly: isReadOnly,
          authenticated_at: new Date().toISOString()
        }
      });
    }

    // Check account lockout
    if (employer.otp_lockout_until && new Date(employer.otp_lockout_until) > new Date()) {
      const remainingMs = new Date(employer.otp_lockout_until) - new Date();
      const remainingMins = Math.max(1, Math.ceil(remainingMs / 60000));
      return res.status(429).json({
        success: false,
        code: 'OTP_LOCKED_OUT',
        error: `Account is temporarily locked due to repeated failed OTP attempts. Try again in ${remainingMins} minute(s).`
      });
    }

    // If 2FA is enabled for this admin, generate pre-auth challenge and require OTP
    if (employer.totp_enabled === 1 || employer.totp_enabled === true) {
      const challengeToken = crypto.randomBytes(32).toString('hex');
      const expiresAt = new Date(Date.now() + 5 * 60 * 1000).toISOString(); // 5 minutes TTL
      await query(
        'INSERT INTO admin_preauthchallenges (id, employer_id, admin_username, expires_at, used, client_ip) VALUES ($1, $2, $3, $4, 0, $5)',
        [challengeToken, employer.id, employer.admin_username, expiresAt, clientIp]
      );
      attendanceService.logAudit('ADMIN_2FA_CHALLENGE_ISSUED', null, employer.id, 'EMPLOYER_LOGIN', 'PENDING_2FA', { admin_username }, clientIp, userAgent);
      return res.json({
        success: true,
        requires_2fa: true,
        challenge_token: challengeToken,
        message: 'Two-factor authentication code required.'
      });
    }

    // Unenrolled admin: create full session directly (backward compatibility)
    attendanceService.logAudit('ADMIN_LOGIN_SUCCESS', null, employer_id, 'EMPLOYER_LOGIN', 'SUCCESS', { admin_username }, clientIp, userAgent);

    // Single-Active-Session Policy: replace same-device stale admin session, block different-device logins.
    const session = await sessionService.acquireSessionForLogin({
      sessionType: 'admin',
      userId: employer.admin_username,
      employerId: employer.id,
      clientIp,
      userAgent,
      presentedTokens: collectPresentedTokens(req)
    });

    setSessionCookie(res, req, session.token);
    const safeEmployer = sanitizeOrganization(employer);
    res.json({
      success: true, token: session.token,
      message: `Authenticated as Employer Administrator for ${employer.name}`,
      employer: safeEmployer,
      admin_session: { token: session.token, employer_id: employer.id, admin_username: employer.admin_username, authenticated_at: new Date().toISOString() }
    });
  } catch (err) { return handleApiError(res, req, err); }
});

router.post('/auth/employer/verify-otp', authService.rateLimitMiddleware(authService.loginRateLimiter, 'Employer OTP Verification'), async (req, res) => {
  try {
    const { challenge_token, otp } = req.body || {};
    const clientIp  = req.headers['x-forwarded-for'] || req.socket.remoteAddress || '127.0.0.1';
    const userAgent = req.headers['user-agent'] || 'Unknown';

    if (!challenge_token || !otp) {
      return res.status(400).json({ success: false, error: 'Challenge token and 6-digit OTP code are required.' });
    }

    const cleanOtp = String(otp).trim();
    if (!/^\d{6}$/.test(cleanOtp)) {
      return res.status(400).json({ success: false, error: 'Invalid verification code format. Must be a 6-digit number.' });
    }

    const challengeRes = await query(
      'SELECT * FROM admin_preauthchallenges WHERE id = $1 AND used = 0',
      [challenge_token]
    );
    const challenge = challengeRes.rows[0];
    if (!challenge) {
      return res.status(401).json({ success: false, error: 'Invalid or expired pre-authentication challenge. Please log in again.' });
    }

    // Check expiration (5 minutes)
    if (new Date(challenge.expires_at) < new Date()) {
      await query('UPDATE admin_preauthchallenges SET used = 1 WHERE id = $1', [challenge_token]);
      return res.status(401).json({ success: false, error: 'Pre-authentication challenge has expired. Please sign in again.' });
    }

    const orgRes = await query('SELECT * FROM organizations WHERE id = $1', [challenge.employer_id]);
    const employer = orgRes.rows[0];
    if (!employer) {
      return res.status(401).json({ success: false, error: 'Employer organization not found.' });
    }

    // Check account lockout
    if (employer.otp_lockout_until && new Date(employer.otp_lockout_until) > new Date()) {
      const remainingMs = new Date(employer.otp_lockout_until) - new Date();
      const remainingMins = Math.max(1, Math.ceil(remainingMs / 60000));
      return res.status(429).json({
        success: false,
        code: 'OTP_LOCKED_OUT',
        error: `Account is temporarily locked due to repeated failed OTP attempts. Try again in ${remainingMins} minute(s).`
      });
    }

    if (!employer.totp_secret_encrypted) {
      return res.status(400).json({ success: false, error: 'Two-factor authentication is not configured for this account.' });
    }

    let plainSecret;
    try {
      plainSecret = totpService.decryptSecret(employer.totp_secret_encrypted);
    } catch (decryptErr) {
      console.error('[2FA] Failed to decrypt TOTP secret:', decryptErr.message);
      return res.status(500).json({ success: false, error: 'Internal error verifying 2FA configuration.' });
    }

    // Allow clock override from header in test environment
    const testTimeSec = (process.env.NODE_ENV !== 'production' && req.headers['x-test-current-time'])
      ? Math.floor(new Date(req.headers['x-test-current-time']).getTime() / 1000)
      : undefined;

    const verification = totpService.verifyTotp(
      plainSecret,
      cleanOtp,
      employer.totp_last_used_counter,
      1,
      testTimeSec
    );

    if (!verification.valid) {
      const failedAttempts = (employer.otp_failed_attempts || 0) + 1;
      let lockoutUntil = null;
      if (failedAttempts >= 5) {
        lockoutUntil = new Date(Date.now() + 10 * 60 * 1000).toISOString();
        await query(
          'UPDATE organizations SET otp_failed_attempts = $1, otp_lockout_until = $2 WHERE id = $3',
          [failedAttempts, lockoutUntil, employer.id]
        );
        attendanceService.logAudit('ADMIN_2FA_LOCKOUT', null, employer.id, 'VERIFY_OTP', 'LOCKED_OUT', { failedAttempts }, clientIp, userAgent);
        return res.status(429).json({
          success: false,
          code: 'OTP_LOCKED_OUT',
          error: 'Too many failed OTP attempts. Account is locked for 10 minutes.'
        });
      }

      await query(
        'UPDATE organizations SET otp_failed_attempts = $1 WHERE id = $2',
        [failedAttempts, employer.id]
      );
      attendanceService.logAudit('ADMIN_2FA_FAILED', null, employer.id, 'VERIFY_OTP', 'FAILED', { failedAttempts, remainingAttempts: 5 - failedAttempts }, clientIp, userAgent);
      return res.status(401).json({
        success: false,
        error: `Invalid verification code. ${5 - failedAttempts} attempt(s) remaining before lockout.`
      });
    }

    // OTP is valid! Mark challenge as used
    await query('UPDATE admin_preauthchallenges SET used = 1 WHERE id = $1', [challenge_token]);

    // Reset failed attempts, clear lockout, update last used counter
    await query(
      'UPDATE organizations SET otp_failed_attempts = 0, otp_lockout_until = NULL, totp_last_used_counter = $1 WHERE id = $2',
      [verification.counter ? verification.counter.toString() : null, employer.id]
    );

    attendanceService.logAudit('ADMIN_2FA_SUCCESS', null, employer.id, 'VERIFY_OTP', 'SUCCESS', { admin_username: employer.admin_username }, clientIp, userAgent);

    // Single-Active-Session check (same-device re-login allowed, different device blocked)
    const session = await sessionService.acquireSessionForLogin({
      sessionType: 'admin',
      userId: employer.admin_username,
      employerId: employer.id,
      clientIp,
      userAgent,
      presentedTokens: collectPresentedTokens(req)
    });

    setSessionCookie(res, req, session.token);
    const safeEmployer = sanitizeOrganization(employer);
    return res.json({
      success: true,
      token: session.token,
      message: `Authenticated as Employer Administrator for ${employer.name}`,
      employer: safeEmployer,
      admin_session: {
        token: session.token,
        employer_id: employer.id,
        admin_username: employer.admin_username,
        authenticated_at: new Date().toISOString()
      }
    });
  } catch (err) {
    return handleApiError(res, req, err);
  }
});

router.post('/auth/employer/use-recovery-code', authService.rateLimitMiddleware(authService.loginRateLimiter, 'Employer Recovery Code'), async (req, res) => {
  try {
    const { challenge_token, recovery_code } = req.body || {};
    const clientIp  = req.headers['x-forwarded-for'] || req.socket.remoteAddress || '127.0.0.1';
    const userAgent = req.headers['user-agent'] || 'Unknown';

    if (!challenge_token || !recovery_code) {
      return res.status(400).json({ success: false, error: 'Challenge token and recovery code are required.' });
    }

    const cleanCode = String(recovery_code).trim().toUpperCase();

    const challengeRes = await query(
      'SELECT * FROM admin_preauthchallenges WHERE id = $1 AND used = 0',
      [challenge_token]
    );
    const challenge = challengeRes.rows[0];
    if (!challenge) {
      return res.status(401).json({ success: false, error: 'Invalid or expired pre-authentication challenge. Please log in again.' });
    }

    if (new Date(challenge.expires_at) < new Date()) {
      await query('UPDATE admin_preauthchallenges SET used = 1 WHERE id = $1', [challenge_token]);
      return res.status(401).json({ success: false, error: 'Pre-authentication challenge has expired. Please sign in again.' });
    }

    const orgRes = await query('SELECT * FROM organizations WHERE id = $1', [challenge.employer_id]);
    const employer = orgRes.rows[0];
    if (!employer) {
      return res.status(401).json({ success: false, error: 'Employer organization not found.' });
    }

    // Check account lockout
    if (employer.otp_lockout_until && new Date(employer.otp_lockout_until) > new Date()) {
      const remainingMs = new Date(employer.otp_lockout_until) - new Date();
      const remainingMins = Math.max(1, Math.ceil(remainingMs / 60000));
      return res.status(429).json({
        success: false,
        code: 'OTP_LOCKED_OUT',
        error: `Account is temporarily locked. Try again in ${remainingMins} minute(s).`
      });
    }

    // Look up unused recovery codes for this employer
    const codesRes = await query(
      'SELECT * FROM admin_recovery_codes WHERE employer_id = $1 AND used_at IS NULL',
      [employer.id]
    );

    let matchedCodeRow = null;
    for (const row of codesRes.rows) {
      if (totpService.verifyRecoveryCode(cleanCode, row.code_hash)) {
        matchedCodeRow = row;
        break;
      }
    }

    if (!matchedCodeRow) {
      const failedAttempts = (employer.otp_failed_attempts || 0) + 1;
      let lockoutUntil = null;
      if (failedAttempts >= 5) {
        lockoutUntil = new Date(Date.now() + 10 * 60 * 1000).toISOString();
        await query(
          'UPDATE organizations SET otp_failed_attempts = $1, otp_lockout_until = $2 WHERE id = $3',
          [failedAttempts, lockoutUntil, employer.id]
        );
        attendanceService.logAudit('ADMIN_RECOVERY_CODE_LOCKOUT', null, employer.id, 'RECOVERY_CODE', 'LOCKED_OUT', { failedAttempts }, clientIp, userAgent);
        return res.status(429).json({
          success: false,
          code: 'OTP_LOCKED_OUT',
          error: 'Too many failed attempts. Account is locked for 10 minutes.'
        });
      }

      await query(
        'UPDATE organizations SET otp_failed_attempts = $1 WHERE id = $2',
        [failedAttempts, employer.id]
      );
      attendanceService.logAudit('ADMIN_RECOVERY_CODE_FAILED', null, employer.id, 'RECOVERY_CODE', 'FAILED', { failedAttempts }, clientIp, userAgent);
      return res.status(401).json({ success: false, error: 'Invalid recovery code.' });
    }

    // Code is valid: mark code as used immediately
    await query(
      'UPDATE admin_recovery_codes SET used_at = CURRENT_TIMESTAMP WHERE id = $1',
      [matchedCodeRow.id]
    );
    // Mark challenge as used
    await query('UPDATE admin_preauthchallenges SET used = 1 WHERE id = $1', [challenge_token]);

    // Reset failed attempts & lockout
    await query(
      'UPDATE organizations SET otp_failed_attempts = 0, otp_lockout_until = NULL WHERE id = $1',
      [employer.id]
    );

    attendanceService.logAudit('ADMIN_RECOVERY_CODE_SUCCESS', null, employer.id, 'RECOVERY_CODE', 'SUCCESS', { admin_username: employer.admin_username, codeId: matchedCodeRow.id }, clientIp, userAgent);

    // Single-Active-Session check (same-device re-login allowed, different device blocked)
    const session = await sessionService.acquireSessionForLogin({
      sessionType: 'admin',
      userId: employer.admin_username,
      employerId: employer.id,
      clientIp,
      userAgent,
      presentedTokens: collectPresentedTokens(req)
    });

    setSessionCookie(res, req, session.token);
    const safeEmployer = sanitizeOrganization(employer);
    return res.json({
      success: true,
      token: session.token,
      message: `Authenticated using recovery code for ${employer.name}`,
      employer: safeEmployer,
      admin_session: {
        token: session.token,
        employer_id: employer.id,
        admin_username: employer.admin_username,
        authenticated_at: new Date().toISOString()
      }
    });
  } catch (err) {
    return handleApiError(res, req, err);
  }
});

// ---------------------------------------------------------------------------
// Admin 2FA Management Endpoints (requireAuthenticatedAdmin)
// ---------------------------------------------------------------------------

router.get('/admin/2fa/status', requireAuthenticatedAdmin, async (req, res) => {
  try {
    const orgRes = await query('SELECT * FROM organizations WHERE id = $1', [req.employerId]);
    const employer = orgRes.rows[0];
    if (!employer) return res.status(404).json({ success: false, error: 'Organization not found.' });

    const codesCountRes = await query(
      'SELECT count(*) as count FROM admin_recovery_codes WHERE employer_id = $1 AND used_at IS NULL',
      [req.employerId]
    );
    const remainingCodes = parseInt(codesCountRes.rows[0]?.count || '0', 10);

    return res.json({
      success: true,
      totp_enabled: Boolean(employer.totp_enabled),
      has_pending_setup: Boolean(employer.totp_pending_secret_encrypted),
      remaining_recovery_codes: remainingCodes
    });
  } catch (err) {
    return handleApiError(res, req, err);
  }
});

router.post('/admin/2fa/setup-begin', requireAuthenticatedAdmin, async (req, res) => {
  try {
    const orgRes = await query('SELECT * FROM organizations WHERE id = $1', [req.employerId]);
    const employer = orgRes.rows[0];
    if (!employer) return res.status(404).json({ success: false, error: 'Organization not found.' });

    const { plainSecret, encryptedSecret } = totpService.generateTotpSecret();

    // Store encrypted pending secret
    await query(
      'UPDATE organizations SET totp_pending_secret_encrypted = $1 WHERE id = $2',
      [encryptedSecret, employer.id]
    );

    const provisioningUri = totpService.generateProvisioningUri(
      plainSecret,
      'AIIMS CDER',
      employer.admin_username || employer.name
    );

    return res.json({
      success: true,
      secret: plainSecret,
      provisioning_uri: provisioningUri,
      message: 'Scan the QR code or enter the key into your authenticator app, then confirm with a 6-digit code.'
    });
  } catch (err) {
    return handleApiError(res, req, err);
  }
});

router.post('/admin/2fa/setup-confirm', requireAuthenticatedAdmin, async (req, res) => {
  try {
    const { otp } = req.body || {};
    const clientIp  = req.headers['x-forwarded-for'] || req.socket.remoteAddress || '127.0.0.1';
    const userAgent = req.headers['user-agent'] || 'Unknown';

    if (!otp || !/^\d{6}$/.test(String(otp).trim())) {
      return res.status(400).json({ success: false, error: 'A valid 6-digit verification code is required.' });
    }

    const orgRes = await query('SELECT * FROM organizations WHERE id = $1', [req.employerId]);
    const employer = orgRes.rows[0];
    if (!employer || !employer.totp_pending_secret_encrypted) {
      return res.status(400).json({ success: false, error: 'No 2FA setup in progress. Please start setup first.' });
    }

    const plainSecret = totpService.decryptSecret(employer.totp_pending_secret_encrypted);

    const testTimeSec = (process.env.NODE_ENV !== 'production' && req.headers['x-test-current-time'])
      ? Math.floor(new Date(req.headers['x-test-current-time']).getTime() / 1000)
      : undefined;

    const verification = totpService.verifyTotp(plainSecret, String(otp).trim(), null, 1, testTimeSec);
    if (!verification.valid) {
      return res.status(400).json({ success: false, error: 'Invalid verification code. Please check your authenticator app.' });
    }

    // Generate 8 backup recovery codes
    const plainRecoveryCodes = totpService.generateRecoveryCodes(8);

    // Delete any previous recovery codes for this employer
    await query('DELETE FROM admin_recovery_codes WHERE employer_id = $1', [employer.id]);

    // Insert new hashed recovery codes
    for (const code of plainRecoveryCodes) {
      const codeId = crypto.randomUUID ? crypto.randomUUID() : crypto.randomBytes(16).toString('hex');
      const hash = totpService.hashRecoveryCode(code);
      await query(
        'INSERT INTO admin_recovery_codes (id, employer_id, code_hash, created_at) VALUES ($1, $2, $3, CURRENT_TIMESTAMP)',
        [codeId, employer.id, hash]
      );
    }

    // Promote pending secret to active secret and enable 2FA
    await query(
      `UPDATE organizations
       SET totp_secret_encrypted = totp_pending_secret_encrypted,
           totp_pending_secret_encrypted = NULL,
           totp_enabled = 1,
           totp_last_used_counter = $1,
           otp_failed_attempts = 0,
           otp_lockout_until = NULL
       WHERE id = $2`,
      [verification.counter ? verification.counter.toString() : null, employer.id]
    );

    attendanceService.logAudit('ADMIN_2FA_ENABLED', null, employer.id, 'SETUP_CONFIRM', 'SUCCESS', { admin_username: employer.admin_username }, clientIp, userAgent);

    return res.json({
      success: true,
      message: 'Two-factor authentication enabled successfully.',
      recovery_codes: plainRecoveryCodes
    });
  } catch (err) {
    return handleApiError(res, req, err);
  }
});

router.post('/admin/2fa/disable', requireAuthenticatedAdmin, async (req, res) => {
  try {
    const { password, otp } = req.body || {};
    const clientIp  = req.headers['x-forwarded-for'] || req.socket.remoteAddress || '127.0.0.1';
    const userAgent = req.headers['user-agent'] || 'Unknown';

    if (!password) {
      return res.status(400).json({ success: false, error: 'Administrator password is required to disable 2FA.' });
    }

    const orgRes = await query('SELECT * FROM organizations WHERE id = $1', [req.employerId]);
    const employer = orgRes.rows[0];
    if (!employer) return res.status(404).json({ success: false, error: 'Organization not found.' });

    const passwordMatch = authService.verifyPassword(String(password), employer.admin_password);
    if (!passwordMatch) {
      return res.status(401).json({ success: false, error: 'Invalid administrator password.' });
    }

    // If 2FA was enabled and OTP provided, verify OTP
    if (employer.totp_enabled && otp && employer.totp_secret_encrypted) {
      const plainSecret = totpService.decryptSecret(employer.totp_secret_encrypted);
      const testTimeSec = (process.env.NODE_ENV !== 'production' && req.headers['x-test-current-time'])
        ? Math.floor(new Date(req.headers['x-test-current-time']).getTime() / 1000)
        : undefined;
      const verification = totpService.verifyTotp(plainSecret, String(otp).trim(), null, 1, testTimeSec);
      if (!verification.valid) {
        return res.status(400).json({ success: false, error: 'Invalid verification code.' });
      }
    }

    // Disable 2FA
    await query(
      `UPDATE organizations
       SET totp_enabled = 0,
           totp_secret_encrypted = NULL,
           totp_pending_secret_encrypted = NULL,
           totp_last_used_counter = NULL,
           otp_failed_attempts = 0,
           otp_lockout_until = NULL
       WHERE id = $1`,
      [employer.id]
    );

    // Invalidate recovery codes
    await query('DELETE FROM admin_recovery_codes WHERE employer_id = $1', [employer.id]);

    attendanceService.logAudit('ADMIN_2FA_DISABLED', null, employer.id, 'DISABLE_2FA', 'SUCCESS', { admin_username: employer.admin_username }, clientIp, userAgent);

    return res.json({
      success: true,
      message: 'Two-factor authentication disabled.'
    });
  } catch (err) {
    return handleApiError(res, req, err);
  }
});

router.post('/admin/2fa/regenerate-recovery-codes', requireAuthenticatedAdmin, async (req, res) => {
  try {
    const { otp } = req.body || {};
    const clientIp  = req.headers['x-forwarded-for'] || req.socket.remoteAddress || '127.0.0.1';
    const userAgent = req.headers['user-agent'] || 'Unknown';

    const orgRes = await query('SELECT * FROM organizations WHERE id = $1', [req.employerId]);
    const employer = orgRes.rows[0];
    if (!employer || !employer.totp_enabled || !employer.totp_secret_encrypted) {
      return res.status(400).json({ success: false, error: '2FA is not enabled for this organization.' });
    }

    if (!otp || !/^\d{6}$/.test(String(otp).trim())) {
      return res.status(400).json({ success: false, error: 'Current 6-digit verification code is required.' });
    }

    const plainSecret = totpService.decryptSecret(employer.totp_secret_encrypted);
    const testTimeSec = (process.env.NODE_ENV !== 'production' && req.headers['x-test-current-time'])
      ? Math.floor(new Date(req.headers['x-test-current-time']).getTime() / 1000)
      : undefined;
    const verification = totpService.verifyTotp(plainSecret, String(otp).trim(), null, 1, testTimeSec);
    if (!verification.valid) {
      return res.status(400).json({ success: false, error: 'Invalid verification code.' });
    }

    // Invalidate old codes
    await query('DELETE FROM admin_recovery_codes WHERE employer_id = $1', [employer.id]);

    // Generate new codes
    const plainRecoveryCodes = totpService.generateRecoveryCodes(8);
    for (const code of plainRecoveryCodes) {
      const codeId = crypto.randomUUID ? crypto.randomUUID() : crypto.randomBytes(16).toString('hex');
      const hash = totpService.hashRecoveryCode(code);
      await query(
        'INSERT INTO admin_recovery_codes (id, employer_id, code_hash, created_at) VALUES ($1, $2, $3, CURRENT_TIMESTAMP)',
        [codeId, employer.id, hash]
      );
    }

    attendanceService.logAudit('ADMIN_RECOVERY_CODES_REGENERATED', null, employer.id, 'REGENERATE_CODES', 'SUCCESS', { admin_username: employer.admin_username }, clientIp, userAgent);

    return res.json({
      success: true,
      message: 'New recovery codes generated. Previous codes have been invalidated.',
      recovery_codes: plainRecoveryCodes
    });
  } catch (err) {
    return handleApiError(res, req, err);
  }
});

// ---------------------------------------------------------------------------
// 6. Logout & Session Status Check
// ---------------------------------------------------------------------------
router.post('/auth/logout', async (req, res) => {
  try {
    const clientIp  = req.headers['x-forwarded-for'] || req.socket.remoteAddress || '127.0.0.1';
    const userAgent = req.headers['user-agent'] || 'Unknown';
    const tokens    = collectPresentedTokens(req);

    let employeeId = null, employerId = null;
    for (const token of tokens) {
      const existing = await sessionService.lookupSession(token);
      if (existing) {
        if (!employeeId && existing.session_type === 'employee') employeeId = existing.user_id;
        if (!employerId) employerId = existing.employer_id;
      }
      await sessionService.revokeSession(token, 'LOGOUT');
    }

    if (employeeId || employerId) {
      attendanceService.logAudit('USER_LOGOUT', employeeId || null, employerId || null, 'LOGOUT', 'SUCCESS', {}, clientIp, userAgent);
    }
    const cookiePath = getCookiePath(req);
    const secureFlag = shouldUseSecureCookie(req) ? '; Secure' : '';
    const clearedCookies = cookiePath !== '/'
      ? [
          `attendance_session=; Path=${cookiePath}; HttpOnly; SameSite=Lax; Max-Age=0${secureFlag}`,
          `attendance_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secureFlag}`
        ]
      : `attendance_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secureFlag}`;
    res.setHeader('Set-Cookie', clearedCookies);
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate, max-age=0');
    res.json({ success: true, message: 'Logged out successfully.', code: 'LOGOUT_SUCCESS' });
  } catch (err) { res.status(500).json({ success: false, error: isProductionEnvironment() ? 'Internal server error' : err.message }); }
});

router.get('/auth/session/status', requireAuthenticatedUser, (req, res) => {
  const payload = {
    success: true,
    authenticated: true,
    sessionType: req.userType,
    userId: req.session.user_id,
    expiresAt: req.session.expires_at,
    lastActivity: req.session.last_activity,
    code: 'SESSION_VALID'
  };
  if (req.userType === 'admin' && req.admin) {
    payload.role = req.admin.role || 'super_admin';
    payload.permissions = req.admin.permissions || ['*'];
    payload.isReadOnly = Boolean(req.admin.isReadOnly);
    payload.displayName = req.admin.displayName || req.admin.username;
  }
  res.json(payload);
});

// ---------------------------------------------------------------------------
// 7. Current Attendance Status
// ---------------------------------------------------------------------------
router.get('/attendance/current', requireAuthenticatedEmployee, async (req, res) => {
  try {
    const employee = req.employee;
    const activeSession = await attendanceService.getActiveSession(employee.id);

    if (!activeSession) {
      const orgRes = await query('SELECT timezone FROM organizations WHERE id = $1', [employee.employer_id]);
      const orgTimezone = orgRes.rows[0]?.timezone || 'Asia/Kolkata';
      const todayStr    = attendanceService.getLocalDateString(new Date(), orgTimezone);

      const latestRes = await query(
        `SELECT * FROM attendance
         WHERE employee_id = $1 AND attendance_status IN ('COMPLETED', 'ANOMALY_FLAGGED')
         ORDER BY updated_at DESC LIMIT 1`,
        [employee.id]
      );
      const latestCompleted = latestRes.rows[0] || null;

      const isCompletedToday = latestCompleted && latestCompleted.checkin_server_timestamp &&
        attendanceService.getLocalDateString(new Date(latestCompleted.checkin_server_timestamp), orgTimezone) === todayStr;

      return res.json({
        success: true, hasActiveSession: false,
        status:             isCompletedToday ? 'SHIFT_COMPLETED_TODAY' : 'NOT_CHECKED_IN',
        alreadyCompletedToday: !!isCompletedToday, latestCompleted
      });
    }

    const currentBreakRes = await query(
      `SELECT * FROM breaks WHERE attendance_id = $1 AND end_server_timestamp IS NULL LIMIT 1`,
      [activeSession.id]
    );
    const allBreaksRes = await query(
      'SELECT * FROM breaks WHERE attendance_id = $1 ORDER BY start_server_timestamp ASC',
      [activeSession.id]
    );

    res.json({
      success: true, hasActiveSession: true, session: activeSession,
      status:       activeSession.attendance_status,
      currentBreak: currentBreakRes.rows[0] || null,
      breaks:       allBreaksRes.rows,
      serverTime:   new Date().toISOString()
    });
  } catch (err) { res.status(500).json({ success: false, error: isProductionEnvironment() ? 'Internal server error' : err.message }); }
});

// ---------------------------------------------------------------------------
// 8. Check-In
// ---------------------------------------------------------------------------
router.post('/attendance/check-in', requireAuthenticatedEmployee, async (req, res) => {
  try {
    const employee = req.employee;
    const { 
      photo, latitude, longitude, accuracy, client_timestamp, idempotency_key, 
      work_mode, field_site_notes, team_id, state, district,
      punch_location_type, hotel_stay_id, hotel_name, hotel_room, hotel_phone
    } = req.body;

    if (!photo) return res.status(400).json({ success: false, error: 'Real-time live camera photo is required. Gallery uploads are disabled.' });
    if (latitude === undefined || longitude === undefined || accuracy === undefined || latitude === null || longitude === null || accuracy === null) {
      return res.status(400).json({ success: false, error: 'Real-time device geolocation (latitude, longitude, accuracy) is required.' });
    }

    // Production rule: Duty State / UT and Duty District MUST be chosen at check-in
    // so the employee's team for this attendance row reflects their active duty location.
    const cleanCheckinState = state ? String(state).trim() : '';
    const cleanCheckinDistrict = district ? String(district).trim() : '';
    if (!cleanCheckinState || !cleanCheckinDistrict) {
      return res.status(400).json({
        success: false,
        code: 'STATE_DISTRICT_REQUIRED',
        error: 'Please select your Duty State / UT and Duty District before checking in.'
      });
    }
    const checkinStateCheck = validateStateAndDistrict(cleanCheckinState, cleanCheckinDistrict);
    if (!checkinStateCheck.valid) {
      return res.status(400).json({
        success: false,
        code: 'INVALID_STATE_DISTRICT',
        error: checkinStateCheck.error || 'Please select a valid Indian State / UT and District for check-in.'
      });
    }

    const numLat = parseFloat(latitude);
    const numLng = parseFloat(longitude);
    const numAcc = parseFloat(accuracy);

    if (isNaN(numLat) || isNaN(numLng) || numLat < -90 || numLat > 90 || numLng < -180 || numLng > 180) {
      return res.status(400).json({ success: false, error: 'Valid geographic coordinates (-90 to 90 lat, -180 to 180 lng) are required.' });
    }
    if (isNaN(numAcc) || numAcc <= 0) {
      return res.status(400).json({ success: false, error: 'Valid positive GPS accuracy in meters is required.' });
    }
    if (client_timestamp) {
      const tMs = new Date(client_timestamp).getTime();
      if (isNaN(tMs)) {
        return res.status(400).json({ success: false, error: 'Malformed client timestamp.' });
      }
      const ageMs = Date.now() - tMs;
      if (ageMs > 15 * 60 * 1000) {
        return res.status(400).json({ success: false, error: 'GPS location timestamp is stale (captured more than 15 minutes ago). Please acquire a fresh GPS fix.' });
      }
    }

    const clientIp  = req.headers['x-forwarded-for'] || req.socket.remoteAddress || '127.0.0.1';
    const userAgent = req.headers['user-agent'] || 'Unknown';

    const result = await attendanceService.processCheckIn({
      employee, photoData: photo, latitude: numLat, longitude: numLng, accuracy: numAcc,
      clientTimestamp: client_timestamp, idempotencyKey: idempotency_key,
      workMode: work_mode || 'FIELD_WORK', fieldSiteNotes: field_site_notes || null,
      teamId: team_id || null, state: checkinStateCheck.state, district: checkinStateCheck.district,
      punchLocationType: punch_location_type || 'FIELD_SITE',
      hotelStayId: hotel_stay_id || null,
      hotelName: hotel_name || null,
      hotelRoom: hotel_room || null,
      hotelPhone: hotel_phone || null,
      locationProvider: req.body.location_provider || 'browser_geolocation',
      clientIp, userAgent
    });
    res.json({ success: true, ...result });
  } catch (err) { res.status(400).json({ success: false, error: err.message }); }
});

// ---------------------------------------------------------------------------
// 8b. Location Preview with Detailed Place Identification
// ---------------------------------------------------------------------------
router.get('/location/preview', async (req, res) => {
  try {
    const { lat, lng } = req.query;
    if (lat === undefined || lng === undefined) {
      return res.status(400).json({ success: false, error: 'Latitude and longitude required.' });
    }
    const numLat = parseFloat(lat);
    const numLng = parseFloat(lng);
    if (!Number.isFinite(numLat) || !Number.isFinite(numLng) || numLat < -90 || numLat > 90 || numLng < -180 || numLng > 180) {
      return res.status(400).json({ success: false, error: 'Valid geographic coordinates (-90 to 90 lat, -180 to 180 lng) are required.' });
    }
    const details = await geoService.reverseGeocodeDetailed(numLat, numLng);
    const matched = matchStateAndDistrict({ state: details.address, city: details.address });
    res.json({ 
      success: true, 
      address: details.address, 
      placeName: details.placeName,
      placeType: details.placeType,
      isLodging: details.isLodging,
      isHealthFacility: details.isHealthFacility,
      coordinatesUrl: details.coordinatesUrl,
      state: matched.state, 
      district: matched.district 
    });
  } catch (err) {
    return handleApiError(res, req, err);
  }
});

// ---------------------------------------------------------------------------
// 8b-2. Real-Time Field-Site Detection Preview
// ---------------------------------------------------------------------------
router.post('/location/detect-site', requireAuthenticatedEmployee, async (req, res) => {
  try {
    const employee = req.employee;
    const { latitude, longitude, accuracy, timestamp, work_mode } = req.body || {};

    if (latitude === undefined || longitude === undefined) {
      return res.status(400).json({ success: false, error: 'Latitude and longitude coordinates are required.' });
    }

    const result = await fieldSiteService.detectFieldSite({
      latitude,
      longitude,
      accuracy: accuracy !== undefined ? accuracy : 20.0,
      timestamp: timestamp || new Date().toISOString(),
      employerId: employee.employer_id,
      employeeId: employee.id,
      assignedSiteId: employee.assigned_site_id || null,
      workMode: work_mode || 'FIELD_WORK'
    });

    res.json({
      success: true,
      ...result
    });
  } catch (err) {
    return handleApiError(res, req, err, 'Failed to detect field site.');
  }
});

function attachStayType(row) {
  if (!row || typeof row !== 'object') return row;
  const isHome = row.place_id === 'home-stay-gps' ||
    String(row.verification_notes || '').toUpperCase().includes('[HOME_STAY]');
  return {
    ...row,
    stay_type: isHome ? 'HOME_STAY' : 'HOTEL_STAY'
  };
}

// ---------------------------------------------------------------------------
// 8c. Employee: Get Current Active Hotel / Home Stay
// ---------------------------------------------------------------------------
router.get('/employee/hotel-stay/active', requireAuthenticatedEmployee, async (req, res) => {
  try {
    const employeeId = req.employee.id;
    const result = await query(
      `SELECT * FROM employee_hotel_stays 
       WHERE employee_id = $1 AND stay_status = 'ACTIVE' 
       ORDER BY created_at DESC LIMIT 1`,
      [employeeId]
    );
    res.json({ success: true, stay: attachStayType(result.rows[0] || null) });
  } catch (err) {
    return handleApiError(res, req, err);
  }
});

// ---------------------------------------------------------------------------
// 8c-2. Employee: Verify Home / Hotel Stay GPS & Place Location
// ---------------------------------------------------------------------------
router.post('/employee/hotel-stay/verify-location', requireAuthenticatedEmployee, authService.rateLimitMiddleware(authService.loginRateLimiter, 'HotelVerify'), async (req, res) => {
  try {
    const employeeId = req.employee.id;
    const body = req.body || {};
    const stay_type     = String(body.stay_type || body.stayType || 'HOTEL_STAY').trim().toUpperCase() === 'HOME_STAY'
      ? 'HOME_STAY'
      : 'HOTEL_STAY';
    const hotel_name    = body.hotel_name    || body.hotelName;
    const hotel_address = body.hotel_address || body.hotelAddress;
    const latitude      = body.latitude      !== undefined ? body.latitude      : body.hotelLatitude;
    const longitude     = body.longitude     !== undefined ? body.longitude     : body.hotelLongitude;
    const accuracy      = body.accuracy      !== undefined ? body.accuracy      : body.hotelAccuracy;
    const timestamp     = body.timestamp     !== undefined ? body.timestamp     : (body.captureTimestamp !== undefined ? body.captureTimestamp : body.gpsCaptureTimestamp);

    const verification = await hotelVerificationService.verifyHotelLocation({
      employee_id: employeeId,
      stay_type,
      hotel_name,
      hotel_address,
      latitude,
      longitude,
      accuracy,
      timestamp
    });

    res.json({
      success: true,
      result: verification
    });
  } catch (err) {
    return handleApiError(res, req, err);
  }
});

// ---------------------------------------------------------------------------
// 8d. Employee: Register or Update Hotel Stay Details (Requires Verification)
// ---------------------------------------------------------------------------
router.post('/employee/hotel-stay', requireAuthenticatedEmployee, async (req, res) => {
  try {
    const employeeId = req.employee.id;
    const employerId = req.employee.employer_id || 'ORG-001';
    const body = req.body || {};

    // Support both snake_case and camelCase field names
    const requestedStayType      = String(body.stay_type || body.stayType || 'HOTEL_STAY').trim().toUpperCase();
    const stay_type              = requestedStayType === 'HOME_STAY' ? 'HOME_STAY' : 'HOTEL_STAY';
    const hotel_name             = body.hotel_name             || body.hotelName;
    const room_number            = body.room_number            || body.roomNumber;
    const hotel_address          = body.hotel_address          || body.hotelAddress;
    const hotel_phone            = body.hotel_phone            || body.hotelContact || body.hotelPhone;
    const checkin_date           = body.checkin_date           || body.checkinDate;
    const checkout_date          = body.checkout_date          || body.checkoutDate;
    const booking_ref            = body.booking_ref            || body.bookingReference || body.bookingRef;
    const hotel_lat              = body.hotel_lat              !== undefined ? body.hotel_lat   : body.hotelLatitude;
    const hotel_lng              = body.hotel_lng              !== undefined ? body.hotel_lng   : body.hotelLongitude;
    const notes                  = body.notes;
    const hotel_accuracy         = body.hotel_accuracy         !== undefined ? body.hotel_accuracy  : body.hotelAccuracy;
    const gps_capture_timestamp  = body.gps_capture_timestamp  || body.gpsCaptureTimestamp;
    const verification_token     = body.verification_token     || body.verificationToken;
    const manual_review_requested = body.manual_review_requested || body.requestManualReview;

    if (!hotel_name || !hotel_address) {
      return res.status(400).json({
        success: false,
        error: stay_type === 'HOME_STAY'
          ? 'Home residence label and full home address are required.'
          : 'Hotel name and hotel address are required.'
      });
    }

    if (hotel_lat == null || hotel_lng == null || isNaN(hotel_lat) || isNaN(hotel_lng)) {
      return res.status(400).json({ success: false, error: 'Captured GPS coordinates are required for location registration.' });
    }

    let effectiveStayType = stay_type;
    let verificationStatus = 'PENDING';
    let verifiedPlaceName = null;
    let verifiedAddress = null;
    let distanceMeters = null;
    let placeId = null;
    let verificationTimestamp = null;
    let isManualOverride = false;
    let verificationNotes = null;

    if (verification_token) {
      const tokenVerification = hotelVerificationService.verifyVerificationToken(
        verification_token,
        { employeeId, hotelName: hotel_name, latitude: hotel_lat, longitude: hotel_lng }
      );

      if (!tokenVerification.valid) {
        return res.status(400).json({
          success: false,
          error: `Invalid or expired location verification token: ${tokenVerification.error}. Please re-verify your location.`
        });
      }

      const tData = tokenVerification.data;
      if (tData.status !== 'VERIFIED') {
        return res.status(400).json({
          success: false,
          error: `Cannot register location with status '${tData.status}'. Physical location must be VERIFIED or submitted for manual review.`
        });
      }

      if (tData.stay_type === 'HOME_STAY') {
        effectiveStayType = 'HOME_STAY';
      }

      verificationStatus = 'VERIFIED';
      verifiedPlaceName = tData.verified_place_name || null;
      verifiedAddress = tData.verified_address || null;
      distanceMeters = tData.distance_meters != null ? parseFloat(tData.distance_meters) : null;
      placeId = tData.place_id || (effectiveStayType === 'HOME_STAY' ? 'home-stay-gps' : null);
      verificationTimestamp = new Date(tData.timestamp || Date.now()).toISOString();
      verificationNotes = effectiveStayType === 'HOME_STAY'
        ? '[HOME_STAY] Local team home location verified via GPS.'
        : `Auto-verified via GPS and place registry (${Math.round(distanceMeters || 0)}m distance).`;
    } else if (manual_review_requested === true || manual_review_requested === 'true') {
      verificationStatus = 'PENDING_REVIEW';
      isManualOverride = false;
      if (effectiveStayType === 'HOME_STAY') {
        placeId = 'home-stay-gps';
        verificationNotes = '[HOME_STAY] Local team home location submitted for administrative review.';
      } else {
        verificationNotes = 'Location could not be matched in public map registry; manual review requested by fieldworker.';
      }
      verificationTimestamp = new Date().toISOString();
    } else {
      return res.status(400).json({
        success: false,
        error: 'Verification required: GPS location verification is required before saving details.'
      });
    }

    const stayId = `STAY-${employeeId}-${Date.now().toString(36)}`;
    const cIn = checkin_date ? String(checkin_date).split('T')[0] : new Date().toISOString().split('T')[0];
    const cOut = checkout_date ? String(checkout_date).split('T')[0] : null;
    const cleanHotelName = String(hotel_name).trim();
    const cleanRoomNumber = room_number ? String(room_number).trim() : null;
    const cleanHotelAddress = String(hotel_address).trim();
    const cleanHotelPhone = hotel_phone ? String(hotel_phone).trim() : null;
    const cleanBookingRef = booking_ref ? String(booking_ref).trim() : null;
    const cleanNotes = notes ? String(notes).trim() : null;

    // Prevent duplicate rows: if the employee already has an ACTIVE stay with the same
    // hotel name, room number, and check-in date, update it in place instead of creating a duplicate.
    const dupRes = await query(
      `SELECT id FROM employee_hotel_stays
        WHERE employee_id = $1
          AND stay_status = 'ACTIVE'
          AND LOWER(TRIM(COALESCE(hotel_name, ''))) = LOWER(TRIM($2))
          AND LOWER(TRIM(COALESCE(room_number, ''))) = LOWER(TRIM(COALESCE($3, '')))
          AND COALESCE(checkin_date::text, '') = COALESCE($4::text, '')
        ORDER BY created_at DESC
        LIMIT 1`,
      [employeeId, cleanHotelName, cleanRoomNumber || '', cIn]
    );

    if (dupRes.rows && dupRes.rows.length > 0) {
      const existingStayId = dupRes.rows[0].id;
      const updatedExisting = await query(
        `UPDATE employee_hotel_stays
            SET hotel_address = $1,
                hotel_phone = $2,
                checkout_date = $3,
                booking_ref = $4,
                hotel_lat = $5,
                hotel_lng = $6,
                hotel_accuracy = $7,
                gps_capture_timestamp = $8,
                verification_status = $9,
                verification_timestamp = $10,
                verified_place_name = $11,
                verified_address = $12,
                distance_meters = $13,
                place_id = $14,
                verification_notes = $15,
                is_manual_override = $16,
                notes = $17,
                updated_at = NOW()
          WHERE id = $18
          RETURNING *`,
        [
          cleanHotelAddress, cleanHotelPhone, cOut, cleanBookingRef,
          parseFloat(hotel_lat), parseFloat(hotel_lng),
          hotel_accuracy != null && !isNaN(hotel_accuracy) ? parseFloat(hotel_accuracy) : null,
          gps_capture_timestamp ? new Date(gps_capture_timestamp).toISOString() : new Date().toISOString(),
          verificationStatus, verificationTimestamp,
          verifiedPlaceName, verifiedAddress, distanceMeters, placeId, verificationNotes,
          isManualOverride, cleanNotes, existingStayId
        ]
      );
      return res.json({
        success: true,
        stayId: existingStayId,
        stay: attachStayType(updatedExisting.rows[0]),
        updated: true,
        message: 'Existing active hotel stay updated successfully.'
      });
    }

    // Mark previous active stays as completed
    await query(
      `UPDATE employee_hotel_stays 
       SET stay_status = 'COMPLETED', updated_at = NOW() 
       WHERE employee_id = $1 AND stay_status = 'ACTIVE'`,
      [employeeId]
    );

    const result = await query(
      `INSERT INTO employee_hotel_stays (
         id, employer_id, employee_id, hotel_name, room_number, hotel_address, hotel_phone,
         checkin_date, checkout_date, booking_ref, hotel_lat, hotel_lng,
         hotel_accuracy, gps_capture_timestamp, verification_status, verification_timestamp,
         verified_place_name, verified_address, distance_meters, place_id, verification_notes,
         is_manual_override, stay_status, notes, created_at, updated_at
       ) VALUES (
         $1, $2, $3, $4, $5, $6, $7,
         $8, $9, $10, $11, $12,
         $13, $14, $15, $16,
         $17, $18, $19, $20, $21,
         $22, 'ACTIVE', $23, NOW(), NOW()
       )
       RETURNING *`,
      [
        stayId, employerId, employeeId, cleanHotelName, cleanRoomNumber,
        cleanHotelAddress, cleanHotelPhone,
        cIn, cOut, cleanBookingRef,
        parseFloat(hotel_lat), parseFloat(hotel_lng),
        hotel_accuracy != null && !isNaN(hotel_accuracy) ? parseFloat(hotel_accuracy) : null,
        gps_capture_timestamp ? new Date(gps_capture_timestamp).toISOString() : new Date().toISOString(),
        verificationStatus, verificationTimestamp,
        verifiedPlaceName, verifiedAddress, distanceMeters, placeId, verificationNotes,
        isManualOverride, cleanNotes
      ]
    );

    res.json({
      success: true,
      stayId,
      stay: attachStayType(result.rows[0]),
      message: verificationStatus === 'VERIFIED'
        ? (effectiveStayType === 'HOME_STAY'
            ? 'Home location verified and registered successfully.'
            : 'Hotel stay verified and registered successfully.')
        : (effectiveStayType === 'HOME_STAY'
            ? 'Home location submitted for administrative manual review.'
            : 'Hotel stay submitted for administrative manual review.')
    });
  } catch (err) {
    return handleApiError(res, req, err);
  }
});

// ---------------------------------------------------------------------------
// 8d-2. Employee: End / Check-out Current Hotel / Home Stay
// ---------------------------------------------------------------------------
router.post('/employee/hotel-stay/checkout', requireAuthenticatedEmployee, async (req, res) => {
  try {
    const employeeId = req.employee.id;
    const today = new Date().toISOString().split('T')[0];
    const result = await query(
      `UPDATE employee_hotel_stays 
       SET stay_status = 'COMPLETED', checkout_date = COALESCE(checkout_date, $1), updated_at = NOW() 
       WHERE employee_id = $2 AND stay_status = 'ACTIVE'
       RETURNING *`,
      [today, employeeId]
    );
    const updatedStay = attachStayType(result.rows[0] || null);
    res.json({
      success: true,
      message: updatedStay && updatedStay.stay_type === 'HOME_STAY'
        ? 'Home stay registration ended successfully.'
        : 'Hotel stay checked out successfully.',
      stay: updatedStay
    });
  } catch (err) {
    return handleApiError(res, req, err);
  }
});

// Deduplicate repeated hotel stay rows (keeps ACTIVE / newest row per employee+hotel+room+dates)
function dedupeHotelStays(rows) {
  if (!Array.isArray(rows)) return [];
  const bestByKey = new Map();
  const norm = (v) => String(v == null ? '' : v).trim().toLowerCase();
  const normDate = (v) => (v ? String(v).split('T')[0] : '');

  for (const r of rows) {
    const key = [
      norm(r.employee_id),
      norm(r.hotel_name),
      norm(r.room_number),
      normDate(r.checkin_date),
      normDate(r.checkout_date)
    ].join('|');

    if (!bestByKey.has(key)) {
      bestByKey.set(key, r);
      continue;
    }

    const existing = bestByKey.get(key);
    const curActive = String(r.stay_status || '').toUpperCase() === 'ACTIVE';
    const prevActive = String(existing.stay_status || '').toUpperCase() === 'ACTIVE';
    if (curActive && !prevActive) {
      bestByKey.set(key, r);
    }
  }

  return Array.from(bestByKey.values());
}

// ---------------------------------------------------------------------------
// 8e. Admin: List All Employee Hotel & Home Stays
// ---------------------------------------------------------------------------
router.get('/admin/hotel-stays', requireAuthenticatedAdmin, async (req, res) => {
  try {
    const employerId = req.employerId;
    const { employee_id, status, search } = req.query;
    const params = [employerId];
    let sql = `
      SELECT s.*, e.name AS employee_name, e.department, e.designation, e.phone AS employee_phone,
             COALESCE(t.name, 'Direct Assignment') AS team_name
      FROM employee_hotel_stays s
      JOIN employees e ON s.employee_id = e.id
      LEFT JOIN teams t ON e.team_id = t.id
      WHERE s.employer_id = $1
    `;

    if (employee_id && employee_id !== 'ALL') {
      params.push(employee_id);
      sql += ` AND s.employee_id = $${params.length}`;
    }
    if (status && status !== 'ALL') {
      params.push(status);
      sql += ` AND s.stay_status = $${params.length}`;
    }
    if (search && search.trim()) {
      params.push(`%${search.trim().toLowerCase()}%`);
      const n = params.length;
      sql += ` AND (
        LOWER(e.name) LIKE $${n} OR
        LOWER(s.hotel_name) LIKE $${n} OR
        LOWER(s.hotel_address) LIKE $${n} OR
        LOWER(COALESCE(s.room_number, '')) LIKE $${n}
      )`;
    }

    sql += ' ORDER BY s.created_at DESC';
    const result = await query(sql, params);
    const uniqueStays = dedupeHotelStays(result.rows);
    res.json({ success: true, stays: uniqueStays.map((r) => attachStayType(normalizeNameFields(r))) });
  } catch (err) {
    return handleApiError(res, req, err);
  }
});

// ---------------------------------------------------------------------------
// 8f. Admin: List Stays for Specific Employee
// ---------------------------------------------------------------------------
router.get('/admin/employees/:id/hotel-stays', requireAuthenticatedAdmin, async (req, res) => {
  try {
    const employerId = req.employerId;
    const employeeId = req.params.id;
    const result = await query(
      `SELECT * FROM employee_hotel_stays 
       WHERE employer_id = $1 AND employee_id = $2 
       ORDER BY created_at DESC`,
      [employerId, employeeId]
    );
    res.json({ success: true, stays: result.rows.map(attachStayType) });
  } catch (err) {
    return handleApiError(res, req, err);
  }
});

// ---------------------------------------------------------------------------
// 8g. Admin: Manual Location Verification Override / Approval
// ---------------------------------------------------------------------------
router.post('/admin/hotel-stays/:id/verify-override', requireAuthenticatedAdmin, async (req, res) => {
  try {
    const employerId = req.employerId;
    const stayId = req.params.id;
    const body = req.body || {};
    const decision = body.decision || body.status || 'APPROVED';
    const remarks  = body.notes    || body.remarks;

    // Map decision labels to verification_status values
    const STATUS_MAP = {
      'APPROVED':      'ADMIN_APPROVED',
      'ADMIN_APPROVED': 'ADMIN_APPROVED',
      'REJECTED':      'ADMIN_REJECTED',
      'PENDING':       'PENDING_REVIEW'
    };
    const newStatus = STATUS_MAP[String(decision).toUpperCase()] || String(decision).trim();

    const stayRes = await query(
      `SELECT * FROM employee_hotel_stays WHERE id = $1`,
      [stayId]
    );
    const stay = stayRes.rows[0];
    if (!stay) {
      return res.status(404).json({ success: false, error: 'Hotel stay record not found.' });
    }

    const updated = await query(
      `UPDATE employee_hotel_stays
       SET verification_status = $1,
           is_manual_override = TRUE,
           verification_notes = COALESCE($2, 'Approved via authorized administrative review'),
           verification_timestamp = NOW(),
           updated_at = NOW()
       WHERE id = $3
       RETURNING *`,
      [newStatus, remarks ? String(remarks).trim() : null, stayId]
    );

    res.json({
      success: true,
      stay: updated.rows[0],
      message: 'Hotel stay verification status updated by administrator.'
    });
  } catch (err) {
    return handleApiError(res, req, err);
  }
});

// ---------------------------------------------------------------------------
// 9. Start Break
// ---------------------------------------------------------------------------
router.post('/attendance/break/start', requireAuthenticatedEmployee, async (req, res) => {
  try {
    const clientIp  = req.headers['x-forwarded-for'] || req.socket.remoteAddress || '127.0.0.1';
    const userAgent = req.headers['user-agent'] || 'Unknown';
    const result    = await attendanceService.startBreak(req.employee.id, clientIp, userAgent);
    res.json({ success: true, ...result });
  } catch (err) { res.status(400).json({ success: false, error: err.message }); }
});

// ---------------------------------------------------------------------------
// 10. End Break
// ---------------------------------------------------------------------------
router.post('/attendance/break/end', requireAuthenticatedEmployee, async (req, res) => {
  try {
    const clientIp  = req.headers['x-forwarded-for'] || req.socket.remoteAddress || '127.0.0.1';
    const userAgent = req.headers['user-agent'] || 'Unknown';
    const result    = await attendanceService.endBreak(req.employee.id, clientIp, userAgent);
    res.json({ success: true, ...result });
  } catch (err) { res.status(400).json({ success: false, error: err.message }); }
});

// ---------------------------------------------------------------------------
// 11. Check-Out
// ---------------------------------------------------------------------------
router.post('/attendance/check-out', requireAuthenticatedEmployee, async (req, res) => {
  try {
    const { photo, latitude, longitude, accuracy, client_timestamp, address, location_provider } = req.body;
    if (!photo) return res.status(400).json({ success: false, error: 'Real-time live camera photo is required for checkout.' });
    if (latitude === undefined || longitude === undefined || accuracy === undefined || latitude === null || longitude === null || accuracy === null) {
      return res.status(400).json({ success: false, error: 'Real-time device geolocation (latitude, longitude, accuracy) is required.' });
    }

    const numLat = parseFloat(latitude);
    const numLng = parseFloat(longitude);
    const numAcc = parseFloat(accuracy);

    if (isNaN(numLat) || isNaN(numLng) || numLat < -90 || numLat > 90 || numLng < -180 || numLng > 180) {
      return res.status(400).json({ success: false, error: 'Valid geographic coordinates (-90 to 90 lat, -180 to 180 lng) are required.' });
    }
    if (isNaN(numAcc) || numAcc <= 0) {
      return res.status(400).json({ success: false, error: 'Valid positive GPS accuracy in meters is required.' });
    }
    if (client_timestamp) {
      const tMs = new Date(client_timestamp).getTime();
      if (isNaN(tMs)) {
        return res.status(400).json({ success: false, error: 'Malformed client timestamp.' });
      }
      const ageMs = Date.now() - tMs;
      if (ageMs > 15 * 60 * 1000) {
        return res.status(400).json({ success: false, error: 'GPS location timestamp is stale (captured more than 15 minutes ago). Please acquire a fresh GPS fix.' });
      }
    }

    const clientIp  = req.headers['x-forwarded-for'] || req.socket.remoteAddress || '127.0.0.1';
    const userAgent = req.headers['user-agent'] || 'Unknown';

    const result = await attendanceService.processCheckOut({
      employee: req.employee, photoData: photo, latitude: numLat, longitude: numLng, accuracy: numAcc,
      clientTimestamp: client_timestamp, clientAddress: address,
      locationProvider: location_provider || 'browser_geolocation',
      clientIp, userAgent
    });
    res.json({ success: true, ...result });
  } catch (err) { res.status(400).json({ success: false, error: err.message }); }
});

// ---------------------------------------------------------------------------
// Organization Holidays helper
// ---------------------------------------------------------------------------
async function getOrganizationHolidaysMap(employerId) {
  try {
    const res = await query(
      'SELECT id, holiday_date, name, holiday_type FROM organization_holidays WHERE employer_id = $1 ORDER BY holiday_date ASC',
      [employerId]
    );
    const map = new Map();
    for (const h of res.rows) {
      const dStr = typeof h.holiday_date === 'string'
        ? h.holiday_date.split('T')[0]
        : new Date(h.holiday_date).toISOString().split('T')[0];
      map.set(dStr, h);
    }
    return map;
  } catch (err) {
    console.error('Error fetching organization holidays map:', err.message);
    return new Map();
  }
}

// ---------------------------------------------------------------------------
// Check-In to Check-Out Distance (km) & Sorting Helpers (Backend-Authoritative)
// ---------------------------------------------------------------------------
function computeDistanceKm(lat1, lng1, lat2, lng2) {
  if (lat1 == null || lng1 == null || lat2 == null || lng2 == null) return null;
  if (lat1 === '' || lng1 === '' || lat2 === '' || lng2 === '') return null;
  const aLat = Number(lat1);
  const aLng = Number(lng1);
  const bLat = Number(lat2);
  const bLng = Number(lng2);
  if (![aLat, aLng, bLat, bLng].every(Number.isFinite)) return null;
  const toRad = (deg) => (deg * Math.PI) / 180;
  const R = 6371; // Earth radius in km
  const dLat = toRad(bLat - aLat);
  const dLng = toRad(bLng - aLng);
  const sinLat = Math.sin(dLat / 2);
  const sinLng = Math.sin(dLng / 2);
  const h = sinLat * sinLat + Math.cos(toRad(aLat)) * Math.cos(toRad(bLat)) * sinLng * sinLng;
  const c = 2 * Math.atan2(Math.sqrt(h), Math.sqrt(Math.max(0, 1 - h)));
  return Number((R * c).toFixed(2));
}

function sortAttendanceByDistance(rows, sortBy) {
  if (!Array.isArray(rows)) return rows;
  const mode = String(sortBy || '').trim().toLowerCase();
  if (mode !== 'distance_asc' && mode !== 'distance_desc') return rows;
  const copy = [...rows];
  copy.sort((a, b) => {
    const da = a && a.checkin_checkout_distance_km != null ? Number(a.checkin_checkout_distance_km) : null;
    const db = b && b.checkin_checkout_distance_km != null ? Number(b.checkin_checkout_distance_km) : null;
    if (da === null && db === null) return 0;
    if (da === null) return 1;
    if (db === null) return -1;
    return mode === 'distance_asc' ? da - db : db - da;
  });
  return copy;
}

// ---------------------------------------------------------------------------
// Attendance record helper (for admin routes)
// ---------------------------------------------------------------------------
async function getFilteredAttendanceRecords({ employerId, employee_id, work_mode, status, state, district, team_id, search, sort_by, page, limit }) {
  const params = [employerId];
  let sql = `
    SELECT a.*, e.name AS employee_name, e.department, e.designation, e.email,
           COALESCE(t.id, a.team_id, e.team_id) AS team_id,
           t.id AS dedicated_team_id,
           COALESCE(t.name, 'Direct Assignment') AS team_name,
           COALESCE(a.state, e.state, t.state) AS state,
           COALESCE(a.district, e.district, t.district) AS district,
           o.name AS employer_name, o.office_name, o.office_lat, o.office_lng, o.geofence_radius_m
    FROM attendance a
    JOIN employees e ON a.employee_id = e.id
    LEFT JOIN teams t ON t.id = COALESCE(a.team_id, e.team_id)
    JOIN organizations o ON a.employer_id = o.id
    WHERE a.employer_id = $1
  `;

  if (employee_id && employee_id !== 'ALL') {
    params.push(employee_id);
    sql += ` AND a.employee_id = $${params.length}`;
  }
  if (work_mode && work_mode !== 'ALL') {
    params.push(work_mode);
    sql += ` AND a.work_mode = $${params.length}`;
  }
  if (status && status !== 'ALL' && status !== 'HOLIDAY_DUTY') {
    params.push(status);
    sql += ` AND a.attendance_status = $${params.length}`;
  }
  if (state && state !== 'ALL') {
    params.push(state);
    sql += ` AND (a.state = $${params.length} OR (a.state IS NULL AND (e.state = $${params.length} OR t.state = $${params.length})))`;
  }
  if (district && district !== 'ALL') {
    params.push(district);
    sql += ` AND (a.district = $${params.length} OR (a.district IS NULL AND (e.district = $${params.length} OR t.district = $${params.length})))`;
  }
  if (team_id && team_id !== 'ALL') {
    params.push(team_id);
    sql += ` AND (a.team_id = $${params.length} OR (a.team_id IS NULL AND e.team_id = $${params.length}))`;
  }
  if (search && typeof search === 'string' && search.trim()) {
    const s = `%${search.trim().toLowerCase()}%`;
    params.push(s);
    const n = params.length;
    sql += ` AND (
      LOWER(e.name) LIKE $${n} OR
      LOWER(e.id) LIKE $${n} OR
      LOWER(e.department) LIKE $${n} OR
      LOWER(COALESCE(t.name, '')) LIKE $${n} OR
      LOWER(COALESCE(a.state, e.state, t.state, '')) LIKE $${n} OR
      LOWER(COALESCE(a.district, e.district, t.district, '')) LIKE $${n} OR
      LOWER(COALESCE(a.field_site_notes, '')) LIKE $${n} OR
      LOWER(COALESCE(a.checkin_address, '')) LIKE $${n} OR
      LOWER(COALESCE(a.checkout_address, '')) LIKE $${n}
    )`;
  }

  sql += ' ORDER BY a.created_at DESC';
  const result = await query(sql, params);
  const rows = result.rows;

  if (storageService.isStorageConfigured()) {
    for (const r of rows) {
      if (r.checkin_photo && !r.checkin_photo.startsWith('/uploads/')) {
        r.checkin_photo = await storageService.resolvePhotoUrl(r.checkin_photo);
      }
      if (r.checkout_photo && !r.checkout_photo.startsWith('/uploads/')) {
        r.checkout_photo = await storageService.resolvePhotoUrl(r.checkout_photo);
      }
    }
  }

  const holidaysMap = await getOrganizationHolidaysMap(employerId);
  const orgRes = await query('SELECT shift_hours FROM organizations WHERE id = $1', [employerId]);
  const shiftTargetHours = (orgRes.rows.length > 0 && orgRes.rows[0].shift_hours) ? parseFloat(orgRes.rows[0].shift_hours) : 8.0;

  for (const r of rows) {
    if (r.employee_name) r.employee_name = formatPersonName(r.employee_name);
    const dIn = r.checkin_server_timestamp ? new Date(r.checkin_server_timestamp) : (r.created_at ? new Date(r.created_at) : null);
    const dStr = dIn ? dIn.toISOString().split('T')[0] : '';
    const isSunday = dIn ? dIn.getUTCDay() === 0 : false;
    const hInfo = holidaysMap.get(dStr);

    r.is_holiday_work = Boolean(isSunday || hInfo);
    r.holiday_name = hInfo ? hInfo.name : (isSunday ? 'Sunday / Weekly Off' : null);
    r.holiday_type = hInfo ? hInfo.holiday_type : (isSunday ? 'WEEKLY_OFF' : null);
    r.compoff_earned = r.is_holiday_work ? 1 : 0;

    r.exact_coordinates_url = r.exact_coordinates_url || (r.checkin_lat != null && r.checkin_lng != null ? `https://www.google.com/maps?q=${Number(r.checkin_lat).toFixed(6)},${Number(r.checkin_lng).toFixed(6)}` : null);
    r.punch_location_type = r.punch_location_type || (r.work_mode === 'TRAVEL' ? 'TRAVEL_TRANSIT' : 'FIELD_SITE');

    const netH = r.net_working_seconds != null ? (r.net_working_seconds / 3600) : 0;
    r.shift_variance_hours = Number((netH - shiftTargetHours).toFixed(2));
    r.shift_target_hours = shiftTargetHours;
    r.checkin_checkout_distance_km = computeDistanceKm(r.checkin_lat, r.checkin_lng, r.checkout_lat, r.checkout_lng);
  }

  const filteredRows = (status === 'HOLIDAY_DUTY') ? rows.filter(r => r.is_holiday_work) : rows;
  const finalRows = sortAttendanceByDistance(filteredRows, sort_by);

  const pageNum = parseInt(page, 10);
  const limitNum = parseInt(limit, 10);
  if (!isNaN(pageNum) && !isNaN(limitNum) && pageNum > 0 && limitNum > 0) {
    const totalCount = finalRows.length;
    const offset = (pageNum - 1) * limitNum;
    const paginatedRows = finalRows.slice(offset, offset + limitNum);
    return {
      records: paginatedRows,
      pagination: {
        page: pageNum,
        limit: limitNum,
        total: totalCount,
        totalPages: Math.ceil(totalCount / limitNum)
      }
    };
  }

  return finalRows;
}

// ---------------------------------------------------------------------------
// CSV generator (unchanged logic — uses already-fetched rows)
// ---------------------------------------------------------------------------
// escapeCsvCell is provided by the shared csv_service module
const escapeCsvCell = csvService.escapeCsvCell;

function generateAttendanceCsv(records) {
  const headers = [
    'Attendance ID','Employee ID','Employee Name','Department','Designation','Email',
    'Organization','Team Name','State / UT','District','Work Mode','Attendance Status',
    'Location Classification','Hotel / Stay Name','Hotel Room Number','Hotel Contact Phone',
    'Holiday / Sunday Duty','Holiday Name','Comp-Off Credit',
    'Check-In Date','Check-In Time','Check-In Server Timestamp (UTC)',
    'Check-In Latitude','Check-In Longitude','Check-In GPS Accuracy (m)',
    'Exact Google Maps Satellite Pin URL',
    'Check-In Geofence Distance (m)','Check-In Geofence Status','Check-In Address',
    'Checkout Date','Checkout Time','Checkout Server Timestamp (UTC)',
    'Checkout Latitude','Checkout Longitude','Checkout GPS Accuracy (m)',
    'Checkout Geofence Distance (m)','Checkout Geofence Status','Checkout Address',
    'Gross Working Hours','Break Minutes','Net Working Hours','Overtime Hours',
    'Shift Variance vs Target (Dec)','Field Site Notes','DB Sync Status','Created At'
  ];

  const rows = [headers.map(escapeCsvCell).join(',')];
  for (const r of records) {
    const checkinDate  = r.checkin_server_timestamp  ? new Date(r.checkin_server_timestamp).toISOString().split('T')[0]  : '';
    const checkinTime  = r.checkin_server_timestamp  ? new Date(r.checkin_server_timestamp).toLocaleTimeString('en-US', { hour12: false }) : '';
    const checkoutDate = r.checkout_server_timestamp ? new Date(r.checkout_server_timestamp).toISOString().split('T')[0] : '';
    const checkoutTime = r.checkout_server_timestamp ? new Date(r.checkout_server_timestamp).toLocaleTimeString('en-US', { hour12: false }) : '';
    const exactMapUrl  = r.exact_coordinates_url || (r.checkin_lat != null && r.checkin_lng != null ? `https://www.google.com/maps?q=${Number(r.checkin_lat).toFixed(6)},${Number(r.checkin_lng).toFixed(6)}` : '');
    const locationTypeLabel = r.punch_location_type === 'HOTEL_STAY' ? 'Hotel / Accommodation' : (r.work_mode === 'TRAVEL' ? 'Official Transit' : 'Active Field Site');

    rows.push([
      r.id, r.employee_id, r.employee_name, r.department, r.designation, r.email,
      r.employer_name, r.team_name || 'Direct Assignment', r.state, r.district,
      r.work_mode === 'TRAVEL' ? 'Official Travel' : (r.work_mode === 'FIELD_WORK' ? 'Field Work' : 'Office Duty'), r.attendance_status,
      locationTypeLabel,
      r.hotel_name || '',
      r.hotel_room || '',
      r.hotel_phone || '',
      r.is_holiday_work ? 'Yes' : 'No',
      r.holiday_name || '',
      r.compoff_earned ? '1 Comp-Off' : '0',
      checkinDate, checkinTime, r.checkin_server_timestamp || '',
      r.checkin_lat   != null ? Number(r.checkin_lat).toFixed(6)   : '',
      r.checkin_lng   != null ? Number(r.checkin_lng).toFixed(6)   : '',
      r.checkin_accuracy  != null ? Number(r.checkin_accuracy).toFixed(1)  : '',
      exactMapUrl,
      r.checkin_geofence_distance != null ? Number(r.checkin_geofence_distance).toFixed(1) : '',
      r.checkin_geofence_status || '', r.checkin_address || '',
      checkoutDate, checkoutTime, r.checkout_server_timestamp || '',
      r.checkout_lat  != null ? Number(r.checkout_lat).toFixed(6)  : '',
      r.checkout_lng  != null ? Number(r.checkout_lng).toFixed(6)  : '',
      r.checkout_accuracy != null ? Number(r.checkout_accuracy).toFixed(1) : '',
      r.checkout_geofence_distance != null ? Number(r.checkout_geofence_distance).toFixed(1) : '',
      r.checkout_geofence_status || '', r.checkout_address || '',
      r.gross_working_seconds != null ? (r.gross_working_seconds / 3600).toFixed(2) : '0.00',
      r.break_seconds != null ? Math.round(r.break_seconds / 60) : '0',
      r.net_working_seconds  != null ? (r.net_working_seconds  / 3600).toFixed(2) : '0.00',
      r.overtime_seconds     != null ? (r.overtime_seconds     / 3600).toFixed(2) : '0.00',
      r.shift_variance_hours != null ? (r.shift_variance_hours >= 0 ? `+${r.shift_variance_hours.toFixed(2)}` : r.shift_variance_hours.toFixed(2)) : '0.00',
      r.field_site_notes || '', r.redcap_sync_status || 'PENDING', r.created_at || ''
    ].map(escapeCsvCell).join(','));
  }

  return '\uFEFF' + rows.join('\r\n');
}

// ---------------------------------------------------------------------------
// 12. Admin: Attendance List (with server-side pagination)
// ---------------------------------------------------------------------------
router.get('/admin/attendance', requireAuthenticatedAdmin, async (req, res) => {
  try {
    const { employee_id, work_mode, status, state, district, team_id, search, sort_by, page, limit } = req.query;
    const result = await getFilteredAttendanceRecords({ employerId: req.employerId, employee_id, work_mode, status, state, district, team_id, search, sort_by, page, limit });
    const records = Array.isArray(result) ? result : result.records;
    const pagination = (!Array.isArray(result) && result.pagination) ? result.pagination : { total: records.length };
    res.json({
      success: true,
      employer_id: req.employerId,
      records,
      data: { records, pagination },
      pagination
    });
  } catch (err) { res.status(500).json({ success: false, error: isProductionEnvironment() ? 'Internal server error' : err.message }); }
});

// ---------------------------------------------------------------------------
// 12a. Admin: Export CSV
// ---------------------------------------------------------------------------
router.get('/admin/attendance/export.csv', requireAuthenticatedAdmin, async (req, res) => {
  try {
    const { employee_id, work_mode, status, state, district, team_id, search } = req.query;
    const records = await getFilteredAttendanceRecords({ employerId: req.employerId, employee_id, work_mode, status, state, district, team_id, search });
    const csvData  = generateAttendanceCsv(records);
    const dateStr  = new Date().toISOString().split('T')[0];
    const filename = `attendance_export_${req.employerId}_${dateStr}.csv`;
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.setHeader('Cache-Control', 'no-cache');
    res.send(csvData);
  } catch (err) { res.status(500).json({ error: isProductionEnvironment() ? 'An internal server error occurred.' : 'Failed to export attendance CSV' }); }
});

// ---------------------------------------------------------------------------
// 12a-absentees. Admin & Read-Only Admin: Registered Members Not Checked In
// ---------------------------------------------------------------------------
async function getAbsenteesReport({ employerId, date, state, district, search }) {
  const orgRes = await query('SELECT timezone FROM organizations WHERE id = $1', [employerId]);
  const orgTimezone = (orgRes.rows && orgRes.rows[0] && orgRes.rows[0].timezone) || 'Asia/Kolkata';
  const rawDate = date ? String(date).trim() : '';
  const targetDate = /^\d{4}-\d{2}-\d{2}$/.test(rawDate)
    ? rawDate
    : attendanceService.getLocalDateString(new Date(), orgTimezone);

  const empRes = await query(
    `SELECT e.id, e.employer_id, e.name, e.email, e.phone, e.department, e.designation,
            e.team_id, e.state, e.district, e.created_at,
            COALESCE(t.name, 'Unassigned') AS team_name
       FROM employees e
       LEFT JOIN teams t ON e.team_id = t.id
      WHERE e.employer_id = $1 AND e.is_active = 1
      ORDER BY e.name ASC`,
    [employerId]
  );
  const allEmployees = (empRes.rows || []).map(normalizeNameFields);

  const attRes = await query(
    `SELECT DISTINCT a.employee_id
       FROM attendance a
      WHERE a.employer_id = $1
        AND (
          (a.checkin_server_timestamp IS NOT NULL AND a.checkin_server_timestamp::text LIKE $2)
          OR (a.created_at::text LIKE $2)
        )`,
    [employerId, `${targetDate}%`]
  );
  const checkedInSet = new Set((attRes.rows || []).map((r) => r.employee_id));

  let absentees = allEmployees.filter((e) => !checkedInSet.has(e.id));

  const stateFilter = state && String(state).trim().toUpperCase() !== 'ALL' ? String(state).trim().toLowerCase() : '';
  const distFilter = district && String(district).trim().toUpperCase() !== 'ALL' ? String(district).trim().toLowerCase() : '';
  const searchFilter = search ? String(search).trim().toLowerCase() : '';

  if (stateFilter) {
    absentees = absentees.filter((e) => String(e.state || '').trim().toLowerCase() === stateFilter);
  }
  if (distFilter) {
    absentees = absentees.filter((e) => String(e.district || '').trim().toLowerCase() === distFilter);
  }
  if (searchFilter) {
    absentees = absentees.filter((e) => {
      const hay = `${e.name || ''} ${e.id || ''} ${e.email || ''} ${e.department || ''} ${e.designation || ''} ${e.phone || ''}`.toLowerCase();
      return hay.includes(searchFilter);
    });
  }

  return {
    date: targetDate,
    total_registered: allEmployees.length,
    total_present: allEmployees.length - allEmployees.filter((e) => !checkedInSet.has(e.id)).length,
    total_absent: allEmployees.filter((e) => !checkedInSet.has(e.id)).length,
    filtered_absent: absentees.length,
    absentees
  };
}

router.get('/admin/absentees', requireAuthenticatedAdmin, async (req, res) => {
  try {
    const { date, state, district, search } = req.query;
    const report = await getAbsenteesReport({
      employerId: req.employerId,
      date,
      state,
      district,
      search
    });
    res.json({ success: true, employer_id: req.employerId, ...report });
  } catch (err) {
    return handleApiError(res, req, err, 'Failed to fetch absentees list.');
  }
});

router.get('/admin/absentees/export.pdf', requireAuthenticatedAdmin, async (req, res) => {
  try {
    const { date, state, district, search } = req.query;
    const report = await getAbsenteesReport({
      employerId: req.employerId,
      date,
      state,
      district,
      search
    });

    const pdfBuf = pdfService.buildTablePdf({
      title: `Not Checked In / Absentees Report (${report.date})`,
      subtitle: `AIIMS CDER | Registered: ${report.total_registered} | Checked In: ${report.total_present} | Absent: ${report.total_absent}`,
      metadata: buildFilterMeta([
        { label: 'Date', value: report.date },
        { label: 'State', value: state },
        { label: 'District', value: district },
        { label: 'Search', value: search }
      ]),
      columns: [
        { key: 'id', label: 'Emp ID', width: 0.95 },
        { key: 'name', label: 'Employee Name', width: 1.85 },
        { key: 'designation', label: 'Designation', width: 1.3 },
        { key: 'department', label: 'Dept', width: 0.7 },
        { key: 'state', label: 'State / UT', width: 1.25 },
        { key: 'district', label: 'District', width: 1.25 },
        { key: 'phone', label: 'Mobile', width: 1.1 },
        { key: 'email', label: 'Email', width: 2.0 },
        { key: 'status', label: 'Status', width: 1.0, format: () => 'Not Checked In' }
      ],
      rows: report.absentees
    });

    pdfService.setPdfHeaders(res, `aiims_absentees_${report.date}.pdf`);
    res.send(pdfBuf);
  } catch (err) {
    const isProd = isProductionEnvironment();
    res.status(500).json({ success: false, error: isProd ? 'PDF export failed.' : err.message });
  }
});

// ---------------------------------------------------------------------------
// 12a-pdf. Admin: Export Attendance PDF (registered before /admin/attendance/:id)
// ---------------------------------------------------------------------------
router.get('/admin/attendance/export.pdf', requireAuthenticatedAdmin, async (req, res) => {
  try {
    const { employee_id, work_mode, status, state, district, team_id, search, sort_by, start_date, end_date } = req.query;
    const result = await getFilteredAttendanceRecords({
      employerId: req.employerId, employee_id, work_mode, status, state, district, team_id, search, sort_by
    });
    const rows = Array.isArray(result) ? result : (result.records || []);
    const sortLabel = sort_by === 'distance_asc'
      ? 'Shortest Distance First'
      : (sort_by === 'distance_desc' ? 'Longest Distance First' : null);

    const pdfBuf = pdfService.buildTablePdf({
      title: 'Verified Attendance Logs Report',
      subtitle: 'AIIMS CDER | Geolocation & Shift Verification Records',
      metadata: buildFilterMeta([
        { label: 'Search', value: search },
        { label: 'Status', value: status },
        { label: 'Mode', value: work_mode },
        { label: 'State', value: state },
        { label: 'District', value: district },
        { label: 'Sort', value: sortLabel },
        { label: 'From', value: start_date },
        { label: 'To', value: end_date }
      ]),
      columns: [
        { key: 'checkin_server_timestamp', label: 'Date', width: 0.85, format: (r) => formatPdfDate(r.checkin_server_timestamp || r.created_at) },
        { key: 'employee_id', label: 'Emp ID', width: 0.8 },
        { key: 'employee_name', label: 'Employee Name', width: 1.5 },
        { key: 'designation', label: 'Designation', width: 1.0 },
        { key: 'district', label: 'District / State', width: 1.35, format: (r) => [r.district, r.state].filter(Boolean).join(', ') || '-' },
        { key: 'work_mode', label: 'Mode', width: 0.75, format: (r) => (r.work_mode === 'TRAVEL' ? 'Travel' : (r.work_mode === 'FIELD_WORK' ? 'Field' : 'Office')) },
        { key: 'checkin_time', label: 'Check-In', width: 0.8, format: (r) => formatPdfTime(r.checkin_server_timestamp) },
        { key: 'checkout_time', label: 'Check-Out', width: 0.8, format: (r) => formatPdfTime(r.checkout_server_timestamp) },
        { key: 'checkin_checkout_distance_km', label: 'Dist (km)', width: 0.7, format: (r) => (r.checkin_checkout_distance_km != null ? `${Number(r.checkin_checkout_distance_km).toFixed(2)} km` : '-') },
        { key: 'net_working_seconds', label: 'Net Hrs', width: 0.65, format: (r) => (r.net_working_seconds != null ? `${(r.net_working_seconds / 3600).toFixed(2)}h` : '-') },
        { key: 'checkin_address', label: 'Location / Site', width: 1.85, format: (r) => r.field_site_notes || r.checkin_address || '-' },
        { key: 'attendance_status', label: 'Status', width: 0.85 }
      ],
      rows
    });

    const dateStr = pdfService.todayDateStr();
    pdfService.setPdfHeaders(res, `aiims_attendance_${dateStr}.pdf`);
    res.send(pdfBuf);
  } catch (err) {
    const isProd = isProductionEnvironment();
    res.status(500).json({ success: false, error: isProd ? 'PDF export failed.' : err.message });
  }
});

// ---------------------------------------------------------------------------
// 12b. Admin: Manual Trigger - Send Attendance Backup Email
// ---------------------------------------------------------------------------
router.post('/admin/attendance/send-backup-email', requireAuthenticatedAdmin, async (req, res) => {
  try {
    const { recipient_email } = req.body || {};
    const effectiveRecipient = recipient_email || emailService.getBackupRecipient();

    if (!effectiveRecipient) {
      return res.status(400).json({
        success: false,
        error: 'No recipient email specified. Please provide an email or configure BACKUP_EMAIL_RECIPIENT.'
      });
    }

    if (!emailService.isEmailConfigured()) {
      return res.status(503).json({
        success: false,
        error: 'SMTP email credentials are not configured on the server. Please set SMTP_USER and SMTP_PASS (e.g. Gmail App Password) in environment variables.'
      });
    }

    const result = await emailService.sendDailyAttendanceBackup({
      employerId: req.employerId,
      recipientEmail: effectiveRecipient
    });

    const clientIp  = req.headers['x-forwarded-for'] || req.socket.remoteAddress || '127.0.0.1';
    const userAgent = req.headers['user-agent'] || 'Unknown';
    attendanceService.logAudit(
      'ATTENDANCE_BACKUP_EMAILED',
      null,
      req.employerId,
      'EMAIL_BACKUP',
      'SUCCESS',
      { recipient: effectiveRecipient, recordCount: result.recordCount },
      clientIp,
      userAgent
    );

    res.json({
      success: true,
      message: result.message,
      recipient: result.recipient,
      recordCount: result.recordCount,
      filename: result.filename
    });
  } catch (err) {
    return handleApiError(res, req, err);
  }
});

// ---------------------------------------------------------------------------
// 12c. Automated Cron: Daily Attendance Backup Email
// ---------------------------------------------------------------------------
router.get('/cron/daily-attendance-backup', async (req, res) => {
  try {
    const cronSecret = process.env.CRON_SECRET;
    const authHeader = req.headers['authorization'];
    const querySecret = req.query.secret;

    if (cronSecret) {
      const isAuthorized = (authHeader === `Bearer ${cronSecret}`) || (querySecret === cronSecret);
      if (!isAuthorized) {
        return res.status(401).json({ success: false, error: 'Unauthorized cron request.' });
      }
    } else {
      // If CRON_SECRET is not set, reject in production to prevent unauthenticated resource exhaustion
      if (isProductionEnvironment()) {
        return res.status(401).json({
          success: false,
          error: 'Unauthorized: CRON_SECRET must be configured in environment variables to execute cron tasks.'
        });
      }
      // In dev/test, require administrator authentication
      const token = extractToken(req);
      if (!token) {
        return res.status(401).json({
          success: false,
          error: 'Authentication required. Provide CRON_SECRET or an authenticated administrator session.'
        });
      }
      const session = await sessionService.getSession(token);
      if (!session || session.session_type !== 'admin') {
        return res.status(403).json({ success: false, error: 'Forbidden: Administrator credentials required.' });
      }
    }

    if (!emailService.isEmailConfigured()) {
      console.warn('[Cron] Daily backup skipped: SMTP_USER / SMTP_PASS not configured.');
      return res.status(200).json({
        success: false,
        skipped: true,
        message: 'SMTP credentials not configured on the server. Please set SMTP_USER and SMTP_PASS.'
      });
    }

    const orgsRes = await query('SELECT id, name FROM organizations WHERE is_active = 1');
    const orgs = orgsRes.rows.length > 0 ? orgsRes.rows : [{ id: 'ORG-001', name: 'AIIMS' }];

    const results = [];
    for (const org of orgs) {
      try {
        const backupRes = await emailService.sendDailyAttendanceBackup({ employerId: org.id });
        results.push({ orgId: org.id, orgName: org.name, ...backupRes });
      } catch (backupErr) {
        console.error(`[Cron] Error backing up attendance for org ${org.id}:`, backupErr.message);
        results.push({ orgId: org.id, orgName: org.name, success: false, error: backupErr.message });
      }
    }

    res.json({
      success: true,
      timestamp: new Date().toISOString(),
      results
    });
  } catch (err) {
    return handleApiError(res, req, err);
  }
});

// ---------------------------------------------------------------------------
// 12d. Admin: Automated Daily & Weekly System Backup Management
// ---------------------------------------------------------------------------
router.get('/admin/backups', requireAuthenticatedAdmin, async (req, res) => {
  try {
    const backupService = require('../services/backup_service');
    const backups = await backupService.listBackups();
    res.json({ success: true, backups, data: { backups } });
  } catch (err) {
    return handleApiError(res, req, err);
  }
});

router.post('/admin/backups/trigger', requireAuthenticatedAdmin, async (req, res) => {
  try {
    const backupService = require('../services/backup_service');
    const { type = 'daily' } = req.body || {};
    if (!['daily', 'weekly', 'manual'].includes(type)) {
      return res.status(400).json({ success: false, error: "type must be 'daily', 'weekly', or 'manual'" });
    }

    const backupResult = await backupService.createBackup({ type, testRestore: true });
    res.json({
      success: true,
      message: `${type.toUpperCase()} backup package generated and verified successfully.`,
      backup: backupResult,
      data: { backup: backupResult }
    });
  } catch (err) {
    return handleApiError(res, req, err);
  }
});

router.get('/admin/backups/download/:id', requireAuthenticatedAdmin, async (req, res) => {
  try {
    const backupService = require('../services/backup_service');
    const backupId = req.params.id;
    const backup = await backupService.getBackupById(backupId);

    if (!backup || !backup.filepath || !fs.existsSync(backup.filepath)) {
      return res.status(404).json({ success: false, error: 'Backup archive not found.' });
    }

    const stat = fs.statSync(backup.filepath);
    res.setHeader('Content-Type', 'application/gzip');
    res.setHeader('Content-Disposition', `attachment; filename="${backup.filename}"`);
    res.setHeader('Content-Length', stat.size);
    if (backup.checksum_sha256) {
      res.setHeader('X-Backup-Checksum-SHA256', backup.checksum_sha256);
    }

    const fileStream = fs.createReadStream(backup.filepath);
    fileStream.pipe(res);
  } catch (err) {
    return handleApiError(res, req, err);
  }
});

// ---------------------------------------------------------------------------
// 12e. Cumulative Individual Timesheet Helper & CSV Generator
// ---------------------------------------------------------------------------
function formatSecToHhMm(totalSec) {
  if (totalSec == null || isNaN(totalSec) || totalSec <= 0) return '0h 00m';
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  return `${h}h ${String(m).padStart(2, '0')}m`;
}

function generateIndividualTimesheetCsv(employee, summary, records) {
  const lines = [];

  // Title & Metadata block
  lines.push(['CUMULATIVE INDIVIDUAL TIMESHEET REPORT'].map(escapeCsvCell).join(','));
  lines.push(['Report Generated At (UTC)', new Date().toISOString(), 'Organization', employee.employer_name || 'AIIMS'].map(escapeCsvCell).join(','));
  lines.push([]);

  // Employee Profile
  lines.push(['EMPLOYEE PROFILE'].map(escapeCsvCell).join(','));
  lines.push(['Employee ID', employee.id, 'Full Name', employee.name].map(escapeCsvCell).join(','));
  lines.push(['Department', employee.department || 'CDER', 'Designation', employee.designation || 'Staff'].map(escapeCsvCell).join(','));
  lines.push(['Email Address', employee.email || 'N/A', 'Contact Phone', employee.phone || 'N/A'].map(escapeCsvCell).join(','));
  lines.push(['Team / Unit', employee.team_name || 'Direct Assignment', 'State / District', `${employee.state || 'N/A'} / ${employee.district || 'N/A'}`].map(escapeCsvCell).join(','));
  lines.push([]);

  // Cumulative Metrics
  lines.push(['CUMULATIVE ATTENDANCE & WORKING HOURS SUMMARY'].map(escapeCsvCell).join(','));
  lines.push(['Total Shifts / Check-Ins', summary.totalRecords, 'Completed Shifts (With Check-Out)', summary.completedRecords].map(escapeCsvCell).join(','));
  lines.push(['Active / In-Progress Shifts', summary.inProgressRecords, 'Shift Completion Rate', summary.completionRate + '%'].map(escapeCsvCell).join(','));
  lines.push(['Total Net Working Hours (Dec)', Number(summary.totalNetWorkingHours || 0).toFixed(2) + ' hrs', 'Total Net Working Time (HH:MM)', summary.totalNetWorkingFormatted].map(escapeCsvCell).join(','));
  lines.push(['Average Working Hours / Shift', Number(summary.avgWorkingHoursPerShift || 0).toFixed(2) + ' hrs/shift', 'Average Working Time / Shift (HH:MM)', summary.avgWorkingFormatted].map(escapeCsvCell).join(','));
  lines.push(['Standard Shift Target', `${Number(summary.targetShiftHours || 8.0).toFixed(1)} hrs/shift`, 'Total Expected Hours', `${Number(summary.totalExpectedHours || 0).toFixed(2)} hrs`].map(escapeCsvCell).join(','));
  lines.push(['Cumulative Hours Balance', `${Number(summary.hoursBalance || 0) >= 0 ? '+' : ''}${Number(summary.hoursBalance || 0).toFixed(2)} hrs (${summary.hoursBalanceStatus || 'BALANCED'})`, 'Comp-Off Credits Earned', `${summary.totalCompOffEarned || 0} Days`].map(escapeCsvCell).join(','));
  lines.push(['Total Gross Working Hours (Dec)', Number(summary.totalGrossWorkingHours || 0).toFixed(2) + ' hrs', 'Total Gross Working Time (HH:MM)', summary.totalGrossWorkingFormatted].map(escapeCsvCell).join(','));
  lines.push(['Total Break Duration (Minutes)', summary.totalBreakMinutes + ' mins', 'Total Break Duration (Hours)', Number(summary.totalBreakHours || 0).toFixed(2) + ' hrs'].map(escapeCsvCell).join(','));
  lines.push(['Total Overtime Hours (Dec)', Number(summary.totalOvertimeHours || 0).toFixed(2) + ' hrs', 'Total Overtime Time (HH:MM)', summary.totalOvertimeFormatted].map(escapeCsvCell).join(','));
  lines.push(['First Check-In Date', summary.firstRecordDate || 'N/A', 'Latest Check-In Date', summary.lastRecordDate || 'N/A'].map(escapeCsvCell).join(','));
  lines.push([]);

  // Itemized Session Log
  lines.push(['ITEMIZED CHECK-IN & CHECK-OUT ATTENDANCE LOG'].map(escapeCsvCell).join(','));
  const headers = [
    'Shift ID', 'Date', 'Day of Week',
    'Location Type', 'Hotel / Stay Name', 'Hotel Room', 'Hotel Contact Phone',
    'Check-In Time', 'Check-In Server Timestamp (UTC)', 'Check-In Address', 'Check-In Coordinates', 'Exact Google Maps URL', 'Check-In Accuracy (m)',
    'Check-Out Time', 'Check-Out Server Timestamp (UTC)', 'Check-Out Address', 'Check-Out Coordinates', 'Check-Out Accuracy (m)',
    'Attendance Status', 'Work Mode', 'Holiday / Sunday Duty', 'Holiday Name', 'Comp-Off Credit (+1)',
    'Net Working Time (HH:MM)', 'Net Working Hours (Dec)', 'Shift Variance vs Target (Dec)', 'Gross Working Time (HH:MM)', 'Gross Working Hours (Dec)',
    'Break Duration (Mins)', 'Overtime (HH:MM)', 'Overtime Hours (Dec)',
    'Field Site Notes', 'Check-In Photo URL', 'Check-Out Photo URL'
  ];
  lines.push(headers.map(escapeCsvCell).join(','));

  const daysOfWeek = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

  for (const r of records) {
    const dIn = r.checkin_server_timestamp ? new Date(r.checkin_server_timestamp) : null;
    const dateStr = dIn ? dIn.toISOString().split('T')[0] : '';
    const dayStr = dIn ? daysOfWeek[dIn.getUTCDay()] : '';
    const checkinTimeStr = dIn ? dIn.toLocaleTimeString('en-US', { hour12: false }) : '';

    const dOut = r.checkout_server_timestamp ? new Date(r.checkout_server_timestamp) : null;
    const checkoutTimeStr = dOut ? dOut.toLocaleTimeString('en-US', { hour12: false }) : (r.checkout_server_timestamp ? '' : 'In Progress');

    const checkinCoords = (r.checkin_lat != null && r.checkin_lng != null) ? `${Number(r.checkin_lat).toFixed(6)}, ${Number(r.checkin_lng).toFixed(6)}` : '';
    const checkoutCoords = (r.checkout_lat != null && r.checkout_lng != null) ? `${Number(r.checkout_lat).toFixed(6)}, ${Number(r.checkout_lng).toFixed(6)}` : '';
    const exactMapUrl = r.exact_coordinates_url || (r.checkin_lat != null && r.checkin_lng != null ? `https://www.google.com/maps?q=${Number(r.checkin_lat).toFixed(6)},${Number(r.checkin_lng).toFixed(6)}` : '');
    const locationTypeLabel = r.punch_location_type === 'HOTEL_STAY' ? 'Hotel / Stay' : (r.work_mode === 'TRAVEL' ? 'Official Transit' : 'Active Field Site');

    lines.push([
      r.id,
      dateStr,
      dayStr,
      locationTypeLabel,
      r.hotel_name || '',
      r.hotel_room || '',
      r.hotel_phone || '',
      checkinTimeStr,
      r.checkin_server_timestamp || '',
      r.checkin_address || '',
      checkinCoords,
      exactMapUrl,
      r.checkin_accuracy != null ? Number(r.checkin_accuracy).toFixed(1) : '',
      checkoutTimeStr,
      r.checkout_server_timestamp || '',
      r.checkout_address || '',
      checkoutCoords,
      r.checkout_accuracy != null ? Number(r.checkout_accuracy).toFixed(1) : '',
      r.attendance_status || '',
      r.work_mode === 'TRAVEL' ? 'Official Travel' : (r.work_mode === 'FIELD_WORK' ? 'Field Work' : 'Office Duty'),
      r.is_holiday_work ? 'Yes' : 'No',
      r.holiday_name || '',
      r.compoff_earned ? '1 Comp-Off' : '0',
      formatSecToHhMm(r.net_working_seconds),
      r.net_working_seconds != null ? (r.net_working_seconds / 3600).toFixed(2) : '0.00',
      r.shift_variance_hours != null ? (r.shift_variance_hours >= 0 ? `+${r.shift_variance_hours.toFixed(2)}` : r.shift_variance_hours.toFixed(2)) : '0.00',
      formatSecToHhMm(r.gross_working_seconds),
      r.gross_working_seconds != null ? (r.gross_working_seconds / 3600).toFixed(2) : '0.00',
      r.break_seconds != null ? Math.round(r.break_seconds / 60) : '0',
      formatSecToHhMm(r.overtime_seconds),
      r.overtime_seconds != null ? (r.overtime_seconds / 3600).toFixed(2) : '0.00',
      r.field_site_notes || '',
      r.checkin_photo || '',
      r.checkout_photo || ''
    ].map(escapeCsvCell).join(','));
  }

  return '\uFEFF' + lines.join('\r\n');
}

// ---------------------------------------------------------------------------
// 12e. Admin: Cumulative Individual Timesheet JSON
// ---------------------------------------------------------------------------
router.get('/admin/employees/:id/timesheet', requireAuthenticatedAdmin, async (req, res) => {
  try {
    const employerId = req.employerId;
    const empId = req.params.id;

    const empRes = await query(
      `SELECT e.id, e.employer_id, e.name, e.email, e.phone, e.department, e.designation, e.is_admin, e.is_active,
              e.team_id, e.state, e.district, e.created_at,
              COALESCE(t.name, 'Unassigned') AS team_name,
              o.name AS employer_name
       FROM employees e
       LEFT JOIN teams t ON e.team_id = t.id
       JOIN organizations o ON e.employer_id = o.id
       WHERE e.id = $1 AND e.employer_id = $2`,
      [empId, employerId]
    );
    const employee = empRes.rows[0];
    if (!employee) {
      return res.status(404).json({ success: false, error: 'Employee not found for this organization.' });
    }

    const { start_date, end_date, status } = req.query;
    const params = [employerId, empId];
    let sql = `
      SELECT a.*,
             COALESCE(a.state, e.state, t.state) AS state,
             COALESCE(a.district, e.district, t.district) AS district,
             COALESCE(t.name, 'Direct Assignment') AS team_name
      FROM attendance a
      JOIN employees e ON a.employee_id = e.id
      LEFT JOIN teams t ON t.id = COALESCE(a.team_id, e.team_id)
      WHERE a.employer_id = $1 AND a.employee_id = $2
    `;

    if (status && status !== 'ALL') {
      params.push(status);
      sql += ` AND a.attendance_status = $${params.length}`;
    }
    if (start_date) {
      params.push(`${start_date}T00:00:00.000Z`);
      sql += ` AND (a.checkin_server_timestamp >= $${params.length} OR a.created_at >= $${params.length})`;
    }
    if (end_date) {
      params.push(`${end_date}T23:59:59.999Z`);
      sql += ` AND (a.checkin_server_timestamp <= $${params.length} OR a.created_at <= $${params.length})`;
    }

    sql += ' ORDER BY a.checkin_server_timestamp DESC, a.created_at DESC';

    const recordsRes = await query(sql, params);
    const rows = recordsRes.rows;

    if (storageService.isStorageConfigured()) {
      for (const r of rows) {
        if (r.checkin_photo && !r.checkin_photo.startsWith('/uploads/')) {
          r.checkin_photo = await storageService.resolvePhotoUrl(r.checkin_photo);
        }
        if (r.checkout_photo && !r.checkout_photo.startsWith('/uploads/')) {
          r.checkout_photo = await storageService.resolvePhotoUrl(r.checkout_photo);
        }
      }
    }

    const holidaysMap = await getOrganizationHolidaysMap(employerId);
    const orgRes = await query('SELECT shift_hours FROM organizations WHERE id = $1', [employerId]);
    const shiftTargetHours = (orgRes.rows.length > 0 && orgRes.rows[0].shift_hours) ? parseFloat(orgRes.rows[0].shift_hours) : 8.0;

    let totalCompOffEarned = 0;
    for (const r of rows) {
      const dIn = r.checkin_server_timestamp ? new Date(r.checkin_server_timestamp) : (r.created_at ? new Date(r.created_at) : null);
      const dStr = dIn ? dIn.toISOString().split('T')[0] : '';
      const isSunday = dIn ? dIn.getUTCDay() === 0 : false;
      const hInfo = holidaysMap.get(dStr);

      r.is_holiday_work = Boolean(isSunday || hInfo);
      r.holiday_name = hInfo ? hInfo.name : (isSunday ? 'Sunday / Weekly Off' : null);
      r.holiday_type = hInfo ? hInfo.holiday_type : (isSunday ? 'WEEKLY_OFF' : null);
      r.compoff_earned = r.is_holiday_work ? 1 : 0;
      if (r.compoff_earned > 0) totalCompOffEarned++;

      const netH = r.net_working_seconds != null ? (r.net_working_seconds / 3600) : 0;
      r.shift_variance_hours = Number((netH - shiftTargetHours).toFixed(2));
      r.shift_target_hours = shiftTargetHours;
    }

    const totalRecords = rows.length;
    const completedRecords = rows.filter(r => r.checkout_server_timestamp != null).length;
    const inProgressRecords = totalRecords - completedRecords;

    const totalNetWorkingSeconds = rows.reduce((acc, r) => acc + (Number(r.net_working_seconds) || 0), 0);
    const totalGrossWorkingSeconds = rows.reduce((acc, r) => acc + (Number(r.gross_working_seconds) || 0), 0);
    const totalBreakSeconds = rows.reduce((acc, r) => acc + (Number(r.break_seconds) || 0), 0);
    const totalOvertimeSeconds = rows.reduce((acc, r) => acc + (Number(r.overtime_seconds) || 0), 0);

    const totalNetWorkingHours = Number((totalNetWorkingSeconds / 3600).toFixed(2));
    const totalGrossWorkingHours = Number((totalGrossWorkingSeconds / 3600).toFixed(2));
    const totalBreakMinutes = Math.round(totalBreakSeconds / 60);
    const totalBreakHours = Number((totalBreakSeconds / 3600).toFixed(2));
    const totalOvertimeHours = Number((totalOvertimeSeconds / 3600).toFixed(2));

    const avgDenominator = completedRecords > 0 ? completedRecords : (totalRecords > 0 ? totalRecords : 1);
    const avgWorkingSecondsPerShift = Math.round(totalNetWorkingSeconds / avgDenominator);
    const avgWorkingHoursPerShift = Number((totalNetWorkingSeconds / avgDenominator / 3600).toFixed(2));

    const totalExpectedHours = Number((completedRecords * shiftTargetHours).toFixed(2));
    const hoursBalance = Number((totalNetWorkingHours - totalExpectedHours).toFixed(2));
    let hoursBalanceStatus = 'BALANCED';
    if (hoursBalance > 0.1) hoursBalanceStatus = 'SURPLUS';
    else if (hoursBalance < -0.1) hoursBalanceStatus = 'DEFICIT';

    const completionRate = totalRecords > 0 ? Math.round((completedRecords / totalRecords) * 100) : 0;

    const summary = {
      totalRecords,
      completedRecords,
      inProgressRecords,
      totalNetWorkingSeconds,
      totalNetWorkingHours,
      totalNetWorkingFormatted: formatSecToHhMm(totalNetWorkingSeconds),
      avgWorkingSecondsPerShift,
      avgWorkingHoursPerShift,
      avgWorkingFormatted: formatSecToHhMm(avgWorkingSecondsPerShift),
      targetShiftHours: shiftTargetHours,
      totalExpectedHours,
      hoursBalance,
      hoursBalanceStatus,
      totalCompOffEarned,
      totalGrossWorkingSeconds,
      totalGrossWorkingHours,
      totalGrossWorkingFormatted: formatSecToHhMm(totalGrossWorkingSeconds),
      totalBreakSeconds,
      totalBreakMinutes,
      totalBreakHours,
      totalBreakFormatted: formatSecToHhMm(totalBreakSeconds),
      totalOvertimeSeconds,
      totalOvertimeHours,
      totalOvertimeFormatted: formatSecToHhMm(totalOvertimeSeconds),
      completionRate,
      firstRecordDate: rows.length > 0 && rows[rows.length - 1].checkin_server_timestamp ? rows[rows.length - 1].checkin_server_timestamp.split('T')[0] : null,
      lastRecordDate: rows.length > 0 && rows[0].checkin_server_timestamp ? rows[0].checkin_server_timestamp.split('T')[0] : null
    };

    res.json({
      success: true,
      employee,
      summary,
      records: rows
    });
  } catch (err) {
    return handleApiError(res, req, err);
  }
});

// ---------------------------------------------------------------------------
// 12f. Admin: Export Individual Timesheet (.CSV)
// ---------------------------------------------------------------------------
router.get('/admin/employees/:id/timesheet/export.csv', requireAuthenticatedAdmin, async (req, res) => {
  try {
    const employerId = req.employerId;
    const empId = req.params.id;

    const empRes = await query(
      `SELECT e.id, e.employer_id, e.name, e.email, e.phone, e.department, e.designation, e.is_admin, e.is_active,
              e.team_id, e.state, e.district, e.created_at,
              COALESCE(t.name, 'Unassigned') AS team_name,
              o.name AS employer_name
       FROM employees e
       LEFT JOIN teams t ON e.team_id = t.id
       JOIN organizations o ON e.employer_id = o.id
       WHERE e.id = $1 AND e.employer_id = $2`,
      [empId, employerId]
    );
    const employee = empRes.rows[0];
    if (!employee) {
      return res.status(404).json({ success: false, error: 'Employee not found.' });
    }

    const { start_date, end_date, status } = req.query;
    const params = [employerId, empId];
    let sql = `
      SELECT a.*,
             COALESCE(a.state, e.state, t.state) AS state,
             COALESCE(a.district, e.district, t.district) AS district,
             COALESCE(t.name, 'Direct Assignment') AS team_name
      FROM attendance a
      JOIN employees e ON a.employee_id = e.id
      LEFT JOIN teams t ON t.id = COALESCE(a.team_id, e.team_id)
      WHERE a.employer_id = $1 AND a.employee_id = $2
    `;

    if (status && status !== 'ALL') {
      params.push(status);
      sql += ` AND a.attendance_status = $${params.length}`;
    }
    if (start_date) {
      params.push(`${start_date}T00:00:00.000Z`);
      sql += ` AND (a.checkin_server_timestamp >= $${params.length} OR a.created_at >= $${params.length})`;
    }
    if (end_date) {
      params.push(`${end_date}T23:59:59.999Z`);
      sql += ` AND (a.checkin_server_timestamp <= $${params.length} OR a.created_at <= $${params.length})`;
    }

    sql += ' ORDER BY a.checkin_server_timestamp DESC, a.created_at DESC';

    const recordsRes = await query(sql, params);
    const rows = recordsRes.rows;

    if (storageService.isStorageConfigured()) {
      for (const r of rows) {
        if (r.checkin_photo && !r.checkin_photo.startsWith('/uploads/')) {
          r.checkin_photo = await storageService.resolvePhotoUrl(r.checkin_photo);
        }
        if (r.checkout_photo && !r.checkout_photo.startsWith('/uploads/')) {
          r.checkout_photo = await storageService.resolvePhotoUrl(r.checkout_photo);
        }
      }
    }

    const holidaysMap = await getOrganizationHolidaysMap(employerId);
    const orgRes = await query('SELECT shift_hours FROM organizations WHERE id = $1', [employerId]);
    const shiftTargetHours = (orgRes.rows.length > 0 && orgRes.rows[0].shift_hours) ? parseFloat(orgRes.rows[0].shift_hours) : 8.0;

    let totalCompOffEarned = 0;
    for (const r of rows) {
      const dIn = r.checkin_server_timestamp ? new Date(r.checkin_server_timestamp) : (r.created_at ? new Date(r.created_at) : null);
      const dStr = dIn ? dIn.toISOString().split('T')[0] : '';
      const isSunday = dIn ? dIn.getUTCDay() === 0 : false;
      const hInfo = holidaysMap.get(dStr);

      r.is_holiday_work = Boolean(isSunday || hInfo);
      r.holiday_name = hInfo ? hInfo.name : (isSunday ? 'Sunday / Weekly Off' : null);
      r.holiday_type = hInfo ? hInfo.holiday_type : (isSunday ? 'WEEKLY_OFF' : null);
      r.compoff_earned = r.is_holiday_work ? 1 : 0;
      if (r.compoff_earned > 0) totalCompOffEarned++;

      const netH = r.net_working_seconds != null ? (r.net_working_seconds / 3600) : 0;
      r.shift_variance_hours = Number((netH - shiftTargetHours).toFixed(2));
      r.shift_target_hours = shiftTargetHours;
    }

    const totalRecords = rows.length;
    const completedRecords = rows.filter(r => r.checkout_server_timestamp != null).length;
    const inProgressRecords = totalRecords - completedRecords;

    const totalNetWorkingSeconds = rows.reduce((acc, r) => acc + (Number(r.net_working_seconds) || 0), 0);
    const totalGrossWorkingSeconds = rows.reduce((acc, r) => acc + (Number(r.gross_working_seconds) || 0), 0);
    const totalBreakSeconds = rows.reduce((acc, r) => acc + (Number(r.break_seconds) || 0), 0);
    const totalOvertimeSeconds = rows.reduce((acc, r) => acc + (Number(r.overtime_seconds) || 0), 0);

    const totalNetWorkingHours = Number((totalNetWorkingSeconds / 3600).toFixed(2));
    const totalGrossWorkingHours = Number((totalGrossWorkingSeconds / 3600).toFixed(2));
    const totalBreakMinutes = Math.round(totalBreakSeconds / 60);
    const totalBreakHours = Number((totalBreakSeconds / 3600).toFixed(2));
    const totalOvertimeHours = Number((totalOvertimeSeconds / 3600).toFixed(2));

    const avgDenominator = completedRecords > 0 ? completedRecords : (totalRecords > 0 ? totalRecords : 1);
    const avgWorkingSecondsPerShift = Math.round(totalNetWorkingSeconds / avgDenominator);
    const avgWorkingHoursPerShift = Number((totalNetWorkingSeconds / avgDenominator / 3600).toFixed(2));

    const totalExpectedHours = Number((completedRecords * shiftTargetHours).toFixed(2));
    const hoursBalance = Number((totalNetWorkingHours - totalExpectedHours).toFixed(2));
    let hoursBalanceStatus = 'BALANCED';
    if (hoursBalance > 0.1) hoursBalanceStatus = 'SURPLUS';
    else if (hoursBalance < -0.1) hoursBalanceStatus = 'DEFICIT';

    const completionRate = totalRecords > 0 ? Math.round((completedRecords / totalRecords) * 100) : 0;

    const summary = {
      totalRecords,
      completedRecords,
      inProgressRecords,
      totalNetWorkingSeconds,
      totalNetWorkingHours,
      totalNetWorkingFormatted: formatSecToHhMm(totalNetWorkingSeconds),
      avgWorkingSecondsPerShift,
      avgWorkingHoursPerShift,
      avgWorkingFormatted: formatSecToHhMm(avgWorkingSecondsPerShift),
      targetShiftHours: shiftTargetHours,
      totalExpectedHours,
      hoursBalance,
      hoursBalanceStatus,
      totalCompOffEarned,
      totalGrossWorkingSeconds,
      totalGrossWorkingHours,
      totalGrossWorkingFormatted: formatSecToHhMm(totalGrossWorkingSeconds),
      totalBreakSeconds,
      totalBreakMinutes,
      totalBreakHours,
      totalBreakFormatted: formatSecToHhMm(totalBreakSeconds),
      totalOvertimeSeconds,
      totalOvertimeHours,
      totalOvertimeFormatted: formatSecToHhMm(totalOvertimeSeconds),
      completionRate,
      firstRecordDate: rows.length > 0 && rows[rows.length - 1].checkin_server_timestamp ? rows[rows.length - 1].checkin_server_timestamp.split('T')[0] : null,
      lastRecordDate: rows.length > 0 && rows[0].checkin_server_timestamp ? rows[0].checkin_server_timestamp.split('T')[0] : null
    };

    const csvData = generateIndividualTimesheetCsv(employee, summary, rows);
    const dateStr = new Date().toISOString().split('T')[0];
    const safeName = (employee.name || 'employee').replace(/[^a-zA-Z0-9_-]/g, '_');
    const filename = `timesheet_${safeName}_${empId}_${dateStr}.csv`;

    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.setHeader('Cache-Control', 'no-cache');
    res.send(csvData);
  } catch (err) {
    return handleApiError(res, req, err);
  }
});

// ---------------------------------------------------------------------------
// 12g. Admin: Organization Holidays Management
// ---------------------------------------------------------------------------
router.get('/admin/holidays', requireAuthenticatedAdmin, async (req, res) => {
  try {
    const employerId = req.employerId;
    const result = await query(
      `SELECT id, employer_id, holiday_date, name, holiday_type, created_at
       FROM organization_holidays
       WHERE employer_id = $1
       ORDER BY holiday_date ASC`,
      [employerId]
    );

    if (result.rows.length === 0) {
      const defaultHolidays = [
        { date: '2026-01-26', name: 'Republic Day', type: 'NATIONAL' },
        { date: '2026-03-04', name: 'Holi', type: 'GAZETTED' },
        { date: '2026-03-21', name: 'Id-ul-Fitr', type: 'GAZETTED' },
        { date: '2026-04-03', name: 'Good Friday', type: 'GAZETTED' },
        { date: '2026-04-14', name: 'Dr. B.R. Ambedkar Jayanti', type: 'GAZETTED' },
        { date: '2026-05-27', name: 'Id-ul-Zuha (Bakrid)', type: 'GAZETTED' },
        { date: '2026-08-15', name: 'Independence Day', type: 'NATIONAL' },
        { date: '2026-10-02', name: 'Mahatma Gandhi Jayanti', type: 'NATIONAL' },
        { date: '2026-10-20', name: 'Dussehra (Vijay Dashami)', type: 'GAZETTED' },
        { date: '2026-11-08', name: 'Diwali (Deepavali)', type: 'GAZETTED' },
        { date: '2026-12-25', name: 'Christmas Day', type: 'GAZETTED' }
      ];
      for (const h of defaultHolidays) {
        const hId = `HOL-${employerId}-${h.date}`;
        await query(
          `INSERT INTO organization_holidays (id, employer_id, holiday_date, name, holiday_type)
           VALUES ($1, $2, $3, $4, $5)
           ON CONFLICT (employer_id, holiday_date) DO NOTHING`,
          [hId, employerId, h.date, h.name, h.type]
        );
      }
      const refetched = await query(
        `SELECT id, employer_id, holiday_date, name, holiday_type, created_at
         FROM organization_holidays
         WHERE employer_id = $1
         ORDER BY holiday_date ASC`,
        [employerId]
      );
      return res.json({ success: true, holidays: refetched.rows });
    }

    res.json({ success: true, holidays: result.rows });
  } catch (err) {
    return handleApiError(res, req, err);
  }
});

router.post('/admin/holidays', requireAuthenticatedAdmin, async (req, res) => {
  try {
    const employerId = req.employerId;
    const { holiday_date, name, holiday_type } = req.body;

    if (!holiday_date || !name) {
      return res.status(400).json({ success: false, error: 'Holiday date and name are required.' });
    }

    const dStr = String(holiday_date).trim().split('T')[0];
    const hId = `HOL-${employerId}-${dStr}-${Date.now().toString(36)}`;
    const hType = holiday_type || 'GAZETTED';

    await query(
      `INSERT INTO organization_holidays (id, employer_id, holiday_date, name, holiday_type)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (employer_id, holiday_date) DO UPDATE
       SET name = EXCLUDED.name, holiday_type = EXCLUDED.holiday_type`,
      [hId, employerId, dStr, String(name).trim(), hType]
    );

    res.json({ success: true, message: 'Holiday saved successfully.' });
  } catch (err) {
    return handleApiError(res, req, err);
  }
});

router.delete('/admin/holidays/:id', requireAuthenticatedAdmin, async (req, res) => {
  try {
    const employerId = req.employerId;
    const hId = req.params.id;

    await query(
      'DELETE FROM organization_holidays WHERE id = $1 AND employer_id = $2',
      [hId, employerId]
    );

    res.json({ success: true, message: 'Holiday deleted successfully.' });
  } catch (err) {
    return handleApiError(res, req, err);
  }
});

// ---------------------------------------------------------------------------
// 12f. Admin: Leave Management & Unmarked Field Personnel
// ---------------------------------------------------------------------------
router.get('/admin/leaves', requireAuthenticatedAdmin, async (req, res) => {
  try {
    const employerId = req.employerId;
    let targetDate = req.query.date ? String(req.query.date).trim().split('T')[0] : '';
    if (!targetDate) {
      targetDate = attendanceService.getLocalDateString(new Date(), 'Asia/Kolkata');
    }

    // Ensure employee_leaves table exists
    await query(`
      CREATE TABLE IF NOT EXISTS employee_leaves (
        id TEXT PRIMARY KEY,
        employer_id TEXT NOT NULL,
        employee_id TEXT NOT NULL,
        leave_date DATE NOT NULL,
        leave_type TEXT NOT NULL DEFAULT 'UNMARKED_ABSENCE',
        status TEXT NOT NULL DEFAULT 'PENDING',
        reason TEXT,
        applied_by TEXT DEFAULT 'SYSTEM_ABSENCE',
        admin_remarks TEXT,
        regularized_attendance_id TEXT,
        created_at TIMESTAMPTZ DEFAULT NOW(),
        updated_at TIMESTAMPTZ DEFAULT NOW(),
        UNIQUE(employer_id, employee_id, leave_date)
      )
    `).catch(() => {});

    // 1. Fetch all active field staff
    const employeesRes = await query(
      `SELECT e.id, e.name, e.email, e.phone, e.department, e.designation,
              e.team_id, e.state, e.district,
              COALESCE(t.name, 'Direct Assignment') AS team_name
       FROM employees e
       LEFT JOIN teams t ON e.team_id = t.id
       WHERE e.employer_id = $1 AND e.is_active = 1
       ORDER BY e.name ASC`,
      [employerId]
    );
    const allEmployees = employeesRes.rows.map(normalizeNameFields);

    // 2. Fetch all attendance records on this date
    const attendanceRes = await query(
      `SELECT a.*, e.name AS employee_name
       FROM attendance a
       JOIN employees e ON a.employee_id = e.id
       WHERE a.employer_id = $1
         AND (
           (a.checkin_server_timestamp IS NOT NULL AND a.checkin_server_timestamp::text LIKE $2)
           OR (a.created_at::text LIKE $2)
         )`,
      [employerId, `${targetDate}%`]
    );
    const attendanceMap = new Map();
    for (const att of attendanceRes.rows) {
      attendanceMap.set(att.employee_id, att);
    }

    // 3. Fetch all recorded leaves on this date
    const leavesRes = await query(
      `SELECT l.*, e.name AS employee_name, e.department, e.designation, e.phone,
              COALESCE(t.name, 'Direct Assignment') AS team_name,
              COALESCE(e.state, t.state) AS state,
              COALESCE(e.district, t.district) AS district
       FROM employee_leaves l
       JOIN employees e ON l.employee_id = e.id
       LEFT JOIN teams t ON e.team_id = t.id
       WHERE l.employer_id = $1 AND (l.leave_date = $2::date OR l.leave_date::text = $2)
       ORDER BY l.created_at DESC`,
      [employerId, targetDate]
    );
    const leaves = leavesRes.rows.map(normalizeNameFields);
    const leaveMap = new Map();
    for (const lev of leaves) {
      leaveMap.set(lev.employee_id, lev);
    }

    // 4. Classify each employee
    const unmarkedEmployees = [];
    let presentCount = 0;
    let regularizedCount = 0;

    for (const emp of allEmployees) {
      const att = attendanceMap.get(emp.id);
      const lev = leaveMap.get(emp.id);

      if (att) {
        if (att.is_regularized) regularizedCount++;
        else presentCount++;
      } else {
        // Person has not marked check-in / check-out
        unmarkedEmployees.push({
          ...emp,
          has_checkin: false,
          has_checkout: false,
          attendance_id: null,
          unmarked_status: 'NO_PUNCH',
          unmarked_label: 'No Punch Recorded',
          is_recorded_on_leave: Boolean(lev),
          leave_id: lev ? lev.id : null,
          leave_type: lev ? lev.leave_type : null,
          leave_status: lev ? lev.status : null,
          leave_reason: lev ? lev.reason : null
        });
      }
    }

    // Also check if any employee checked in but has missing checkout
    for (const att of attendanceRes.rows) {
      if (att.attendance_status === 'CHECKED_IN' && !att.checkout_server_timestamp) {
        const existingUnmarked = unmarkedEmployees.find(u => u.id === att.employee_id);
        if (!existingUnmarked) {
          const emp = allEmployees.find(e => e.id === att.employee_id);
          if (emp) {
            const lev = leaveMap.get(emp.id);
            unmarkedEmployees.push({
              ...emp,
              has_checkin: true,
              has_checkout: false,
              attendance_id: att.id,
              unmarked_status: 'MISSING_CHECKOUT',
              unmarked_label: 'Checked In Only (Missing Checkout)',
              is_recorded_on_leave: Boolean(lev),
              leave_id: lev ? lev.id : null,
              leave_type: lev ? lev.leave_type : null,
              leave_status: lev ? lev.status : null,
              leave_reason: lev ? lev.reason : null
            });
          }
        }
      }
    }

    const metrics = {
      targetDate,
      totalFieldEmployees: allEmployees.length,
      presentCount,
      unmarkedCount: unmarkedEmployees.length,
      onLeaveCount: leaves.filter(l => l.status !== 'REGULARIZED').length,
      regularizedCount
    };

    res.json({
      success: true,
      targetDate,
      metrics,
      unmarkedEmployees,
      leaves
    });
  } catch (err) {
    return handleApiError(res, req, err);
  }
});

// Sync / Add all unmarked field workers to the leave list
router.post('/admin/leaves/sync-unmarked', requireAuthenticatedAdmin, async (req, res) => {
  try {
    const employerId = req.employerId;
    let targetDate = req.body?.date ? String(req.body.date).trim().split('T')[0] : '';
    if (!targetDate) {
      targetDate = attendanceService.getLocalDateString(new Date(), 'Asia/Kolkata');
    }

    const defaultLeaveType = req.body?.leave_type || 'UNMARKED_ABSENCE';
    const defaultReason = req.body?.reason || 'Field Duty: Unmarked Check-In/Check-Out';

    // 1. Get active employees
    const employeesRes = await query(
      'SELECT id, name FROM employees WHERE employer_id = $1 AND is_active = 1',
      [employerId]
    );

    // 2. Get attendance records on this date
    const attRes = await query(
      `SELECT employee_id FROM attendance 
       WHERE employer_id = $1 
         AND (
           (checkin_server_timestamp IS NOT NULL AND checkin_server_timestamp::text LIKE $2)
           OR (created_at::text LIKE $2)
         )
         AND attendance_status = 'COMPLETED'`,
      [employerId, `${targetDate}%`]
    );
    const presentEmpIds = new Set(attRes.rows.map(r => r.employee_id));

    // 3. Get existing leaves for this date
    const levRes = await query(
      `SELECT employee_id FROM employee_leaves 
       WHERE employer_id = $1 AND (leave_date = $2::date OR leave_date::text = $2)`,
      [employerId, targetDate]
    );
    const existingLeaveEmpIds = new Set(levRes.rows.map(r => r.employee_id));

    let addedCount = 0;
    for (const emp of employeesRes.rows) {
      if (!presentEmpIds.has(emp.id) && !existingLeaveEmpIds.has(emp.id)) {
        const leaveId = `LEV-${employerId}-${emp.id}-${targetDate.replace(/-/g, '')}-${Date.now().toString(36)}`;
        await query(
          `INSERT INTO employee_leaves 
             (id, employer_id, employee_id, leave_date, leave_type, status, reason, applied_by, created_at, updated_at)
           VALUES ($1, $2, $3, $4, $5, 'PENDING', $6, 'SYSTEM_ABSENCE', NOW(), NOW())
           ON CONFLICT (employer_id, employee_id, leave_date) DO NOTHING`,
          [leaveId, employerId, emp.id, targetDate, defaultLeaveType, defaultReason]
        );
        addedCount++;
      }
    }

    attendanceService.logAudit(
      'LEAVES_BATCH_SYNCED_UNMARKED',
      null,
      employerId,
      'BATCH_LEAVE_ADD',
      'SUCCESS',
      { date: targetDate, addedCount },
      req.headers['x-forwarded-for'] || req.socket.remoteAddress || '127.0.0.1',
      req.headers['user-agent'] || 'Unknown'
    );

    res.json({
      success: true,
      addedCount,
      targetDate,
      message: `Successfully added ${addedCount} unmarked field workers to the leave list for ${targetDate}.`
    });
  } catch (err) {
    return handleApiError(res, req, err);
  }
});

// Add single leave entry
router.post('/admin/leaves', requireAuthenticatedAdmin, async (req, res) => {
  try {
    const employerId = req.employerId;
    const { employee_id, leave_date, leave_type, status, reason, admin_remarks } = req.body;

    if (!employee_id || !leave_date) {
      return res.status(400).json({ success: false, error: 'Employee ID and leave date are required.' });
    }

    const dStr = String(leave_date).trim().split('T')[0];
    const lType = leave_type || 'CASUAL_LEAVE';
    const lStatus = status || 'APPROVED';
    const leaveId = `LEV-${employerId}-${employee_id}-${dStr.replace(/-/g, '')}-${Date.now().toString(36)}`;

    await query(
      `INSERT INTO employee_leaves 
         (id, employer_id, employee_id, leave_date, leave_type, status, reason, applied_by, admin_remarks, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'ADMIN', $8, NOW(), NOW())
       ON CONFLICT (employer_id, employee_id, leave_date) DO UPDATE
       SET leave_type = EXCLUDED.leave_type,
           status = EXCLUDED.status,
           reason = COALESCE(EXCLUDED.reason, employee_leaves.reason),
           admin_remarks = COALESCE(EXCLUDED.admin_remarks, employee_leaves.admin_remarks),
           updated_at = NOW()`,
      [leaveId, employerId, employee_id, dStr, lType, lStatus, reason || null, admin_remarks || null]
    );

    res.json({ success: true, message: 'Leave record recorded successfully.' });
  } catch (err) {
    return handleApiError(res, req, err);
  }
});

// Update leave entry
router.put('/admin/leaves/:id', requireAuthenticatedAdmin, async (req, res) => {
  try {
    const employerId = req.employerId;
    const leaveId = req.params.id;
    const { leave_type, status, reason, admin_remarks } = req.body;

    await query(
      `UPDATE employee_leaves
       SET leave_type = COALESCE($1, leave_type),
           status = COALESCE($2, status),
           reason = COALESCE($3, reason),
           admin_remarks = COALESCE($4, admin_remarks),
           updated_at = NOW()
       WHERE id = $5 AND employer_id = $6`,
      [leave_type || null, status || null, reason || null, admin_remarks || null, leaveId, employerId]
    );

    res.json({ success: true, message: 'Leave record updated successfully.' });
  } catch (err) {
    return handleApiError(res, req, err);
  }
});

// Delete leave entry
router.delete('/admin/leaves/:id', requireAuthenticatedAdmin, async (req, res) => {
  try {
    const employerId = req.employerId;
    const leaveId = req.params.id;

    await query(
      'DELETE FROM employee_leaves WHERE id = $1 AND employer_id = $2',
      [leaveId, employerId]
    );

    res.json({ success: true, message: 'Leave record removed.' });
  } catch (err) {
    return handleApiError(res, req, err);
  }
});

// Alter & Regularize Attendance (Core User Feature)
router.post('/admin/attendance/alter', requireAuthenticatedAdmin, async (req, res) => {
  try {
    const employerId = req.employerId;
    const {
      employee_id,
      date,
      checkin_time,
      checkout_time,
      work_mode,
      state,
      district,
      field_site_notes,
      alteration_reason,
      attendance_status,
      leave_id,
      attendance_id
    } = req.body;

    if (!employee_id || !date) {
      return res.status(400).json({ success: false, error: 'Employee ID and attendance date are required.' });
    }
    if (!alteration_reason || !String(alteration_reason).trim()) {
      return res.status(400).json({ success: false, error: 'Alteration reason is mandatory for audit compliance.' });
    }

    // Verify employee
    const empRes = await query('SELECT * FROM employees WHERE id = $1 AND employer_id = $2', [employee_id, employerId]);
    const employee = empRes.rows[0];
    if (!employee) {
      return res.status(404).json({ success: false, error: 'Employee not found.' });
    }

    // Verify organization
    const orgRes = await query('SELECT * FROM organizations WHERE id = $1', [employerId]);
    const org = orgRes.rows[0];
    const shiftTargetHours = (org && org.shift_hours) ? parseFloat(org.shift_hours) : 8.0;

    const dateStr = String(date).trim().split('T')[0];
    const inTime = checkin_time || '09:00';
    const outTime = checkout_time || '17:30';

    // Construct timestamps
    const checkinIso = `${dateStr}T${inTime.length === 5 ? inTime + ':00' : inTime}.000Z`;
    const checkoutIso = `${dateStr}T${outTime.length === 5 ? outTime + ':00' : outTime}.000Z`;

    const checkinMs = new Date(checkinIso).getTime();
    const checkoutMs = new Date(checkoutIso).getTime();
    let netWorkingSeconds = 0;
    if (checkoutMs > checkinMs) {
      netWorkingSeconds = Math.round((checkoutMs - checkinMs) / 1000);
    } else {
      netWorkingSeconds = Math.round(shiftTargetHours * 3600);
    }

    const overtimeSeconds = Math.max(0, netWorkingSeconds - Math.round(shiftTargetHours * 3600));
    const effectiveStatus = attendance_status || 'COMPLETED';
    const effectiveMode = (work_mode === 'TRAVEL' || work_mode === 'FIELD_WORK') ? work_mode : 'FIELD_WORK';
    const finalState = state || employee.state || null;
    const finalDistrict = district || employee.district || null;
    const siteNotes = field_site_notes || `Field regularized attendance (${alteration_reason})`;
    const adminUser = req.adminUsername || 'aiims_admin';

    let targetAttendanceId = attendance_id || null;

    // Check if attendance already exists for this employee on this date
    if (!targetAttendanceId) {
      const existingAttRes = await query(
        `SELECT id FROM attendance 
         WHERE employer_id = $1 AND employee_id = $2 
           AND (
             (checkin_server_timestamp IS NOT NULL AND checkin_server_timestamp::text LIKE $3)
             OR (created_at::text LIKE $3)
           )
         LIMIT 1`,
        [employerId, employee_id, `${dateStr}%`]
      );
      if (existingAttRes.rows.length > 0) {
        targetAttendanceId = existingAttRes.rows[0].id;
      }
    }

    if (targetAttendanceId) {
      // UPDATE existing attendance record
      await query(
        `UPDATE attendance SET
           attendance_status = $1,
           checkin_server_timestamp = $2,
           checkout_server_timestamp = $3,
           gross_working_seconds = $4,
           break_seconds = 0,
           net_working_seconds = $4,
           overtime_seconds = $5,
           work_mode = $6,
           field_site_notes = $7,
           state = $8,
           district = $9,
           location_place_name = 'Admin Altered / Regularized',
           is_regularized = 1,
           regularized_by = $10,
           regularization_notes = $11,
           updated_at = NOW()
         WHERE id = $12 AND employer_id = $13`,
        [
          effectiveStatus,
          checkinIso,
          checkoutIso,
          netWorkingSeconds,
          overtimeSeconds,
          effectiveMode,
          siteNotes,
          finalState,
          finalDistrict,
          adminUser,
          alteration_reason,
          targetAttendanceId,
          employerId
        ]
      );
    } else {
      // INSERT new regularized attendance record
      targetAttendanceId = `ATT-REG-${employee_id}-${dateStr.replace(/-/g, '')}-${Date.now().toString(36)}`;
      const officeLat = org ? parseFloat(org.office_lat || '28.5672') : 28.5672;
      const officeLng = org ? parseFloat(org.office_lng || '77.2100') : 77.2100;

      await query(
        `INSERT INTO attendance (
           id, employee_id, employer_id, attendance_status,
           checkin_photo, checkin_lat, checkin_lng, checkin_accuracy,
           checkin_server_timestamp, checkin_address,
           checkout_photo, checkout_lat, checkout_lng, checkout_accuracy,
           checkout_server_timestamp, checkout_address,
           gross_working_seconds, break_seconds, net_working_seconds, overtime_seconds,
           work_mode, field_site_notes, state, district, team_id,
           location_place_name, location_place_type,
           is_regularized, regularized_by, regularization_notes,
           created_at, updated_at
         ) VALUES (
           $1, $2, $3, $4,
           $5, $6, $7, 0,
           $8, $9,
           $5, $6, $7, 0,
           $10, $9,
           $11, 0, $11, $12,
           $13, $14, $15, $16, $17,
           'Admin Altered / Regularized', 'FIELD_SITE',
           1, $18, $19,
           NOW(), NOW()
         )`,
        [
          targetAttendanceId, employee_id, employerId, effectiveStatus,
          'ADMIN_REGULARIZED_PUNCH', officeLat, officeLng,
          checkinIso, `${siteNotes} (Admin Verified)`,
          checkoutIso,
          netWorkingSeconds, overtimeSeconds,
          effectiveMode, siteNotes, finalState, finalDistrict, employee.team_id || null,
          adminUser, alteration_reason
        ]
      );
    }

    // 3. If there was a corresponding leave record, update it to REGULARIZED
    await query(
      `UPDATE employee_leaves SET
         status = 'REGULARIZED',
         regularized_attendance_id = $1,
         admin_remarks = COALESCE(admin_remarks, '') || ' [Attendance Altered & Regularized: ' || $2 || ']',
         updated_at = NOW()
       WHERE employer_id = $3 AND employee_id = $4 AND (leave_date = $5::date OR leave_date::text = $5)`,
      [targetAttendanceId, alteration_reason, employerId, employee_id, dateStr]
    );

    // 4. Log immutable audit trail
    attendanceService.logAudit(
      'ATTENDANCE_ALTERED_BY_ADMIN',
      employee_id,
      employerId,
      'ALTER_ATTENDANCE',
      'SUCCESS',
      {
        attendance_id: targetAttendanceId,
        date: dateStr,
        checkin: checkinIso,
        checkout: checkoutIso,
        net_working_seconds: netWorkingSeconds,
        hours: (netWorkingSeconds / 3600).toFixed(2),
        work_mode: effectiveMode,
        reason: alteration_reason,
        regularized_by: adminUser
      },
      req.headers['x-forwarded-for'] || req.socket.remoteAddress || '127.0.0.1',
      req.headers['user-agent'] || 'Unknown'
    );

    res.json({
      success: true,
      attendance_id: targetAttendanceId,
      net_working_hours: (netWorkingSeconds / 3600).toFixed(2),
      message: `Attendance for ${employee.name} (${employee_id}) successfully altered and verified for ${dateStr}.`
    });
  } catch (err) {
    return handleApiError(res, req, err);
  }
});

// ---------------------------------------------------------------------------
// 13. Admin: Attendance Matrix
// ---------------------------------------------------------------------------
router.get('/admin/attendance/matrix', requireAuthenticatedAdmin, async (req, res) => {
  try {
    const matrix = await teamService.getMultiStateAttendanceMatrix(req.employerId, req.query.date);
    res.json({ success: true, employer_id: req.employerId, totalActive: matrix.total_active, activeStatesCount: matrix.total_states_active, matrix });
  } catch (err) { res.status(500).json({ success: false, error: isProductionEnvironment() ? 'An internal server error occurred.' : err.message }); }
});

// ---------------------------------------------------------------------------
// 14. Admin: Single Attendance Detail
// ---------------------------------------------------------------------------
router.get('/admin/attendance/:id', requireAuthenticatedAdmin, async (req, res) => {
  try {
    const recordRes = await query(
      `SELECT a.*, e.name AS employee_name, e.department, e.designation, e.email,
              COALESCE(t.name, 'Direct Assignment') AS team_name,
              COALESCE(a.state, e.state, t.state) AS state,
              COALESCE(a.district, e.district, t.district) AS district,
              o.name AS employer_name, o.office_name, o.office_lat, o.office_lng, o.geofence_radius_m, o.max_gps_accuracy_m
       FROM attendance a
       JOIN employees e ON a.employee_id = e.id
       LEFT JOIN teams t ON t.id = COALESCE(a.team_id, e.team_id)
       JOIN organizations o ON a.employer_id = o.id
       WHERE a.id = $1 AND a.employer_id = $2`,
      [req.params.id, req.employerId]
    );
    const record = recordRes.rows[0];
    if (!record) return res.status(404).json({ success: false, error: 'Record not found for this employer.' });
    record.checkin_checkout_distance_km = computeDistanceKm(record.checkin_lat, record.checkin_lng, record.checkout_lat, record.checkout_lng);

    const breaksRes = await query('SELECT * FROM breaks WHERE attendance_id = $1 ORDER BY start_server_timestamp ASC', [record.id]);
    const auditRes  = await query(
      'SELECT * FROM audit_logs WHERE employer_id = $1 AND details_json LIKE $2 ORDER BY timestamp DESC',
      [req.employerId, `%${record.id}%`]
    );

    if (storageService.isStorageConfigured() && record) {
      if (record.checkin_photo && !record.checkin_photo.startsWith('/uploads/')) {
        record.checkin_photo = await storageService.resolvePhotoUrl(record.checkin_photo);
      }
      if (record.checkout_photo && !record.checkout_photo.startsWith('/uploads/')) {
        record.checkout_photo = await storageService.resolvePhotoUrl(record.checkout_photo);
      }
    }

    res.json({ success: true, record, breaks: breaksRes.rows, auditEvents: auditRes.rows });
  } catch (err) { res.status(500).json({ success: false, error: isProductionEnvironment() ? 'Internal server error' : err.message }); }
});

// ---------------------------------------------------------------------------
// 14c. Admin: Delete Single Attendance Record
// ---------------------------------------------------------------------------
router.delete('/admin/attendance/:id', requireAuthenticatedAdmin, async (req, res) => {
  try {
    const recordId   = req.params.id;
    const employerId = req.employerId;

    const recordRes = await query(
      `SELECT a.id, a.employee_id, a.employer_id, a.checkin_photo, a.checkout_photo,
              a.checkin_photo_path, a.checkout_photo_path,
              a.checkin_storage_provider, a.checkout_storage_provider,
              e.name AS employee_name
       FROM attendance a
       JOIN employees e ON a.employee_id = e.id
       WHERE a.id = $1 AND a.employer_id = $2`,
      [recordId, employerId]
    );

    const record = recordRes.rows[0];
    if (!record) {
      return res.status(404).json({ success: false, error: 'Attendance record not found for this employer organization.' });
    }

    // 1. Delete dependent break records to avoid foreign key constraint violations
    await query('DELETE FROM breaks WHERE attendance_id = $1', [recordId]);

    // 2. Delete corresponding external sync records
    await query('DELETE FROM external_sync_records WHERE id = $1', [recordId]);

    // 3. Remove physical image files / Garage S3 objects
    if (record.checkin_photo_path) {
      await imageStorageService.deletePhotoFile(record.checkin_photo_path, record.checkin_storage_provider);
    }
    if (record.checkout_photo_path) {
      await imageStorageService.deletePhotoFile(record.checkout_photo_path, record.checkout_storage_provider);
    }
    if (record.checkin_photo) {
      await storageService.deleteAttendancePhoto(record.checkin_photo).catch(err => {
        console.warn('[Storage] Could not delete checkin photo:', err.message);
      });
    }
    if (record.checkout_photo) {
      await storageService.deleteAttendancePhoto(record.checkout_photo).catch(err => {
        console.warn('[Storage] Could not delete checkout photo:', err.message);
      });
    }

    // 4. Delete the attendance record row
    await query('DELETE FROM attendance WHERE id = $1 AND employer_id = $2', [recordId, employerId]);

    // 5. Audit log entry
    const clientIp  = req.headers['x-forwarded-for'] || req.socket.remoteAddress || '127.0.0.1';
    const userAgent = req.headers['user-agent'] || 'Unknown';
    attendanceService.logAudit(
      'ATTENDANCE_RECORD_DELETED',
      record.employee_id,
      employerId,
      'DELETE_ATTENDANCE',
      'SUCCESS',
      { attendance_id: recordId, employee_name: record.employee_name },
      clientIp,
      userAgent
    );

    res.json({
      success: true,
      message: `Attendance record ${recordId} for ${record.employee_name} permanently deleted.`
    });
  } catch (err) {
    return handleApiError(res, req, err);
  }
});


// ---------------------------------------------------------------------------
// 14b. Authenticated Attendance Photograph Retrieval & Streaming Endpoints
// ---------------------------------------------------------------------------

/**
 * Helper to stream an attendance photo securely with role authorization & path protection
 */
async function streamAttendancePhoto(req, res, record, photoType) {
  const isCheckin = (photoType === 'checkin');
  const storedPath = isCheckin
    ? (record.checkin_photo_path || record.checkin_photo)
    : (record.checkout_photo_path || record.checkout_photo);

  if (!storedPath) {
    return res.status(404).json({ success: false, error: `No ${photoType} photograph recorded for this attendance record.` });
  }

  // 1. Presigned download URL request (if requested via ?signed=true or JSON accept)
  if ((req.query.signed === 'true' || req.query.presigned === 'true') && garageStorage.isGarageConfigured()) {
    const signedUrl = await garageStorage.getPresignedPhotoUrl(storedPath, 900);
    if (signedUrl) {
      if (req.headers['accept']?.includes('application/json')) {
        return res.json({ success: true, signedUrl, expiresIn: 900 });
      }
      return res.redirect(307, signedUrl);
    }
  }

  // 2. Stream directly from Garage S3 if configured
  if (garageStorage.isGarageConfigured()) {
    try {
      const s3Obj = await garageStorage.getPhotoStream(storedPath);
      if (s3Obj && s3Obj.stream) {
        const mimeType = s3Obj.contentType || (isCheckin ? record.checkin_photo_mime : record.checkout_photo_mime) || 'image/webp';
        res.setHeader('Content-Type', mimeType);
        if (s3Obj.contentLength) {
          res.setHeader('Content-Length', s3Obj.contentLength);
        }
        res.setHeader('Cache-Control', 'private, max-age=3600');
        res.setHeader('X-Content-Type-Options', 'nosniff');
        return s3Obj.stream.pipe(res);
      }
    } catch (s3Err) {
      console.warn('[API] Garage S3 stream attempt failed, attempting fallback:', s3Err.message);
    }
  }

  // 3. Handle in-memory Base64 data URLs (legacy test/mock records)
  if (typeof storedPath === 'string' && storedPath.startsWith('data:image/')) {
    const match = storedPath.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/);
    if (match) {
      const mime = match[1];
      const buf = Buffer.from(match[2], 'base64');
      res.setHeader('Content-Type', mime);
      res.setHeader('Content-Length', buf.length);
      res.setHeader('Cache-Control', 'private, max-age=86400');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      return res.end(buf);
    }
  }

  // 4. Safe physical file resolution with strict traversal prevention (local fallback)
  const absolutePath = imageStorageService.resolvePhotoFilePath(storedPath);
  if (!absolutePath || !fs.existsSync(absolutePath)) {
    return res.status(404).json({ success: false, error: 'Attendance photograph file not found on disk or storage.' });
  }

  let mimeType = (isCheckin ? record.checkin_photo_mime : record.checkout_photo_mime);
  if (!mimeType) {
    if (absolutePath.endsWith('.webp')) mimeType = 'image/webp';
    else if (absolutePath.endsWith('.png')) mimeType = 'image/png';
    else mimeType = 'image/jpeg';
  }

  const stat = fs.statSync(absolutePath);
  res.setHeader('Content-Type', mimeType);
  res.setHeader('Content-Length', stat.size);
  res.setHeader('Cache-Control', 'private, max-age=86400');
  res.setHeader('X-Content-Type-Options', 'nosniff');

  const stream = fs.createReadStream(absolutePath);
  stream.on('error', (err) => {
    console.error('[API] Error streaming photograph:', err.message);
    if (!res.headersSent) {
      res.status(500).json({ success: false, error: 'Failed to stream photograph.' });
    }
  });
  stream.pipe(res);
}

/**
 * GET /api/attendance/:id/photo/:type
 * Primary secure retrieval endpoint for employee and admin portals.
 */
router.get('/attendance/:id/photo/:type', requireAuthenticatedUser, async (req, res) => {
  try {
    const { id, type } = req.params;
    if (type !== 'checkin' && type !== 'checkout') {
      return res.status(400).json({ success: false, error: 'Invalid photo type. Must be checkin or checkout.' });
    }

    const recordRes = await query(
      `SELECT id, employee_id, employer_id,
              checkin_photo, checkin_photo_path, checkin_photo_mime,
              checkout_photo, checkout_photo_path, checkout_photo_mime
       FROM attendance WHERE id = $1`,
      [id]
    );

    const record = recordRes.rows[0];
    if (!record) {
      return res.status(404).json({ success: false, error: 'Attendance record not found.' });
    }

    // Role-based authorization & tenant isolation
    if (req.session.session_type === 'admin') {
      if (record.employer_id !== req.session.employer_id) {
        return res.status(403).json({ success: false, error: 'Forbidden: Tenant isolation violation.' });
      }
    } else if (req.session.session_type === 'employee') {
      if (record.employee_id !== req.session.user_id) {
        return res.status(403).json({ success: false, error: 'Forbidden: You are not authorized to view another employee\'s attendance photograph.' });
      }
    } else {
      return res.status(403).json({ success: false, error: 'Forbidden: Invalid session type.' });
    }

    await streamAttendancePhoto(req, res, record, type);
  } catch (err) {
    console.error('[API] Error retrieving attendance photo:', err.message);
    res.status(500).json({ success: false, error: isProductionEnvironment() ? 'Internal server error' : err.message });
  }
});

/**
 * GET /api/attendance/photo?path=...
 * Query-based retrieval endpoint for custom storage paths
 */
router.get('/attendance/photo', requireAuthenticatedUser, async (req, res) => {
  try {
    const rawPath = req.query.path || req.query.key;
    if (!rawPath || typeof rawPath !== 'string') {
      return res.status(400).json({ success: false, error: 'path query parameter is required.' });
    }

    const recordRes = await query(
      `SELECT id, employee_id, employer_id,
              checkin_photo, checkin_photo_path, checkin_photo_mime,
              checkout_photo, checkout_photo_path, checkout_photo_mime
       FROM attendance
       WHERE checkin_photo_path = $1 OR checkout_photo_path = $1 OR checkin_photo = $1 OR checkout_photo = $1
       LIMIT 1`,
      [rawPath.trim()]
    );

    const record = recordRes.rows[0];
    if (!record) {
      return res.status(404).json({ success: false, error: 'Attendance photograph record not found.' });
    }

    if (req.session.session_type === 'admin') {
      if (record.employer_id !== req.session.employer_id) {
        return res.status(403).json({ success: false, error: 'Forbidden: Tenant isolation violation.' });
      }
    } else if (req.session.session_type === 'employee') {
      if (record.employee_id !== req.session.user_id) {
        return res.status(403).json({ success: false, error: 'Forbidden: Access denied to photograph.' });
      }
    } else {
      return res.status(403).json({ success: false, error: 'Forbidden: Invalid session type.' });
    }

    const photoType = (record.checkin_photo_path === rawPath || record.checkin_photo === rawPath) ? 'checkin' : 'checkout';
    await streamAttendancePhoto(req, res, record, photoType);
  } catch (err) {
    console.error('[API] Error in query photo endpoint:', err.message);
    res.status(500).json({ success: false, error: isProductionEnvironment() ? 'Internal server error' : err.message });
  }
});

// ---------------------------------------------------------------------------
// 14c. Photo Signed URL Generators (authenticated & anti-IDOR protected)
// ---------------------------------------------------------------------------
router.get('/attendance/photo-signed-url', requireAuthenticatedUser, async (req, res) => {
  try {
    const { path: photoPath, ttl } = req.query;
    if (!photoPath || typeof photoPath !== 'string') {
      return res.status(400).json({ success: false, error: 'path query parameter is required.' });
    }
    const cleanPath = photoPath.trim();
    // Security check: validate key against path traversal and permitted prefixes
    if (!garageStorage.isValidObjectKey(cleanPath)) {
      return res.status(403).json({ success: false, error: 'Invalid or unsafe photo storage path.' });
    }

    // Role-based authorization & Anti-IDOR ownership verification
    const recordRes = await query(
      `SELECT id, employee_id, employer_id,
              checkin_photo, checkin_photo_path, checkout_photo, checkout_photo_path
       FROM attendance
       WHERE checkin_photo_path = $1 OR checkout_photo_path = $1 OR checkin_photo = $1 OR checkout_photo = $1
       LIMIT 1`,
      [cleanPath]
    );

    const record = recordRes.rows[0];
    if (!record) {
      return res.status(404).json({ success: false, error: 'Attendance photograph record not found.' });
    }

    if (req.session.session_type === 'admin') {
      if (record.employer_id !== req.session.employer_id) {
        return res.status(403).json({ success: false, error: 'Forbidden: Tenant isolation violation.' });
      }
    } else if (req.session.session_type === 'employee') {
      if (record.employee_id !== req.session.user_id) {
        return res.status(403).json({ success: false, error: 'Forbidden: Cannot access another employee\'s photo.' });
      }
    } else {
      return res.status(403).json({ success: false, error: 'Forbidden: Invalid session type.' });
    }

    const requestedTtl = parseInt(ttl, 10);
    const expiresIn = (!isNaN(requestedTtl) && requestedTtl > 0) ? Math.min(requestedTtl, 900) : 900; // default 15 minutes, capped at 15m

    // 1. Garage S3 presigned URL
    if (garageStorage.isGarageConfigured()) {
      const signedUrl = await garageStorage.getPresignedPhotoUrl(cleanPath, expiresIn);
      if (signedUrl) {
        return res.json({ success: true, signedUrl, provider: 'garage', expiresIn });
      }
    }

    // 2. Fallback to Supabase storage if configured
    const signedUrl = await storageService.getSignedPhotoUrl(cleanPath, expiresIn);
    if (!signedUrl) {
      return res.status(404).json({ success: false, error: 'Could not generate signed URL.' });
    }
    res.json({ success: true, signedUrl, provider: 'supabase', expiresIn });
  } catch (err) {
    res.status(500).json({ success: false, error: isProductionEnvironment() ? 'Internal server error' : err.message });
  }
});

router.get('/attendance/:id/photo-signed-url', requireAuthenticatedUser, async (req, res) => {
  try {
    const { id } = req.params;
    const { type = 'checkin', ttl } = req.query;
    if (type !== 'checkin' && type !== 'checkout') {
      return res.status(400).json({ success: false, error: 'type must be checkin or checkout.' });
    }

    const recordRes = await query(
      `SELECT id, employee_id, employer_id, checkin_photo_path, checkout_photo_path FROM attendance WHERE id = $1`,
      [id]
    );
    const record = recordRes.rows[0];
    if (!record) return res.status(404).json({ success: false, error: 'Attendance record not found.' });

    // Authorization
    if (req.session.session_type === 'admin') {
      if (record.employer_id !== req.session.employer_id) {
        return res.status(403).json({ success: false, error: 'Forbidden: Tenant isolation violation.' });
      }
    } else if (req.session.session_type === 'employee') {
      if (record.employee_id !== req.session.user_id) {
        return res.status(403).json({ success: false, error: 'Forbidden: Cannot access another employee\'s photo.' });
      }
    } else {
      return res.status(403).json({ success: false, error: 'Forbidden: Invalid session type.' });
    }

    const photoPath = type === 'checkout' ? record.checkout_photo_path : record.checkin_photo_path;
    if (!photoPath) {
      return res.status(404).json({ success: false, error: `No ${type} photograph found.` });
    }

    const requestedTtl = parseInt(ttl, 10);
    const expiresIn = (!isNaN(requestedTtl) && requestedTtl > 0) ? Math.min(requestedTtl, 900) : 900; // default 15 minutes, max 15m
    if (garageStorage.isGarageConfigured()) {
      const signedUrl = await garageStorage.getPresignedPhotoUrl(photoPath, expiresIn);
      if (signedUrl) {
        return res.json({ success: true, signedUrl, provider: 'garage', expiresIn });
      }
    }

    // Direct proxy fallback
    res.json({
      success: true,
      signedUrl: `/api/attendance/${id}/photo/${type}`,
      provider: 'backend-proxy',
      expiresIn
    });
  } catch (err) {
    res.status(500).json({ success: false, error: isProductionEnvironment() ? 'Internal server error' : err.message });
  }
});

// ---------------------------------------------------------------------------
// Geo routes
// ---------------------------------------------------------------------------
router.get('/geo/states',           (req, res) => res.json({ success: true, states: getAllStates() }));
router.get('/geo/districts',        (req, res) => { const { state } = req.query; res.json({ success: true, state, districts: getDistrictsForState(state) }); });
router.get('/geo/states-districts', (req, res) => res.json({ success: true, totalStates: Object.keys(STATE_DISTRICTS_MAP).length, data: STATE_DISTRICTS_MAP }));

// ---------------------------------------------------------------------------
// Team routes
// ---------------------------------------------------------------------------
router.get('/teams', requireAuthenticatedAdmin, async (req, res) => {
  try {
    const { state, district } = req.query;
    const teams = await teamService.listTeams(req.employerId, state, district);
    res.json({ success: true, employer_id: req.employerId, teams });
  } catch (err) { res.status(500).json({ success: false, error: isProductionEnvironment() ? 'Internal server error' : err.message }); }
});

router.post('/teams', requireAuthenticatedAdmin, async (req, res) => {
  try {
    const { name, state, district, description } = req.body;
    const newTeam = await teamService.createTeam(req.employerId, { name, state, district, description });
    res.status(201).json({ success: true, team: newTeam });
  } catch (err) { res.status(400).json({ success: false, error: err.message }); }
});

router.post('/teams/assign', requireAuthenticatedAdmin, async (req, res) => {
  try {
    const { employee_id, team_id } = req.body;
    const result = await teamService.assignEmployeeTeam(req.employerId, employee_id, team_id);
    res.json(result);
  } catch (err) { res.status(400).json({ success: false, error: err.message }); }
});

// ---------------------------------------------------------------------------
// 14. Admin: Audit Logs
// ---------------------------------------------------------------------------
router.get('/admin/audit-logs', requireAuthenticatedAdmin, async (req, res) => {
  try {
    const limit = Math.min(200, parseInt(req.query.limit || '100', 10));
    const result = await query(
      `SELECT l.*, e.name AS employee_name
       FROM audit_logs l
       LEFT JOIN employees e ON l.employee_id = e.id
       WHERE l.employer_id = $1
       ORDER BY l.timestamp DESC LIMIT $2`,
      [req.employerId, limit]
    );
    res.json({ success: true, employer_id: req.employerId, logs: result.rows.map(normalizeNameFields) });
  } catch (err) { res.status(500).json({ success: false, error: isProductionEnvironment() ? 'Internal server error' : err.message }); }
});

// ---------------------------------------------------------------------------
// 15. Admin: Settings Get & Update
// ---------------------------------------------------------------------------
router.get('/admin/settings', requireAuthenticatedAdmin, async (req, res) => {
  try {
    const result = await query(
      'SELECT id, name, office_name, office_lat, office_lng, geofence_radius_m, max_gps_accuracy_m, geofence_policy, shift_hours, timezone, admin_username FROM organizations WHERE id = $1',
      [req.employerId]
    );
    res.json({ success: true, settings: result.rows[0] || null });
  } catch (err) { res.status(500).json({ success: false, error: isProductionEnvironment() ? 'Internal server error' : err.message }); }
});

router.post('/admin/settings', requireAuthenticatedAdmin, async (req, res) => {
  try {
    const { office_name, office_lat, office_lng, geofence_radius_m, geofence_policy, max_gps_accuracy_m, shift_hours, timezone } = req.body;
    const currentRes = await query('SELECT id FROM organizations WHERE id = $1', [req.employerId]);
    if (currentRes.rows.length === 0) return res.status(404).json({ success: false, error: 'Employer organization not found.' });

    await query(
      `UPDATE organizations
       SET office_name        = COALESCE($1, office_name),
           office_lat         = COALESCE($2, office_lat),
           office_lng         = COALESCE($3, office_lng),
           geofence_radius_m  = COALESCE($4, geofence_radius_m),
           geofence_policy    = COALESCE($5, geofence_policy),
           max_gps_accuracy_m = COALESCE($6, max_gps_accuracy_m),
           shift_hours        = COALESCE($7, shift_hours),
           timezone           = COALESCE($8, timezone),
           updated_at         = $9
       WHERE id = $10`,
      [
        office_name,
        office_lat  !== undefined ? parseFloat(office_lat)  : null,
        office_lng  !== undefined ? parseFloat(office_lng)  : null,
        geofence_radius_m  !== undefined ? parseFloat(geofence_radius_m)  : null,
        geofence_policy,
        max_gps_accuracy_m !== undefined ? parseFloat(max_gps_accuracy_m) : null,
        shift_hours !== undefined ? parseFloat(shift_hours) : null,
        timezone,
        new Date().toISOString(),
        currentRes.rows[0].id
      ]
    );

    attendanceService.logAudit('SETTINGS_UPDATED', null, currentRes.rows[0].id, 'UPDATE_SETTINGS', 'SUCCESS', req.body);

    const updatedRes = await query(
      'SELECT id, name, office_name, office_lat, office_lng, geofence_radius_m, max_gps_accuracy_m, geofence_policy, shift_hours, timezone, admin_username FROM organizations WHERE id = $1',
      [currentRes.rows[0].id]
    );
    res.json({ success: true, settings: updatedRes.rows[0] });
  } catch (err) { res.status(500).json({ success: false, error: isProductionEnvironment() ? 'Internal server error' : err.message }); }
});

// ---------------------------------------------------------------------------
// 15b. Set Current Office Location
// ---------------------------------------------------------------------------
router.post('/settings/set-current-office', requireAuthenticatedAdmin, async (req, res) => {
  try {
    const { latitude, longitude, office_name } = req.body;
    if (latitude === undefined || longitude === undefined) {
      return res.status(400).json({ success: false, error: 'Latitude and longitude required.' });
    }
    const lat = parseFloat(latitude);
    const lng = parseFloat(longitude);

    await query(
      `UPDATE organizations
       SET office_lat  = $1,
           office_lng  = $2,
           office_name = COALESCE($3, office_name),
           max_gps_accuracy_m = GREATEST(max_gps_accuracy_m, 350),
           updated_at  = $4
       WHERE id = $5`,
      [lat, lng, office_name || 'Current Registered Workplace', new Date().toISOString(), req.employerId]
    );

    attendanceService.logAudit('OFFICE_LOCATION_SYNCED', null, req.employerId, 'SYNC_OFFICE_COORDS', 'SUCCESS', { lat, lng });

    const updatedRes = await query('SELECT * FROM organizations WHERE id = $1', [req.employerId]);
    const { admin_password: _, ...safeSettings } = updatedRes.rows[0] || {};
    res.json({ success: true, message: 'Office location synchronized to your current GPS coordinates.', settings: safeSettings });
  } catch (err) { res.status(500).json({ success: false, error: isProductionEnvironment() ? 'An internal server error occurred.' : err.message }); }
});

// ---------------------------------------------------------------------------
// 16. Admin: SQL Sync Records
// ---------------------------------------------------------------------------
router.get('/admin/redcap/records', requireAuthenticatedAdmin, async (req, res) => {
  try {
    const records = await sqlSyncClient.getRecords(req.employerId);
    res.json({
      success: true, employer_id: req.employerId, mode: 'SQL_DB', isLive: false,
      description: 'Attendance records stored in PostgreSQL (REDCap integration pending configuration)',
      records, total: records.length
    });
  } catch (err) { res.status(500).json({ success: false, error: isProductionEnvironment() ? 'Internal server error' : err.message }); }
});

// ---------------------------------------------------------------------------
// 17. Admin: Export SQL Sync CSV
// ---------------------------------------------------------------------------
router.get('/admin/redcap/data-dictionary.csv', requireAuthenticatedAdmin, async (req, res) => {
  try {
    const csv = await sqlSyncClient.generateCsvExport(req.employerId);
    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', 'attachment; filename="Attendance_Sync_Records.csv"');
    res.send(csv);
  } catch (err) { res.status(500).json({ success: false, error: isProductionEnvironment() ? 'Internal server error' : err.message }); }
});

// ---------------------------------------------------------------------------
// 18. Admin: Geofence Management (Workplace & Hotel Geofences)
// ---------------------------------------------------------------------------
router.get('/admin/geofences', requireAuthenticatedAdmin, async (req, res) => {
  try {
    const { type, state, district } = req.query;
    const geofences = await geofenceService.listGeofences(req.employerId, {
      geofenceType: type,
      state,
      district,
      activeOnly: true
    });

    const orgRes = await query(
      'SELECT id, name, office_name, office_lat, office_lng, geofence_radius_m, geofence_policy FROM organizations WHERE id = $1',
      [req.employerId]
    );
    const org = orgRes.rows[0] || {};

    res.json({
      success: true,
      employer_id: req.employerId,
      organization: {
        office_name: org.office_name,
        office_lat: org.office_lat,
        office_lng: org.office_lng,
        geofence_radius_m: org.geofence_radius_m,
        geofence_policy: org.geofence_policy
      },
      geofences
    });
  } catch (err) { return handleApiError(res, req, err, 'Failed to fetch geofences.'); }
});

router.post('/admin/geofences', requireAuthenticatedAdmin, async (req, res) => {
  try {
    const { name, geofence_type, latitude, longitude, radius_meters, policy, address, state, district } = req.body;
    if (!name || latitude === undefined || longitude === undefined) {
      return res.status(400).json({ success: false, error: 'Name, latitude, and longitude are required.' });
    }

    const created = await geofenceService.createGeofence({
      employerId: req.employerId,
      name,
      geofenceType: geofence_type || 'WORKPLACE',
      latitude,
      longitude,
      radiusMeters: radius_meters || 150,
      policy: policy || 'ALLOW_WITH_FLAG',
      address,
      state,
      district
    });

    attendanceService.logAudit('GEOFENCE_CREATED', null, req.employerId, 'CREATE_GEOFENCE', 'SUCCESS', {
      id: created.id,
      name: created.name,
      type: created.geofence_type
    });

    res.status(201).json({ success: true, geofence: created });
  } catch (err) { res.status(400).json({ success: false, error: err.message }); }
});

router.put('/admin/geofences/:id', requireAuthenticatedAdmin, async (req, res) => {
  try {
    const { name, geofence_type, latitude, longitude, radius_meters, policy, address, state, district, is_active } = req.body;
    const updated = await geofenceService.updateGeofence(req.params.id, req.employerId, {
      name,
      geofenceType: geofence_type,
      latitude,
      longitude,
      radiusMeters: radius_meters,
      policy,
      address,
      state,
      district,
      isActive: is_active
    });

    attendanceService.logAudit('GEOFENCE_UPDATED', null, req.employerId, 'UPDATE_GEOFENCE', 'SUCCESS', {
      id: updated.id,
      name: updated.name
    });

    res.json({ success: true, geofence: updated });
  } catch (err) { res.status(400).json({ success: false, error: err.message }); }
});

router.delete('/admin/geofences/:id', requireAuthenticatedAdmin, async (req, res) => {
  try {
    const deleted = await geofenceService.deleteGeofence(req.params.id, req.employerId);
    if (!deleted) {
      return res.status(404).json({ success: false, error: 'Geofence not found or unauthorized.' });
    }

    attendanceService.logAudit('GEOFENCE_DELETED', null, req.employerId, 'DELETE_GEOFENCE', 'SUCCESS', {
      id: req.params.id
    });

    res.json({ success: true, message: 'Geofence deleted successfully.' });
  } catch (err) { res.status(500).json({ success: false, error: err.message }); }
});

// ---------------------------------------------------------------------------
// 18b. Admin: Field Site Management
// ---------------------------------------------------------------------------
router.get('/admin/field-sites', requireAuthenticatedAdmin, async (req, res) => {
  try {
    const sites = await fieldSiteService.listFieldSites(req.employerId);
    res.json({ success: true, sites, total: sites.length });
  } catch (err) {
    return handleApiError(res, req, err, 'Failed to fetch field sites.');
  }
});

router.post('/admin/field-sites', requireAuthenticatedAdmin, async (req, res) => {
  try {
    const { name, latitude, longitude, radius_meters, policy, address } = req.body;
    const site = await fieldSiteService.createFieldSite({
      employerId: req.employerId,
      name,
      latitude,
      longitude,
      radiusMeters: radius_meters,
      policy,
      address
    });
    attendanceService.logAudit('FIELD_SITE_CREATED', null, req.employerId, 'CREATE_FIELD_SITE', 'SUCCESS', { id: site.id, name: site.name });
    res.status(201).json({ success: true, site });
  } catch (err) {
    return handleApiError(res, req, err, 'Failed to create field site.');
  }
});

router.put('/admin/field-sites/:id', requireAuthenticatedAdmin, async (req, res) => {
  try {
    const { name, latitude, longitude, radius_meters, policy, address, is_active } = req.body;
    const updated = await fieldSiteService.updateFieldSite(req.params.id, req.employerId, {
      name,
      latitude,
      longitude,
      radiusMeters: radius_meters,
      policy,
      address,
      isActive: is_active
    });
    attendanceService.logAudit('FIELD_SITE_UPDATED', null, req.employerId, 'UPDATE_FIELD_SITE', 'SUCCESS', { id: updated.id, name: updated.name });
    res.json({ success: true, site: updated });
  } catch (err) {
    return handleApiError(res, req, err, 'Failed to update field site.');
  }
});

router.delete('/admin/field-sites/:id', requireAuthenticatedAdmin, async (req, res) => {
  try {
    const deleted = await fieldSiteService.deleteFieldSite(req.params.id, req.employerId);
    if (!deleted) {
      return res.status(404).json({ success: false, error: 'Field site not found or unauthorized.' });
    }
    attendanceService.logAudit('FIELD_SITE_DELETED', null, req.employerId, 'DELETE_FIELD_SITE', 'SUCCESS', { id: req.params.id });
    res.json({ success: true, message: 'Field site deleted successfully.' });
  } catch (err) {
    return handleApiError(res, req, err, 'Failed to delete field site.');
  }
});

router.post('/admin/employees/:id/assign-site', requireAuthenticatedAdmin, async (req, res) => {
  try {
    const { site_id } = req.body;
    const employee = await fieldSiteService.assignEmployeeSite(req.params.id, site_id, req.employerId);
    if (!employee) {
      return res.status(404).json({ success: false, error: 'Employee not found or unauthorized.' });
    }
    attendanceService.logAudit('EMPLOYEE_SITE_ASSIGNED', req.params.id, req.employerId, 'ASSIGN_SITE', 'SUCCESS', { siteId: site_id });
    res.json({ success: true, employee });
  } catch (err) {
    return handleApiError(res, req, err, 'Failed to assign field site to employee.');
  }
});

router.getOrganizationHolidaysMap = getOrganizationHolidaysMap;
router.generateAttendanceCsv = generateAttendanceCsv;
router.computeDistanceKm = computeDistanceKm;
router.sortAttendanceByDistance = sortAttendanceByDistance;
router.dedupeHotelStays = dedupeHotelStays;
router.generateIndividualTimesheetCsv = generateIndividualTimesheetCsv;

// ---------------------------------------------------------------------------
// 20. CSV Export Endpoints
// All endpoints:
//   • Require admin authentication (requireAuthenticatedAdmin)
//   • Scope data to req.employerId (never cross-tenant)
//   • Accept filter query params mirroring the corresponding list endpoints
//   • Exclude passwords, hashes, tokens and all sensitive credential fields
//   • Use csvService for formula-injection-safe generation
// ---------------------------------------------------------------------------

// 20a. Employees CSV Export
router.get('/admin/employees/export.csv', requireAuthenticatedAdmin, async (req, res) => {
  try {
    const employerId = req.employerId;
    const { state, district, team_id, status, search } = req.query;

    const params = [employerId];
    let sql = `
      SELECT e.id, e.employer_id, e.name, e.email, e.phone, e.department, e.designation,
             e.is_admin, e.is_active, e.team_id, e.state, e.district, e.created_at, e.dob,
             COALESCE(t.name, 'Unassigned') AS team_name
      FROM employees e
      LEFT JOIN teams t ON e.team_id = t.id
      WHERE e.employer_id = $1
    `;

    if (state && state !== 'ALL') {
      params.push(state);
      sql += ` AND e.state = $${params.length}`;
    }
    if (district && district !== 'ALL') {
      params.push(district);
      sql += ` AND e.district = $${params.length}`;
    }
    if (team_id && team_id !== 'ALL') {
      params.push(team_id);
      sql += ` AND e.team_id = $${params.length}`;
    }
    if (status === 'ACTIVE') {
      sql += ` AND e.is_active = 1`;
    } else if (status === 'INACTIVE') {
      sql += ` AND e.is_active = 0`;
    }
    if (search && search.trim()) {
      params.push(`%${search.trim().toLowerCase()}%`);
      const n = params.length;
      sql += ` AND (LOWER(e.name) LIKE $${n} OR LOWER(e.email) LIKE $${n} OR LOWER(e.id) LIKE $${n})`;
    }

    sql += ' ORDER BY e.created_at DESC';
    const result = await query(sql, params);
    const csvData = csvService.generateEmployeesCsv(result.rows);
    const dateStr = csvService.todayDateStr();
    const isFiltered = state || district || team_id || status || search;
    const filename = isFiltered
      ? `employees_filtered_${dateStr}.csv`
      : `employees_${dateStr}.csv`;
    csvService.setCsvHeaders(res, filename);
    res.send(csvData);
  } catch (err) {
    const isProd = isProductionEnvironment();
    res.status(500).json({ success: false, error: isProd ? 'Export failed.' : err.message });
  }
});

// 20b. Hotel Stays CSV Export
router.get('/admin/hotel-stays/export.csv', requireAuthenticatedAdmin, async (req, res) => {
  try {
    const employerId = req.employerId;
    const { employee_id, status, search } = req.query;

    const params = [employerId];
    let sql = `
      SELECT s.*, e.name AS employee_name, e.department, e.designation, e.phone AS employee_phone,
             COALESCE(t.name, 'Unassigned') AS team_name
      FROM employee_hotel_stays s
      JOIN employees e ON s.employee_id = e.id
      LEFT JOIN teams t ON e.team_id = t.id
      WHERE s.employer_id = $1
    `;

    if (employee_id && employee_id !== 'ALL') {
      params.push(employee_id);
      sql += ` AND s.employee_id = $${params.length}`;
    }
    if (status && status !== 'ALL') {
      params.push(status);
      sql += ` AND s.stay_status = $${params.length}`;
    }
    if (search && search.trim()) {
      params.push(`%${search.trim().toLowerCase()}%`);
      const n = params.length;
      sql += ` AND (
        LOWER(e.name) LIKE $${n} OR
        LOWER(s.hotel_name) LIKE $${n} OR
        LOWER(s.hotel_address) LIKE $${n} OR
        LOWER(COALESCE(s.room_number, '')) LIKE $${n}
      )`;
    }

    sql += ' ORDER BY s.created_at DESC';
    const result = await query(sql, params);
    const csvData = csvService.generateHotelStaysCsv(dedupeHotelStays(result.rows));
    const dateStr = csvService.todayDateStr();
    const isFiltered = employee_id || status || search;
    const filename = isFiltered
      ? `hotel_stays_filtered_${dateStr}.csv`
      : `hotel_stays_${dateStr}.csv`;
    csvService.setCsvHeaders(res, filename);
    res.send(csvData);
  } catch (err) {
    const isProd = isProductionEnvironment();
    res.status(500).json({ success: false, error: isProd ? 'Export failed.' : err.message });
  }
});

// 20c. Leaves / Absences CSV Export
router.get('/admin/leaves/export.csv', requireAuthenticatedAdmin, async (req, res) => {
  try {
    const employerId = req.employerId;
    const { date, employee_id, status, search } = req.query;

    // Ensure employee_leaves table exists (idempotent)
    await query(`
      CREATE TABLE IF NOT EXISTS employee_leaves (
        id TEXT PRIMARY KEY, employer_id TEXT NOT NULL, employee_id TEXT NOT NULL,
        leave_date DATE NOT NULL, leave_type TEXT NOT NULL DEFAULT 'UNMARKED_ABSENCE',
        status TEXT NOT NULL DEFAULT 'PENDING', reason TEXT,
        applied_by TEXT DEFAULT 'SYSTEM_ABSENCE', admin_remarks TEXT,
        regularized_attendance_id TEXT,
        created_at TIMESTAMPTZ DEFAULT NOW(), updated_at TIMESTAMPTZ DEFAULT NOW(),
        UNIQUE(employer_id, employee_id, leave_date)
      )
    `).catch(() => {});

    const params = [employerId];
    let sql = `
      SELECT l.*, e.name AS employee_name, e.department, e.designation,
             e.state, e.district,
             COALESCE(t.name, 'Unassigned') AS team_name
      FROM employee_leaves l
      JOIN employees e ON l.employee_id = e.id
      LEFT JOIN teams t ON e.team_id = t.id
      WHERE l.employer_id = $1
    `;

    if (date) {
      params.push(date);
      sql += ` AND l.leave_date = $${params.length}`;
    }
    if (employee_id && employee_id !== 'ALL') {
      params.push(employee_id);
      sql += ` AND l.employee_id = $${params.length}`;
    }
    if (status && status !== 'ALL') {
      params.push(status);
      sql += ` AND l.status = $${params.length}`;
    }
    if (search && search.trim()) {
      params.push(`%${search.trim().toLowerCase()}%`);
      const n = params.length;
      sql += ` AND (LOWER(e.name) LIKE $${n} OR LOWER(l.employee_id) LIKE $${n})`;
    }

    sql += ' ORDER BY l.leave_date DESC, e.name ASC';
    const result = await query(sql, params);
    const csvData = csvService.generateLeavesCsv(result.rows);
    const dateStr = csvService.todayDateStr();
    const isFiltered = date || employee_id || status || search;
    const filename = isFiltered
      ? `leaves_filtered_${dateStr}.csv`
      : `leaves_${dateStr}.csv`;
    csvService.setCsvHeaders(res, filename);
    res.send(csvData);
  } catch (err) {
    const isProd = isProductionEnvironment();
    res.status(500).json({ success: false, error: isProd ? 'Export failed.' : err.message });
  }
});

// 20d. Teams CSV Export
router.get('/teams/export.csv', requireAuthenticatedAdmin, async (req, res) => {
  try {
    const { state, district } = req.query;
    const teams = await teamService.listTeams(req.employerId, state, district);
    const csvData = csvService.generateTeamsCsv(teams);
    const dateStr = csvService.todayDateStr();
    const isFiltered = state || district;
    const filename = isFiltered
      ? `teams_filtered_${dateStr}.csv`
      : `teams_${dateStr}.csv`;
    csvService.setCsvHeaders(res, filename);
    res.send(csvData);
  } catch (err) {
    const isProd = isProductionEnvironment();
    res.status(500).json({ success: false, error: isProd ? 'Export failed.' : err.message });
  }
});

// 20e. Geofences CSV Export (admin only)
router.get('/admin/geofences/export.csv', requireAuthenticatedAdmin, async (req, res) => {
  try {
    const { geofence_type } = req.query;
    const filters = {};
    if (geofence_type && geofence_type !== 'ALL') filters.geofenceType = geofence_type;
    const geofences = await geofenceService.listGeofences(req.employerId, filters);
    const csvData = csvService.generateGeofencesCsv(geofences);
    const dateStr = csvService.todayDateStr();
    const filename = `geofences_${dateStr}.csv`;
    csvService.setCsvHeaders(res, filename);
    res.send(csvData);
  } catch (err) {
    const isProd = isProductionEnvironment();
    res.status(500).json({ success: false, error: isProd ? 'Export failed.' : err.message });
  }
});

// 20f. Audit Logs CSV Export (admin only)
// NOTE: details_json is excluded; user_agent is included for legitimate audit purposes.
router.get('/admin/audit-logs/export.csv', requireAuthenticatedAdmin, async (req, res) => {
  try {
    const { event_type, employee_id, limit: limitParam } = req.query;
    const limit = Math.min(2000, Math.max(1, parseInt(limitParam || '500', 10)));

    const params = [req.employerId];
    let sql = `
      SELECT l.id, l.event_type, l.employee_id, l.employer_id, l.action, l.status,
             l.client_ip, l.user_agent, l.timestamp,
             e.name AS employee_name
      FROM audit_logs l
      LEFT JOIN employees e ON l.employee_id = e.id
      WHERE l.employer_id = $1
    `;

    if (event_type && event_type !== 'ALL') {
      params.push(event_type);
      sql += ` AND l.event_type = $${params.length}`;
    }
    if (employee_id && employee_id !== 'ALL') {
      params.push(employee_id);
      sql += ` AND l.employee_id = $${params.length}`;
    }

    params.push(limit);
    sql += ` ORDER BY l.timestamp DESC LIMIT $${params.length}`;

    const result = await query(sql, params);
    const csvData = csvService.generateAuditLogsCsv(result.rows);
    const dateStr = csvService.todayDateStr();
    const filename = `audit_logs_${dateStr}.csv`;
    csvService.setCsvHeaders(res, filename);
    res.send(csvData);
  } catch (err) {
    const isProd = isProductionEnvironment();
    res.status(500).json({ success: false, error: isProd ? 'Export failed.' : err.message });
  }
});

// ---------------------------------------------------------------------------
// 21. Formatted PDF Export Endpoints (Zero-Dependency Vector A4 Landscape)
// ---------------------------------------------------------------------------
function formatPdfDate(val) {
  if (!val) return '-';
  try {
    const d = new Date(val);
    if (isNaN(d.getTime())) return String(val).split('T')[0];
    return d.toISOString().split('T')[0];
  } catch (_) {
    return String(val).split('T')[0];
  }
}

function formatPdfTime(val) {
  if (!val) return '-';
  try {
    const d = new Date(val);
    if (isNaN(d.getTime())) return '-';
    return d.toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hour12: true });
  } catch (_) {
    return '-';
  }
}

function buildFilterMeta(entries) {
  return entries.filter((e) => e && e.value && String(e.value).trim() !== '' && String(e.value).toUpperCase() !== 'ALL');
}

// 21a. Employees PDF Export
router.get('/admin/employees/export.pdf', requireAuthenticatedAdmin, async (req, res) => {
  try {
    const employerId = req.employerId;
    const { state, district, designation, team_id, status, search, start_date, end_date } = req.query;

    const params = [employerId];
    let sql = `
      SELECT e.id, e.name, e.email, e.phone, e.department, e.designation,
             e.is_active, e.state, e.district, e.created_at,
             COALESCE(t.name, 'Unassigned') AS team_name
      FROM employees e
      LEFT JOIN teams t ON e.team_id = t.id
      WHERE e.employer_id = $1
    `;

    if (designation && designation !== 'ALL') {
      params.push(designation);
      sql += ` AND LOWER(COALESCE(e.designation, '')) = LOWER($${params.length})`;
    }
    if (state && state !== 'ALL') {
      params.push(state);
      sql += ` AND LOWER(COALESCE(e.state, '')) = LOWER($${params.length})`;
    }
    if (district && district !== 'ALL') {
      params.push(district);
      sql += ` AND LOWER(COALESCE(e.district, '')) = LOWER($${params.length})`;
    }
    if (team_id && team_id !== 'ALL') {
      params.push(team_id);
      sql += ` AND e.team_id = $${params.length}`;
    }
    if (status === 'ACTIVE' || status === 'active') {
      sql += ` AND e.is_active = 1`;
    } else if (status === 'INACTIVE' || status === 'inactive') {
      sql += ` AND e.is_active = 0`;
    }
    if (start_date) {
      params.push(start_date);
      sql += ` AND e.created_at::date >= $${params.length}::date`;
    }
    if (end_date) {
      params.push(end_date);
      sql += ` AND e.created_at::date <= $${params.length}::date`;
    }
    if (search && search.trim()) {
      params.push(`%${search.trim().toLowerCase()}%`);
      const n = params.length;
      sql += ` AND (LOWER(e.name) LIKE $${n} OR LOWER(e.email) LIKE $${n} OR LOWER(e.id) LIKE $${n} OR LOWER(COALESCE(e.designation, '')) LIKE $${n})`;
    }

    sql += ' ORDER BY e.name ASC';
    const result = await query(sql, params);
    const rows = result.rows.map(normalizeNameFields);

    const pdfBuf = pdfService.buildTablePdf({
      title: 'Organization Employees Directory',
      subtitle: 'AIIMS CDER | Active Registered Workforce Roster',
      metadata: buildFilterMeta([
        { label: 'Search', value: search },
        { label: 'Designation', value: designation },
        { label: 'State', value: state },
        { label: 'District', value: district },
        { label: 'From', value: start_date },
        { label: 'To', value: end_date }
      ]),
      columns: [
        { key: 'id', label: 'Emp ID', width: 1.0 },
        { key: 'name', label: 'Employee Name', width: 1.8 },
        { key: 'email', label: 'Email', width: 2.1 },
        { key: 'designation', label: 'Designation', width: 1.4 },
        { key: 'department', label: 'Dept', width: 0.7 },
        { key: 'state', label: 'State / UT', width: 1.2 },
        { key: 'district', label: 'District', width: 1.2 },
        { key: 'created_at', label: 'Registered', width: 1.0, format: (r) => formatPdfDate(r.created_at) },
        { key: 'is_active', label: 'Status', width: 0.75, format: (r) => (r.is_active ? 'Active' : 'Inactive') }
      ],
      rows
    });

    const dateStr = pdfService.todayDateStr();
    pdfService.setPdfHeaders(res, `aiims_employees_${dateStr}.pdf`);
    res.send(pdfBuf);
  } catch (err) {
    const isProd = isProductionEnvironment();
    res.status(500).json({ success: false, error: isProd ? 'PDF export failed.' : err.message });
  }
});

// 21c. Hotel & Home Stays PDF Export
router.get('/admin/hotel-stays/export.pdf', requireAuthenticatedAdmin, async (req, res) => {
  try {
    const employerId = req.employerId;
    const { employee_id, status, search } = req.query;

    const params = [employerId];
    let sql = `
      SELECT s.*, e.name AS employee_name, e.department, e.designation, e.phone AS employee_phone,
             COALESCE(t.name, 'Unassigned') AS team_name
      FROM employee_hotel_stays s
      JOIN employees e ON s.employee_id = e.id
      LEFT JOIN teams t ON e.team_id = t.id
      WHERE s.employer_id = $1
    `;
    if (employee_id && employee_id !== 'ALL') {
      params.push(employee_id);
      sql += ` AND s.employee_id = $${params.length}`;
    }
    if (status && status !== 'ALL') {
      params.push(status);
      sql += ` AND s.stay_status = $${params.length}`;
    }
    if (search && search.trim()) {
      params.push(`%${search.trim().toLowerCase()}%`);
      const n = params.length;
      sql += ` AND (LOWER(e.name) LIKE $${n} OR LOWER(s.hotel_name) LIKE $${n} OR LOWER(s.hotel_address) LIKE $${n} OR LOWER(COALESCE(s.room_number, '')) LIKE $${n})`;
    }
    sql += ' ORDER BY s.created_at DESC';
    const result = await query(sql, params);
    const rows = dedupeHotelStays(result.rows).map((r) => attachStayType(normalizeNameFields(r)));

    const pdfBuf = pdfService.buildTablePdf({
      title: 'Hotel & Home Stays Directory',
      subtitle: 'AIIMS CDER | Field Worker Lodging & Verification Log',
      metadata: buildFilterMeta([
        { label: 'Search', value: search },
        { label: 'Status', value: status }
      ]),
      columns: [
        { key: 'employee_id', label: 'Emp ID', width: 0.85 },
        { key: 'employee_name', label: 'Employee Name', width: 1.45 },
        { key: 'stay_type', label: 'Type', width: 0.8, format: (r) => (r.stay_type === 'HOME_STAY' ? 'Home Stay' : 'Hotel Stay') },
        { key: 'hotel_name', label: 'Hotel / Residence Name', width: 1.85 },
        { key: 'room_number', label: 'Room', width: 0.65 },
        { key: 'hotel_phone', label: 'Contact', width: 1.0 },
        { key: 'hotel_address', label: 'Address', width: 2.2 },
        { key: 'checkin_date', label: 'Check-In', width: 0.85, format: (r) => formatPdfDate(r.checkin_date) },
        { key: 'checkout_date', label: 'Check-Out', width: 0.85, format: (r) => formatPdfDate(r.checkout_date) },
        { key: 'stay_status', label: 'Status', width: 0.75 }
      ],
      rows
    });

    const dateStr = pdfService.todayDateStr();
    pdfService.setPdfHeaders(res, `aiims_hotel_stays_${dateStr}.pdf`);
    res.send(pdfBuf);
  } catch (err) {
    const isProd = isProductionEnvironment();
    res.status(500).json({ success: false, error: isProd ? 'PDF export failed.' : err.message });
  }
});

// 21d. Individual Timesheet PDF Export
router.get('/admin/employees/:id/timesheet/export.pdf', requireAuthenticatedAdmin, async (req, res) => {
  try {
    const employerId = req.employerId;
    const empId = req.params.id;
    const { start_date, end_date, status } = req.query;

    const empRes = await query(
      `SELECT e.id, e.name, e.email, e.department, e.designation, e.state, e.district,
              COALESCE(t.name, 'Unassigned') AS team_name
       FROM employees e
       LEFT JOIN teams t ON e.team_id = t.id
       WHERE e.id = $1 AND e.employer_id = $2`,
      [empId, employerId]
    );
    const employee = empRes.rows[0] ? normalizeNameFields(empRes.rows[0]) : null;
    if (!employee) return res.status(404).json({ success: false, error: 'Employee not found.' });

    const params = [employerId, empId];
    let sql = `SELECT * FROM attendance WHERE employer_id = $1 AND employee_id = $2`;
    if (start_date) {
      params.push(start_date);
      sql += ` AND COALESCE(checkin_server_timestamp::date, created_at::date) >= $${params.length}::date`;
    }
    if (end_date) {
      params.push(end_date);
      sql += ` AND COALESCE(checkin_server_timestamp::date, created_at::date) <= $${params.length}::date`;
    }
    if (status && status !== 'ALL') {
      params.push(status);
      sql += ` AND attendance_status = $${params.length}`;
    }
    sql += ' ORDER BY checkin_server_timestamp DESC NULLS LAST, created_at DESC';
    const result = await query(sql, params);

    const pdfBuf = pdfService.buildTablePdf({
      title: `Individual Timesheet - ${employee.name}`,
      subtitle: `ID: ${employee.id} | ${employee.designation || 'Staff'} | ${employee.department || 'CDER'} | ${[employee.district, employee.state].filter(Boolean).join(', ') || 'All Regions'}`,
      metadata: buildFilterMeta([
        { label: 'Status', value: status },
        { label: 'From', value: start_date },
        { label: 'To', value: end_date }
      ]),
      columns: [
        { key: 'checkin_server_timestamp', label: 'Date', width: 0.95, format: (r) => formatPdfDate(r.checkin_server_timestamp || r.created_at) },
        { key: 'work_mode', label: 'Work Mode', width: 0.9, format: (r) => (r.work_mode === 'TRAVEL' ? 'Travel' : (r.work_mode === 'FIELD_WORK' ? 'Field' : 'Office')) },
        { key: 'in_time', label: 'Check-In', width: 0.9, format: (r) => formatPdfTime(r.checkin_server_timestamp) },
        { key: 'out_time', label: 'Check-Out', width: 0.9, format: (r) => formatPdfTime(r.checkout_server_timestamp) },
        { key: 'break_seconds', label: 'Break', width: 0.65, format: (r) => (r.break_seconds ? `${Math.round(r.break_seconds / 60)}m` : '0m') },
        { key: 'net_working_seconds', label: 'Net Hrs', width: 0.75, format: (r) => (r.net_working_seconds != null ? `${(r.net_working_seconds / 3600).toFixed(2)}h` : '-') },
        { key: 'checkin_address', label: 'Location / Site Notes', width: 2.5, format: (r) => r.field_site_notes || r.checkin_address || '-' },
        { key: 'attendance_status', label: 'Status', width: 1.0 }
      ],
      rows: result.rows
    });

    const dateStr = pdfService.todayDateStr();
    pdfService.setPdfHeaders(res, `timesheet_${employee.id}_${dateStr}.pdf`);
    res.send(pdfBuf);
  } catch (err) {
    const isProd = isProductionEnvironment();
    res.status(500).json({ success: false, error: isProd ? 'PDF export failed.' : err.message });
  }
});

// 21e. Leaves PDF Export
router.get('/admin/leaves/export.pdf', requireAuthenticatedAdmin, async (req, res) => {
  try {
    const employerId = req.employerId;
    const { date, employee_id, status, search } = req.query;
    const params = [employerId];
    let sql = `
      SELECT l.*, e.name AS employee_name, e.department, e.designation, e.state, e.district
      FROM employee_leaves l
      JOIN employees e ON l.employee_id = e.id
      WHERE l.employer_id = $1
    `;
    if (date) { params.push(date); sql += ` AND l.leave_date = $${params.length}`; }
    if (employee_id && employee_id !== 'ALL') { params.push(employee_id); sql += ` AND l.employee_id = $${params.length}`; }
    if (status && status !== 'ALL') { params.push(status); sql += ` AND l.status = $${params.length}`; }
    if (search && search.trim()) {
      params.push(`%${search.trim().toLowerCase()}%`);
      const n = params.length;
      sql += ` AND (LOWER(e.name) LIKE $${n} OR LOWER(l.employee_id) LIKE $${n})`;
    }
    sql += ' ORDER BY l.leave_date DESC, e.name ASC';
    const result = await query(sql, params);
    const pdfBuf = pdfService.buildTablePdf({
      title: 'Leaves & Absences Report',
      metadata: buildFilterMeta([{ label: 'Date', value: date }, { label: 'Status', value: status }, { label: 'Search', value: search }]),
      columns: [
        { key: 'leave_date', label: 'Date', width: 1.0, format: (r) => formatPdfDate(r.leave_date) },
        { key: 'employee_id', label: 'Emp ID', width: 0.9 },
        { key: 'employee_name', label: 'Employee', width: 1.8 },
        { key: 'designation', label: 'Designation', width: 1.2 },
        { key: 'leave_type', label: 'Type', width: 1.3 },
        { key: 'status', label: 'Status', width: 0.9 },
        { key: 'reason', label: 'Reason', width: 2.0 }
      ],
      rows: result.rows.map(normalizeNameFields)
    });
    pdfService.setPdfHeaders(res, `aiims_leaves_${pdfService.todayDateStr()}.pdf`);
    res.send(pdfBuf);
  } catch (err) {
    res.status(500).json({ success: false, error: isProductionEnvironment() ? 'PDF export failed.' : err.message });
  }
});

// 21f. Teams PDF Export
router.get('/teams/export.pdf', requireAuthenticatedAdmin, async (req, res) => {
  try {
    const { state, district } = req.query;
    const teams = await teamService.listTeams(req.employerId, state, district);
    const pdfBuf = pdfService.buildTablePdf({
      title: 'Teams & Regional Districts Report',
      metadata: buildFilterMeta([{ label: 'State', value: state }, { label: 'District', value: district }]),
      columns: [
        { key: 'id', label: 'Team ID', width: 1.0 },
        { key: 'name', label: 'Team Name', width: 2.0 },
        { key: 'state', label: 'State / UT', width: 1.4 },
        { key: 'district', label: 'District', width: 1.4 },
        { key: 'member_count', label: 'Members', width: 0.8 }
      ],
      rows: teams
    });
    pdfService.setPdfHeaders(res, `aiims_teams_${pdfService.todayDateStr()}.pdf`);
    res.send(pdfBuf);
  } catch (err) {
    res.status(500).json({ success: false, error: isProductionEnvironment() ? 'PDF export failed.' : err.message });
  }
});

// 21g. Geofences PDF Export
router.get('/admin/geofences/export.pdf', requireAuthenticatedAdmin, async (req, res) => {
  try {
    const { geofence_type, state, district } = req.query;
    const filters = {};
    if (geofence_type && geofence_type !== 'ALL') filters.geofenceType = geofence_type;
    if (state && state !== 'ALL') filters.state = state;
    if (district && district !== 'ALL') filters.district = district;
    const geofences = await geofenceService.listGeofences(req.employerId, filters);
    const pdfBuf = pdfService.buildTablePdf({
      title: 'Authorized Geofences Configuration',
      metadata: buildFilterMeta([
        { label: 'Type', value: geofence_type },
        { label: 'State', value: state },
        { label: 'District', value: district }
      ]),
      columns: [
        { key: 'name', label: 'Site Name', width: 1.9 },
        { key: 'state', label: 'State / District', width: 1.5, format: (r) => [r.district, r.state].filter(Boolean).join(', ') || '-' },
        { key: 'geofence_type', label: 'Type', width: 1.0 },
        { key: 'latitude', label: 'Latitude', width: 0.9 },
        { key: 'longitude', label: 'Longitude', width: 0.9 },
        { key: 'radius_meters', label: 'Radius (m)', width: 0.8 },
        { key: 'is_active', label: 'Status', width: 0.7, format: (r) => (r.is_active ? 'Active' : 'Inactive') }
      ],
      rows: geofences
    });
    pdfService.setPdfHeaders(res, `aiims_geofences_${pdfService.todayDateStr()}.pdf`);
    res.send(pdfBuf);
  } catch (err) {
    res.status(500).json({ success: false, error: isProductionEnvironment() ? 'PDF export failed.' : err.message });
  }
});

// 21h. Audit Logs PDF Export
router.get('/admin/audit-logs/export.pdf', requireAuthenticatedAdmin, async (req, res) => {
  try {
    const { event_type, employee_id, limit: limitParam } = req.query;
    const limit = Math.min(2000, Math.max(1, parseInt(limitParam || '500', 10)));
    const params = [req.employerId];
    let sql = `
      SELECT l.timestamp, l.event_type, l.employee_id, l.action, l.status, l.client_ip,
             e.name AS employee_name
      FROM audit_logs l
      LEFT JOIN employees e ON l.employee_id = e.id
      WHERE l.employer_id = $1
    `;
    if (event_type && event_type !== 'ALL') { params.push(event_type); sql += ` AND l.event_type = $${params.length}`; }
    if (employee_id && employee_id !== 'ALL') { params.push(employee_id); sql += ` AND l.employee_id = $${params.length}`; }
    params.push(limit);
    sql += ` ORDER BY l.timestamp DESC LIMIT $${params.length}`;
    const result = await query(sql, params);
    const pdfBuf = pdfService.buildTablePdf({
      title: 'Security Audit Logs Report',
      metadata: buildFilterMeta([{ label: 'Event', value: event_type }, { label: 'Employee', value: employee_id }]),
      columns: [
        { key: 'timestamp', label: 'Timestamp', width: 1.5, format: (r) => `${formatPdfDate(r.timestamp)} ${formatPdfTime(r.timestamp)}` },
        { key: 'event_type', label: 'Event Type', width: 1.8 },
        { key: 'employee_name', label: 'Employee', width: 1.5, format: (r) => r.employee_name || r.employee_id || 'System' },
        { key: 'action', label: 'Action', width: 1.4 },
        { key: 'status', label: 'Status', width: 0.85 },
        { key: 'client_ip', label: 'Client IP', width: 1.2 }
      ],
      rows: result.rows.map(normalizeNameFields)
    });
    pdfService.setPdfHeaders(res, `aiims_audit_logs_${pdfService.todayDateStr()}.pdf`);
    res.send(pdfBuf);
  } catch (err) {
    res.status(500).json({ success: false, error: isProductionEnvironment() ? 'PDF export failed.' : err.message });
  }
});

module.exports = router;
