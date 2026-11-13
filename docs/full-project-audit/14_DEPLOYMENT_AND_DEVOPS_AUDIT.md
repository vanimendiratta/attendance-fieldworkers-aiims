# 14 — Deployment & DevOps Infrastructure Audit

**Project:** AIIMS CDER Fieldworker Attendance & Enterprise Management System (EMS)  
**Workspace:** `/Users/vanimendiratta/Desktop/attendance`  

---

## 1. Supported Deployment Targets

The codebase supports three primary deployment configurations:
1. **Render (Recommended Cloud Deployment Target):**
   - Runs as a standard Web Service executing `npm start` (`node server.js`).
   - Listens on `PORT` (assigned by Render, defaults to 3000).
   - High performance, persistent background timers, and seamless connection pooling.
2. **Ubuntu Linux VM (Institutional AIIMS Server):**
   - Production configuration scripts in `deployment/`:
     - Systemd unit: [`deployment/attendance.service`](file:///Users/vanimendiratta/Desktop/attendance/deployment/attendance.service) with automatic restart (`Restart=always`).
     - Reverse Proxy: [`deployment/nginx-attendance.conf`](file:///Users/vanimendiratta/Desktop/attendance/deployment/nginx-attendance.conf) with TLS termination, rate limiting, and gzip compression.
3. **Netlify + Vercel (Split Frontend/Serverless Target):**
   - Static frontend hosted on Netlify (`publish = "public"` in `netlify.toml`).
   - Serverless backend hosted on Vercel via [`api/index.js`](file:///Users/vanimendiratta/Desktop/attendance/api/index.js) and [`vercel.json`](file:///Users/vanimendiratta/Desktop/attendance/vercel.json).

---

## 2. Production Startup Verification Gate

Implemented in [`server.js`](file:///Users/vanimendiratta/Desktop/attendance/server.js#L127-L141):

```javascript
if (isProd) {
  const requiredEnv = ['DATABASE_URL', 'JWT_SECRET'];
  const missing = requiredEnv.filter(k => !process.env[k] || !process.env[k].trim());
  if (missing.length > 0) {
    console.error(`[SERVER_FATAL] Production startup aborted. Missing mandatory environment variable(s): ${missing.join(', ')}`);
    process.exit(1);
  }
  const weakSecrets = ['secret', 'changeme', 'password', '123456', 'default', 'test', 'admin'];
  if (weakSecrets.includes((process.env.JWT_SECRET || '').toLowerCase().trim())) {
    console.error('[SERVER_FATAL] Insecure JWT_SECRET detected in production. Refusing to start.');
    process.exit(1);
  }
}
```

### Purpose:
- Prevents the application from booting into production with missing database connection strings or default development secrets.
- Enforces failure-closed behavior.

---

## 3. Deployment Configuration Discrepancies & Recommendations

| Item | Current State | Risk / Limitation | Recommendation |
|---|---|---|---|
| **Netlify Proxy Target** | `netlify.toml` redirects `/api/*` to `attendance-fieldworkers-aiims.vercel.app`. | If deployed to Render, Netlify requests will proxy to Vercel instead of Render unless updated. | Update `netlify.toml` rewrite target to `https://attendance-fieldworkers-aiims.onrender.com/api/:splat`. |
| **Vercel Serverless File System** | Writes backups and temporary files to `./backups` or `./uploads`. | Vercel Lambda execution environment has an ephemeral read-only filesystem (except `/tmp`). | In Vercel serverless mode, Garage S3 is mandatory; local fallback writes fail. Render is strongly preferred. |
| **Nginx Reverse Proxy Security** | `deployment/nginx-attendance.conf` includes strict rate limits (10r/s) and security headers. | Properly configured for institutional VM deployment. | Recommended for institutional on-premise AIIMS server deployments. |

