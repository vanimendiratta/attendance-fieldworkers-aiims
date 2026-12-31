-- 013_admin_readonly_accounts.sql
-- Role-based admin accounts table for delegated read-only verifiers (DEO / Project Managers)
-- Grants strictly read-only access to Attendance, Hotel Stays, and Individual Timesheets.

CREATE TABLE IF NOT EXISTS admin_accounts (
    id TEXT NOT NULL,
    employer_id TEXT NOT NULL,
    username TEXT NOT NULL,
    email TEXT NOT NULL,
    display_name TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'readonly_verifier',
    permissions TEXT NOT NULL DEFAULT 'attendance:read,hotel_stays:read,timesheets:read',
    password_hash TEXT NOT NULL,
    is_active INTEGER NOT NULL DEFAULT 1,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT admin_accounts_pkey PRIMARY KEY (id),
    CONSTRAINT admin_accounts_employer_username_key UNIQUE (employer_id, username),
    CONSTRAINT admin_accounts_employer_email_key UNIQUE (employer_id, email)
);

CREATE INDEX IF NOT EXISTS idx_admin_accounts_employer_active
    ON admin_accounts (employer_id, is_active);

-- Seed initial read-only DEO / Project Manager verifier accounts (scrypt hashes only)
INSERT INTO admin_accounts (id, employer_id, username, email, display_name, role, permissions, password_hash, is_active)
VALUES
  (
    'ADM-RO-SAKSHI',
    'ORG-001',
    'sakshicder@gmail.com',
    'sakshicder@gmail.com',
    'Sakshi',
    'readonly_verifier',
    'attendance:read,hotel_stays:read,timesheets:read',
    'scrypt$f3966a2d47722dbb8742f2ad2f0bb251$ebb9987bec82e1662751ec1970681b89f9e033665497bd47df7befd90b784736059f88b148ed37e723ae79b7869b9edcc97b6d47fd43a6b75054372a0177abc4',
    1
  ),
  (
    'ADM-RO-AADITYA',
    'ORG-001',
    'aadityacder@gmail.com',
    'aadityacder@gmail.com',
    'Aaditya',
    'readonly_verifier',
    'attendance:read,hotel_stays:read,timesheets:read',
    'scrypt$c0d81d27613cacaac5651848b0b5d455$2a84275e65b34ee85cef9716d64f7bb0c26c62cc5726c3babb1694a6a87b671b9aa73fbbfe9c16e382104ace0b336b812ae1be346e59e18f48a937b2fb8cb878',
    1
  ),
  (
    'ADM-RO-NAVEEN',
    'ORG-001',
    'naveencder1@gmail.com',
    'naveencder1@gmail.com',
    'Naveen',
    'readonly_verifier',
    'attendance:read,hotel_stays:read,timesheets:read',
    'scrypt$ac5da38b5cfc972d2d5246c01ee36d51$bc536b0265d44eaa58b77e02799acc028649fde4b0661a3d8fc9c62672e7de1eb64b9c9ef53b0bd548bf8f6aa2ebb9afa62a10c571e0e862030c08430272f4b1',
    1
  )
ON CONFLICT (employer_id, username) DO NOTHING;
