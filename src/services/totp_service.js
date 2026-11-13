'use strict';

/**
 * TOTP Service — RFC 6238 compliant Time-based One-Time Password implementation
 *
 * Implements TOTP natively using Node.js built-in crypto module.
 * No external dependencies (no otplib, no qrcode packages).
 *
 * Security properties:
 *  - AES-256-GCM encryption for TOTP secrets at rest
 *  - Replay prevention via last-used counter tracking
 *  - Clock-drift tolerance of +/-1 time step (30 seconds each)
 *  - Recovery codes use scrypt hashing (via authService)
 *  - Encryption key derived from env var or fallback for development
 */

const crypto = require('crypto');

// ---------------------------------------------------------------------------
// Encryption key management
// ---------------------------------------------------------------------------

const ENCRYPTION_ALGO = 'aes-256-gcm';

/**
 * Returns a 32-byte Buffer encryption key.
 * Production: ADMIN_2FA_ENCRYPTION_KEY env var (64 hex chars = 32 bytes).
 * Development fallback: SHA-256 of a deterministic seed (never use in production).
 */
function getEncryptionKey() {
  const envKey = process.env.ADMIN_2FA_ENCRYPTION_KEY;
  if (envKey) {
    if (envKey.length !== 64) {
      throw new Error('[TOTP] ADMIN_2FA_ENCRYPTION_KEY must be a 64-character hex string (32 bytes).');
    }
    return Buffer.from(envKey, 'hex');
  }
  // Development fallback — deterministic but NOT secure for production
  const seed = (process.env.DATABASE_URL || 'attendance_dev_totp_fallback_key') + 'admin2fa';
  return crypto.createHash('sha256').update(seed).digest();
}

// ---------------------------------------------------------------------------
// Base32 encoding / decoding (RFC 4648, no padding required for TOTP)
// ---------------------------------------------------------------------------

const BASE32_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

function base32Encode(buffer) {
  let bits = 0;
  let value = 0;
  let output = '';

  for (let i = 0; i < buffer.length; i++) {
    value = (value << 8) | buffer[i];
    bits += 8;
    while (bits >= 5) {
      output += BASE32_CHARS[(value >>> (bits - 5)) & 0x1f];
      bits -= 5;
    }
  }
  if (bits > 0) {
    output += BASE32_CHARS[(value << (5 - bits)) & 0x1f];
  }
  return output;
}

function base32Decode(encoded) {
  const str = encoded.toUpperCase().replace(/=+$/, '').replace(/\s/g, '');
  let bits = 0;
  let value = 0;
  let index = 0;
  const output = Buffer.alloc(Math.floor((str.length * 5) / 8));

  for (let i = 0; i < str.length; i++) {
    const charIndex = BASE32_CHARS.indexOf(str[i]);
    if (charIndex === -1) throw new Error(`[TOTP] Invalid base32 character: ${str[i]}`);
    value = (value << 5) | charIndex;
    bits += 5;
    if (bits >= 8) {
      output[index++] = (value >>> (bits - 8)) & 0xff;
      bits -= 8;
    }
  }
  return output.slice(0, index);
}

// ---------------------------------------------------------------------------
// HOTP (HMAC-based OTP) — RFC 4226
// ---------------------------------------------------------------------------

function hotp(secretBytes, counter) {
  // Counter as 8-byte big-endian buffer
  const counterBuf = Buffer.alloc(8);
  const counterBig = BigInt(counter);
  counterBuf.writeBigUInt64BE(counterBig);

  const hmac = crypto.createHmac('sha1', secretBytes);
  hmac.update(counterBuf);
  const digest = hmac.digest();

  // Dynamic truncation
  const offset = digest[digest.length - 1] & 0x0f;
  const truncated =
    ((digest[offset] & 0x7f) << 24) |
    ((digest[offset + 1] & 0xff) << 16) |
    ((digest[offset + 2] & 0xff) << 8) |
    (digest[offset + 3] & 0xff);

  return String(truncated % 1_000_000).padStart(6, '0');
}

