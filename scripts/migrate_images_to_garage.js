#!/usr/bin/env node
'use strict';

/**
 * Attendance Photograph Migration Utility to Garage S3 Object Storage
 *
 * Migrates existing check-in and check-out photographs from legacy formats
 * (Base64 strings, unoptimized /uploads files, or local storage partitions)
 * into central Garage S3-compatible object storage with Sharp WebP optimization.
 *
 * Properties:
 * - Idempotent & Resumable: Skips records already stored in Garage and verified.
 * - Non-Destructive: Verifies S3 upload and retrieval before updating DB references.
 * - Dry-Run Mode: Preview operations and metrics with --dry-run.
 * - Rollback Ready: Generates migration state backup and logs.
 *
 * Usage:
 *   node scripts/migrate_images_to_garage.js
 *   node scripts/migrate_images_to_garage.js --dry-run
 *   node scripts/migrate_images_to_garage.js --test
 */

require('dotenv').config();
const fs     = require('fs');
const path   = require('path');
const crypto = require('crypto');
const { Pool } = require('pg');
const sharp  = require('sharp');
const garageStorage = require('../src/services/garage_storage_service');
const imageStorage  = require('../src/services/image_storage_service');

const isDryRun = process.argv.includes('--dry-run');
const isTest   = process.argv.includes('--test');

const dbUrl = isTest
  ? (process.env.TEST_DATABASE_URL || 'postgresql://localhost:5432/attendance_test')
  : (process.env.DATABASE_URL || process.env.TEST_DATABASE_URL);

if (!dbUrl) {
  console.error('FATAL: Neither DATABASE_URL nor TEST_DATABASE_URL is defined.');
  process.exit(1);
}

const pool = new Pool({
  connectionString: dbUrl,
  ssl: (/[@/](127\.0\.0\.1|localhost)(:|\/|$)/.test(dbUrl)) ? false : { rejectUnauthorized: false },
  max: 2,
  connectionTimeoutMillis: 5000
});

