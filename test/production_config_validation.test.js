'use strict';

/**
 * Production Environment Configuration & Security Validator Test Suite
 *
 * Verifies:
 * 1. Non-production environments bypass strict checks safely.
 * 2. Missing DATABASE_URL or invalid URL format is rejected.
 * 3. Missing, short (< 32 chars), or weak JWT_SECRET is rejected.
 * 4. Missing or non-64-character hex ADMIN_2FA_ENCRYPTION_KEY is rejected.
 * 5. Missing or short (< 32 chars) BACKUP_ENCRYPTION_KEY is rejected.
 * 6. Missing Garage S3 credentials or invalid endpoint/bucket is rejected.
 * 7. Complete valid production configuration passes with zero errors.
 * 8. Never leaks secret values in error messages.
 */

const assert = require('assert');
const { validateProductionConfig, WEAK_SECRETS } = require('../src/utils/config_validator');

async function runConfigTests() {
  console.log('=================================================================');
  console.log('🧪 PRODUCTION CONFIGURATION & CREDENTIAL VALIDATOR TEST SUITE');
  console.log('=================================================================\n');

  // Test 1: Non-production environment passes without strict requirements
  console.log('--- Test 1: Development / Test Environment Non-blocking Check ---');
  const devResult = validateProductionConfig({ NODE_ENV: 'development' });
  assert.strictEqual(devResult.valid, true);
  assert.strictEqual(devResult.errors.length, 0);
  assert.strictEqual(devResult.isProduction, false);
  console.log('  ✓ Development environment passes safely without production secrets');

  // Helper valid production environment dictionary
  const validProductionEnv = {
    NODE_ENV: 'production',
    DATABASE_URL: 'postgresql://postgres:complex_pw_12345@supabase.aiims.internal:5432/attendance_prod',
    JWT_SECRET: 'super_secure_high_entropy_jwt_signing_secret_for_aiims_attendance_2026',
    ADMIN_2FA_ENCRYPTION_KEY: 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90', // 64 hex chars
    BACKUP_ENCRYPTION_KEY: 'military_grade_aes_256_gcm_backup_encryption_secret_key_32chars',
    GARAGE_ACCESS_KEY_ID: 'GK38271039827401928374',
    GARAGE_SECRET_ACCESS_KEY: 'SecKey98765432101234567890abcdef123456',
    GARAGE_ENDPOINT: 'https://garage-s3.aiims.internal:3900',
    GARAGE_BUCKET: 'attendance-photos-prod'
  };

  // Test 2: Full valid production environment
  console.log('\n--- Test 2: Complete Valid Production Environment ---');
  const validResult = validateProductionConfig(validProductionEnv);
  assert.strictEqual(validResult.valid, true);
  assert.strictEqual(validResult.errors.length, 0);
  assert.strictEqual(validResult.isProduction, true);
  console.log('  ✓ Fully populated production configuration validated successfully');

  // Test 3: Missing DATABASE_URL
  console.log('\n--- Test 3: Missing or Invalid DATABASE_URL ---');
  const noDb = { ...validProductionEnv, DATABASE_URL: '' };
  const noDbRes = validateProductionConfig(noDb);
  assert.strictEqual(noDbRes.valid, false);
  assert(noDbRes.errors.some(e => e.includes('DATABASE_URL is required')));

  const invalidDb = { ...validProductionEnv, DATABASE_URL: 'mysql://localhost:3306/db' };
  const invalidDbRes = validateProductionConfig(invalidDb);
  assert.strictEqual(invalidDbRes.valid, false);
  assert(invalidDbRes.errors.some(e => e.includes('valid PostgreSQL connection URI')));
  console.log('  ✓ Missing and non-PostgreSQL DATABASE_URL correctly caught');

  // Test 4: Insecure or Short JWT_SECRET
  console.log('\n--- Test 4: Insecure or Short JWT_SECRET ---');
  const shortJwt = { ...validProductionEnv, JWT_SECRET: 'short_key_123' };
  const shortJwtRes = validateProductionConfig(shortJwt);
  assert.strictEqual(shortJwtRes.valid, false);
  assert(shortJwtRes.errors.some(e => e.includes('too short')));

  const weakJwt = { ...validProductionEnv, JWT_SECRET: 'password' };
  const weakJwtRes = validateProductionConfig(weakJwt);
  assert.strictEqual(weakJwtRes.valid, false);
  assert(weakJwtRes.errors.some(e => e.includes('too short') || e.includes('Insecure')));
  console.log('  ✓ Weak and truncated JWT_SECRET correctly rejected');

  // Test 5: ADMIN_2FA_ENCRYPTION_KEY format validation
  console.log('\n--- Test 5: ADMIN_2FA_ENCRYPTION_KEY Format ---');
  const nonHex2FA = { ...validProductionEnv, ADMIN_2FA_ENCRYPTION_KEY: 'not_a_hex_string_with_illegal_characters_xyz_1234567890abcdef1234567' };
  const nonHexRes = validateProductionConfig(nonHex2FA);
  assert.strictEqual(nonHexRes.valid, false);
  assert(nonHexRes.errors.some(e => e.includes('64-character hexadecimal string')));

  const short2FA = { ...validProductionEnv, ADMIN_2FA_ENCRYPTION_KEY: 'a1b2c3d4' };
  const short2FARes = validateProductionConfig(short2FA);
  assert.strictEqual(short2FARes.valid, false);
  assert(short2FARes.errors.some(e => e.includes('64-character hexadecimal string')));
  console.log('  ✓ Non-hex and short ADMIN_2FA_ENCRYPTION_KEY strictly rejected');

  // Test 6: BACKUP_ENCRYPTION_KEY validation
  console.log('\n--- Test 6: BACKUP_ENCRYPTION_KEY Format ---');
  const shortBackup = { ...validProductionEnv, BACKUP_ENCRYPTION_KEY: 'short_secret' };
  const shortBackupRes = validateProductionConfig(shortBackup);
  assert.strictEqual(shortBackupRes.valid, false);
  assert(shortBackupRes.errors.some(e => e.includes('BACKUP_ENCRYPTION_KEY is too short')));
  console.log('  ✓ Truncated BACKUP_ENCRYPTION_KEY rejected');

  // Test 7: Garage S3 Credentials Validation
  console.log('\n--- Test 7: Garage S3 Credentials & URL Validation ---');
  const noGarage = { ...validProductionEnv, GARAGE_ACCESS_KEY_ID: '', GARAGE_SECRET_ACCESS_KEY: '' };
  const noGarageRes = validateProductionConfig(noGarage);
  assert.strictEqual(noGarageRes.valid, false);
  assert(noGarageRes.errors.some(e => e.includes('GARAGE_ACCESS_KEY_ID is required')));
  assert(noGarageRes.errors.some(e => e.includes('GARAGE_SECRET_ACCESS_KEY is required')));

  const invalidEndpoint = { ...validProductionEnv, GARAGE_ENDPOINT: 'ftp://invalid-endpoint' };
  const invalidEndpointRes = validateProductionConfig(invalidEndpoint);
  assert.strictEqual(invalidEndpointRes.valid, false);
  assert(invalidEndpointRes.errors.some(e => e.includes('GARAGE_ENDPOINT must be a valid HTTP or HTTPS URL')));

  const invalidBucket = { ...validProductionEnv, GARAGE_BUCKET: 'INVALID_UPPERCASE_BUCKET!' };
  const invalidBucketRes = validateProductionConfig(invalidBucket);
  assert.strictEqual(invalidBucketRes.valid, false);
  assert(invalidBucketRes.errors.some(e => e.includes('GARAGE_BUCKET name must follow standard S3 bucket naming')));
  console.log('  ✓ Garage S3 access keys, secret keys, endpoint, and bucket names validated');

  // Test 8: Secret Privacy - Zero Secret Leaks in Errors
  console.log('\n--- Test 8: Secret Privacy & Zero-Leakage Audit ---');
  const secretToTest = 'my_super_secret_test_password_value_12345';
  const testLeakEnv = {
    NODE_ENV: 'production',
    JWT_SECRET: secretToTest
  };
  const leakResult = validateProductionConfig(testLeakEnv);
  const serializedErrors = JSON.stringify(leakResult.errors);
  assert(!serializedErrors.includes(secretToTest), 'Errors must never contain actual secret values');
  console.log('  ✓ Verified: Zero credential or secret values leaked in validation errors');

  console.log('\n=================================================================');
  console.log('🎉 ALL PRODUCTION CONFIGURATION VALIDATION TESTS PASSED 100%!');
  console.log('=================================================================\n');
}

runConfigTests().catch((err) => {
  console.error('\n❌ CONFIGURATION TEST SUITE FAILED:', err);
  process.exit(1);
});
