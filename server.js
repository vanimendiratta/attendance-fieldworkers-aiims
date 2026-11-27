require('dotenv').config();

// Global crash protection — prevents transient errors/promise rejections from shutting down server
process.on('uncaughtException', (err) => {
  console.error('[SERVER_UNCAUGHT_EXCEPTION] Handled error, preventing crash:', err && err.stack ? err.stack : err);
});

process.on('unhandledRejection', (reason, promise) => {
  console.error('[SERVER_UNHANDLED_REJECTION] Handled rejection, preventing crash at:', promise, 'reason:', reason);
});

// Resiliency against SSH session disconnects (SIGHUP) and Windows PowerShell console events (SIGBREAK)
process.on('SIGHUP', () => {
  console.log('[SERVER] SIGHUP signal received (terminal/SSH disconnected). Continuing background execution...');
});

process.on('SIGBREAK', () => {
  console.log('[SERVER] SIGBREAK signal received (PowerShell console event). Continuing execution...');
});

const express = require('express');
const cors    = require('cors');
const path    = require('path');
const fs      = require('fs');

const apiRouter = require('./src/routes/api');
const { requireAuthenticatedUser } = require('./src/middleware/auth_middleware');
const requestContextMiddleware = require('./src/middleware/request_context');
const { securityResponseHeaders, validateRequestHeaders } = require('./src/middleware/security_headers');
const { csrfProtection } = require('./src/middleware/csrf_middleware');

const app  = express();
const PORT = process.env.PORT || 3000;

// Request Context & Distributed Tracing (X-Request-Id)
app.use(requestContextMiddleware);

// Enterprise Security Headers & Request Content-Type / Header Spoofing Validation
app.use(securityResponseHeaders);

// Configure CORS — allow Netlify frontend + localhost dev
const DEFAULT_ALLOWED_ORIGINS = [
  'https://checkin-checkout-aiims.netlify.app',
  'https://attendance-fieldworkers-aiims.onrender.com',
  'http://localhost:3000',
  'http://127.0.0.1:3000'
];
const allowedOrigins = process.env.ALLOWED_ORIGINS
  ? process.env.ALLOWED_ORIGINS.split(',').map(o => o.trim())
  : DEFAULT_ALLOWED_ORIGINS;

app.use(cors({
  origin: (origin, callback) => {
    if (!origin) return callback(null, true);
    if (allowedOrigins.includes(origin)) return callback(null, true);
    const isProd = (process.env.NODE_ENV || '').toLowerCase() === 'production';
    if (!isProd && /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) {
      return callback(null, true);
    }
    return callback(new Error(`CORS blocked for origin: ${origin}`));
  },
  credentials: true
}));

app.use(express.json({ limit: '20mb' }));
app.use(express.urlencoded({ extended: true, limit: '20mb' }));

app.use(validateRequestHeaders);
app.use(csrfProtection);

// Ensure upload folders exist — use UPLOADS_PATH env var or project root (skip on read-only serverless runtimes)
const isServerless = Boolean(process.env.VERCEL || process.env.AWS_LAMBDA_FUNCTION_NAME);
const uploadsDir   = process.env.UPLOADS_PATH || path.join(__dirname, 'uploads');
if (!isServerless) {
  try {
    if (!fs.existsSync(uploadsDir)) fs.mkdirSync(uploadsDir, { recursive: true });
    if (!fs.existsSync(path.join(uploadsDir, 'checkins')))  fs.mkdirSync(path.join(uploadsDir, 'checkins'),  { recursive: true });
    if (!fs.existsSync(path.join(uploadsDir, 'checkouts'))) fs.mkdirSync(path.join(uploadsDir, 'checkouts'), { recursive: true });
  } catch (err) {
    console.warn('[SERVER] Warning: Local upload directory creation skipped or failed:', err.message);
  }
}

// Legacy uploads directory access is disabled for defense-in-depth and Anti-IDOR enforcement.
// All photo access is strictly mediated by authorized endpoints (/api/attendance/:id/photo/:type or signed URLs)
// which enforce employee ownership and organizational tenant boundaries.
app.use('/uploads', (req, res) => {
  res.status(403).json({
    success: false,
    error: 'Forbidden: Direct static uploads access is disabled. Use authorized API endpoints (/api/attendance/:id/photo/:type).'
  });
});
app.use(express.static(path.join(__dirname, 'public')));
app.use('/ems', express.static(path.join(__dirname, 'ems/public')));

// Ensure EMS database is migrated and master policies are seeded
try {
  const { runMigrations } = require('./ems/server/database/migrate');
  const { seedMasterPolicies } = require('./ems/server/database/seed');
  runMigrations();
  seedMasterPolicies();
} catch (emsDbErr) {
  console.warn('[SERVER] EMS Database startup warning:', emsDbErr.message);
}

// API routes — EMS sub-module (graceful degradation if native deps unavailable)
try {
  const emsApiRouter = require('./ems/server/routes/api');
  app.use('/api/ems', emsApiRouter);
} catch (emsRouterErr) {
  console.warn('[SERVER] EMS API router could not be loaded (EMS features disabled):', emsRouterErr.message);
}
app.use('/api', apiRouter);

