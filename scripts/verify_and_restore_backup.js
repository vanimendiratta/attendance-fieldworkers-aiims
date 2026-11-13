#!/usr/bin/env node
'use strict';

/**
 * CLI Restoration & Verification Utility
 *
 * Verifies integrity, decrypts, and test-restores backup archives.
 *
 * Usage:
 *   node scripts/verify_and_restore_backup.js <path-to-backup.enc.tar.gz>
 */

require('dotenv').config();
const path = require('path');
const backupService = require('../src/services/backup_service');

async function main() {
  const targetFile = process.argv[2];
  if (!targetFile) {
    console.error('Usage: node scripts/verify_and_restore_backup.js <path-to-backup.enc.tar.gz>');
    process.exit(1);
  }

  const resolvedPath = path.resolve(targetFile);
  console.log('===============================================================');
  console.log(`🔍 VERIFYING AND TESTING BACKUP ARCHIVE: ${path.basename(resolvedPath)}`);
  console.log('===============================================================');

  try {
    const result = await backupService.testRestoration(resolvedPath);
    console.log('✓ Archive Decryption & Decompression: PASSED');
    console.log(`✓ Archived Files Extracted: ${result.fileEntriesCount}`);
    console.log(`✓ PostgreSQL Table Statements Validated: ${result.insertStatementsRestored}`);
    console.log(`✓ EMS SQLite Database Validated: ${result.emsSqliteVerified ? 'PASSED (' + result.emsSqliteSizeBytes + ' bytes)' : 'NOT INCLUDED'}`);
    console.log(`✓ Garage Object Manifest Entries: ${result.photosManifestRestored}`);
    console.log('🎉 VERIFICATION & RESTORATION TEST COMPLETED SUCCESSFULLY!');
    process.exit(0);
  } catch (err) {
    console.error('❌ VERIFICATION / RESTORATION FAILED:', err.message);
    process.exit(1);
  }
}

if (require.main === module) {
  main();
}

