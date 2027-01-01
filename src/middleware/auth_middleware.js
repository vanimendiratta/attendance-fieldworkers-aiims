'use strict';

const sessionService = require('../services/session_service');
const { query }      = require('../db/database');

/**
 * Authentication & Authorization Middleware Suite (PostgreSQL async version)
 *
 * All middleware functions are now async because sessionService.getSession()
 * and database lookups are async (pg).
 *
 * Rules:
 *  1. Tokens extracted from Authorization header (Bearer), x-session-token, or cookie.
 *  2. Identity derived exclusively from validated database session.
 *  3. Client identity assertions cannot override session identity.
 *  4. Conflicting assertions trigger HTTP 403.
 */

// ---------------------------------------------------------------------------
// Token extraction helper (synchronous — no DB access)
// ---------------------------------------------------------------------------
function extractAllCookieTokens(req) {
  const tokens = [];
  const cookieHeader = req && req.headers ? req.headers['cookie'] : '';
  if (cookieHeader && typeof cookieHeader === 'string') {
    const regex = /(?:^|;\s*)attendance_session=([^;]+)/g;
    let m;
    while ((m = regex.exec(cookieHeader)) !== null) {
      const rawVal = m[1] ? m[1].trim() : '';
      if (!rawVal) continue;
      try {
        const decoded = decodeURIComponent(rawVal).trim();
        if (decoded && !tokens.includes(decoded)) tokens.push(decoded);
      } catch (_) {
        if (!tokens.includes(rawVal)) tokens.push(rawVal);
      }
    }
  }
  return tokens;
}

function extractToken(req) {
  // 1. Authorization: Bearer <token>
  const authHeader = req.headers['authorization'];
  if (authHeader && typeof authHeader === 'string') {
    const parts = authHeader.trim().split(/\s+/);
    if (parts.length === 2 && parts[0].toLowerCase() === 'bearer' && parts[1]) {
      return parts[1];
    }
  }

  // 2. Custom header: x-session-token
  const customHeader = req.headers['x-session-token'];
  if (customHeader && typeof customHeader === 'string' && customHeader.trim()) {
    return customHeader.trim();
  }

  // 3. Cookie: attendance_session=<token> (skip empty placeholders)
  const cookieTokens = extractAllCookieTokens(req);
  if (cookieTokens.length > 0) {
    return cookieTokens[0];
  }

  // 4. Query parameter: token=<token> or session_token=<token> (useful for media/photo requests)
  if (req.query && (req.query.token || req.query.session_token)) {
    const qToken = req.query.token || req.query.session_token;
    if (typeof qToken === 'string' && qToken.trim()) {
      return qToken.trim();
    }
  }

  return null;
}

// ---------------------------------------------------------------------------
// Helpers: Session touch & test clock options, Cache-Control headers
// ---------------------------------------------------------------------------
function getSessionOptions(req) {
  const isBackground = req.headers['x-background-request'] === 'true' || req.headers['x-session-touch'] === 'false';
  const currentTime = (process.env.NODE_ENV !== 'production' && req.headers['x-test-current-time'])
    ? req.headers['x-test-current-time']
    : null;
  return { touch: !isBackground, currentTime };
}

function setNoCacheHeaders(res) {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate, max-age=0');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
}