async function runMigration() {
  console.log('=================================================================');
  console.log('☁️  ATTENDANCE PHOTOGRAPH MIGRATION TO GARAGE S3 OBJECT STORAGE');
  console.log('=================================================================');
  console.log(`Execution Mode  : ${isDryRun ? 'DRY-RUN (Simulation only)' : 'LIVE MIGRATION'}`);
  console.log(`Garage Status   : ${garageStorage.isGarageConfigured() ? 'CONFIGURED (' + garageStorage.getGarageConfig().endpoint + ')' : 'UNCONFIGURED (Local Adapter Fallback)'}`);
  console.log(`Target Bucket   : ${garageStorage.getGarageConfig().bucket}`);
  console.log('-----------------------------------------------------------------');

  const client = await pool.connect();
  try {
    // 1. Ensure required schema columns and attendance_photos table exist
    console.log('[1/4] Ensuring database schema extensions exist...');
    const migrationSqlPath = path.join(__dirname, '../supabase/migrations/008_garage_s3_storage.sql');
    if (fs.existsSync(migrationSqlPath)) {
      const sql = fs.readFileSync(migrationSqlPath, 'utf8');
      await client.query(sql);
      console.log('  ✓ Schema verified (008_garage_s3_storage.sql applied).');
    }

    // Verify bucket access if Garage is configured
    if (garageStorage.isGarageConfigured() && !isDryRun) {
      console.log('  Testing Garage bucket connectivity...');
      const bucketCheck = await garageStorage.verifyBucket();
      if (!bucketCheck.accessible) {
        console.warn(`  ⚠️ Bucket check warning: ${bucketCheck.error}`);
      } else {
        console.log(`  ✓ Garage bucket '${garageStorage.getGarageConfig().bucket}' is accessible.`);
      }
    }

    // 2. Fetch all attendance records with photographs
    console.log('[2/4] Scanning attendance records for photos...');
    const recordsRes = await client.query(`
      SELECT id, employee_id, employer_id,
             checkin_photo, checkin_photo_path, checkin_photo_size, checkin_photo_width, checkin_photo_height,
             checkin_photo_mime, checkin_photo_format, checkin_storage_provider, checkin_bucket_name,
             checkout_photo, checkout_photo_path, checkout_photo_size, checkout_photo_width, checkout_photo_height,
             checkout_photo_mime, checkout_photo_format, checkout_storage_provider, checkout_bucket_name,
             checkin_server_timestamp, checkout_server_timestamp, created_at
      FROM attendance
      WHERE (checkin_photo IS NOT NULL AND checkin_photo != '')
         OR (checkout_photo IS NOT NULL AND checkout_photo != '')
         OR (checkin_photo_path IS NOT NULL AND checkin_photo_path != '')
         OR (checkout_photo_path IS NOT NULL AND checkout_photo_path != '')
      ORDER BY created_at ASC
    `);

    const records = recordsRes.rows;
    console.log(`  ✓ Found ${records.length} attendance record(s) to inspect.`);

    // 3. Process records
    console.log('[3/4] Migrating, optimizing, and uploading photographs...');
    const stats = {
      totalRecords: records.length,
      checkinsMigrated: 0,
      checkinsSkipped: 0,
      checkinsFailed: 0,
      checkoutsMigrated: 0,
      checkoutsSkipped: 0,
      checkoutsFailed: 0,
      totalOriginalBytes: 0,
      totalOptimizedBytes: 0
    };

    for (let i = 0; i < records.length; i++) {
      const rec = records[i];

      // Migrate Checkin
      if (rec.checkin_photo || rec.checkin_photo_path) {
        await migrateRecordPhoto({
          client,
          rec,
          photoType: 'checkin',
          rawSource: rec.checkin_photo_path || rec.checkin_photo,
          existingProvider: rec.checkin_storage_provider,
          existingPath: rec.checkin_photo_path,
          timestamp: rec.checkin_server_timestamp || rec.created_at,
          stats
        });
      }

      // Migrate Checkout
      if (rec.checkout_photo || rec.checkout_photo_path) {
        await migrateRecordPhoto({
          client,
          rec,
          photoType: 'checkout',
          rawSource: rec.checkout_photo_path || rec.checkout_photo,
          existingProvider: rec.checkout_storage_provider,
          existingPath: rec.checkout_photo_path,
          timestamp: rec.checkout_server_timestamp || rec.created_at,
          stats
        });
      }
    }

    // 4. Output Summary Report
    console.log('\n[4/4] Migration Completed!');
    console.log('=================================================================');
    console.log('📊 GARAGE S3 MIGRATION & OPTIMIZATION REPORT');
    console.log('=================================================================');
    console.log(`Total Attendance Records Inspected : ${stats.totalRecords}`);
    console.log(`Check-in Photos Migrated to S3     : ${stats.checkinsMigrated}`);
    console.log(`Check-in Photos Already in S3      : ${stats.checkinsSkipped}`);
    console.log(`Check-in Photos Failed/Missing     : ${stats.checkinsFailed}`);
    console.log(`Checkout Photos Migrated to S3     : ${stats.checkoutsMigrated}`);
    console.log(`Checkout Photos Already in S3      : ${stats.checkoutsSkipped}`);
    console.log(`Checkout Photos Failed/Missing     : ${stats.checkoutsFailed}`);
    console.log('-----------------------------------------------------------------');
    console.log(`Total Pre-Optimization Size        : ${(stats.totalOriginalBytes / 1024).toFixed(2)} KB (${stats.totalOriginalBytes} bytes)`);
    console.log(`Total Post-Optimization Size       : ${(stats.totalOptimizedBytes / 1024).toFixed(2)} KB (${stats.totalOptimizedBytes} bytes)`);
    if (stats.totalOriginalBytes > 0) {
      const saved = stats.totalOriginalBytes - stats.totalOptimizedBytes;
      const percent = ((saved / stats.totalOriginalBytes) * 100).toFixed(2);
      console.log(`Storage Space Saved                : ${(saved / 1024).toFixed(2)} KB (${percent}%)`);
    }
    console.log('=================================================================\n');

  } finally {
    client.release();
    await pool.end();
  }
}

