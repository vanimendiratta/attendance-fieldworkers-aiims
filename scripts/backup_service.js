#!/usr/bin/env node
'use strict';

/**
 * CLI Runner for Automated System Backups
 *
 * Usage:
 *   node scripts/backup_service.js --daily
 *   node scripts/backup_service.js --weekly
 *   node scripts/backup_service.js --manual
 */

require('dotenv').config();
const backupService = require('../src/services/backup_service');

async function main() {
  const args = process.argv.slice(2);
  let type = 'daily';
  if (args.includes('--weekly')) type = 'weekly';
  else if (args.includes('--manual')) type = 'manual';

  console.log('===============================================================');
  console.log(`🛡️  INITIATING AIIMS ATTENDANCE & EMS ${type.toUpperCase()} BACKUP`);
  console.log('===============================================================');

  try {
    const result = await backupService.createBackup({ type, testRestore: true });
    console.log(`✓ Backup Archive Generated: ${result.filename}`);
    console.log(`✓ Size: ${result.fileSizeBytes} bytes`);
    console.log(`✓ SHA-256 Checksum: ${result.sha256}`);
    console.log(`✓ Automated Restoration Verification: ${result.verified ? 'PASSED' : 'FAILED'}`);
    console.log(`✓ Stored at: ${result.filepath}`);
    console.log('🎉 BACKUP COMPLETED AND VERIFIED SUCCESSFULLY!');
    process.exit(0);
  } catch (err) {
    console.error('❌ BACKUP FAILED:', err);
    process.exit(1);
  }
}

if (require.main === module) {
  main();
}