// ---------------------------------------------------------------------------
// TOTP generation and verification — RFC 6238
// ---------------------------------------------------------------------------

const TOTP_STEP = 30; // seconds

/**
 * Returns the current TOTP counter (floor(unix_seconds / 30)).
 */
function totpCounter(timeSec) {
  const t = typeof timeSec === 'number' ? timeSec : Math.floor(Date.now() / 1000);
  return Math.floor(t / TOTP_STEP);
}

/**
 * Generate the current TOTP code for a plain base32 secret.
 * @param {string} base32Secret
 * @param {number} [timeSec] - optional override for current time (seconds since epoch)
 * @returns {string} 6-digit TOTP code
 */
function generateTotp(base32Secret, timeSec) {
  const secretBytes = base32Decode(base32Secret);
  const counter = totpCounter(timeSec);
  return hotp(secretBytes, counter);
}

/**
 * Verify a 6-digit TOTP code.
 *
 * Checks the current window and ±1 adjacent windows for clock-drift tolerance.
 * Rejects codes from counter windows at or below lastUsedCounter (replay prevention).
 *
 * @param {string} base32Secret
 * @param {string} otp - the 6-digit code submitted by user
 * @param {bigint|number|null} lastUsedCounter - last counter that was successfully used (for replay prevention)
 * @param {number} [windowSteps=1] - number of adjacent windows to check (clock drift tolerance)
 * @param {number} [timeSec] - optional time override (seconds since epoch)
 * @returns {{ valid: boolean, counter: bigint|null }}
 */
function verifyTotp(base32Secret, otp, lastUsedCounter, windowSteps, timeSec) {
  if (!base32Secret || !otp || typeof otp !== 'string' || !/^\d{6}$/.test(otp.trim())) {
    return { valid: false, counter: null };
  }

  const steps = typeof windowSteps === 'number' ? windowSteps : 1;
  const secretBytes = base32Decode(base32Secret);
  const currentCounter = totpCounter(timeSec);
  const lastCounter = lastUsedCounter !== null && lastUsedCounter !== undefined
    ? BigInt(lastUsedCounter)
    : BigInt(-1);

  const cleanOtp = otp.trim();

  for (let delta = -steps; delta <= steps; delta++) {
    const candidateCounter = BigInt(currentCounter) + BigInt(delta);

    // Replay prevention: reject any counter at or below the last used one
    if (candidateCounter <= lastCounter) continue;

    const expected = hotp(secretBytes, candidateCounter);
    if (crypto.timingSafeEqual(Buffer.from(cleanOtp), Buffer.from(expected))) {
      return { valid: true, counter: candidateCounter };
    }
  }

  return { valid: false, counter: null };
}

// ---------------------------------------------------------------------------
// Secret generation and encryption
// ---------------------------------------------------------------------------

/**
 * Generate a new TOTP secret.
 * @returns {{ plainSecret: string, encryptedSecret: string }}
 */
function generateTotpSecret() {
  const rawBytes = crypto.randomBytes(20); // 160-bit secret (standard for TOTP)
  const plainSecret = base32Encode(rawBytes);
  const encryptedSecret = encryptSecret(plainSecret);
  return { plainSecret, encryptedSecret };
}

/**
 * Encrypt a plain base32 TOTP secret using AES-256-GCM.
 * Returns a hex string: iv(24) + authTag(32) + ciphertext(variable)
 * @param {string} plainBase32
 * @returns {string} hex-encoded encrypted payload
 */