// ---------------------------------------------------------------------------
// Middleware: Require an active Employee session
// ---------------------------------------------------------------------------
async function requireAuthenticatedEmployee(req, res, next) {
  setNoCacheHeaders(res);
  try {
    const token = extractToken(req);
    if (!token) {
      return res.status(401).json({
        success: false,
        error: 'Authentication required. Please sign in with your employee credentials.',
        code: 'UNAUTHENTICATED'
      });
    }

    const verification = await sessionService.verifySessionState(token, getSessionOptions(req));
    if (!verification.session) {
      const code = verification.code === 'SESSION_EXPIRED' ? 'SESSION_EXPIRED' : 'SESSION_INVALID';
      const msg = code === 'SESSION_EXPIRED'
        ? 'Session expired due to inactivity. Please sign in again.'
        : 'Session is invalid or has been logged out. Please sign in again.';
      return res.status(401).json({
        success: false,
        error: msg,
        code
      });
    }

    const session = verification.session;
    if (session.session_type !== 'employee') {
      return res.status(403).json({
        success: false,
        error: 'Forbidden: Employee credentials required for this operation.',
        code: 'FORBIDDEN'
      });
    }

    const empResult = await query(
      'SELECT * FROM employees WHERE id = $1 AND employer_id = $2',
      [session.user_id, session.employer_id]
    );
    const employee = empResult.rows[0];

    if (!employee) {
      return res.status(403).json({ success: false, error: 'Forbidden: Employee record not found.' });
    }

    if (!employee.is_active) {
      return res.status(403).json({
        success: false,
        error: 'Forbidden: Employee account has been deactivated.'
      });
    }

    // Check for identity conflict / tampering
    const requestedEmpId = req.headers['x-employee-id'] || req.query.employee_id || req.body?.employee_id;
    if (requestedEmpId && String(requestedEmpId).trim() !== employee.id) {
      return res.status(403).json({
        success: false,
        error: `Identity conflict: Cannot perform action for employee '${requestedEmpId}'. Authenticated as '${employee.id}'.`
      });
    }

    req.session    = session;
    req.employee   = employee;
    req.employerId = employee.employer_id;
    next();
  } catch (err) {
    console.error('[AUTH_MIDDLEWARE] Employee authentication failure (failing closed):', err.message);
    return res.status(401).json({
      success: false,
      error: 'Session verification failed. Please sign in again.',
      code: 'SESSION_ERROR'
    });
  }
}

const READONLY_VERIFIER_ROLE = 'readonly_verifier';
const READONLY_DEFAULT_PERMISSIONS = ['attendance:read', 'hotel_stays:read', 'timesheets:read'];

function parsePermissions(raw) {
  if (Array.isArray(raw)) return raw.map((p) => String(p).trim()).filter(Boolean);
  if (typeof raw === 'string' && raw.trim()) {
    return raw.split(',').map((p) => p.trim()).filter(Boolean);
  }
  return [];
}

function getRequestApiPath(req) {
  const raw = req.originalUrl || req.url || req.path || '';
  const pathOnly = raw.split('?')[0];
  const apiIdx = pathOnly.indexOf('/api/');
  if (apiIdx !== -1) return pathOnly.slice(apiIdx + 4); // starts with '/'
  if (pathOnly.startsWith('/')) return pathOnly;
  return `/${pathOnly}`;
}

function isReadOnlyAdminRequestAllowed(req) {
  const method = String(req.method || 'GET').toUpperCase();
  const apiPath = getRequestApiPath(req);

  // Allow logout and session check
  if (method === 'POST' && apiPath === '/auth/logout') return true;
  if (method === 'GET' && apiPath === '/auth/session/status') return true;

  // Strictly block all other mutating methods for read-only verifiers
  if (method !== 'GET' && method !== 'HEAD') return false;

  // Exact read-only allowlist (Attendance, Hotel Stays, Timesheets, Photos, filter lookups)
  const allowedPatterns = [
    /^\/admin\/hotel-stays\/?$/,
    /^\/admin\/hotel-stays\/export\.csv$/,
    /^\/admin\/hotel-stays\/export\.pdf$/,
    /^\/admin\/employees\/[^/]+\/hotel-stays\/?$/,
    /^\/admin\/attendance\/?$/,
    /^\/admin\/attendance\/export\.csv$/,
    /^\/admin\/attendance\/export\.pdf$/,
    /^\/admin\/absentees\/?$/,
    /^\/admin\/absentees\/export\.pdf$/,
    /^\/admin\/attendance\/[^/]+$/,
    /^\/admin\/employees\/[^/]+\/timesheet\/?$/,
    /^\/admin\/employees\/[^/]+\/timesheet\/export\.csv$/,
    /^\/admin\/employees\/[^/]+\/timesheet\/export\.pdf$/,
    /^\/admin\/holidays\/?$/,
    /^\/employees\/?$/,
    /^\/teams\/?$/,
    /^\/attendance\/photo\/?$/,
    /^\/attendance\/photo-signed-url\/?$/,
    /^\/attendance\/[^/]+\/photo\/[^/]+\/?$/,
    /^\/attendance\/[^/]+\/photo-signed-url\/?$/,
    /^\/organization\/?$/,
    /^\/config\/?$/,
    /^\/locations\//,
    /^\/health\/?$/
  ];

  // Explicitly block attendance matrix if accessed outside attendance verification scope
  if (apiPath === '/admin/attendance/matrix') return false;

  return allowedPatterns.some((re) => re.test(apiPath));
}

