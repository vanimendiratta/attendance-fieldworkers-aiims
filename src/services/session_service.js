'use strict';

const crypto         = require('crypto');
const { query, pool } = require('../db/database');

let customQueryFn = null;

function setQueryProvider(fn) {
  customQueryFn = fn;
}

async function executeQuery(sql, params) {
  if (customQueryFn) {
    return customQueryFn(sql, params);
  }
  return query(sql, params);
}

/**
 * Session Service — Database-Backed Cryptographic Sessions (PostgreSQL)
 *
 * All methods are async. Manages active sessions for employees and
 * employer administrators:
 *  - 256-bit cryptographically random tokens (crypto.randomBytes)
 *  - Expiration validation (default 24 h employees / 8 h administrators)
 *  - Immediate server-side revocation on logout
 *  - Bulk revocation on credential change or deactivation
 */

const INACTIVITY_TIMEOUT_MS = parseInt(process.env.SESSION_INACTIVITY_TIMEOUT_MS, 10) || (15 * 60 * 1000); // 15 minutes
const MAX_ADMIN_CONCURRENT_SESSIONS = Math.max(1, parseInt(process.env.MAX_ADMIN_CONCURRENT_SESSIONS, 10) || 5);

function getMaxConcurrentSessions(sessionType) {
  return sessionType === 'admin' ? MAX_ADMIN_CONCURRENT_SESSIONS : 1;
}

// Absolute maximum session ceilings (optional cap, inactivity governs active usage)
const DEFAULT_EMPLOYEE_TTL_HOURS = 24 * 90; // 90 days absolute maximum
const DEFAULT_ADMIN_TTL_HOURS    = 24 * 7;  // 7 days absolute maximum

/**
 * Create a new database-backed session.
 * @param {Object} params
 * @param {string} params.sessionType - 'employee' | 'admin'
 * @param {string} params.userId
 * @param {string} params.employerId
 * @param {string} [params.clientIp]
 * @param {string} [params.userAgent]
 * @param {number} [params.ttlHours]
 * @param {Date|number|string} [params.currentTime] - Test clock injection
 * @returns {Promise<Object>} Created session token + metadata
 */
async function createSession({
  sessionType, userId, employerId,
  clientIp = '127.0.0.1', userAgent = 'Unknown', ttlHours = null,
  currentTime = null
}) {
  if (!sessionType || !userId || !employerId) {
    throw new Error('sessionType, userId, and employerId are required to create a session.');
  }

  const token     = crypto.randomBytes(32).toString('hex');
  const now       = currentTime ? new Date(currentTime) : new Date();
  
  // Initial expiry is set to the 30-minute inactivity timeout window
  const timeoutMs = INACTIVITY_TIMEOUT_MS;
  const expiresAt = new Date(now.getTime() + timeoutMs);

// Clean up any expired or inactive sessions for this user/session type
try {
  const inactivityCutoff = new Date(now.getTime() - INACTIVITY_TIMEOUT_MS).toISOString();
  await executeQuery(
    `UPDATE sessions
       SET is_revoked = 1
     WHERE user_id = $1 AND session_type = $2
       AND is_revoked = 0
       AND (expires_at <= $3 OR last_activity <= $4)`,
    [userId, sessionType, now.toISOString(), inactivityCutoff]
  );
} catch (err) {
  console.error('[SESSION_SERVICE] Failed to clean up expired sessions:', err.message);
  throw err;
}

// After cleanup, enforce max concurrent active sessions (1 for employee, up to 5 for admin)
const maxConcurrent = getMaxConcurrentSessions(sessionType);
try {
  const activeCutoff = new Date(now.getTime() - INACTIVITY_TIMEOUT_MS).toISOString();
  if (maxConcurrent <= 1) {
    const result = await executeQuery(
      `SELECT 1 FROM sessions
         WHERE user_id = $1 AND session_type = $2
           AND is_revoked = 0
           AND expires_at > $3
           AND last_activity > $4
         LIMIT 1`,
      [userId, sessionType, now.toISOString(), activeCutoff]
    );
    if (result && result.rowCount && result.rowCount > 0) {
      const activeErr = new Error('This account is already logged in on another device. Please log out from that device before logging in here.');
      activeErr.code = 'ACTIVE_SESSION_EXISTS';
      activeErr.status = 409;
      throw activeErr;
    }
  } else {
    const result = await executeQuery(
      `SELECT id FROM sessions
         WHERE user_id = $1 AND session_type = $2
           AND is_revoked = 0
           AND expires_at > $3
           AND last_activity > $4`,
      [userId, sessionType, now.toISOString(), activeCutoff]
    );
    const activeCount = result && Array.isArray(result.rows)
      ? result.rows.length
      : (result && result.rowCount ? result.rowCount : 0);
    if (activeCount >= maxConcurrent) {
      const activeErr = new Error(`Maximum concurrent administrator sessions (${maxConcurrent}) reached. Please log out from another device before logging in here.`);
      activeErr.code = 'ACTIVE_SESSION_EXISTS';
      activeErr.status = 409;
      throw activeErr;
    }
  }
} catch (err) {
  if (err.code === 'ACTIVE_SESSION_EXISTS') {
    throw err; // propagate expected active session error
  }
  console.error('[SESSION_SERVICE] Failed to check existing active sessions:', err.message);
  throw err;
}

  try {
    await executeQuery(
      `INSERT INTO sessions
         (id, session_type, user_id, employer_id, created_at, expires_at, last_activity, is_revoked, client_ip, user_agent)
       VALUES ($1,$2,$3,$4,$5,$6,$7,0,$8,$9)`,
      [
        token, sessionType, userId, employerId,
        now.toISOString(), expiresAt.toISOString(), now.toISOString(),
        clientIp, userAgent
      ]
    );
  } catch (err) {
    // 23505 = PostgreSQL unique_violation, or SQLite / generic UNIQUE constraint error
    const isUniqueViolation = err.code === '23505' ||
      (err.message && (err.message.includes('UNIQUE constraint') || err.message.includes('unique constraint') || err.message.includes('idx_sessions_single_active_user')));
    if (isUniqueViolation) {
      const activeErr = new Error('This account is already logged in on another device. Please log out from that device before logging in here.');
      activeErr.code = 'ACTIVE_SESSION_EXISTS';
      activeErr.status = 409;
      throw activeErr;
    }
    throw err;
  }

  return {
    token,
    sessionType,
    userId,
    employerId,
    createdAt:    now.toISOString(),
    expiresAt:    expiresAt.toISOString(),
    lastActivity: now.toISOString()
  };
}

