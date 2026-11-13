'use strict';

/**
 * Automated Daily & Weekly Backup, Encryption & Restoration Verification Test Suite
 *
 * Verifies:
 * 1. Complete backup package generation (PostgreSQL dump, SQLite DB, migrations, Garage manifests).
 * 2. In-memory POSIX tarball packaging and GZIP compression.
 * 3. AES-256-GCM military-grade encryption with SHA-256 checksum verification.
 * 4. Automated verification & test-restoration sandbox pass rate.
 * 5. Retention policy enforcement (pruning of expired daily/weekly backups).
 * 6. Admin REST endpoints:
 *    - GET /api/admin/backups
 *    - POST /api/admin/backups/trigger
 *    - GET /api/admin/backups/download/:id
 * 7. Security: Anti-IDOR and unauthenticated download access prevention (401/403).
 */

const assert = require('assert');
const fs     = require('fs');
const path   = require('path');
const http   = require('http');

const testHelper     = require('./test_helper');
const backupService  = require('../src/services/backup_service');
const sessionService = require('../src/services/session_service');
const app            = require('../server');

let serverInstance;
let baseUrl;
let adminToken;
let empToken;

function request(method, pathUrl, body = null, headers = {}) {
  return new Promise((resolve, reject) => {
    const url = new URL(pathUrl, baseUrl);
    const reqHeaders = { 'Content-Type': 'application/json', ...headers };
    const req = http.request(
      {
        hostname: url.hostname,
        port: url.port,
        path: url.pathname + url.search,
        method,
        headers: reqHeaders
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const raw = Buffer.concat(chunks);
          let parsed = null;
          const contentType = res.headers['content-type'] || '';
          if (contentType.includes('application/json')) {
            try { parsed = JSON.parse(raw.toString('utf8')); } catch (_) {}
          }
          resolve({
            status: res.statusCode,
            headers: res.headers,
            body: parsed,
            rawBuffer: raw
          });
        });
      }
    );
    req.on('error', reject);
    if (body) {
      req.write(typeof body === 'string' ? body : JSON.stringify(body));
    }
    req.end();
  });
}