async function resolveAdminIdentity(session, employer) {
  const primaryUsername = employer.admin_username ? String(employer.admin_username).trim() : '';
  const sessionUser = session.user_id ? String(session.user_id).trim() : '';

  if (primaryUsername && sessionUser.toLowerCase() === primaryUsername.toLowerCase()) {
    return {
      username: primaryUsername,
      displayName: primaryUsername,
      email: null,
      role: 'super_admin',
      permissions: ['*'],
      isReadOnly: false,
      employer_id: employer.id
    };
  }

  const acctRes = await query(
    `SELECT id, username, email, display_name, role, permissions, is_active
       FROM admin_accounts
      WHERE employer_id = $1
        AND (LOWER(username) = LOWER($2) OR LOWER(email) = LOWER($2))
      LIMIT 1`,
    [employer.id, sessionUser]
  );
  const acct = acctRes.rows[0];
  if (!acct || !acct.is_active) {
    return null;
  }

  const role = acct.role || READONLY_VERIFIER_ROLE;
  const permissions = parsePermissions(acct.permissions);
  const isReadOnly = role === READONLY_VERIFIER_ROLE;

  return {
    id: acct.id,
    username: acct.username,
    displayName: acct.display_name || acct.username,
    email: acct.email,
    role,
    permissions: permissions.length > 0 ? permissions : (isReadOnly ? READONLY_DEFAULT_PERMISSIONS : []),
    isReadOnly,
    employer_id: employer.id
  };
}

// ---------------------------------------------------------------------------
// Middleware: Require an active Employer Administrator session
// ---------------------------------------------------------------------------
async function requireAuthenticatedAdmin(req, res, next) {
  setNoCacheHeaders(res);
  try {
    const token = extractToken(req);
    if (!token) {
      return res.status(401).json({
        success: false,
        error: 'Administrator authentication required. Please sign in to the operations portal.',
        code: 'UNAUTHENTICATED'
      });
    }

    const verification = await sessionService.verifySessionState(token, getSessionOptions(req));
    if (!verification.session) {
      const code = verification.code === 'SESSION_EXPIRED' ? 'SESSION_EXPIRED' : 'SESSION_INVALID';
      const msg = code === 'SESSION_EXPIRED'
        ? 'Admin session expired due to inactivity. Please sign in again.'
        : 'Admin session is invalid or has been logged out. Please sign in again.';
      return res.status(401).json({
        success: false,
        error: msg,
        code
      });
    }

    const session = verification.session;
    if (session.session_type !== 'admin') {
      return res.status(403).json({
        success: false,
        error: 'Forbidden: Employer administrator privileges required.',
        code: 'FORBIDDEN'
      });
    }

    const orgResult = await query(
      'SELECT * FROM organizations WHERE id = $1',
      [session.employer_id]
    );
    const employer = orgResult.rows[0];

    if (!employer) {
      return res.status(403).json({ success: false, error: 'Forbidden: Employer organization not found.' });
    }

    // Enforce Tenant Isolation
    const requestedEmployerId = req.headers['x-employer-id'] || req.query.employer_id || req.body?.employer_id;
    if (requestedEmployerId && String(requestedEmployerId).trim() !== employer.id) {
      return res.status(403).json({
        success: false,
        error: `Tenant isolation violation: Authenticated admin belongs to '${employer.id}' and cannot access or modify '${requestedEmployerId}'.`
      });
    }

    const adminIdentity = await resolveAdminIdentity(session, employer);
    if (!adminIdentity) {
      return res.status(403).json({
        success: false,
        error: 'Forbidden: Administrator account is inactive or no longer authorized.',
        code: 'FORBIDDEN'
      });
    }

    if (adminIdentity.isReadOnly && !isReadOnlyAdminRequestAllowed(req)) {
      return res.status(403).json({
        success: false,
        code: 'READ_ONLY_FORBIDDEN',
        error: 'Forbidden: This account has read-only access limited to Attendance, Hotel Stays, and Timesheets.'
      });
    }

    const { admin_password: _, ...safeEmployer } = employer;
    req.session    = session;
    req.admin      = { ...adminIdentity, employer: safeEmployer };
    req.employerId = employer.id;
    next();
  } catch (err) {
    console.error('[AUTH_MIDDLEWARE] Admin authentication failure (failing closed):', err.message);
    return res.status(401).json({
      success: false,
      error: 'Session verification failed. Please sign in again.',
      code: 'SESSION_ERROR'
    });
  }
}