/**
 * Retrieve and validate an active session by token.
 * Returns null if missing, expired, revoked, or if inactivity >= INACTIVITY_TIMEOUT_MS.
 *
 * @param {string} token
 * @param {Object} [options]
 * @param {Date|number|string} [options.currentTime] - Test clock injection
 * @param {boolean} [options.touch=true] - Whether to update last_activity (false for background/poll requests)
 * @returns {Promise<Object|null>}
 */
/**
 * Look up a session record by token (without modifying it or filtering on is_revoked).
 * @param {string} token
 * @returns {Promise<Object|null>}
 */
async function lookupSession(token) {
  if (!token || typeof token !== 'string') return null;
  try {
    const result = await executeQuery('SELECT * FROM sessions WHERE id = $1', [token]);
    return result && result.rows && result.rows.length > 0 ? result.rows[0] : null;
  } catch (_) {
    return null;
  }
}

/**
 * Detailed verification of session state returning explicit error codes:
 *  - VALID: Session active and within 30-min inactivity window
 *  - SESSION_EXPIRED: Inactivity timeout (>= 30 mins) or absolute expiry reached
 *  - SESSION_INVALID: Token missing, unknown, or revoked via manual logout
 *
 * @param {string} token
 * @param {Object} [options]
 * @param {Date|number|string} [options.currentTime] - Test clock injection
 * @param {boolean} [options.touch=true] - Whether to update last_activity
 * @returns {Promise<{ session: Object|null, code: string }>}
 */
async function verifySessionState(token, options = {}) {
  if (!token || typeof token !== 'string') {
    return { session: null, code: 'SESSION_INVALID' };
  }

  const now     = options.currentTime ? new Date(options.currentTime) : new Date();
  const touch   = options.touch !== false;
  const nowTime = now.getTime();

  // 1. Query for active session (is_revoked = 0)
  let result;
  try {
    result = await executeQuery(
      `SELECT * FROM sessions WHERE id = $1 AND is_revoked = 0`,
      [token]
    );
  } catch (err) {
    console.error('[SESSION_SERVICE] Database failure during session validation (failing closed):', err.message);
    const dbErr = new Error(err.message);
    dbErr.isSessionDbError = true;
    throw dbErr;
  }

  if (result && result.rows && result.rows.length > 0) {
    const session           = result.rows[0];
    const lastActivityTime  = new Date(session.last_activity).getTime();
    const expiresAtTime     = new Date(session.expires_at).getTime();
    const elapsedInactivity = nowTime - lastActivityTime;

    // Fail closed: Inactivity timeout reached (>= 30 mins) or absolute expiry reached
    if (elapsedInactivity >= INACTIVITY_TIMEOUT_MS || nowTime >= expiresAtTime) {
      await revokeSession(token, 'INACTIVITY');
      return { session: null, code: 'SESSION_EXPIRED' };
    }

    // Active and valid: touch if meaningful interaction
    if (touch) {
      const extendedExpires = new Date(nowTime + INACTIVITY_TIMEOUT_MS);
      const isoNow = now.toISOString();
      const isoExp = extendedExpires.toISOString();

      await executeQuery(
        'UPDATE sessions SET last_activity = $1, expires_at = $2 WHERE id = $3',
        [isoNow, isoExp, token]
      );

      session.last_activity = isoNow;
      session.expires_at    = isoExp;
    }

    return { session, code: 'VALID' };
  }

  // 2. Not active: inspect if session was previously revoked or expired
  try {
    const revokedRes = await executeQuery(
      `SELECT * FROM sessions WHERE id = $1`,
      [token]
    );
    if (revokedRes && revokedRes.rows && revokedRes.rows.length > 0) {
      const revRow = revokedRes.rows[0];
      if (revRow.revocation_reason === 'INACTIVITY') {
        return { session: null, code: 'SESSION_EXPIRED' };
      }
      if (revRow.revocation_reason === 'LOGOUT') {
        return { session: null, code: 'SESSION_INVALID' };
      }
      const lastAct = new Date(revRow.last_activity).getTime();
      const expAt   = new Date(revRow.expires_at).getTime();
      if ((nowTime - lastAct >= INACTIVITY_TIMEOUT_MS) || nowTime >= expAt) {
        return { session: null, code: 'SESSION_EXPIRED' };
      }
      return { session: null, code: 'SESSION_INVALID' };
    }
  } catch (_) {}

  return { session: null, code: 'SESSION_INVALID' };
}