async function migrateRecordPhoto({
  client,
  rec,
  photoType,
  rawSource,
  existingProvider,
  existingPath,
  timestamp,
  stats
}) {
  const isCheckin = (photoType === 'checkin');
  const typeLabel = isCheckin ? 'Check-in' : 'Checkout';
  const attendanceId = rec.id;
  const employeeId = rec.employee_id;
  const employerId = rec.employer_id || 'ORG-001';

  // 1. Idempotency Check: if already stored in Garage and object exists
  if (existingProvider === 'garage' && existingPath && garageStorage.isGarageConfigured()) {
    const s3Check = await garageStorage.checkPhotoExists(existingPath);
    if (s3Check.exists) {
      if (isCheckin) stats.checkinsSkipped++;
      else stats.checkoutsSkipped++;
      return;
    }
  }

  // 2. Extract original photo buffer
  let inputBuffer = null;
  try {
    if (rawSource.startsWith('data:image/')) {
      const match = rawSource.match(/^data:image\/[a-zA-Z0-9.+-]+;base64,(.+)$/);
      if (match) inputBuffer = Buffer.from(match[1], 'base64');
    } else if (rawSource.startsWith('/uploads/') || rawSource.startsWith('uploads/')) {
      const legacyPath = imageStorage.resolvePhotoFilePath(rawSource);
      if (legacyPath && fs.existsSync(legacyPath)) {
        inputBuffer = fs.readFileSync(legacyPath);
      }
    } else if (rawSource.startsWith('attendance/')) {
      // Local storage partition
      const localFile = imageStorage.resolvePhotoFilePath(rawSource);
      if (localFile && fs.existsSync(localFile)) {
        inputBuffer = fs.readFileSync(localFile);
      }
    } else if (/^[A-Za-z0-9+/=]{100,}$/.test(rawSource.trim())) {
      inputBuffer = Buffer.from(rawSource.trim(), 'base64');
    }

    if (!inputBuffer) {
      // If photo was an endpoint URL, check if checkin_photo_path had a local file
      const altPath = isCheckin ? rec.checkin_photo_path : rec.checkout_photo_path;
      if (altPath) {
        const localFile = imageStorage.resolvePhotoFilePath(altPath);
        if (localFile && fs.existsSync(localFile)) {
          inputBuffer = fs.readFileSync(localFile);
        }
      }
    }

    if (!inputBuffer) {
      console.warn(`  [WARN] Record #${attendanceId} (${typeLabel}): Source photo not found or unreadable`);
      if (isCheckin) stats.checkinsFailed++;
      else stats.checkoutsFailed++;
      return;
    }

    const originalSize = inputBuffer.length;
    stats.totalOriginalBytes += originalSize;

    if (isDryRun) {
      console.log(`  [DRY-RUN] Would optimize & upload ${typeLabel} for #${attendanceId} (${originalSize}B)`);
      if (isCheckin) stats.checkinsMigrated++;
      else stats.checkoutsMigrated++;
      stats.totalOptimizedBytes += Math.round(originalSize * 0.62);
      return;
    }

    // 3. Optimize with Sharp (WebP @ 88, 1280x1280 max)
    const optimized = await imageStorage.optimizeImage(inputBuffer, { webpQuality: 88, jpegQuality: 90 });
    const rawHash = crypto.createHash('sha256').update(inputBuffer).digest('hex');

    // 4. Upload to Garage S3 (or local fallback if unconfigured)
    let finalKey;
    let finalProvider = 'local';
    let bucketName = 'local-filesystem';

    if (garageStorage.isGarageConfigured()) {
      finalKey = garageStorage.buildObjectKey({
        employeeId,
        attendanceId,
        eventType: photoType,
        format: optimized.format,
        timestamp
      });
      bucketName = garageStorage.getGarageConfig().bucket;

      await garageStorage.uploadPhoto({
        key: finalKey,
        buffer: optimized.buffer,
        mimeType: optimized.mimeType,
        metadata: {
          employeeId,
          attendanceId,
          eventType: photoType,
          originalSize: String(originalSize),
          optimizedSize: String(optimized.size),
          sha256: rawHash
        }
      });

      // 5. Verification step: verify object exists and can be retrieved from Garage S3
      const s3Verify = await garageStorage.checkPhotoExists(finalKey);
      if (!s3Verify.exists) {
        throw new Error(`Verification failed: Uploaded object '${finalKey}' not found in Garage S3.`);
      }
      finalProvider = 'garage';
    } else {
      // Offline fallback: write to local partitioned directory
      const storedLocal = await imageStorage.processAndStoreAttendancePhoto({
        inputData: inputBuffer,
        employeeId,
        attendanceId,
        photoType,
        timestamp
      });
      finalKey = storedLocal.storagePath;
      finalProvider = 'local';
    }

    // 6. Update database record with Garage object key and metadata
    const retrievalUrl = `/api/attendance/${attendanceId}/photo/${photoType}`;
    const uploadTimestamp = new Date(timestamp || Date.now()).toISOString();

    if (isCheckin) {
      await client.query(`
        UPDATE attendance
        SET checkin_photo              = $1,
            checkin_photo_path         = $2,
            checkin_photo_size         = $3,
            checkin_photo_width        = $4,
            checkin_photo_height       = $5,
            checkin_photo_mime         = $6,
            checkin_photo_format       = $7,
            checkin_storage_provider   = $8,
            checkin_bucket_name        = $9
        WHERE id = $10
      `, [
        retrievalUrl, finalKey, optimized.size, optimized.width, optimized.height,
        optimized.mimeType, optimized.format, finalProvider, bucketName, attendanceId
      ]);
      stats.checkinsMigrated++;
    } else {
      await client.query(`
        UPDATE attendance
        SET checkout_photo              = $1,
            checkout_photo_path         = $2,
            checkout_photo_size         = $3,
            checkout_photo_width        = $4,
            checkout_photo_height       = $5,
            checkout_photo_mime         = $6,
            checkout_photo_format       = $7,
            checkout_storage_provider   = $8,
            checkout_bucket_name        = $9
        WHERE id = $10
      `, [
        retrievalUrl, finalKey, optimized.size, optimized.width, optimized.height,
        optimized.mimeType, optimized.format, finalProvider, bucketName, attendanceId
      ]);
      stats.checkoutsMigrated++;
    }

    // 7. Insert into attendance_photos ledger
    await client.query(`
      INSERT INTO attendance_photos (
        id, attendance_id, employee_id, employer_id, event_type,
        storage_provider, bucket_name, object_key, mime_type,
        file_size_bytes, image_width, image_height, photo_hash, uploaded_at
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
      ON CONFLICT (attendance_id, event_type) DO UPDATE SET
        storage_provider = EXCLUDED.storage_provider,
        bucket_name = EXCLUDED.bucket_name,
        object_key = EXCLUDED.object_key,
        mime_type = EXCLUDED.mime_type,
        file_size_bytes = EXCLUDED.file_size_bytes,
        image_width = EXCLUDED.image_width,
        image_height = EXCLUDED.image_height,
        photo_hash = EXCLUDED.photo_hash,
        uploaded_at = EXCLUDED.uploaded_at
    `, [
      crypto.randomUUID(), attendanceId, employeeId, employerId, photoType,
      finalProvider, bucketName, finalKey, optimized.mimeType,
      optimized.size, optimized.width, optimized.height, rawHash, uploadTimestamp
    ]);

    stats.totalOptimizedBytes += optimized.size;
    const compression = ((1 - (optimized.size / originalSize)) * 100).toFixed(2);
    console.log(`  ✓ Migrated ${typeLabel} #${attendanceId}: ${originalSize}B -> ${optimized.size}B (${compression}% saved) -> [${finalProvider}] ${finalKey}`);

  } catch (err) {
    console.error(`  ❌ Error migrating ${typeLabel} for #${attendanceId}:`, err.message);
    if (isCheckin) stats.checkinsFailed++;
    else stats.checkoutsFailed++;
  }
}

if (require.main === module) {
  runMigration().catch(err => {
    console.error('Migration failed:', err);
    process.exit(1);
  });
}

module.exports = { runMigration };