// ---------------------------------------------------------------------------
// Middleware: Require either an authenticated Employee OR Administrator session
// ---------------------------------------------------------------------------
async function requireAuthenticatedUser(req, res, next) {
  setNoCacheHeaders(res);
  try {
    const token = extractToken(req);
    if (!token) {
      return res.status(401).json({
        success: false,
        error: 'Authentication required.',
        code: 'UNAUTHENTICATED'
      });
    }

    const verification = await sessionService.verifySessionState(token, getSessionOptions(req));
    if (!verification.session) {
      const code = verification.code === 'SESSION_EXPIRED' ? 'SESSION_EXPIRED' : 'SESSION_INVALID';
      const msg = code === 'SESSION_EXPIRED'
        ? 'Session expired due to inactivity. Please sign in again.'
        : 'Session is invalid or has been logged out. Please sign in again.';
      return res.status(401).json({
        success: false,
        error: msg,
        code
      });
    }

    const session = verification.session;
    if (session.session_type === 'employee') {
      const empResult = await query(
        'SELECT * FROM employees WHERE id = $1 AND employer_id = $2 AND is_active = 1',
        [session.user_id, session.employer_id]
      );
      const employee = empResult.rows[0];
      if (!employee) {
        return res.status(403).json({ success: false, error: 'Forbidden: Active employee record not found.' });
      }
      req.session    = session;
      req.employee   = employee;
      req.employerId = employee.employer_id;
      req.userType   = 'employee';
      return next();
    }

    if (session.session_type === 'admin') {
      const orgResult = await query(
        'SELECT * FROM organizations WHERE id = $1',
        [session.employer_id]
      );
      const employer = orgResult.rows[0];
      if (!employer) {
        return res.status(403).json({ success: false, error: 'Forbidden: Organization not found.' });
      }
      const adminIdentity = await resolveAdminIdentity(session, employer);
      if (!adminIdentity) {
        return res.status(403).json({ success: false, error: 'Forbidden: Administrator account is inactive or unauthorized.' });
      }
      if (adminIdentity.isReadOnly && !isReadOnlyAdminRequestAllowed(req)) {
        return res.status(403).json({
          success: false,
          code: 'READ_ONLY_FORBIDDEN',
          error: 'Forbidden: This account has read-only access limited to Attendance, Hotel Stays, and Timesheets.'
        });
      }
      req.session    = session;
      req.admin      = adminIdentity;
      req.employerId = employer.id;
      req.userType   = 'admin';
      return next();
    }

    return res.status(403).json({ success: false, error: 'Forbidden: Invalid session type.' });
  } catch (err) {
    console.error('[AUTH_MIDDLEWARE] User authentication failure (failing closed):', err.message);
    return res.status(401).json({
      success: false,
      error: 'Session verification failed. Please sign in again.',
      code: 'SESSION_ERROR'
    });
  }
}

module.exports = {
  extractToken,
  extractAllCookieTokens,
  requireAuthenticatedEmployee,
  requireAuthenticatedAdmin,
  requireAuthenticatedUser,
  isReadOnlyAdminRequestAllowed,
  resolveAdminIdentity,
  READONLY_VERIFIER_ROLE
};
