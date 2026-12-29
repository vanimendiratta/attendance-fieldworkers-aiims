# AIIMS NOHS VM Operations, `attdnohs` Service & REDCap Backup Guide

**Server:** Ubuntu Linux VM (`192.168.8.43`, SSH login user `nohscder`)  
**Public Domain:** `https://nohs.aiims.edu.in`  
**Coexisting Applications:**
1. **REDCap (Primary Live Team System):** `https://nohs.aiims.edu.in/` and `https://nohs.aiims.edu.in/api/` (Apache + PHP + MariaDB)
2. **AIIMS Attendance & EMS Portal:** `https://nohs.aiims.edu.in/attdnohs/` (Node.js service `attdnohs.service` bound to `127.0.0.1:3000` inside `/opt/attdnohs`, running as OS user `attd`)

> **Golden Rule:** Never modify `/var/www/html/redcap`, `/var/www/redcap_uploads`, MariaDB, PHP, or Apache's `/api/` route when updating or restarting the Attendance app. Apache proxies **only** `/attdnohs/` to `127.0.0.1:3000`.

---

## Table of Contents

- [1. Quick Reference Cheat Sheet](#1-quick-reference-cheat-sheet)
- [2. Attendance Service Management (`attdnohs.service`)](#2-attendance-service-management-attdnohsservice)
  - [2.1 Check Service Status, Port & Logs](#21-check-service-status-port--logs)
  - [2.2 Start, Stop, Restart & Boot Settings](#22-start-stop-restart--boot-settings)
  - [2.3 Systemd Service Definition (`/etc/systemd/system/attdnohs.service`)](#23-systemd-service-definition-etcsystemdsystemattdnohsservice)
  - [2.4 Update Attendance Code Safely from GitHub](#24-update-attendance-code-safely-from-github)
  - [2.5 Environment Configuration (`/opt/attdnohs/.env`)](#25-environment-configuration-optattdnohsenv)
  - [2.6 Apache Subpath Proxy Configuration (`/etc/apache2/conf-available/attdnohs.conf`)](#26-apache-subpath-proxy-configuration-etcapache2conf-availableattdnohsconf)
  - [2.7 Verify Both REDCap and Attendance After Any Change](#27-verify-both-redcap-and-attendance-after-any-change)
  - [2.8 Rollback Attendance Update](#28-rollback-attendance-update)
- [3. Complete REDCap Server Backup & PC Transfer](#3-complete-redcap-server-backup--pc-transfer)
  - [3.1 What Each Backup File Contains](#31-what-each-backup-file-contains)
  - [3.2 One-Time Verification & Setup on VM and Windows PC](#32-one-time-verification--setup-on-vm-and-windows-pc)
  - [3.3 Run Complete REDCap Backup on the VM](#33-run-complete-redcap-backup-on-the-vm)
  - [3.4 Transfer Backups from VM to Windows PC Desktop (`scp`)](#34-transfer-backups-from-vm-to-windows-pc-desktop-scp)
  - [3.5 Daily Automatic Database Dump Schedule (`cron`)](#35-daily-automatic-database-dump-schedule-cron)
  - [3.6 Optional: Automate Daily PC Copy via SSH Key & Task Scheduler](#36-optional-automate-daily-pc-copy-via-ssh-key--task-scheduler)
  - [3.7 Test a Database Restore (Recommended)](#37-test-a-database-restore-recommended)

---

## 1. Quick Reference Cheat Sheet

### Connect to the VM (from Windows PowerShell or Terminal)
```powershell
ssh nohscder@192.168.8.43
```

### Common Attendance Service Commands (on VM)
```bash
sudo systemctl status attdnohs --no-pager   # Check running state
sudo systemctl start attdnohs               # Start Attendance service
sudo systemctl stop attdnohs                # Stop Attendance service (REDCap stays online)
sudo systemctl restart attdnohs             # Restart Attendance service
sudo journalctl -u attdnohs -n 50 --no-pager # Last 50 log lines
sudo journalctl -u attdnohs -f              # Watch live logs (Ctrl+C to exit)
```

### Common Verification Commands (on VM)
```bash
# Confirm REDCap homepage and API are intact
curl -sI http://localhost | head -1
curl -s -X POST http://localhost/api/ -d content=version | head -c 200

# Confirm Attendance service is listening only on localhost:3000 and serving /attdnohs/
sudo ss -tlnp | grep 3000
curl -sI http://localhost/attdnohs/style.css | head -1
curl -s http://localhost/attdnohs/api/auth/session/status
```

---

## 2. Attendance Service Management (`attdnohs.service`)

### 2.1 Check Service Status, Port & Logs
Run on the VM:
```bash
sudo systemctl status attdnohs --no-pager
sudo ss -tlnp | grep 3000
sudo journalctl -u attdnohs -n 50 --no-pager
```
Expected state:
- `Active: active (running)`
- Port `3000` listening on `127.0.0.1:3000` (owned by `node`)

---

### 2.2 Start, Stop, Restart & Boot Settings
```bash
# Start / Stop / Restart
sudo systemctl start attdnohs
sudo systemctl stop attdnohs
sudo systemctl restart attdnohs

# Enable or disable automatic start on VM reboot
sudo systemctl enable attdnohs
sudo systemctl disable attdnohs
```
Stopping `attdnohs` stops **only** `https://nohs.aiims.edu.in/attdnohs/`. REDCap (`/` and `/api/`) remains completely unaffected.

---

### 2.3 Systemd Service Definition (`/etc/systemd/system/attdnohs.service`)
Inspect the existing service file:
```bash
sudo cat /etc/systemd/system/attdnohs.service
```

If setting up from scratch (or recreating the unit on a fresh VM), ensure user `attd` owns `/opt/attdnohs` and write `/etc/systemd/system/attdnohs.service`:
```bash
sudo tee /etc/systemd/system/attdnohs.service > /dev/null <<'EOF'
[Unit]
Description=AIIMS Attendance & EMS Portal (/attdnohs)
After=network.target postgresql.service apache2.service

[Service]
Type=simple
User=attd
WorkingDirectory=/opt/attdnohs
ExecStart=/opt/node/bin/node /opt/attdnohs/server.js
Restart=always
RestartSec=5
Environment=NODE_ENV=development
StandardOutput=journal
StandardError=journal
SyslogIdentifier=attdnohs

[Install]
WantedBy=multi-user.target
EOF

sudo systemctl daemon-reload
sudo systemctl enable --now attdnohs
```
> **Note:** Switch `NODE_ENV=production` only after confirming all required secrets (`DATABASE_URL`, `JWT_SECRET`, `ADMIN_2FA_ENCRYPTION_KEY`, `BACKUP_ENCRYPTION_KEY`, `GARAGE_*`) are configured in `/opt/attdnohs/.env` per `src/utils/config_validator.js`. Always run `sudo systemctl daemon-reload && sudo systemctl restart attdnohs` after editing the `.service` file.

---

### 2.4 Update Attendance Code Safely from GitHub
Follow this exact order whenever pulling updates (`main` branch). It backs up `.env` and code first, pulls as user `attd` (preserving `.env`, `node_modules/`, `uploads/`, and `backups/`), and restarts the service:

```bash
# 1. Backup .env and current code (rollback safety net)
sudo cp -a /opt/attdnohs/.env /tmp/attdnohs.env.bak
sudo tar -czf /tmp/attdnohs_backup_$(date +%F_%H%M).tar.gz --exclude=node_modules -C /opt attdnohs

# 2. Fetch and update tracked files from origin/main as user attd
sudo -u attd git -C /opt/attdnohs fetch origin main
sudo -u attd git -C /opt/attdnohs reset --hard origin/main

# 3. Verify latest commit
sudo -u attd git -C /opt/attdnohs log -1 --oneline

# 4. Install dependencies ONLY if package.json / package-lock.json changed
# sudo -u attd npm --prefix /opt/attdnohs ci --omit=dev

# 5. Restart the Attendance service
sudo systemctl restart attdnohs
sudo systemctl status attdnohs --no-pager
```

---

### 2.5 Environment Configuration (`/opt/attdnohs/.env`)
Inspect non-secret deployment settings:
```bash
sudo grep -E '^(NODE_ENV|HOST|PORT|APP_BASE_PATH)=' /opt/attdnohs/.env
```
Required values for coexisting under `/attdnohs/` behind Apache:
```ini
HOST=127.0.0.1
PORT=3000
APP_BASE_PATH=/attdnohs
```
Optional signup rate-limit overrides (defaults shown; omit unless overriding):
```ini
SIGNUP_RATE_LIMIT_WINDOW_MS=900000
SIGNUP_RATE_LIMIT_MAX_ACCOUNTS=2
```
To edit `.env` safely as user `attd`:
```bash
sudo -u attd nano /opt/attdnohs/.env
sudo systemctl restart attdnohs
```

---

### 2.6 Apache Subpath Proxy Configuration (`/etc/apache2/conf-available/attdnohs.conf`)
Inspect the Apache include:
```bash
sudo cat /etc/apache2/conf-available/attdnohs.conf
```
It **must** forward **only** `/attdnohs/` and must **never** contain `ProxyPass /api/`:
```apache
ProxyPreserveHost On

ProxyPass /attdnohs/ http://127.0.0.1:3000/
ProxyPassReverse /attdnohs/ http://127.0.0.1:3000/

RedirectMatch 301 ^/attdnohs$ /attdnohs/
```
If you ever edit Apache config, **always** run `configtest` before reloading:
```bash
sudo apache2ctl configtest
# Proceed ONLY when output is "Syntax OK"
sudo systemctl reload apache2
```

---

### 2.7 Verify Both REDCap and Attendance After Any Change
```bash
# 1. REDCap checks (must stay intact)
curl -sI http://localhost | head -1
curl -s -X POST http://localhost/api/ -d content=version | head -c 200

# 2. Attendance checks (/attdnohs/)
curl -sI http://localhost/attdnohs/style.css | head -1
curl -sI http://localhost/attdnohs/tokens.css | head -1
curl -s http://localhost/attdnohs/api/auth/session/status
```
Browser URLs:
- **REDCap:** `https://nohs.aiims.edu.in/`
- **Attendance Employee Portal:** `https://nohs.aiims.edu.in/attdnohs/`
- **Attendance Admin Portal:** `https://nohs.aiims.edu.in/attdnohs/admin.html`
- **EMS Leave Portal:** `https://nohs.aiims.edu.in/attdnohs/ems/`

---

### 2.8 Rollback Attendance Update
If an update ever fails to start or misbehaves (REDCap stays unaffected):
```bash
sudo systemctl stop attdnohs
sudo tar -xzf /tmp/attdnohs_backup_YYYY-MM-DD_HHMM.tar.gz -C /opt
sudo cp -a /tmp/attdnohs.env.bak /opt/attdnohs/.env
sudo chown -R attd:attd /opt/attdnohs
sudo systemctl start attdnohs
```

---

## 3. Complete REDCap Server Backup & PC Transfer

### 3.1 What Each Backup File Contains
Backups on the VM are saved inside `/home/nohscder/redcap-backups/` using today's date (`YYYY-MM-DD`):

| File Pattern | Contents | Required for Full Rebuild? |
|---|---|---|
| `redcap_YYYY-MM-DD.sql` | Plain-text MariaDB dump of database `redcap` | Duplicate of `.sql.gz` (optional on PC if tight on space) |
| `redcap_YYYY-MM-DD.sql.gz` | Gzip-compressed MariaDB dump (`routines` + `events` + `single-transaction`) | **Yes** (all REDCap projects, records, surveys, users, logs) |
| `redcap_files_YYYY-MM-DD.tar.gz` | `/var/www/html/redcap` (`database.php` & REDCap code) + `/var/www/redcap_uploads` (`edocs` uploaded files) | **Yes** |
| `server_config_YYYY-MM-DD.tar.gz` | `/etc/apache2`, `/etc/php`, `/etc/mysql`, `/etc/postfix`, `/etc/ssl` | Recommended (run initially and whenever server settings change) |

---

### 3.2 One-Time Verification & Setup on VM and Windows PC

#### A. On the VM (`ssh nohscder@192.168.8.43`)
1. Verify MariaDB login without typing a password (`~/.my.cnf`):
   ```bash
   mysql -e "SELECT 1;"
   ```
2. Verify REDCap `edoc_path` setting (confirmed `/var/www/redcap_uploads` on this VM):
   ```bash
   mysql -N redcap -e "SELECT value FROM redcap_config WHERE field_name='edoc_path'"
   ```
3. Verify the database backup script `~/dbbackup.sh` exists (and create it if setting up a new VM):
   ```bash
   cat ~/dbbackup.sh
   ```
   If `~/dbbackup.sh` is missing, create it:
   ```bash
   cat > ~/dbbackup.sh <<'EOF'
   #!/bin/bash
   D=$(date +%F)
   B=$HOME/redcap-backups
   mkdir -p $B
   F=$B/redcap_$D.sql
   mysqldump --single-transaction --routines --events redcap > $F
   gzip -kf $F
   find $B -type f -mtime +7 -delete
   EOF
   chmod 700 ~/dbbackup.sh
   ```
   *(Change `+7` to `+28` with `sed -i 's/+7/+28/' ~/dbbackup.sh` if you want 28-day retention on the VM instead of 7 days.)*

#### B. On the Windows PC (PowerShell `PS C:\>`)
Create the destination Desktop folder once:
```powershell
mkdir "$env:USERPROFILE\Desktop\redcap server backup" -Force
```

---

### 3.3 Run Complete REDCap Backup on the VM
Log in to the VM (`ssh nohscder@192.168.8.43`) and run these commands in order:

```bash
# 1. Dump REDCap MariaDB database (.sql and .sql.gz)
~/dbbackup.sh

# 2. Archive REDCap web code (/var/www/html/redcap) and uploaded edocs (/var/www/redcap_uploads)
cd /var/www
sudo tar -czf ~/redcap-backups/redcap_files_$(date +%F).tar.gz html/redcap redcap_uploads
cd ~

# 3. Make backup files readable for SCP download
sudo chown nohscder:nohscder ~/redcap-backups/*

# 4. List files and verify gzip integrity (must print "ALL OK")
ls -lh ~/redcap-backups
gzip -t ~/redcap-backups/redcap_$(date +%F).sql.gz && gzip -t ~/redcap-backups/redcap_files_$(date +%F).tar.gz && echo ALL OK

# 5. Check remaining VM disk space
df -h ~
```

#### Optional: Also back up server config files (after Apache/PHP/MariaDB/SSL changes)
```bash
sudo tar -czf ~/redcap-backups/server_config_$(date +%F).tar.gz /etc/apache2 /etc/php /etc/mysql /etc/postfix /etc/ssl
sudo chown nohscder:nohscder ~/redcap-backups/server_config_*
gzip -t ~/redcap-backups/server_config_$(date +%F).tar.gz && echo CONFIG OK
```

Leave the VM SSH session when finished:
```bash
exit
```

---

### 3.4 Transfer Backups from VM to Windows PC Desktop (`scp`)
In a **Windows PowerShell** window whose prompt starts with `PS C:\...` (not the VM prompt):

> **Important (PowerShell 5.1 Quote Rule):** Do **not** end the `scp` command with `...backup\"` because `\"` is parsed as an escaped literal quote inside PowerShell 5.1. Always `cd` into the Desktop folder first and copy to `.` (dot).

```powershell
# 1. Move into the Desktop backup folder
cd "$env:USERPROFILE\Desktop\redcap server backup"

# 2. Download today's backup files (ends with space + dot)
scp "nohscder@192.168.8.43:redcap-backups/*$(Get-Date -Format yyyy-MM-dd)*" .

# 3. Verify all files landed cleanly
dir
```

*(If your Windows Desktop is synced to OneDrive and the folder lives under OneDrive, use `cd "$env:USERPROFILE\OneDrive\Desktop\redcap server backup"` instead.)*

#### Transfer a specific date or server config archive
```powershell
cd "$env:USERPROFILE\Desktop\redcap server backup"
scp "nohscder@192.168.8.43:redcap-backups/*2026-12-29*" .
# Or copy only server config files:
scp "nohscder@192.168.8.43:redcap-backups/server_config_*" .
```

---

### 3.5 Daily Automatic Database Dump Schedule (`cron`)
To view the current cron schedule on the VM:
```bash
crontab -l
systemctl is-active cron
```
Daily 2:30 AM schedule line:
```cron
30 2 * * * /home/nohscder/dbbackup.sh
```
To add/update it safely without typing mistakes:
```bash
echo '30 2 * * *' '/home/nohscder/dbbackup.sh' > ~/cronline
cat ~/cronline
crontab ~/cronline
crontab -l
```
To disable automatic daily cron dumps (for manual-only backups):
```bash
crontab -r
```

---

### 3.6 Optional: Automate Daily PC Copy via SSH Key & Task Scheduler
Run in **Windows PowerShell** (`PS C:\>`) if you want Windows to pull backups automatically at 3:30 AM (both PC and VM must be powered on):

```powershell
# 1. Generate key and install public key on VM (asks for VM SSH password once)
mkdir $env:USERPROFILE\.ssh -Force
ssh-keygen -t ed25519 -f $env:USERPROFILE\.ssh\bk -N '""'
type $env:USERPROFILE\.ssh\bk.pub | ssh nohscder@192.168.8.43 "mkdir -p ~/.ssh && cat >> ~/.ssh/authorized_keys && chmod 700 ~/.ssh && chmod 600 ~/.ssh/authorized_keys"

# 2. Test passwordless SCP copy
cd "$env:USERPROFILE\Desktop\redcap server backup"
scp -i $env:USERPROFILE\.ssh\bk "nohscder@192.168.8.43:redcap-backups/*$(Get-Date -Format yyyy-MM-dd)*" .

# 3. Save pull script and register daily 3:30 AM Windows task
mkdir C:\RedcapBackup -Force
@'
$date = Get-Date -Format "yyyy-MM-dd"
$dest = Join-Path ([Environment]::GetFolderPath("Desktop")) "redcap server backup"
New-Item -ItemType Directory -Path $dest -Force | Out-Null
scp -i "$env:USERPROFILE\.ssh\bk" -o StrictHostKeyChecking=accept-new "nohscder@192.168.8.43:redcap-backups/*$date*" "$dest"
# Delete Desktop copies older than 30 days
Get-ChildItem $dest -File | Where-Object { $_.LastWriteTime -lt (Get-Date).AddDays(-30) } | Remove-Item -Force
'@ | Set-Content C:\RedcapBackup\pull.ps1

schtasks /create /tn RedcapPull /sc daily /st 03:30 /tr "powershell -ExecutionPolicy Bypass -File C:\RedcapBackup\pull.ps1" /f
schtasks /run /tn RedcapPull
```

To remove the Windows scheduled task later:
```powershell
schtasks /delete /tn RedcapPull /f
```

---

### 3.7 Test a Database Restore (Recommended)
Run occasionally on the VM against a temporary scratch database (`redcap_test`) — this does **not** touch the live `redcap` database:

```bash
sudo mariadb -e "CREATE DATABASE redcap_test;"
gunzip < ~/redcap-backups/redcap_$(date +%F).sql.gz | sudo mariadb redcap_test
sudo mariadb redcap_test -e "SHOW TABLES;" | head
sudo mariadb -e "DROP DATABASE redcap_test;"
```

> **Off-PC Storage Best Practice:** Because the VM and the Windows Desktop reside on the same physical PC/hypervisor, always copy the Desktop backup folder periodically to an encrypted external drive or institutional AIIMS network storage, and clear older plain `.sql` files from the Desktop when disk space gets tight (`.sql.gz` already contains the exact same database dump).