/**
 * Retrieve and validate an active session by token.
 * Returns null if missing, expired, revoked, or if inactivity >= INACTIVITY_TIMEOUT_MS.
 *
 * @param {string} token
 * @param {Object} [options]
 * @param {Date|number|string} [options.currentTime] - Test clock injection
 * @param {boolean} [options.touch=true] - Whether to update last_activity (false for background/poll requests)
 * @returns {Promise<Object|null>}
 */
async function getSession(token, options = {}) {
  const verified = await verifySessionState(token, options);
  return verified.session;
}

/**
 * Revoke a specific session (e.g. on logout or inactivity).
 * @param {string} token
 * @param {string} [reason='LOGOUT'] - 'LOGOUT' | 'INACTIVITY' | 'CREDENTIAL_CHANGE' | 'CONCURRENT_LOGIN'
 * @returns {Promise<boolean>} True if revoked
 */
async function revokeSession(token, reason = 'LOGOUT') {
  if (!token) return false;
  try {
    let result = null;
    try {
      result = await executeQuery(
        'UPDATE sessions SET is_revoked = 1, revocation_reason = $1 WHERE id = $2',
        [reason, token]
      );
      if (result && result.rowCount > 0) return true;
    } catch (_) {}

    // Fallback if query provider or mock only handles 'WHERE id = $1'
    result = await executeQuery(
      'UPDATE sessions SET is_revoked = 1 WHERE id = $1',
      [token]
    );
    return !!(result && result.rowCount > 0);
  } catch (_) {
    return false;
  }
}

/**
 * Revoke all active sessions for a user (e.g. upon password change or account deactivation).
 * @returns {Promise<number>} Count of revoked sessions
 */
async function revokeUserSessions(userId) {
  if (!userId) return 0;
  try {
    const result = await executeQuery(
      'UPDATE sessions SET is_revoked = 1 WHERE user_id = $1 AND is_revoked = 0',
      [userId]
    );
    return result.rowCount;
  } catch (_) {
    return 0;
  }
}

/**
 * Prune expired or revoked sessions older than 7 days.
 */
async function cleanupExpiredSessions() {
  try {
    const cutoff = new Date(Date.now() - 7 * 24 * 3600 * 1000).toISOString();
    await executeQuery(
      'DELETE FROM sessions WHERE expires_at < $1 OR (is_revoked = 1 AND last_activity < $2)',
      [cutoff, cutoff]
    );
  } catch (_) {}
}

/**
 * Return the single active (non-revoked, non-expired) session for a given user identity,
 * or null if no active session exists.
 *
 * Used by login routes to enforce the single-active-session policy.
 * The caller must treat a non-null return as "this account is already logged in".
 *
 * @param {string} userId        - The user_id stored in the sessions table (employee ID or admin username)
 * @param {string} sessionType   - 'employee' | 'admin'
 * @param {Date|string} [now]    - Optional test clock injection
 * @returns {Promise<Object|null>}
 */
function normalizeClientIp(ip) {
  if (!ip || typeof ip !== 'string') return '';
  let cleaned = ip.split(',')[0].trim();
  if (cleaned.startsWith('::ffff:')) cleaned = cleaned.slice(7);
  if (cleaned === '::1') cleaned = '127.0.0.1';
  return cleaned;
}