function encryptSecret(plainBase32) {
  const key = getEncryptionKey();
  const iv = crypto.randomBytes(12); // 96-bit IV for GCM
  const cipher = crypto.createCipheriv(ENCRYPTION_ALGO, key, iv);
  const encrypted = Buffer.concat([cipher.update(plainBase32, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();
  // Format: iv(12 bytes) + authTag(16 bytes) + ciphertext
  return Buffer.concat([iv, authTag, encrypted]).toString('hex');
}

/**
 * Decrypt an AES-256-GCM encrypted TOTP secret.
 * @param {string} encryptedHex
 * @returns {string} plain base32 secret
 */
function decryptSecret(encryptedHex) {
  const key = getEncryptionKey();
  const data = Buffer.from(encryptedHex, 'hex');
  if (data.length < 29) throw new Error('[TOTP] Encrypted payload too short.');
  const iv = data.slice(0, 12);
  const authTag = data.slice(12, 28);
  const ciphertext = data.slice(28);
  const decipher = crypto.createDecipheriv(ENCRYPTION_ALGO, key, iv);
  decipher.setAuthTag(authTag);
  const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  return decrypted.toString('utf8');
}

// ---------------------------------------------------------------------------
// Provisioning URI (otpauth://) — RFC 3986 / Google Authenticator compatible
// ---------------------------------------------------------------------------

/**
 * Generate an otpauth:// URI for QR code display.
 * @param {string} base32Secret
 * @param {string} issuer - e.g. "AIIMS CDER"
 * @param {string} accountName - e.g. admin username or org name
 * @returns {string} otpauth:// URI
 */
function generateProvisioningUri(base32Secret, issuer, accountName) {
  const label = encodeURIComponent(`${issuer}:${accountName}`);
  const params = new URLSearchParams({
    secret: base32Secret,
    issuer,
    algorithm: 'SHA1',
    digits: '6',
    period: String(TOTP_STEP)
  });
  return `otpauth://totp/${label}?${params.toString()}`;
}

// ---------------------------------------------------------------------------
// Recovery codes
// ---------------------------------------------------------------------------

/**
 * Generate N cryptographically random recovery codes.
 * Returns plain-text codes — the caller must hash before storing.
 * @param {number} [count=8]
 * @returns {string[]} array of plain recovery codes (format: XXXXX-XXXXX)
 */
function generateRecoveryCodes(count) {
  const n = typeof count === 'number' ? count : 8;
  const codes = [];
  for (let i = 0; i < n; i++) {
    const a = crypto.randomBytes(4).toString('hex').toUpperCase().slice(0, 5);
    const b = crypto.randomBytes(4).toString('hex').toUpperCase().slice(0, 5);
    codes.push(`${a}-${b}`);
  }
  return codes;
}

/**
 * Hash a recovery code using scrypt (same scheme as authService).
 * @param {string} plainCode
 * @returns {string} hashed code
 */
function hashRecoveryCode(plainCode) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derivedKey = crypto.scryptSync(plainCode.trim().toUpperCase(), salt, 64);
  return `scrypt$${salt}$${derivedKey.toString('hex')}`;
}

/**
 * Verify a plain recovery code against a stored hash.
 * @param {string} plainCode
 * @param {string} storedHash
 * @returns {boolean}
 */
function verifyRecoveryCode(plainCode, storedHash) {
  if (!plainCode || !storedHash) return false;
  if (!storedHash.startsWith('scrypt$')) return false;
  const parts = storedHash.split('$');
  if (parts.length !== 3) return false;
  const salt = parts[1];
  const keyHex = parts[2];
  const keyBuf = Buffer.from(keyHex, 'hex');
  try {
    const derived = crypto.scryptSync(plainCode.trim().toUpperCase(), salt, keyBuf.length);
    return keyBuf.length === derived.length && crypto.timingSafeEqual(keyBuf, derived);
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Exports
// ---------------------------------------------------------------------------

module.exports = {
  generateTotpSecret,
  encryptSecret,
  decryptSecret,
  generateTotp,
  verifyTotp,
  generateProvisioningUri,
  generateRecoveryCodes,
  hashRecoveryCode,
  verifyRecoveryCode,
  base32Encode,
  base32Decode,
  totpCounter,
  TOTP_STEP
};

