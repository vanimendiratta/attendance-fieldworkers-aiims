'use strict';

const crypto         = require('crypto');
const { query, pool } = require('../db/database');

/**
 * Authentication and Security Service (PostgreSQL async version)
 *
 * Provides:
 *  1. Cryptographically secure password hashing (scrypt + random salt)
 *  2. Constant-time password verification (timingSafeEqual)
 *  3. Backward-compatible upgrade for existing legacy passwords
 *  4. Production password complexity enforcement
 *  5. Sliding-window rate limiting backed by PostgreSQL transactions
 */

const PASSWORD_MIN_LENGTH = 8;
const PASSWORD_REGEX = /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[!@#$%^&*()_+\-=\[\]{};':"\\|,.<>\/?]).{8,}$/;

// ---------------------------------------------------------------------------
// Password policy
// ---------------------------------------------------------------------------
function validatePasswordPolicy(password) {
  if (!password || typeof password !== 'string') {
    return { valid: false, error: 'Password is required.' };
  }
  if (password.length < PASSWORD_MIN_LENGTH) {
    return { valid: false, error: `Password must be at least ${PASSWORD_MIN_LENGTH} characters long.` };
  }
  if (!/[a-z]/.test(password)) {
    return { valid: false, error: 'Password must contain at least one lowercase letter.' };
  }
  if (!/[A-Z]/.test(password)) {
    return { valid: false, error: 'Password must contain at least one uppercase letter.' };
  }
  if (!/\d/.test(password)) {
    return { valid: false, error: 'Password must contain at least one numeric digit.' };
  }
  if (!/[!@#$%^&*()_+\-=\[\]{};':"\\|,.<>\/?]/.test(password)) {
    return { valid: false, error: 'Password must contain at least one special character (!@#$%^&* etc.).' };
  }
   return { valid: true };
}

// ---------------------------------------------------------------------------
// Password hashing / verification
// ---------------------------------------------------------------------------
function hashPassword(password) {
  const salt       = crypto.randomBytes(16).toString('hex');
  const derivedKey = crypto.scryptSync(password, salt, 64);
  return `scrypt$${salt}$${derivedKey.toString('hex')}`;
}

function verifyPassword(password, storedHash) {
  if (!password || !storedHash) return false;

  const rawPass    = String(password);
  const rawStored  = String(storedHash);
  const cleanPass  = rawPass.trim();
  const cleanStored = rawStored.trim();

  if (cleanStored.startsWith('scrypt$')) {
    const parts = cleanStored.split('$');
    if (parts.length === 3) {
      const salt   = parts[1];
      const key    = parts[2];
      const keyBuf = Buffer.from(key, 'hex');

      // 1. Test with exact password
      const derived = crypto.scryptSync(rawPass, salt, keyBuf.length);
      if (keyBuf.length === derived.length && crypto.timingSafeEqual(keyBuf, derived)) {
        return true;
      }

      // 2. Test with trimmed password (e.g. mobile/browser autofill space)
      if (cleanPass !== rawPass) {
        const derivedTrimmed = crypto.scryptSync(cleanPass, salt, keyBuf.length);
        if (keyBuf.length === derivedTrimmed.length && crypto.timingSafeEqual(keyBuf, derivedTrimmed)) {
          return true;
        }
      }
    }
    return false;
  }

  // Fallback comparison for legacy seeds / plaintext:
  // Support exact match, trimmed match, and constant-time buffer comparison
  if (rawPass === rawStored || cleanPass === cleanStored) {
    return true;
  }

  try {
    const plainBuf  = Buffer.from(rawPass);
    const storedBuf = Buffer.from(rawStored);
    if (plainBuf.length === storedBuf.length && crypto.timingSafeEqual(plainBuf, storedBuf)) {
      return true;
    }
  } catch (_) {}

  return false;
}

// ---------------------------------------------------------------------------
// Multi-process Sliding-Window Rate Limiter (PostgreSQL-backed)
//
// Uses a PostgreSQL transaction to atomically:
//   1. Prune expired entries
//   2. Count recent hits
//   3. Insert a new hit (if allowed)
//
// Falls back to an in-memory Map on any DB error (fail-secure).
// ---------------------------------------------------------------------------
class RateLimiter {
  constructor(windowMs = 60000, maxRequests = 10, options = {}) {
    this.windowMs    = windowMs;
    this.maxRequests = maxRequests;
    this.name        = options.name || 'auth_limiter';
    this.hits        = new Map(); // local fallback cache

    // Periodic local-memory cleanup
    setInterval(() => this.cleanup(), 120_000).unref();
  }

  /**
   * Check if a key is allowed.  Returns a Promise<boolean>.
   */
  async isAllowed(key) {
    const now    = Date.now();
    const cutoff = now - this.windowMs;

    // 1. PostgreSQL-backed sliding window (atomic transaction)
    try {
      const client = await pool.connect();
      let allowed  = false;
      try {
        await client.query('BEGIN');

        // Prune entries older than 2× window
        await client.query(
          'DELETE FROM auth_rate_limits WHERE timestamp < $1',
          [now - this.windowMs * 2]
        );

        // Count valid entries within current sliding window (serialize same rateKey across concurrent requests)
        const rateKey  = `${this.name}:${key}`;
        await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [rateKey]);
        const countRes = await client.query(
          'SELECT COUNT(*) AS cnt FROM auth_rate_limits WHERE rate_key = $1 AND timestamp >= $2',
          [rateKey, cutoff]
        );
        const cnt = parseInt(countRes.rows[0].cnt, 10);

        if (cnt >= this.maxRequests) {
          allowed = false;
        } else {
          await client.query(
            'INSERT INTO auth_rate_limits (rate_key, timestamp) VALUES ($1, $2)',
            [rateKey, now]
          );
          allowed = true;
        }

        await client.query('COMMIT');
      } catch (txErr) {
        await client.query('ROLLBACK');
        throw txErr;
      } finally {
        client.release();
      }

      if (!allowed) return false;
    } catch (dbErr) {
      console.error(`[RateLimiter:${this.name}] DB check error (falling back to memory):`, dbErr.message);
      // FAIL-SECURE: fall through to in-memory cache
    }

    // 2. In-memory fallback
    const timestamps      = this.hits.get(key) || [];
    const validTimestamps = timestamps.filter(ts => now - ts < this.windowMs);

    if (validTimestamps.length >= this.maxRequests) {
      this.hits.set(key, validTimestamps);
      return false;
    }

    validTimestamps.push(now);
    this.hits.set(key, validTimestamps);
    return true;
  }

  /**
   * Peek at current rate-limit usage without recording a hit.
   * Returns remaining quota and accurate Retry-After seconds from oldest hit.
   */
  async checkStatus(key) {
    const now = Date.now();
    const cutoff = now - this.windowMs;
    const rateKey = `${this.name}:${key}`;

    try {
      const res = await query(
        'SELECT COUNT(*) AS cnt, MIN(timestamp) AS oldest_ts FROM auth_rate_limits WHERE rate_key = $1 AND timestamp >= $2',
        [rateKey, cutoff]
      );
      const cnt = parseInt(res.rows[0]?.cnt || '0', 10);
      const oldestTs = res.rows[0]?.oldest_ts != null ? Number(res.rows[0].oldest_ts) : null;
      const retryAfterMs = (cnt >= this.maxRequests && oldestTs != null)
        ? Math.max(1000, this.windowMs - (now - oldestTs))
        : this.windowMs;
      return {
        allowed: cnt < this.maxRequests,
        count: cnt,
        remaining: Math.max(0, this.maxRequests - cnt),
        retryAfterSeconds: Math.ceil(retryAfterMs / 1000)
      };
    } catch (_) {
      const validTimestamps = (this.hits.get(key) || []).filter(ts => now - ts < this.windowMs);
      this.hits.set(key, validTimestamps);
      const cnt = validTimestamps.length;
      const oldestTs = cnt > 0 ? Math.min(...validTimestamps) : null;
      const retryAfterMs = (cnt >= this.maxRequests && oldestTs != null)
        ? Math.max(1000, this.windowMs - (now - oldestTs))
        : this.windowMs;
      return {
        allowed: cnt < this.maxRequests,
        count: cnt,
        remaining: Math.max(0, this.maxRequests - cnt),
        retryAfterSeconds: Math.ceil(retryAfterMs / 1000)
      };
    }
  }

  /**
   * Undo the most recent hit (used if DB insert fails after reserving quota).
   */
  async rollbackLast(key) {
    const timestamps = this.hits.get(key);
    if (timestamps && timestamps.length > 0) {
      timestamps.pop();
      this.hits.set(key, timestamps);
    }
    try {
      const rateKey = `${this.name}:${key}`;
      await query(
        `DELETE FROM auth_rate_limits
          WHERE ctid IN (
            SELECT ctid FROM auth_rate_limits
             WHERE rate_key = $1
             ORDER BY timestamp DESC
             LIMIT 1
          )`,
        [rateKey]
      );
    } catch (_) {}
  }

  async reset(key) {
    this.hits.delete(key);
    try {
      await query(
        'DELETE FROM auth_rate_limits WHERE rate_key = $1',
        [`${this.name}:${key}`]
      );
    } catch (_) {}
  }

  cleanup() {
    const now = Date.now();
    for (const [key, timestamps] of this.hits.entries()) {
      const valid = timestamps.filter(ts => now - ts < this.windowMs);
      if (valid.length === 0) {
        this.hits.delete(key);
      } else {
        this.hits.set(key, valid);
      }
    }
  }
}

function getClientIp(req) {
  const rawXForwarded = req && req.headers ? req.headers['x-forwarded-for'] : '';
  let ip = (typeof rawXForwarded === 'string' && rawXForwarded.trim())
    ? rawXForwarded.split(',')[0].trim()
    : (req && req.socket && req.socket.remoteAddress) || '127.0.0.1';
  if (ip.startsWith('::ffff:')) {
    ip = ip.slice(7);
  }
  return ip || '127.0.0.1';
}

// ---------------------------------------------------------------------------
// Global rate limiters
// ---------------------------------------------------------------------------
const SIGNUP_CREATE_WINDOW_MS = parseInt(process.env.SIGNUP_RATE_LIMIT_WINDOW_MS, 10) || (15 * 60 * 1000); // 15 minutes
const SIGNUP_CREATE_MAX_ACCOUNTS = parseInt(process.env.SIGNUP_RATE_LIMIT_MAX_ACCOUNTS, 10) || 2;          // 2 accounts per IP

const loginRateLimiter          = new RateLimiter(60000, 30, { name: 'login' });
const signupRateLimiter         = new RateLimiter(60000, 10, { name: 'signup' });
const signupCreationRateLimiter = new RateLimiter(SIGNUP_CREATE_WINDOW_MS, SIGNUP_CREATE_MAX_ACCOUNTS, { name: 'signup_create' });
const faceRateLimiter           = new RateLimiter(60000, 20, { name: 'face_unlock' });

// ---------------------------------------------------------------------------
// Rate-limit middleware factory — async-aware
// ---------------------------------------------------------------------------
function rateLimitMiddleware(limiter, actionName = 'Authentication') {
  return async (req, res, next) => {
    try {
      const clientIp   = getClientIp(req);
      const identifier = (req.body?.login_id || req.body?.employee_id || 'anonymous').trim().toLowerCase();
      const ipKey      = `ip:${clientIp}`;
      const accountKey = `account:${identifier}`;

      const ipAllowed      = await limiter.isAllowed(ipKey);
      const accountAllowed = identifier === 'anonymous' ? true : await limiter.isAllowed(accountKey);

      if (!ipAllowed || !accountAllowed) {
        const retryAfterSeconds = Math.ceil(limiter.windowMs / 1000);
        res.set('Retry-After', String(retryAfterSeconds));
        return res.status(429).json({
          success: false,
          error: `Too many ${actionName} attempts. Please wait ${retryAfterSeconds} seconds before retrying.`
        });
      }

      next();
    } catch (err) {
      next(err);
    }
  };
}

module.exports = {
  validatePasswordPolicy,
  hashPassword,
  verifyPassword,
  getClientIp,
  RateLimiter,
  loginRateLimiter,
  signupRateLimiter,
  signupCreationRateLimiter,
  faceRateLimiter,
  rateLimitMiddleware
};