function isSameDeviceSession(existingSession, { clientIp = '', userAgent = '', presentedTokens = [] } = {}) {
  if (!existingSession) return false;
  if (Array.isArray(presentedTokens) && existingSession.id && presentedTokens.includes(existingSession.id)) {
    return true;
  }
  const cleanReqUa = String(userAgent || '').trim();
  const cleanExistingUa = String(existingSession.user_agent || '').trim();
  if (!cleanReqUa || cleanReqUa === 'Unknown' || !cleanExistingUa || cleanExistingUa === 'Unknown') {
    return false;
  }
  if (cleanReqUa !== cleanExistingUa) {
    return false;
  }
  const reqIp = normalizeClientIp(clientIp);
  const existingIp = normalizeClientIp(existingSession.client_ip);
  return Boolean(reqIp && existingIp && reqIp === existingIp);
}

async function getActiveSessionsForUser(userId, sessionType, optionsOrNow = null) {
  if (!userId || !sessionType) return [];
  let parsedDate;
  if (optionsOrNow && typeof optionsOrNow === 'object' && !(optionsOrNow instanceof Date)) {
    parsedDate = optionsOrNow.currentTime ? new Date(optionsOrNow.currentTime) : new Date();
  } else if (optionsOrNow) {
    parsedDate = new Date(optionsOrNow);
  } else {
    parsedDate = new Date();
  }
  const nowTime = parsedDate.getTime();
  try {
    const result = await executeQuery(
      `SELECT id, created_at, last_activity, expires_at, client_ip, user_agent
         FROM sessions
        WHERE user_id = $1
          AND session_type = $2
          AND is_revoked = 0
          AND expires_at > $3
        ORDER BY last_activity DESC`,
      [userId, sessionType, new Date(nowTime).toISOString()]
    );
    if (!result || !result.rows || result.rows.length === 0) return [];

    const active = [];
    for (const row of result.rows) {
      const lastActivityTime = new Date(row.last_activity).getTime();
      const elapsed = nowTime - lastActivityTime;
      if (elapsed >= INACTIVITY_TIMEOUT_MS) {
        await revokeSession(row.id, 'INACTIVITY').catch(() => {});
        continue;
      }
      active.push(row);
    }
    return active;
  } catch (err) {
    console.error('[SESSION_SERVICE] getActiveSessionsForUser lookup error (failing open):', err.message);
    return [];
  }
}

/**
 * Acquire a session for an already-authenticated login.
 * - Employees: max 1 concurrent active session (same-device re-login replaces stale session).
 * - Administrators: up to MAX_ADMIN_CONCURRENT_SESSIONS (default 5) concurrent active sessions;
 *   same-device re-login replaces that device's stale session without consuming an extra slot.
 */
async function acquireSessionForLogin({
  sessionType, userId, employerId,
  clientIp = '127.0.0.1', userAgent = 'Unknown',
  presentedTokens = [],
  currentTime = null
}) {
  const maxConcurrent = getMaxConcurrentSessions(sessionType);
  const activeSessions = await getActiveSessionsForUser(userId, sessionType, currentTime);

  const sameDeviceSessions = activeSessions.filter((s) =>
    isSameDeviceSession(s, { clientIp, userAgent, presentedTokens })
  );

  if (sameDeviceSessions.length > 0) {
    for (const stale of sameDeviceSessions) {
      await revokeSession(stale.id, 'SAME_DEVICE_RELOGIN');
    }
  } else if (activeSessions.length >= maxConcurrent) {
    const errMsg = sessionType === 'admin'
      ? `Maximum concurrent administrator sessions (${maxConcurrent}) reached. Please log out from another device before logging in here.`
      : 'This account is already logged in on another device. Please log out from that device before logging in here.';
    const activeErr = new Error(errMsg);
    activeErr.code = 'ACTIVE_SESSION_EXISTS';
    activeErr.status = 409;
    throw activeErr;
  }

  return createSession({
    sessionType,
    userId,
    employerId,
    clientIp: normalizeClientIp(clientIp) || clientIp,
    userAgent,
    currentTime
  });
}

async function getActiveSessionForUser(userId, sessionType, optionsOrNow = null) {
  const active = await getActiveSessionsForUser(userId, sessionType, optionsOrNow);
  return active.length > 0 ? active[0] : null;
}

module.exports = {
  createSession,
  acquireSessionForLogin,
  isSameDeviceSession,
  normalizeClientIp,
  getMaxConcurrentSessions,
  getActiveSessionsForUser,
  getSession,
  verifySessionState,
  lookupSession,
  revokeSession,
  revokeUserSessions,
  cleanupExpiredSessions,
  getActiveSessionForUser,
  setQueryProvider,
  INACTIVITY_TIMEOUT_MS,
  MAX_ADMIN_CONCURRENT_SESSIONS,
  DEFAULT_EMPLOYEE_TTL_HOURS,
  DEFAULT_ADMIN_TTL_HOURS
};
