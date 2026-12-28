'use strict';

/**
 * Enterprise Security Headers & Request Header Validation Middleware
 */

const DEFAULT_ALLOWED_ORIGINS = [
  'https://checkin-checkout-aiims.netlify.app',
  'https://attendance-fieldworkers-aiims.onrender.com',
  'https://attdcder.aiims.edu',
  'https://etfdcder.aiims.edu',
  'https://nohs.aiims.edu.in',
  'http://nohs.aiims.edu.in',
  'http://localhost:3000',
  'http://127.0.0.1:3000'
];

function getEffectiveAllowedOrigins() {
  if (process.env.ALLOWED_ORIGINS) {
    return process.env.ALLOWED_ORIGINS.split(',').map(o => o.trim().toLowerCase()).filter(Boolean);
  }
  return DEFAULT_ALLOWED_ORIGINS.map(o => o.toLowerCase());
}

/**
 * Validate whether an incoming Origin header is trusted for CORS/credentials.
 */
function isTrustedOrigin(req, origin) {
  if (!origin || typeof origin !== 'string') return false;
  let originUrl;
  try {
    originUrl = new URL(origin);
  } catch (_) {
    return false;
  }

  const normalizedOrigin = originUrl.origin.toLowerCase();
  const allowed = getEffectiveAllowedOrigins();
  if (allowed.includes(normalizedOrigin) || DEFAULT_ALLOWED_ORIGINS.map(o => o.toLowerCase()).includes(normalizedOrigin)) {
    return true;
  }

  const host = String(req.headers['host'] || '').trim().toLowerCase();
  if (host && originUrl.host.toLowerCase() === host) {
    return true;
  }

  const isProd = (process.env.NODE_ENV || process.env.APP_ENV || '').toLowerCase().trim() === 'production';
  if (!isProd && /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(normalizedOrigin)) {
    return true;
  }

  return false;
}

/**
 * Middleware: Apply Enterprise Security Response Headers
 */
function securityResponseHeaders(req, res, next) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(self), geolocation=(self), microphone=(), payment=()');

  const isProd = (process.env.NODE_ENV || process.env.APP_ENV || '').toLowerCase().trim() === 'production';
  const fwdProto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  const isHttps = Boolean(req.secure || fwdProto === 'https');
  const hostHeader = String(req.headers['host'] || '').split(':')[0].trim().toLowerCase();
  const isLocalHost = !hostHeader || hostHeader === 'localhost' || hostHeader === '127.0.0.1' || hostHeader === '::1';
  if (isProd || isHttps || !isLocalHost) {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }

  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; " +
    "script-src 'self' 'unsafe-inline' https://cdn.jsdelivr.net https://unpkg.com https://cdnjs.cloudflare.com; " +
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com https://unpkg.com; " +
    "font-src 'self' https://fonts.gstatic.com; " +
    "img-src 'self' data: blob: https://*.tile.openstreetmap.org https://tile.openstreetmap.org; " +
    "connect-src 'self'; " +
    "frame-ancestors 'none';"
  );

  next();
}

/**
 * Middleware: Validate Request Headers & Reject Header Spoofing
 */
function validateRequestHeaders(req, res, next) {
  const method = req.method.toUpperCase();

  // 1. Content-Type validation for JSON mutations
  if (['POST', 'PUT', 'PATCH'].includes(method)) {
    const contentType = (req.headers['content-type'] || '').toLowerCase();
    const contentLength = parseInt(req.headers['content-length'] || '0', 10);
    const isChunked = req.headers['transfer-encoding'] === 'chunked';
    const hasPayload = contentLength > 0 || isChunked || (req.body && Object.keys(req.body).length > 0);
    
    // If payload exists and isn't JSON, multipart, or urlencoded, return 415
    if (hasPayload && !contentType.includes('application/json') &&
        !contentType.includes('multipart/form-data') &&
        !contentType.includes('application/x-www-form-urlencoded')) {
      return res.status(415).json({
        success: false,
        error: 'Unsupported Media Type: Request Content-Type must be application/json or multipart/form-data.',
        code: 'UNSUPPORTED_MEDIA_TYPE'
      });
    }
  }

  // 2. Reject arbitrary client identity injection that attempts to impersonate authenticated users
  // Identity MUST be extracted from validated session tokens, not unverified headers
  const untrustedIdentityHeaders = ['x-injected-role', 'x-remote-user', 'x-auth-roles'];
  for (const h of untrustedIdentityHeaders) {
    if (req.headers[h]) {
      delete req.headers[h];
    }
  }

  next();
}

module.exports = {
  securityResponseHeaders,
  validateRequestHeaders,
  getEffectiveAllowedOrigins,
  isTrustedOrigin
};
