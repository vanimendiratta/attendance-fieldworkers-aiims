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
const { extractToken } = require('./src/middleware/auth_middleware');
const sessionService = require('./src/services/session_service');
const requestContextMiddleware = require('./src/middleware/request_context');
const { securityResponseHeaders, validateRequestHeaders, isTrustedOrigin } = require('./src/middleware/security_headers');
const { csrfProtection } = require('./src/middleware/csrf_middleware');

const { getRequestBasePath, getEnvBasePath } = require('./src/utils/base_path');

const app  = express();
const PORT = process.env.PORT || 3000;

// Subpath support (e.g., /attdnohs behind Apache ProxyPass or unstripped reverse proxies)
app.use((req, res, next) => {
  const basePath = getRequestBasePath(req);
  req.appBasePath = basePath;
  const envBase = getEnvBasePath();
  if (envBase) {
    const cleanOrig = (req.originalUrl || req.url || '').split('?')[0];
    if (req.method === 'GET' && cleanOrig === envBase) {
      const qs = (req.originalUrl || req.url || '').includes('?')
        ? (req.originalUrl || req.url).slice((req.originalUrl || req.url).indexOf('?'))
        : '';
      return res.redirect(301, `${envBase}/${qs}`);
    }
    if (req.url === envBase || req.url.startsWith(`${envBase}/`) || req.url.startsWith(`${envBase}?`)) {
      req.url = req.url.slice(envBase.length) || '/';
    }
  }
  next();
});

// Request Context & Distributed Tracing (X-Request-Id)
app.use(requestContextMiddleware);

// Enterprise Security Headers & Request Content-Type / Header Spoofing Validation
app.use(securityResponseHeaders);

// Configure CORS — strictly validate Origin against allowlist and same-host (never reflect arbitrary origins)
app.use(cors((req, callback) => {
  const origin = req.headers['origin'];
  if (origin && isTrustedOrigin(req, origin)) {
    return callback(null, { origin: true, credentials: true });
  }
  return callback(null, { origin: false, credentials: false });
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
// Server-side HTML & script authentication gates:
// Never serve authenticated portal HTML/JS to unauthenticated browsers.
function sendNoStoreFile(res, filePath, basePath = '') {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate, max-age=0');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
  if (basePath && filePath.endsWith('.html')) {
    return fs.readFile(filePath, 'utf8', (err, html) => {
      if (err) {
        return res.status(500).send('Unable to load page.');
      }
      const baseScript = `<script>window.__APP_BASE_PATH__=${JSON.stringify(basePath)};</script>`;
      const injected = html.includes('<head>')
        ? html.replace('<head>', `<head>\n  ${baseScript}`)
        : `${baseScript}\n${html}`;
      res.type('html');
      return res.send(injected);
    });
  }
  return res.sendFile(filePath);
}

async function getValidPageSession(req, expectedType = null) {
  const token = extractToken(req);
  if (!token) return null;
  try {
    const verification = await sessionService.verifySessionState(token, { touch: false });
    const session = verification && verification.session;
    if (!session) return null;
    if (expectedType && session.session_type !== expectedType) return null;
    return session;
  } catch (_) {
    return null;
  }
}

app.get(['/', '/index.html'], async (req, res) => {
  const session = await getValidPageSession(req, 'employee');
  return sendNoStoreFile(
    res,
    path.join(__dirname, session ? 'public/index.html' : 'public/login.html'),
    req.appBasePath
  );
});

app.get(['/admin', '/admin/', '/admin.html'], async (req, res) => {
  if (req.path === '/admin/') {
    const qs = req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : '';
    return res.redirect(302, req.appBasePath ? `${req.appBasePath}/admin.html${qs}` : `../admin.html${qs}`);
  }
  const session = await getValidPageSession(req, 'admin');
  return sendNoStoreFile(
    res,
    path.join(__dirname, session ? 'public/admin.html' : 'public/admin-login.html'),
    req.appBasePath
  );
});

app.get('/app.js', async (req, res) => {
  const session = await getValidPageSession(req, 'employee');
  if (!session) {
    return res.status(401).type('application/javascript').send('// Authentication required.');
  }
  return sendNoStoreFile(res, path.join(__dirname, 'public/app.js'));
});

app.get('/admin.js', async (req, res) => {
  const session = await getValidPageSession(req, 'admin');
  if (!session) {
    return res.status(401).type('application/javascript').send('// Administrator authentication required.');
  }
  return sendNoStoreFile(res, path.join(__dirname, 'public/admin.js'));
});

app.get('/ems_client.js', async (req, res) => {
  const session = await getValidPageSession(req);
  if (!session) {
    return res.status(401).type('application/javascript').send('// Authentication required.');
  }
  return sendNoStoreFile(res, path.join(__dirname, 'public/ems_client.js'));
});

app.use(express.static(path.join(__dirname, 'public')));
app.get('/ems', (req, res, next) => {
  const cleanPath = (req.url || '').split('?')[0];
  if (cleanPath === '/ems') {
    const qs = req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : '';
    return res.redirect(302, req.appBasePath ? `${req.appBasePath}/ems/${qs}` : `ems/${qs}`);
  }
  next();
});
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

// Fallback to auth-gated portal pages
app.use(async (req, res) => {
  if (req.path.startsWith('/api')) {
    return res.status(404).json({ success: false, error: 'API endpoint not found.' });
  }
  if (req.path.startsWith('/admin')) {
    const session = await getValidPageSession(req, 'admin');
    return sendNoStoreFile(
      res,
      path.join(__dirname, session ? 'public/admin.html' : 'public/admin-login.html'),
      req.appBasePath
    );
  }
  const session = await getValidPageSession(req, 'employee');
  return sendNoStoreFile(
    res,
    path.join(__dirname, session ? 'public/index.html' : 'public/login.html'),
    req.appBasePath
  );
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

  const HOST = (process.env.HOST || '').trim();
  const displayHost = HOST || 'localhost';
  const onListen = () => {
    console.log(`=======================================================`);
    console.log(`🚀 AIIMS CDER Real-Time Attendance & EMS System`);
    console.log(`📡 Server listening on http://${displayHost}:${PORT}`);
    console.log(`📱 Attendance Portal:   http://${displayHost}:${PORT}`);
    console.log(`🛡️ Attendance Admin:    http://${displayHost}:${PORT}/admin.html`);
    console.log(`🏖️ EMS Leave Portal:    http://${displayHost}:${PORT}/ems`);
    console.log(`📋 EMS Admin Portal:    http://${displayHost}:${PORT}/ems/admin.html`);
    console.log(`=======================================================`);
  };
  const server = HOST ? app.listen(PORT, HOST, onListen) : app.listen(PORT, onListen);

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
