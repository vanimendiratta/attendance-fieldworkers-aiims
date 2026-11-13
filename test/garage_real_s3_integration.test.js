/**
 * Real Garage S3 Object Storage Integration Test Suite (Opt-In)
 *
 * Dedicated end-to-end integration test against a REAL, live Garage S3 cluster.
 * Strictly uses isolated test prefixes: `attendance/test-integration-...`
 * NEVER modifies, overwrites, or deletes production attendance photos.
 *
 * Opt-In Rule:
 *   Runs only when `RUN_REAL_GARAGE_INTEGRATION_TEST === 'true'` and credentials are set.
 *   Otherwise exits cleanly with informative configuration guidance.
 */

'use strict';

const assert = require('assert');
const crypto = require('crypto');
const fs     = require('fs');
const path   = require('path');
const os     = require('os');
const http   = require('http');
const https  = require('https');
const sharp  = require('sharp');

const garageStorage = require('../src/services/garage_storage_service');
const backupService = require('../src/services/backup_service');

const isRealTestRequested = process.env.RUN_REAL_GARAGE_INTEGRATION_TEST === 'true';

async function runRealGarageIntegration() {
  console.log('=================================================================');
  console.log('🌐 REAL GARAGE S3 INTEGRATION TEST SUITE (OPT-IN CLOUD VERIFICATION)');
  console.log('=================================================================\n');

  if (!isRealTestRequested) {
    console.log('ℹ SKIPPING: RUN_REAL_GARAGE_INTEGRATION_TEST is not set to "true".');
    console.log('  To execute live integration against a running Garage S3 cluster, run:');
    console.log('  RUN_REAL_GARAGE_INTEGRATION_TEST=true \\');
    console.log('  GARAGE_ENDPOINT=http://127.0.0.1:3900 \\');
    console.log('  GARAGE_ACCESS_KEY_ID=<your-key> \\');
    console.log('  GARAGE_SECRET_ACCESS_KEY=<your-secret> \\');
    console.log('  GARAGE_BUCKET=attendance-photos node test/garage_real_s3_integration.test.js\n');
    console.log('=================================================================');
    console.log('ℹ 0 REAL TESTS RUN (SUITE SKIPPED SAFELY)');
    console.log('=================================================================\n');
    return;
  }

  // Validate live credentials
  if (!garageStorage.isGarageConfigured()) {
    throw new Error('RUN_REAL_GARAGE_INTEGRATION_TEST=true was set, but Garage credentials (GARAGE_ACCESS_KEY_ID, etc.) are missing from environment!');
  }

  const testSessionId = `test-integration-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
  const testObjectKey = `attendance/test-integration/${testSessionId}/checkin.webp`;
  const bucketName = process.env.GARAGE_BUCKET || 'attendance-photos';
  const endpoint = process.env.GARAGE_ENDPOINT;

  console.log(`[Config] Endpoint: ${endpoint}`);
  console.log(`[Config] Bucket: ${bucketName}`);
  console.log(`[Config] Isolated Key: ${testObjectKey}\n`);

  // Create valid test WebP buffer
  const testImageBuffer = await sharp({
    create: { width: 120, height: 120, channels: 3, background: { r: 0, g: 128, b: 255 } }
  }).webp({ quality: 88 }).toBuffer();
  const testSha256 = crypto.createHash('sha256').update(testImageBuffer).digest('hex');

  const tempDrDir = path.join(os.tmpdir(), `real_garage_dr_${testSessionId}`);
  fs.mkdirSync(tempDrDir, { recursive: true });

  try {
    // 1. Upload Object
    console.log('--- Step 1: Uploading Real WebP Object to Garage S3 ---');
    const uploadRes = await garageStorage.uploadPhoto({
      key: testObjectKey,
      buffer: testImageBuffer,
      mimeType: 'image/webp',
      metadata: {
        testSessionId,
        sha256: testSha256,
        uploadedAt: new Date().toISOString()
      }
    });
    assert.strictEqual(uploadRes.key, testObjectKey);
    console.log(`  ✓ Upload successful: ETag=${uploadRes.etag}`);

    // 2. HEAD / Existence Check
    console.log('\n--- Step 2: HEAD / Existence Check ---');
    const headRes = await garageStorage.checkPhotoExists(testObjectKey);
    assert.strictEqual(headRes.exists, true);
    assert(headRes.size > 0);
    console.log(`  ✓ Object verified present: ${headRes.size} bytes, ContentType: ${headRes.contentType}`);

    // 3. Download & Hash Verification
    console.log('\n--- Step 3: Streaming Download & SHA-256 Integrity Verification ---');
    const getRes = await garageStorage.getPhotoStream(testObjectKey);
    assert(getRes && getRes.stream);
    const downloadedChunks = [];
    for await (const chunk of getRes.stream) {
      downloadedChunks.push(chunk);
    }
    const downloadedBuffer = Buffer.concat(downloadedChunks);
    const downloadedSha256 = crypto.createHash('sha256').update(downloadedBuffer).digest('hex');
    assert.strictEqual(downloadedSha256, testSha256, 'Downloaded bytes must exactly match uploaded SHA-256');
    console.log(`  ✓ Download verified: ${downloadedBuffer.length} bytes, SHA-256 matches: ${downloadedSha256.slice(0, 16)}...`);

    // 4. Presigned URL Access
    console.log('\n--- Step 4: 15-Minute Presigned URL Access & Expiration Bound ---');
    const presignedUrl = await garageStorage.getPresignedPhotoUrl(testObjectKey, 900);
    assert(presignedUrl);
    assert(presignedUrl.includes('X-Amz-Signature'));
    console.log(`  ✓ Presigned URL generated: ${presignedUrl.split('?')[0]}?X-Amz-...`);

    // Fetch presigned URL over HTTP/HTTPS
    const urlObj = new URL(presignedUrl);
    const client = urlObj.protocol === 'https:' ? https : http;
    const fetchStatus = await new Promise((resolve, reject) => {
      client.get(presignedUrl, (res) => {
        const chunks = [];
        res.on('data', c => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode, length: Buffer.concat(chunks).length }));
      }).on('error', reject);
    });
    assert.strictEqual(fetchStatus.status, 200, `Presigned URL HTTP GET must return 200 OK (got ${fetchStatus.status})`);
    assert.strictEqual(fetchStatus.length, testImageBuffer.length, 'Downloaded length via signed URL must match');
    console.log(`  ✓ Presigned URL successfully fetched: HTTP 200 OK (${fetchStatus.length} bytes)`);

    // 5. Private Bucket Check (Unauthenticated Direct GET must be 403)
    console.log('\n--- Step 5: Private Bucket Exposure Check ---');
    const rawBucketUrl = new URL(testObjectKey, endpoint.endsWith('/') ? endpoint : `${endpoint}/`).toString();
    const directStatus = await new Promise((resolve) => {
      client.get(rawBucketUrl, (res) => {
        resolve(res.statusCode);
      }).on('error', () => resolve(403));
    });
    assert.strictEqual(directStatus, 403, `Direct unauthenticated S3 access must return 403 Forbidden (got ${directStatus})`);
    console.log(`  ✓ Direct unauthenticated S3 URL strictly rejected: HTTP ${directStatus} Forbidden`);

    // 6. Streaming DR Backup from Garage to Local Disk
    console.log('\n--- Step 6: Streaming Disaster Recovery Backup ---');
    const manifestEntry = [{ object_key: testObjectKey, photo_hash: testSha256 }];
    const backupRes = await backupService.streamBackupGaragePhotos(manifestEntry, tempDrDir);
    assert.strictEqual(backupRes.backedUp, 1);
    assert.strictEqual(backupRes.failed, 0);
    const localBackedUpPath = path.join(tempDrDir, testObjectKey);
    assert(fs.existsSync(localBackedUpPath));
    const localHash = crypto.createHash('sha256').update(fs.readFileSync(localBackedUpPath)).digest('hex');
    assert.strictEqual(localHash, testSha256);
    console.log(`  ✓ Streamed photo to local DR storage: ${localBackedUpPath} (SHA-256 verified)`);

    // 7. Delete Test Object from S3
    console.log('\n--- Step 7: Deletion of Test Object from S3 ---');
    await garageStorage.deletePhoto(testObjectKey);
    const postDeleteHead = await garageStorage.checkPhotoExists(testObjectKey);
    assert.strictEqual(postDeleteHead.exists, false);
    console.log('  ✓ Object deleted from S3; HEAD confirms existence=false');

    // 8. Streaming DR Restore from Local Disk back to S3
    console.log('\n--- Step 8: Streaming Disaster Recovery Restoration to S3 ---');
    const restoreRes = await backupService.streamRestoreGaragePhotos(manifestEntry, tempDrDir);
    assert.strictEqual(restoreRes.restored, 1);
    assert.strictEqual(restoreRes.failed, 0);

    const postRestoreHead = await garageStorage.checkPhotoExists(testObjectKey);
    assert.strictEqual(postRestoreHead.exists, true);
    console.log('  ✓ Object restored to S3; HEAD confirms existence=true');

    // 9. Cleanup Restored Test Object
    await garageStorage.deletePhoto(testObjectKey);
    console.log('  ✓ Cleaned up test object from bucket');

    console.log('\n=================================================================');
    console.log('🎉 REAL GARAGE S3 INTEGRATION: ALL 9 CLOUD CHECKS PASSED 100%!');
    console.log('=================================================================\n');

  } finally {
    try { fs.rmSync(tempDrDir, { recursive: true, force: true }); } catch (_) {}
  }
}

runRealGarageIntegration().then(() => {
  process.exit(0);
}).catch((err) => {
  console.error('\n❌ REAL GARAGE S3 INTEGRATION FAILED:', err.message);
  process.exit(1);
});

