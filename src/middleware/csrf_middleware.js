'use strict';

const crypto = require('crypto');
const { getEffectiveAllowedOrigins } = require('./security_headers');

const CSRF_SECRET = process.env.CSRF_SECRET || process.env.JWT_SECRET || 'aiims-cder-secure-csrf-salt-2026';

/**
 * Generate a cryptographically signed CSRF token
 *
 * @param {string} [sessionId='anon']
 * @returns {string} token formatted as timestamp.random.hmacSignature
 */
function generateCsrfToken(sessionId = 'anon') {
  const timestamp = Date.now().toString(36);
  const nonce = crypto.randomBytes(16).toString('hex');
  const payload = `${timestamp}.${sessionId}.${nonce}`;
  const signature = crypto.createHmac('sha256', CSRF_SECRET).update(payload).digest('hex');
  return `${payload}.${signature}`;
}

/**
 * Validate a cryptographically signed CSRF token
 *
 * @param {string} token
 * @param {string} [expectedSessionId]
 * @param {number} [maxAgeMs=86400000] - 24 hours
 * @returns {boolean}
 */
function verifyCsrfToken(token, expectedSessionId = null, maxAgeMs = 86400000) {
  if (!token || typeof token !== 'string') return false;
  const parts = token.split('.');
  if (parts.length !== 4) return false;

  const [timestampStr, tokenSessionId, nonce, signature] = parts;
  const timestamp = parseInt(timestampStr, 36);

  if (isNaN(timestamp) || Date.now() - timestamp > maxAgeMs) {
    return false; // Expired
  }

  if (expectedSessionId && tokenSessionId !== 'anon' && tokenSessionId !== expectedSessionId) {
    return false; // Session mismatch
  }

  const payload = `${timestampStr}.${tokenSessionId}.${nonce}`;
  const expectedSig = crypto.createHmac('sha256', CSRF_SECRET).update(payload).digest('hex');

  try {
    return crypto.timingSafeEqual(Buffer.from(signature, 'hex'), Buffer.from(expectedSig, 'hex'));
  } catch (_) {
    return false;
  }
}

/**
 * CSRF Protection Middleware
 *
 * 1. Validates Origin & Referer headers against trusted allowlist on all state-changing requests.
 * 2. If request is using ambient cookie-based authentication, mandates valid X-CSRF-Token.
 * 3. Does not break pure non-ambient Bearer token API clients.
 */
function csrfProtection(req, res, next) {
  const method = req.method.toUpperCase();
  const safeMethods = ['GET', 'HEAD', 'OPTIONS'];

  if (safeMethods.includes(method)) {
    return next();
  }

  // 1. Origin / Referer Validation (Anti-Cross-Origin Forgery)
  const origin = req.headers['origin'];
  const referer = req.headers['referer'];
  const host = req.headers['host'];
  const allowed = getEffectiveAllowedOrigins();

  if (origin) {
    try {
      const originUrl = new URL(origin);
      const originNormalized = originUrl.origin.toLowerCase();
      const isAllowedOrigin = allowed.some(a => originNormalized === a || originNormalized.endsWith(a.replace(/^https?:\/\//, '')));
      const isSameHost = host && originUrl.host.toLowerCase() === host.toLowerCase();

      if (!isAllowedOrigin && !isSameHost) {
        return res.status(403).json({
          success: false,
          error: `Cross-Site Request Forgery blocked: Untrusted Origin '${origin}'.`,
          code: 'CSRF_ORIGIN_DENIED'
        });
      }
    } catch (_) {
      return res.status(403).json({
        success: false,
        error: 'Malformed Origin header.',
        code: 'CSRF_MALFORMED_ORIGIN'
      });
    }
  } else if (referer) {
    try {
      const refererUrl = new URL(referer);
      const refererOrigin = refererUrl.origin.toLowerCase();
      const isAllowedReferer = allowed.some(a => refererOrigin === a || refererOrigin.endsWith(a.replace(/^https?:\/\//, '')));
      const isSameHost = host && refererUrl.host.toLowerCase() === host.toLowerCase();

      if (!isAllowedReferer && !isSameHost) {
        return res.status(403).json({
          success: false,
          error: `Cross-Site Request Forgery blocked: Untrusted Referer '${referer}'.`,
          code: 'CSRF_REFERER_DENIED'
        });
      }
    } catch (_) {
      // Ignore malformed referer in non-production
    }
  }

  // 2. Cookie-based ambient session check
  const cookieHeader = req.headers['cookie'] || '';
  const hasSessionCookie = cookieHeader.includes('attendance_session=');
  const hasBearerAuth = req.headers['authorization'] && req.headers['authorization'].toLowerCase().startsWith('bearer ');

  // If request relies on cookie auth without Bearer header, require and validate CSRF token
  const suppliedCsrfToken = req.headers['x-csrf-token'] || req.headers['x-xsrf-token'] || (req.body && req.body._csrf);

  if (hasSessionCookie && !hasBearerAuth) {
    if (!suppliedCsrfToken || !verifyCsrfToken(suppliedCsrfToken)) {
      return res.status(403).json({
        success: false,
        error: 'Forbidden: Missing or invalid CSRF token for cookie-authenticated request.',
        code: 'CSRF_TOKEN_INVALID'
      });
    }
  } else if (suppliedCsrfToken) {
    // If client proactively provides a token, verify its integrity
    if (!verifyCsrfToken(suppliedCsrfToken)) {
      return res.status(403).json({
        success: false,
        error: 'Forbidden: Invalid CSRF token.',
        code: 'CSRF_TOKEN_INVALID'
      });
    }
  }

  next();
}

module.exports = {
  generateCsrfToken,
  verifyCsrfToken,
  csrfProtection
};