// Fallback to employee portal
app.use((req, res) => {
  if (req.path.startsWith('/admin')) {
    return res.sendFile(path.join(__dirname, 'public/admin.html'));
  }
  res.sendFile(path.join(__dirname, 'public/index.html'));
});

// Error handling middleware (masks internal details in production)
app.use((err, req, res, next) => {
  if (err && err.message && err.message.startsWith('CORS blocked')) {
    return res.status(403).json({
      success: false,
      message: err.message,
      error: err.message,
      code: 'CSRF_ORIGIN_DENIED'
    });
  }
  console.error('Unhandled server error:', err.message);
  const isProd = (process.env.NODE_ENV || process.env.APP_ENV || '').toLowerCase().trim() === 'production';
  const message = isProd ? 'An internal server error occurred.' : (err.message || 'Internal Server Error');
  if (typeof res.apiError === 'function') {
    return res.apiError(message, err.status || 500, err.code || 'INTERNAL_ERROR');
  }
  res.status(err.status || 500).json({
    success: false,
    message,
    error: message,
    code: err.code || 'INTERNAL_ERROR'
  });
});

// ---------------------------------------------------------------------------
// Local development startup (npm run dev / node server.js)
// ---------------------------------------------------------------------------
if (require.main === module) {
  // Production security & configuration gate
  const { validateProductionConfig } = require('./src/utils/config_validator');
  const validation = validateProductionConfig();
  if (!validation.valid) {
    console.error('=================================================================');
    console.error('❌ FATAL: PRODUCTION STARTUP ABORTED DUE TO CONFIGURATION ERRORS:');
    for (const err of validation.errors) {
      console.error(`  - ${err}`);
    }
    console.error('=================================================================');
    process.exit(1);
  }

  // Auto-seed database & ensure schema on startup in one go
  if (process.env.DATABASE_URL) {
    try {
      const { initSeed } = require('./src/db/database');
      initSeed().catch((err) => {
        console.warn('[SERVER] Initial database seed notice:', err.message);
      });
    } catch (_) {}
  }

  const server = app.listen(PORT, () => {
    console.log(`=======================================================`);
    console.log(`🚀 AIIMS CDER Real-Time Attendance & EMS System`);
    console.log(`📡 Server listening on http://localhost:${PORT}`);
    console.log(`📱 Attendance Portal:   http://localhost:${PORT}`);
    console.log(`🛡️ Attendance Admin:    http://localhost:${PORT}/admin.html`);
    console.log(`🏖️ EMS Leave Portal:    http://localhost:${PORT}/ems`);
    console.log(`📋 EMS Admin Portal:    http://localhost:${PORT}/ems/admin.html`);
    console.log(`=======================================================`);
  });

  server.on('error', (err) => {
    if (err.code === 'EADDRINUSE') {
      console.error(`[SERVER_FATAL] Port ${PORT} is already in use by another process.`);
    } else {
      console.error('[SERVER_ERROR] HTTP server encountered an error:', err.message);
    }
  });

  // Enterprise keep-alive timeouts for reverse proxies (prevents 502 Bad Gateway)
  server.keepAliveTimeout = 65000;
  server.headersTimeout = 66000;

  // Background check for daily attendance backup email in standalone mode
  let lastBackupDate = '';
  setInterval(async () => {
    try {
      const now = new Date();
      const todayStr = now.toISOString().split('T')[0];
      // Run once per day at 23:55 (11:55 PM local time)
      if (now.getHours() === 23 && now.getMinutes() >= 55 && lastBackupDate !== todayStr) {
        lastBackupDate = todayStr;
        // 1. Full encrypted database, SQLite & Garage manifest backup
        try {
          const backupService = require('./src/services/backup_service');
          console.log(`[BackupScheduler] Initiating automated nightly full system backup for ${todayStr}...`);
          const backupResult = await backupService.createBackup({ type: 'daily', testRestore: true });
          console.log(`[BackupScheduler] Nightly system backup completed: ${backupResult.filename} (Verified: ${backupResult.verified})`);
        } catch (bErr) {
          console.error('[BackupScheduler] Automated nightly system backup error:', bErr.message);
        }

        // 2. Dispatch daily CSV backup email
        const emailService = require('./src/services/email_service');
        if (emailService.isEmailConfigured()) {
          console.log(`[BackupScheduler] Dispatching daily attendance backup email for ${todayStr}...`);
          await emailService.sendDailyAttendanceBackup({ employerId: 'ORG-001', dateStr: todayStr });
          console.log(`[BackupScheduler] Daily attendance backup email sent successfully.`);
        }
      }
    } catch (err) {
      console.error('[BackupScheduler] Error running scheduled daily backup:', err.message);
    }
  }, 60 * 1000); // Check once per minute

}

const { validateProductionConfig } = require('./src/utils/config_validator');
app.validateProductionConfig = validateProductionConfig;

module.exports = app;
