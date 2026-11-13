'use strict';

/**
 * Production Environment Configuration & Security Validator
 *
 * Enforces strict presence, format, and cryptographic strength validation
 * for all production secrets and cloud storage credentials.
 *
 * Mandatory in Production:
 * - DATABASE_URL (PostgreSQL connection string)
 * - JWT_SECRET (High-entropy session signing secret, >= 32 chars)
 * - ADMIN_2FA_ENCRYPTION_KEY (64-character hex string for AES-256-GCM)
 * - BACKUP_ENCRYPTION_KEY (High-entropy backup encryption secret, >= 32 chars or 64 hex chars)
 * - GARAGE_ACCESS_KEY_ID (Garage S3 Access Key)
 * - GARAGE_SECRET_ACCESS_KEY (Garage S3 Secret Key)
 * - GARAGE_ENDPOINT (Garage S3 Endpoint URL)
 * - GARAGE_BUCKET (Garage S3 Bucket Name)
 *
 * Note: Never log or expose secret values in errors or console logs.
 */

const WEAK_SECRETS = new Set([
  'secret', 'changeme', 'password', '123456', 'default', 'test', 'admin',
  'jwt_secret', 'aiims_secret', 'attendance_secret', 'supersecret'
]);

/**
 * Validate production environment configuration.
 *
 * @param {Object} [env=process.env]
 * @param {boolean} [forceValidate=false] If true, validates production rules regardless of NODE_ENV
 * @returns {{ valid: boolean, errors: string[], isProduction: boolean }}
 */
function validateProductionConfig(env = process.env, forceValidate = false) {
  const isProduction = forceValidate || (env.NODE_ENV || env.APP_ENV || '').toLowerCase().trim() === 'production';
  const errors = [];

  if (!isProduction) {
    return { valid: true, errors: [], isProduction: false };
  }

  // 1. DATABASE_URL
  const dbUrl = (env.DATABASE_URL || '').trim();
  if (!dbUrl) {
    errors.push('DATABASE_URL is required in production.');
  } else if (!/^postgres(ql)?:\/\//i.test(dbUrl)) {
    errors.push('DATABASE_URL must be a valid PostgreSQL connection URI (postgres:// or postgresql://).');
  }

  // 2. JWT_SECRET
  const jwtSecret = (env.JWT_SECRET || '').trim();
  if (!jwtSecret) {
    errors.push('JWT_SECRET is required in production.');
  } else if (jwtSecret.length < 32) {
    errors.push(`JWT_SECRET is too short (${jwtSecret.length} chars). Production secret must be at least 32 characters.`);
  } else if (WEAK_SECRETS.has(jwtSecret.toLowerCase())) {
    errors.push('Insecure or well-known JWT_SECRET detected. Please generate a strong random secret.');
  }

  // 3. ADMIN_2FA_ENCRYPTION_KEY
  const admin2faKey = (env.ADMIN_2FA_ENCRYPTION_KEY || '').trim();
  if (!admin2faKey) {
    errors.push('ADMIN_2FA_ENCRYPTION_KEY is required in production for encrypting TOTP secrets.');
  } else if (!/^[0-9a-fA-F]{64}$/.test(admin2faKey)) {
    errors.push('ADMIN_2FA_ENCRYPTION_KEY must be a 64-character hexadecimal string (32 bytes for AES-256-GCM).');
  }

  // 4. BACKUP_ENCRYPTION_KEY
  const backupKey = (env.BACKUP_ENCRYPTION_KEY || '').trim();
  if (!backupKey) {
    errors.push('BACKUP_ENCRYPTION_KEY is required in production for encrypting automated system backups.');
  } else if (backupKey.length < 32) {
    errors.push(`BACKUP_ENCRYPTION_KEY is too short (${backupKey.length} chars). Production key must be at least 32 characters.`);
  }

  // 5. Garage S3 Object Storage Credentials & Configuration
  const garageAccessKey = (env.GARAGE_ACCESS_KEY_ID || '').trim();
  if (!garageAccessKey) {
    errors.push('GARAGE_ACCESS_KEY_ID is required in production for cloud photo persistence.');
  } else if (garageAccessKey.length < 4) {
    errors.push('GARAGE_ACCESS_KEY_ID format appears invalid.');
  }

  const garageSecretKey = (env.GARAGE_SECRET_ACCESS_KEY || '').trim();
  if (!garageSecretKey) {
    errors.push('GARAGE_SECRET_ACCESS_KEY is required in production for cloud photo persistence.');
  } else if (garageSecretKey.length < 16) {
    errors.push('GARAGE_SECRET_ACCESS_KEY format appears invalid (minimum 16 characters required).');
  }

  const garageEndpoint = (env.GARAGE_ENDPOINT || '').trim();
  if (!garageEndpoint) {
    errors.push('GARAGE_ENDPOINT is required in production.');
  } else if (!/^https?:\/\//i.test(garageEndpoint)) {
    errors.push('GARAGE_ENDPOINT must be a valid HTTP or HTTPS URL (e.g. https://s3.aiims.edu or http://garage-cluster:3900).');
  }

  const garageBucket = (env.GARAGE_BUCKET || '').trim();
  if (!garageBucket) {
    errors.push('GARAGE_BUCKET is required in production.');
  } else if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(garageBucket)) {
    errors.push('GARAGE_BUCKET name must follow standard S3 bucket naming conventions (lowercase letters, numbers, hyphens, 3-63 chars).');
  }

  return {
    valid: errors.length === 0,
    errors,
    isProduction: true
  };
}

module.exports = {
  validateProductionConfig,
  WEAK_SECRETS
};