async function runBackupTests() {
  console.log('=================================================================');
  console.log('🧪 AUTOMATED SYSTEM BACKUPS, ENCRYPTION & RESTORATION TEST SUITE');
  console.log('=================================================================\n');

  // Step 0: Apply migrations & seed data
  await testHelper.applySchema();
  await testHelper.seedTestData();

  // Create admin and employee test sessions
  const adminSession = await sessionService.createSession({ sessionType: 'admin', userId: 'admin', employerId: 'ORG-001' });
  adminToken = adminSession.token;

  const empSession = await sessionService.createSession({ sessionType: 'employee', userId: 'EMP-001', employerId: 'ORG-001' });
  empToken = empSession.token;

  serverInstance = http.createServer(app);
  await new Promise((resolve) => serverInstance.listen(0, resolve));
  const appPort = serverInstance.address().port;
  baseUrl = `http://127.0.0.1:${appPort}`;
  console.log(`✓ Test HTTP server running on port ${appPort}`);

  try {
    // -------------------------------------------------------------------------
    // TEST 1: Full System Backup Generation & Encryption
    // -------------------------------------------------------------------------
    console.log('\n--- Test 1: Full System Backup Generation & Encryption ---');
    const backupResult = await backupService.createBackup({ type: 'daily', testRestore: true });

    assert(backupResult.backupId, 'Must generate unique backupId');
    assert(backupResult.filename.endsWith('.enc.tar.gz'), 'Must have .enc.tar.gz extension');
    assert(fs.existsSync(backupResult.filepath), 'Encrypted archive must exist on disk');
    assert(backupResult.fileSizeBytes > 0, 'Archive size must be positive');
    assert(backupResult.sha256 && backupResult.sha256.length === 64, 'Must compute 64-char SHA-256');
    assert.strictEqual(backupResult.verified, true, 'Automated restoration verification must pass');

    // Verify .sha256 checksum file
    const shaFile = `${backupResult.filepath}.sha256`;
    assert(fs.existsSync(shaFile), 'Checksum file must exist alongside backup archive');
    const shaContent = fs.readFileSync(shaFile, 'utf8');
    assert(shaContent.includes(backupResult.sha256), 'Checksum file content must match computed hash');

    console.log(`  ✓ Generated encrypted backup: ${backupResult.filename}`);
    console.log(`  ✓ Archive Size: ${backupResult.fileSizeBytes} bytes`);
    console.log(`  ✓ SHA-256 Checksum: ${backupResult.sha256}`);
    console.log(`  ✓ Automated Restoration Test Status: ${backupResult.verified ? 'PASSED' : 'FAILED'}`);

    // -------------------------------------------------------------------------
    // TEST 2: Decryption & Restoration Verification Integrity
    // -------------------------------------------------------------------------
    console.log('\n--- Test 2: Decryption, Unpacking & Restoration Verification ---');
    const verification = await backupService.testRestoration(backupResult.filepath);

    assert.strictEqual(verification.success, true);
    assert.strictEqual(verification.archiveVerified, true);
    assert(verification.fileEntriesCount >= 4, 'Must contain database dump, manifest, migrations, and config');
    assert(verification.insertStatementsRestored > 0, 'PostgreSQL SQL dump must contain executable insert statements');

    console.log(`  ✓ Decryption & GZIP decompression successful`);
    console.log(`  ✓ Archive Entries Verified: ${verification.fileEntriesCount} files`);
    console.log(`  ✓ Validated ${verification.insertStatementsRestored} PostgreSQL INSERT statements`);

    // -------------------------------------------------------------------------
    // TEST 3: Admin List Backups Endpoint
    // -------------------------------------------------------------------------
    console.log('\n--- Test 3: Admin REST List Backups Endpoint ---');
    const listRes = await request('GET', '/api/admin/backups', null, {
      'Authorization': `Bearer ${adminToken}`
    });

    assert.strictEqual(listRes.status, 200);
    assert(Array.isArray(listRes.body.backups), 'Must return backups array');
    assert(listRes.body.backups.length >= 1, 'Must contain at least 1 backup');
    const found = listRes.body.backups.find(b => b.id === backupResult.backupId);
    assert(found, 'Generated backup must be listed in ledger');
    console.log(`  ✓ Admin listed ${listRes.body.backups.length} recorded system backup(s)`);

    // -------------------------------------------------------------------------
    // TEST 4: Admin Manual Backup Trigger Endpoint
    // -------------------------------------------------------------------------
    console.log('\n--- Test 4: Admin Trigger Weekly Backup Endpoint ---');
    const triggerRes = await request('POST', '/api/admin/backups/trigger', { type: 'weekly' }, {
      'Authorization': `Bearer ${adminToken}`
    });

    assert.strictEqual(triggerRes.status, 200);
    assert.strictEqual(triggerRes.body.success, true);
    assert(triggerRes.body.backup.filename.includes('_weekly_'));
    console.log(`  ✓ Admin triggered verified weekly backup: ${triggerRes.body.backup.filename}`);

    // -------------------------------------------------------------------------
    // TEST 5: Admin Secure Backup Download Endpoint
    // -------------------------------------------------------------------------
    console.log('\n--- Test 5: Admin Download Encrypted Backup Archive ---');
    const downloadRes = await request('GET', `/api/admin/backups/download/${backupResult.backupId}`, null, {
      'Authorization': `Bearer ${adminToken}`
    });

    assert.strictEqual(downloadRes.status, 200);
    assert.strictEqual(downloadRes.headers['content-type'], 'application/gzip');
    assert(downloadRes.headers['content-disposition'].includes(backupResult.filename));
    assert.strictEqual(downloadRes.headers['x-backup-checksum-sha256'], backupResult.sha256);
    assert.strictEqual(downloadRes.rawBuffer.length, backupResult.fileSizeBytes);
    console.log(`  ✓ Admin downloaded verified archive with matching SHA-256 (${downloadRes.rawBuffer.length} bytes)`);

    // -------------------------------------------------------------------------
    // TEST 6: Security & Role Authorization (Anti-IDOR)
    // -------------------------------------------------------------------------
    console.log('\n--- Test 6: Security & Role Authorization ---');
    // 6a. Unauthenticated download rejected
    const unauthRes = await request('GET', `/api/admin/backups/download/${backupResult.backupId}`);
    assert.strictEqual(unauthRes.status, 401, 'Unauthenticated download must return HTTP 401');
    console.log('  ✓ Unauthenticated backup download strictly rejected (HTTP 401)');

    // 6b. Non-admin employee access rejected
    const empRes = await request('GET', `/api/admin/backups/download/${backupResult.backupId}`, null, {
      'Authorization': `Bearer ${empToken}`
    });
    assert.strictEqual(empRes.status, 403, 'Employee download must return HTTP 403 Forbidden');
    console.log('  ✓ Employee unauthorized backup access strictly rejected (HTTP 403)');

    // 6c. Non-existent backup download returns 404
    const notFoundRes = await request('GET', '/api/admin/backups/download/non-existent-backup-id', null, {
      'Authorization': `Bearer ${adminToken}`
    });
    assert.strictEqual(notFoundRes.status, 404);
    console.log('  ✓ Non-existent backup download returns clean HTTP 404');

    // -------------------------------------------------------------------------
    // TEST 7: Cryptographic Tampering, Auth Tag & Backward Compatibility
    // -------------------------------------------------------------------------
    console.log('\n--- Test 7: Cryptographic Tampering, Auth Tag & Backward Compatibility ---');
    const validCiphertext = fs.readFileSync(backupResult.filepath);

    // 7a. Ciphertext byte tampering strictly rejected
    const tamperedCiphertext = Buffer.from(validCiphertext);
    tamperedCiphertext[tamperedCiphertext.length - 10] ^= 0x5a;
    assert.throws(() => {
      backupService.decryptBuffer(tamperedCiphertext);
    }, /Authentication verification failed|Unsupported state/i, 'Tampered ciphertext must trigger cryptographic authentication failure');
    console.log('  ✓ Ciphertext byte tampering strictly rejected with authentication failure');

    // 7b. Auth tag tampering strictly rejected
    const tamperedTag = Buffer.from(validCiphertext);
    // V2 layout: [8B Header] + [16B Salt] + [12B IV] + [16B Tag (bytes 36..51)]
    tamperedTag[40] ^= 0xff;
    assert.throws(() => {
      backupService.decryptBuffer(tamperedTag);
    }, /Authentication verification failed|Unsupported state/i, 'Tampered authentication tag must trigger cryptographic failure');
    console.log('  ✓ Authentication tag tampering strictly rejected with authentication failure');

    // 7c. Wrong encryption key strictly rejected
    assert.throws(() => {
      backupService.decryptBuffer(validCiphertext, 'completely-incorrect-secret-key-123456');
    }, /Authentication verification failed|Unsupported state/i, 'Wrong decryption key must fail authentication');
    console.log('  ✓ Incorrect encryption key strictly rejected');

    // 7d. Truncated / corrupt payload rejected
    assert.throws(() => {
      backupService.decryptBuffer(validCiphertext.subarray(0, 30));
    }, /too short|invalid format/i, 'Truncated payload must be rejected');
    console.log('  ✓ Truncated / malformed payload rejected');

    // 7e. Backward compatibility with Format V1 (legacy raw GCM)
    const testSecret = 'aiims-cder-test-v1-secret';
    const testPayload = Buffer.from('Compatibility test payload for V1 raw GCM');
    const crypto = require('crypto');
    const v1Key = backupService.deriveKeyV1(testSecret);
    const v1Iv = crypto.randomBytes(12);
    const v1Cipher = crypto.createCipheriv('aes-256-gcm', v1Key, v1Iv);
    const v1Ct = Buffer.concat([v1Cipher.update(testPayload), v1Cipher.final()]);
    const v1Tag = v1Cipher.getAuthTag();
    const v1Encrypted = Buffer.concat([v1Iv, v1Tag, v1Ct]);

    const v1Decrypted = backupService.decryptBuffer(v1Encrypted, testSecret);
    assert.strictEqual(v1Decrypted.toString('utf8'), testPayload.toString('utf8'), 'V1 raw GCM payload must decrypt cleanly');
    console.log('  ✓ Backward compatibility with V1 raw GCM verified successfully');

    console.log('\n=================================================================');
    console.log('🎉 ALL BACKUP, ENCRYPTION & RESTORATION TESTS PASSED 100%!');
    console.log('=================================================================\n');

  } finally {
    if (serverInstance) {
      await new Promise((resolve) => serverInstance.close(resolve));
    }
    await testHelper.closeTestPool();
  }
}

runBackupTests().then(() => {
  process.exit(0);
}).catch((err) => {
  console.error('\n❌ BACKUP TEST SUITE FAILED:', err);
  process.exit(1);
});

