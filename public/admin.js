/**
 * Apex Attendance System - Admin Operations & Timeline Controller
 * Enterprise UX, Editorial Dashboard & Slide-Out Attendance Drawer
 */

const fmtPersonName = (n) => (window.formatPersonName ? window.formatPersonName(n) : String(n || '').trim());
const fmtAdminGreeting = (raw) => {
  const s = String(raw || '').trim();
  if (!s || s.includes('_')) return s;
  return window.formatGreetingName ? window.formatGreetingName(s) : fmtPersonName(s);
};

let drawerMapInstance = null;
let currentEmployerSession = null;
let cachedAttendanceRecords = [];
let cachedTeams = [];

document.addEventListener('DOMContentLoaded', () => {
  initSidebarNav();
  initAuth();
  initDrawer();
  initTerritoryAndTeamControls();

  document.getElementById('settingsForm').addEventListener('submit', handleSettingsSubmit);
  document.getElementById('btnRefreshDashboard').addEventListener('click', () => {
    loadDashboardData();
    loadMultiStateMatrix();
  });
  const btnMatrixRefresh = document.getElementById('btnRefreshMatrix');
  if (btnMatrixRefresh) btnMatrixRefresh.addEventListener('click', loadMultiStateMatrix);

  document.getElementById('btnRefreshAudit').addEventListener('click', loadAuditLogs);
  document.getElementById('adminLoginForm').addEventListener('submit', handleAdminLogin);
  document.getElementById('btnAdminLogout').addEventListener('click', handleAdminLogout);
  document.getElementById('attendanceFilterSearch').addEventListener('input', applyAttendanceFilters);
  document.getElementById('attendanceFilterStatus').addEventListener('change', applyAttendanceFilters);
  const modeFilterElem = document.getElementById('attendanceFilterMode');
  if (modeFilterElem) modeFilterElem.addEventListener('change', applyAttendanceFilters);
  const teamFilterElem = document.getElementById('attendanceFilterTeam');
  if (teamFilterElem) teamFilterElem.addEventListener('change', applyAttendanceFilters);
  const sortByElem = document.getElementById('attendanceSortBy');
  if (sortByElem) sortByElem.addEventListener('change', () => loadAttendanceRecords());
  const btnExportCsv = document.getElementById('btnExportAttendanceCsv');
  if (btnExportCsv) btnExportCsv.addEventListener('click', handleExportAttendanceCsv);
  const btnExportEmp = document.getElementById('btnExportEmployeesCsv');
  if (btnExportEmp) btnExportEmp.addEventListener('click', handleExportEmployeesCsv);
  const btnExportHotel = document.getElementById('btnExportHotelStaysCsv');
  if (btnExportHotel) btnExportHotel.addEventListener('click', handleExportHotelStaysCsv);
  const btnExportLeaves = document.getElementById('btnExportLeavesCsv');
  if (btnExportLeaves) btnExportLeaves.addEventListener('click', handleExportLeavesCsv);
  const btnExportAudit = document.getElementById('btnExportAuditLogsCsv');
  if (btnExportAudit) btnExportAudit.addEventListener('click', handleExportAuditLogsCsv);
  const btnExportTeams = document.getElementById('btnExportTeamsCsv');
  if (btnExportTeams) btnExportTeams.addEventListener('click', handleExportTeamsCsv);
  const btnExportGeofences = document.getElementById('btnExportGeofencesCsv');
  if (btnExportGeofences) btnExportGeofences.addEventListener('click', handleExportGeofencesCsv);
  const btnEmailBackup = document.getElementById('btnEmailAttendanceBackup');
  if (btnEmailBackup) btnEmailBackup.addEventListener('click', handleEmailAttendanceBackup);
  const btnOpenHolidays = document.getElementById('btnOpenHolidaysModal');
  if (btnOpenHolidays) btnOpenHolidays.addEventListener('click', openHolidaysModal);
  const btnOpenHotelStays = document.getElementById('btnOpenHotelStaysModal');
  if (btnOpenHotelStays) btnOpenHotelStays.addEventListener('click', openHotelStaysModal);
  initLeavesControls();
  initGeofenceControls();
  init2FAControls();
});

/**
 * Sidebar View Navigation
 */
function initSidebarNav() {
  const navLinks = document.querySelectorAll('.nav-link[data-view]');
  navLinks.forEach(link => {
    link.addEventListener('click', () => {
      const targetView = link.getAttribute('data-view');
      switchView(targetView);
    });
  });
}

const READONLY_ALLOWED_VIEWS = ['viewAttendance', 'viewAbsentees', 'viewHotelStays', 'viewTimesheets'];

function isReadOnlyAdmin() {
  return Boolean(currentEmployerSession && (currentEmployerSession.is_readonly || currentEmployerSession.role === 'readonly_verifier'));
}

function applyAdminRoleUI() {
  const readOnly = isReadOnlyAdmin();
  const navLinks = document.querySelectorAll('.nav-link[data-view]');
  navLinks.forEach((link) => {
    const viewId = link.getAttribute('data-view');
    const li = link.closest('li');
    const allowed = !readOnly || READONLY_ALLOWED_VIEWS.includes(viewId);
    if (li) li.style.display = allowed ? '' : 'none';
    else link.style.display = allowed ? '' : 'none';
  });

  // Hide Administration sidebar group when read-only
  const navGroups = document.querySelectorAll('.sidebar-nav > div');
  navGroups.forEach((group) => {
    const label = group.querySelector('.nav-group-label');
    if (label && label.textContent.trim().toLowerCase() === 'administration') {
      group.style.display = readOnly ? 'none' : '';
    }
  });

  // Hide mutating buttons
  const emailBtn = document.getElementById('btnEmailAttendanceBackup');
  if (emailBtn) emailBtn.style.display = readOnly ? 'none' : 'inline-flex';
  const drawerDeleteBtn = document.getElementById('btnDrawerDeleteAttendance');
  if (drawerDeleteBtn) drawerDeleteBtn.style.display = readOnly ? 'none' : '';

  // Update sidebar role label
  const roleLabelEl = document.querySelector('.admin-profile-pill > div > div:nth-child(2)');
  if (roleLabelEl) {
    roleLabelEl.textContent = readOnly ? 'Read-Only Verifier' : 'Administrator';
  }
}

function switchView(viewId, targetParam) {
  if (isReadOnlyAdmin() && !READONLY_ALLOWED_VIEWS.includes(viewId)) {
    viewId = 'viewAttendance';
  }
  document.querySelectorAll('.nav-link').forEach(l => l.classList.remove('active'));
  const activeLink = document.querySelector(`.nav-link[data-view="${viewId}"]`);
  if (activeLink) activeLink.classList.add('active');

  const panels = document.querySelectorAll('.admin-view-panel');
  panels.forEach(p => { p.style.display = 'none'; });

  const targetPanel = document.getElementById(viewId);
  if (targetPanel) targetPanel.style.display = 'block';

  // Update Header Breadcrumb
  const titleMap = {
    viewDashboard: { title: 'Dashboard', breadcrumb: 'Real-time Overview' },
    viewTeams: { title: 'Teams & Districts', breadcrumb: 'Territorial Divisions & Workforce Rosters' },
    viewEmployees: { title: 'Employees', breadcrumb: 'Directory & Management' },
    viewAttendance: { title: 'Attendance', breadcrumb: 'Verified Records & History' },
    viewAbsentees: { title: 'Absentees', breadcrumb: 'Registered Members Not Checked In' },
    viewTimesheets: { title: 'Cumulative Timesheets', breadcrumb: 'Individual Performance & Hours Breakdown' },
    viewLeave: { title: 'Leave', breadcrumb: 'Requests & Balance' },
    viewEmsAdmin: { title: 'Employee Management', breadcrumb: 'Leave Governance & Entitlements' },
    viewHotelStays: { title: 'Hotel Stays', breadcrumb: 'Field Worker Lodging & Safety Directory' },
    viewReports: { title: 'Reports', breadcrumb: 'Analytics & Payroll Export' },
    viewSettings: { title: 'Organization & Geofence', breadcrumb: 'Policy Configuration' },
    viewAudit: { title: 'Security Audit Logs', breadcrumb: 'Immutable Audit Trail' },
    viewRedcap: { title: 'REDCap Gateway', breadcrumb: 'Electronic Data Capture Sync' }
  };

  const meta = titleMap[viewId] || { title: 'Admin', breadcrumb: 'Operations' };
  document.getElementById('topPageTitle').textContent = meta.title;
  document.getElementById('topBreadcrumb').textContent = meta.breadcrumb;

  if (viewId === 'viewDashboard') {
    loadDashboardData();
    loadMultiStateMatrix();
  }
  if (viewId === 'viewTeams') loadTeamsView();
  if (viewId === 'viewEmployees') loadEmployees();
  if (viewId === 'viewAttendance') loadAttendanceRecords();
  if (viewId === 'viewAbsentees') loadAbsenteesView();
  if (viewId === 'viewTimesheets') loadTimesheetsView(targetParam);
  if (viewId === 'viewLeave') loadLeavesView();
  if (viewId === 'viewEmsAdmin') {
    if (typeof window.loadEmsAdminView === 'function') {
      window.loadEmsAdminView(targetParam);
    }
  }
  if (viewId === 'viewHotelStays') loadHotelStaysPageView();
  if (viewId === 'viewAudit') loadAuditLogs();
  if (viewId === 'viewRedcap') loadRedcapData();
  if (viewId === 'viewSettings') {
    loadSettings();
    loadGeofences();
  }
}

window.switchView = switchView;

function handleHashRoute() {
  const rawHash = (window.location.hash || '').replace('#', '').trim();
  if (rawHash.toLowerCase().startsWith('timesheet/') || rawHash.toLowerCase().startsWith('timesheets/')) {
    const parts = rawHash.split('/');
    if (parts[1]) {
      openPersonTimesheet(parts[1]);
      return;
    }
  }

  const hash = rawHash.toLowerCase();
  const hashMap = {
    dashboard: 'viewDashboard',
    teams: 'viewTeams',
    employees: 'viewEmployees',
    attendance: 'viewAttendance',
    absentees: 'viewAbsentees',
    absent: 'viewAbsentees',
    timesheets: 'viewTimesheets',
    timesheet: 'viewTimesheets',
    leave: 'viewLeave',
    hotels: 'viewHotelStays',
    hotel: 'viewHotelStays',
    hotelstays: 'viewHotelStays',
    reports: 'viewReports',
    settings: 'viewSettings',
    audit: 'viewAudit',
    redcap: 'viewRedcap'
  };
  if (hashMap[hash]) {
    switchView(hashMap[hash]);
  }
}

window.addEventListener('hashchange', handleHashRoute);

/**
 * Authentication Setup
 */
async function initAuth() {
  const now = new Date();
  const dateEl = document.getElementById('greetingDate');
  if (dateEl) {
    dateEl.textContent = `${now.toLocaleDateString('en-US', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })} · AIIMS Operations Active`;
  }

  const saved = localStorage.getItem('apex_employer_admin_session');
  if (saved) {
    try {
      currentEmployerSession = JSON.parse(saved);
      if (currentEmployerSession && currentEmployerSession.token) {
        // Validate with server before revealing admin portal
        try {
          const res = await fetch('/api/auth/session/status', {
            headers: {
              'Authorization': `Bearer ${currentEmployerSession.token}`,
              'X-Session-Token': currentEmployerSession.token,
              'X-Background-Request': 'true',
              'X-Session-Touch': 'false'
            }
          });
          if (res.ok) {
            const statusData = await res.json().catch(() => null);
            if (statusData && statusData.sessionType === 'admin') {
              currentEmployerSession.role = statusData.role || currentEmployerSession.role || 'super_admin';
              currentEmployerSession.permissions = statusData.permissions || currentEmployerSession.permissions || ['*'];
              currentEmployerSession.is_readonly = Boolean(statusData.isReadOnly);
              if (statusData.displayName) currentEmployerSession.display_name = statusData.displayName;
              localStorage.setItem('apex_employer_admin_session', JSON.stringify(currentEmployerSession));
            }
            setupLoggedInAdmin(currentEmployerSession);
            return;
          }
        } catch (_) {}
      }
    } catch (e) {}
  }
  localStorage.removeItem('apex_employer_admin_session');
  currentEmployerSession = null;
  fetch('/api/auth/logout', { method: 'POST', keepalive: true }).catch(() => {}).finally(() => {
    window.location.replace(window.appUrl ? window.appUrl('/admin.html') : 'admin.html');
  });
}

function showAdminLoginModal(msg) {
  const modal = document.getElementById('adminLoginModal');
  if (modal) modal.classList.add('active');
  const err = document.getElementById('adminLoginError');
  if (err) {
    if (msg) {
      err.textContent = msg;
      err.style.display = 'block';
    } else {
      err.style.display = 'none';
    }
  }
}

async function handleAdminLogin(e) {
  e.preventDefault();
  const errorEl = document.getElementById('adminLoginError');
  errorEl.style.display = 'none';

  const orgSelect = document.getElementById('loginAdminEmployer');
  const payload = {
    employer_id: (orgSelect ? orgSelect.value : '').trim() || 'ORG-001',
    admin_username: document.getElementById('loginAdminUsername').value.trim(),
    admin_password: document.getElementById('loginAdminPassword').value
  };

  try {
    const res = await fetch('/api/auth/employer/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });

    let data;
    try {
      data = await res.json();
    } catch (_parseErr) {
      data = { success: false, error: `Server error (${res.status}): Please check backend service.` };
    }

    // Explicit handling for single‑active‑session conflict (HTTP 409)
    if (res.status === 409 && data.code === 'ACTIVE_SESSION_EXISTS') {
      errorEl.textContent = data.error || 'This account is already logged in elsewhere.';
      errorEl.style.display = 'block';
      return;
    }

    if (!data.success) {
      errorEl.textContent = data.error || 'Authentication failed.';
      errorEl.style.display = 'block';
      return;
    }

    // Two-Factor Authentication Gate: pre-auth challenge returned
    if (data.requires_2fa) {
      pendingAdminChallengeToken = data.challenge_token;
      document.getElementById('adminLoginModal').classList.remove('active');
      document.getElementById('adminLoginModal').style.display = 'none';

      const otpModal = document.getElementById('adminOtpModal');
      const otpErr = document.getElementById('adminOtpError');
      if (otpErr) otpErr.style.display = 'none';
      otpModal.style.display = 'flex';
      otpModal.classList.add('active');

      const otpInput = document.getElementById('adminOtpCode');
      if (otpInput) {
        otpInput.value = '';
        setTimeout(() => otpInput.focus(), 100);
      }
      return;
    }

    currentEmployerSession = {
      token: data.token || (data.admin_session && data.admin_session.token),
      employer: data.employer,
      admin_username: data.admin_session.admin_username,
      employer_id: data.employer.id
    };

    localStorage.setItem('apex_employer_admin_session', JSON.stringify(currentEmployerSession));
    document.getElementById('adminLoginModal').classList.remove('active');
    setupLoggedInAdmin(currentEmployerSession);

  } catch (err) {
    errorEl.textContent = `Connection error: ${err.message || 'Unable to reach backend server.'}`;
    errorEl.style.display = 'block';
  }
}

async function handleAdminLogout() {
  let storedToken = currentEmployerSession?.token || null;
  if (!storedToken) {
    try {
      const saved = JSON.parse(localStorage.getItem('apex_employer_admin_session') || 'null');
      storedToken = saved && saved.token ? saved.token : null;
    } catch (_) {}
  }

  try {
    const headers = typeof getAuthHeaders === 'function' ? getAuthHeaders() : { 'Content-Type': 'application/json' };
    if (storedToken && !headers['Authorization']) {
      headers['Authorization'] = `Bearer ${storedToken}`;
      headers['x-session-token'] = storedToken;
    }
    await fetch('/api/auth/logout', {
      method: 'POST',
      credentials: 'same-origin',
      headers,
      body: JSON.stringify({ employer_id: currentEmployerSession?.employer_id || null })
    });
  } catch (e) {}

  localStorage.removeItem('apex_employer_admin_session');
  currentEmployerSession = null;

  if (window.SessionTimeoutManager) {
    window.SessionTimeoutManager.handleManualLogout();
  }

  window.location.replace(window.appUrl ? window.appUrl('/admin.html') : 'admin.html');
}

function setupLoggedInAdmin(session) {
  document.getElementById('sidebarOrgName').textContent = session.employer.name;
  document.getElementById('headerOrgName').textContent = `${session.employer.name} (${session.employer.id})`;
  const adminDisplayRaw = String(session.display_name || session.admin_username || '').trim();
  const adminDisplayLabel = adminDisplayRaw.includes('_') ? adminDisplayRaw : fmtPersonName(adminDisplayRaw);
  const adminGreetingLabel = fmtAdminGreeting(adminDisplayRaw);
  document.getElementById('sidebarAdminUser').textContent = adminDisplayLabel;
  document.getElementById('sidebarAdminInitial').textContent = adminDisplayLabel ? adminDisplayLabel.charAt(0).toUpperCase() : 'A';

  const now = new Date();
  document.getElementById('greetingHeadline').textContent = `Good ${getTimeOfDay()}, ${adminGreetingLabel}`;
  document.getElementById('greetingDate').textContent = `${now.toLocaleDateString('en-US', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })} · ${session.employer.office_name}`;

  applyAdminRoleUI();

  if (window.SessionTimeoutManager) {
    window.SessionTimeoutManager.init({
      appType: 'admin',
      onExpired: function() {
        localStorage.removeItem('apex_employer_admin_session');
        currentEmployerSession = null;
        window.location.replace(window.appUrl ? window.appUrl('/admin.html') : 'admin.html');
      },
      onLogout: function() {
        localStorage.removeItem('apex_employer_admin_session');
        currentEmployerSession = null;
        window.location.replace(window.appUrl ? window.appUrl('/admin.html') : 'admin.html');
      }
    });
    window.SessionTimeoutManager.resetTimer();
  }

  if (isReadOnlyAdmin()) {
    if (window.location.hash) {
      handleHashRoute();
      const activePanel = document.querySelector('.admin-view-panel[style*="display: block"]');
      if (!activePanel || !READONLY_ALLOWED_VIEWS.includes(activePanel.id)) {
        switchView('viewAttendance');
      }
    } else {
      switchView('viewAttendance');
    }
    return;
  }

  loadDashboardData();
  loadSettings();
  if (window.location.hash) {
    handleHashRoute();
  } else {
    switchView('viewDashboard');
  }
}

function getTimeOfDay() {
  const h = new Date().getHours();
  if (h < 12) return 'morning';
  if (h < 17) return 'afternoon';
  return 'evening';
}

function getAuthHeaders() {
  const headers = { 'Content-Type': 'application/json' };
  if (currentEmployerSession) {
    headers['x-employer-id'] = currentEmployerSession.employer_id;
    if (currentEmployerSession.token) {
      headers['Authorization'] = `Bearer ${currentEmployerSession.token}`;
      headers['x-session-token'] = currentEmployerSession.token;
    }
  }
  return headers;
}

function getAuthenticatedPhotoUrl(url) {
  if (!url || typeof url !== 'string') return '';
  if (url.startsWith('data:')) return url;
  const resolved = (typeof window.appUrl === 'function') ? window.appUrl(url) : url;
  const token = currentEmployerSession?.token;
  if (!token) return resolved;
  const sep = resolved.includes('?') ? '&' : '?';
  return `${resolved}${sep}token=${encodeURIComponent(token)}`;
}

/**
 * Authenticated API Fetch Wrapper
 * Intercepts 401 Unauthorized responses, clears stale sessions and displays the sign-in modal
 */
async function adminFetch(url, options = {}) {
  const headers = Object.assign({}, getAuthHeaders(), options.headers || {});
  const res = await fetch(url, { ...options, headers });
  if (res.status === 401) {
    console.warn('[AUTH] Admin session invalid or expired on backend. Requiring sign-in.');
    localStorage.removeItem('apex_employer_admin_session');
    currentEmployerSession = null;

    let data = {};
    try {
      const cloned = res.clone ? res.clone() : res;
      data = await cloned.json().catch(function() { return {}; });
    } catch (_) {}

    if (data && data.code === 'SESSION_EXPIRED') {
      if (window.SessionTimeoutManager) {
        window.SessionTimeoutManager.showExpiredModal('Your administrator session expired due to inactivity. Please log in again.');
      } else {
        showAdminLoginModal('Your session expired due to inactivity. Please sign in again.');
      }
    } else {
      // SESSION_INVALID, UNAUTHENTICATED, etc. Evict protected DOM by reloading to server login gate
      fetch('/api/auth/logout', { method: 'POST', keepalive: true }).catch(() => {}).finally(() => {
        window.location.replace(window.appUrl ? window.appUrl('/admin.html') : 'admin.html');
      });
    }
    throw new Error('401 Unauthorized');
  }
  return res;
}
const authFetch = adminFetch;

/**
 * Load Dashboard Editorial Data
 */
async function loadDashboardData() {
  if (!currentEmployerSession) return;

  try {
    const [attRes, empRes] = await Promise.all([
      adminFetch(`/api/admin/attendance?employer_id=${currentEmployerSession.employer_id}`),
      adminFetch(`/api/employees?employer_id=${currentEmployerSession.employer_id}`)
    ]);
    const data = await attRes.json();
    if (!data.success) return;

    let totalEmployees = null;
    try {
      const empData = await empRes.json();
      if (empData && empData.success) {
        if (empData.pagination && typeof empData.pagination.total === 'number') {
          totalEmployees = empData.pagination.total;
        } else if (Array.isArray(empData.employees)) {
          totalEmployees = empData.employees.length;
        }
      }
    } catch (_) {}

    cachedAttendanceRecords = data.records || [];
    renderDashboardMetrics(cachedAttendanceRecords, totalEmployees);
    renderCurrentlyWorkingTable(cachedAttendanceRecords);
    renderActivityFeed(cachedAttendanceRecords);
  } catch (err) {
    console.error('Error loading dashboard data:', err);
  }
}

function getTodayLocalDateStr() {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function getRecordDateStr(record) {
  const raw = record && (record.checkin_server_timestamp || record.created_at);
  if (!raw) return '';
  try {
    const dt = new Date(raw);
    if (isNaN(dt.getTime())) return String(raw).split('T')[0];
    const y = dt.getFullYear();
    const m = String(dt.getMonth() + 1).padStart(2, '0');
    const d = String(dt.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  } catch (_) {
    return String(raw).split('T')[0];
  }
}

function renderDashboardMetrics(records, totalEmployees = null) {
  const todayStr = getTodayLocalDateStr();
  const todayRecords = (Array.isArray(records) ? records : []).filter((r) => getRecordDateStr(r) === todayStr);

  // Count unique employees who checked in today so dashboard matches Absentees (Total - Present = Absent)
  const uniqueTodayEmployees = new Set(todayRecords.map((r) => r.employee_id).filter(Boolean));
  const presentCount = uniqueTodayEmployees.size;
  const workingCount = new Set(todayRecords.filter((r) => r.attendance_status === 'CHECKED_IN').map((r) => r.employee_id)).size;
  const breakCount = new Set(todayRecords.filter((r) => r.attendance_status === 'ON_BREAK').map((r) => r.employee_id)).size;
  const completedCount = new Set(todayRecords.filter((r) => r.attendance_status === 'COMPLETED').map((r) => r.employee_id)).size;

  const totalEmpEl = document.getElementById('dashMetricTotalEmployees');
  if (totalEmpEl) {
    totalEmpEl.textContent = typeof totalEmployees === 'number'
      ? String(totalEmployees).padStart(2, '0')
      : '--';
  }

  const pctEl = document.getElementById('dashMetricPresentPct');
  if (pctEl) {
    if (typeof totalEmployees === 'number' && totalEmployees > 0) {
      const pct = Math.min(100, Math.round((presentCount / totalEmployees) * 100));
      pctEl.textContent = `${pct}%`;
    } else {
      pctEl.textContent = '--%';
    }
  }

  document.getElementById('dashMetricPresent').textContent = String(presentCount).padStart(2, '0');
  document.getElementById('dashMetricWorking').textContent = String(workingCount).padStart(2, '0');
  document.getElementById('dashMetricBreak').textContent = String(breakCount).padStart(2, '0');
  document.getElementById('dashMetricCompleted').textContent = String(completedCount).padStart(2, '0');
}

function renderCurrentlyWorkingTable(records) {
  const tbody = document.getElementById('bodyCurrentlyWorking');
  const workingRecords = records.filter(r => r.attendance_status === 'CHECKED_IN' || r.attendance_status === 'ON_BREAK');

  if (workingRecords.length === 0) {
    tbody.innerHTML = `
      <tr>
        <td colspan="5" style="text-align: center; color: var(--color-text-muted); padding: 28px;">
          No employees currently active on the clock.
        </td>
      </tr>
    `;
    return;
  }

  tbody.innerHTML = workingRecords.map(r => {
    const checkinTime = new Date(r.checkin_server_timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    const elapsedSec = Math.max(0, Math.round((Date.now() - new Date(r.checkin_server_timestamp).getTime()) / 1000) - (r.break_seconds || 0));
    const h = Math.floor(elapsedSec / 3600);
    const m = Math.floor((elapsedSec % 3600) / 60);
    const durationStr = `${String(h).padStart(2, '0')}h ${String(m).padStart(2, '0')}m`;

    const statusBadge = r.attendance_status === 'CHECKED_IN'
      ? '<span class="badge badge-success"><span class="badge-dot"></span>Working</span>'
      : '<span class="badge badge-warning"><span class="badge-dot"></span>On Break</span>';

    return `
      <tr onclick="openAttendanceDrawer('${r.id}')">
        <td>
          <div class="table-user-cell">
            <div class="user-avatar">${escapeHtml(fmtPersonName(r.employee_name || 'E').charAt(0).toUpperCase())}</div>
            <div>
              <div style="font-weight: 600;">${escapeHtml(fmtPersonName(r.employee_name))}</div>
              <div style="font-size: 11px; color: var(--color-text-muted);">${r.employee_id}</div>
            </div>
          </div>
        </td>
        <td style="color: var(--color-text-secondary);">${r.department}</td>
        <td style="font-family: var(--font-mono); font-weight: 500;">${checkinTime}</td>
        <td style="font-family: var(--font-mono); font-weight: 600; color: var(--color-primary);">${durationStr}</td>
        <td>
          ${r.work_mode === 'TRAVEL' ? `
            <span class="badge" style="background: #fdf2f8; color: #be185d; border: 1px solid #fbcfe8; font-size: 10px; display: inline-flex; align-items: center; gap: 4px;">
              <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="3 11 22 2 13 21 11 13 3 11"/></svg>
              <span>Official Travel</span>
            </span>
          ` : (r.work_mode === 'FIELD_WORK' ? `
            <span class="badge" style="background: #e0f2fe; color: #0369a1; border: 1px solid #bae6fd; font-size: 10px; display: inline-flex; align-items: center; gap: 4px;">
              ${window.Icons ? window.Icons.render('car', { size: 11 }) : ''}
              <span>Field Work</span>
            </span>
          ` : `
            <span class="badge ${r.checkin_geofence_status === 'WITHIN_GEOFENCE' ? 'badge-neutral' : 'badge-warning'}" style="font-size: 10px; display: inline-flex; align-items: center; gap: 4px;">
              ${r.checkin_geofence_status === 'WITHIN_GEOFENCE' 
                ? `${window.Icons ? window.Icons.render('building', { size: 11 }) : ''} <span>In Office</span>` 
                : `${window.Icons ? window.Icons.render('alertTriangle', { size: 11 }) : ''} <span>${Math.round(r.checkin_geofence_distance || 0)}m</span>`}
            </span>
          `)}
        </td>
      </tr>
    `;
  }).join('');
}

function renderActivityFeed(records) {
  const feed = document.getElementById('feedActivityList');
  if (records.length === 0) {
    feed.innerHTML = '<li style="color: var(--color-text-muted); font-size: 13px; padding: 12px 0;">No attendance events recorded today.</li>';
    return;
  }

  feed.innerHTML = records.slice(0, 6).map(r => {
    const time = new Date(r.checkin_server_timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    const isCompleted = Boolean(r.checkout_server_timestamp);
    const isTravel = r.work_mode === 'TRAVEL';
    const isField = r.work_mode === 'FIELD_WORK';

    const dutyText = isCompleted
      ? (isTravel ? 'completed transit duty' : 'completed shift')
      : (isTravel
        ? `checked in on Official Travel (${r.field_site_notes || 'Transit Duty'})`
        : (isField ? `checked in on Field Work (${r.field_site_notes || 'On-Site'})` : 'checked in at Office'));

    const dutySub = isTravel
      ? `<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="3 11 22 2 13 21 11 13 3 11"/></svg> Travel Duty · ${r.checkin_address || 'Transit Point Verified'}`
      : (isField
        ? `${window.Icons ? window.Icons.render('car', { size: 11 }) : ''} Field Duty · ${r.checkin_address || 'Verified'}`
        : (r.checkin_geofence_status === 'WITHIN_GEOFENCE' ? 'Verified In Geofence' : 'Outside Geofence Flagged'));

    return `
      <li class="activity-feed-item" onclick="openAttendanceDrawer('${r.id}')" style="cursor: pointer;">
        <span class="activity-time">${time}</span>
        <span class="activity-dot ${isCompleted ? 'dot-checkout' : 'dot-checkin'}"></span>
        <div class="activity-content">
          <strong>${escapeHtml(fmtPersonName(r.employee_name))}</strong> ${dutyText}
          <div class="activity-sub">GPS: ±${r.checkin_accuracy}m · ${dutySub}</div>
        </div>
      </li>
    `;
  }).join('');
}

/**
 * Load Full Attendance Records Table
 */
async function loadAttendanceRecords() {
  if (!currentEmployerSession) return;

  try {
    const sortBy = document.getElementById('attendanceSortBy')?.value || 'DEFAULT';
    const params = new URLSearchParams({ employer_id: currentEmployerSession.employer_id });
    if (sortBy === 'distance_asc' || sortBy === 'distance_desc') {
      params.set('sort_by', sortBy);
    }
    const res = await adminFetch(`/api/admin/attendance?${params.toString()}`);
    const data = await res.json();
    if (!data.success) return;

    cachedAttendanceRecords = data.records || [];
    applyAttendanceFilters();
  } catch (err) {
    console.error('Error loading attendance records:', err);
  }
}

function applyAttendanceFilters() {
  const searchTerm = (document.getElementById('attendanceFilterSearch').value || '').toLowerCase();
  const statusFilter = document.getElementById('attendanceFilterStatus').value;
  const modeFilterElem = document.getElementById('attendanceFilterMode');
  const modeFilter = modeFilterElem ? modeFilterElem.value : 'ALL';
  const stateFilter = (document.getElementById('attendanceFilterState') || {}).value || 'ALL';
  const distFilter = (document.getElementById('attendanceFilterDistrict') || {}).value || 'ALL';
  const teamFilter = (document.getElementById('attendanceFilterTeam') || {}).value || 'ALL';

  const filtered = cachedAttendanceRecords.filter(r => {
    const matchSearch = r.employee_name.toLowerCase().includes(searchTerm) || 
                        r.department.toLowerCase().includes(searchTerm) ||
                        r.employee_id.toLowerCase().includes(searchTerm) ||
                        (r.team_name && r.team_name.toLowerCase().includes(searchTerm)) ||
                        (r.district && r.district.toLowerCase().includes(searchTerm)) ||
                        (r.state && r.state.toLowerCase().includes(searchTerm)) ||
                        (r.field_site_notes && r.field_site_notes.toLowerCase().includes(searchTerm)) ||
                        (r.checkin_address && r.checkin_address.toLowerCase().includes(searchTerm));
    const matchStatus = statusFilter === 'ALL' || r.attendance_status === statusFilter;
    const matchMode = modeFilter === 'ALL' || (r.work_mode || 'OFFICE') === modeFilter;
    const matchState = stateFilter === 'ALL' || r.state === stateFilter;
    const matchDistrict = distFilter === 'ALL' || r.district === distFilter;
    const matchTeam = teamFilter === 'ALL' || r.team_id === teamFilter || (r.team_name && r.team_name === teamFilter);

    return matchSearch && matchStatus && matchMode && matchState && matchDistrict && matchTeam;
  });

  const sortBy = (document.getElementById('attendanceSortBy') || {}).value || 'DEFAULT';
  if (sortBy === 'distance_asc' || sortBy === 'distance_desc') {
    filtered.sort((a, b) => {
      const da = a.checkin_checkout_distance_km != null ? Number(a.checkin_checkout_distance_km) : null;
      const db = b.checkin_checkout_distance_km != null ? Number(b.checkin_checkout_distance_km) : null;
      if (da === null && db === null) return 0;
      if (da === null) return 1;
      if (db === null) return -1;
      return sortBy === 'distance_asc' ? da - db : db - da;
    });
  }

  document.getElementById('attendanceCountLabel').textContent = `Showing ${filtered.length} of ${cachedAttendanceRecords.length} records`;
  renderAttendanceMainTable(filtered);
}

/**
 * Export Attendance Sheet to Excel-compatible CSV format
 */
async function handleExportAttendanceCsv() {
  const btnExport = document.getElementById('btnExportAttendanceCsv');
  if (!btnExport) return;

  const originalContent = btnExport.innerHTML;
  btnExport.disabled = true;
  btnExport.innerHTML = `${window.Icons ? window.Icons.render('loader', { size: 14 }) : ''} <span>Exporting...</span>`;

  try {
    const searchTerm = (document.getElementById('attendanceFilterSearch')?.value || '').trim();
    const status = document.getElementById('attendanceFilterStatus')?.value || 'ALL';
    const mode = document.getElementById('attendanceFilterMode')?.value || 'ALL';
    const state = (document.getElementById('attendanceFilterState')?.value || 'ALL');
    const district = (document.getElementById('attendanceFilterDistrict')?.value || 'ALL');
    const team = (document.getElementById('attendanceFilterTeam')?.value || 'ALL');
    const sortBy = (document.getElementById('attendanceSortBy')?.value || 'DEFAULT');

    const params = new URLSearchParams();
    if (searchTerm) params.set('search', searchTerm);
    if (status !== 'ALL') params.set('status', status);
    if (mode !== 'ALL') params.set('work_mode', mode);
    if (state !== 'ALL') params.set('state', state);
    if (district !== 'ALL') params.set('district', district);
    if (team !== 'ALL') params.set('team_id', team);
    if (sortBy === 'distance_asc' || sortBy === 'distance_desc') params.set('sort_by', sortBy);

    const res = await adminFetch(`/api/admin/attendance/export.pdf?${params.toString()}`);

    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.error || 'Export request failed');
    }

    const blob = await res.blob();
    const downloadUrl = window.URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = downloadUrl;

    const contentDisposition = res.headers.get('Content-Disposition');
    let filename = 'aiims_attendance_export.pdf';
    if (contentDisposition) {
      const match = contentDisposition.match(/filename="?([^"]+)"?/);
      if (match && match[1]) filename = match[1];
    }

    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    window.URL.revokeObjectURL(downloadUrl);

  } catch (err) {
    console.error('Export PDF error:', err);
    alert('Failed to export PDF: ' + err.message);
  } finally {
    btnExport.disabled = false;
    btnExport.innerHTML = originalContent;
  }
}

/**
 * Universal Secure Admin CSV Downloader Helper
 */
async function downloadAdminCsv(url, defaultFilename, btnElement) {
  let originalContent = '';
  if (btnElement) {
    originalContent = btnElement.innerHTML;
    btnElement.disabled = true;
    btnElement.innerHTML = `${window.Icons ? window.Icons.render('loader', { size: 14 }) : ''} <span>Exporting...</span>`;
  }

  try {
    const res = await adminFetch(url);
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.error || 'Export request failed');
    }

    const blob = await res.blob();
    const downloadUrl = window.URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = downloadUrl;

    const contentDisposition = res.headers.get('Content-Disposition');
    let filename = defaultFilename;
    if (contentDisposition) {
      const match = contentDisposition.match(/filename="?([^"]+)"?/);
      if (match && match[1]) filename = match[1];
    }

    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    window.URL.revokeObjectURL(downloadUrl);
  } catch (err) {
    console.error(`Export PDF error (${defaultFilename}):`, err);
    alert('Failed to export PDF: ' + err.message);
  } finally {
    if (btnElement) {
      btnElement.disabled = false;
      btnElement.innerHTML = originalContent;
    }
  }
}

async function handleExportEmployeesCsv() {
  const btn = document.getElementById('btnExportEmployeesCsv');
  const params = new URLSearchParams();
  const search = (document.getElementById('empFilterSearch')?.value || '').trim();
  const designation = document.getElementById('empFilterDesignation')?.value || 'ALL';
  const state = document.getElementById('empFilterState')?.value || 'ALL';
  const district = document.getElementById('empFilterDistrict')?.value || 'ALL';
  const startDate = document.getElementById('empFilterStartDate')?.value || '';
  const endDate = document.getElementById('empFilterEndDate')?.value || '';
  if (search) params.set('search', search);
  if (designation !== 'ALL') params.set('designation', designation);
  if (state !== 'ALL') params.set('state', state);
  if (district !== 'ALL') params.set('district', district);
  if (startDate) params.set('start_date', startDate);
  if (endDate) params.set('end_date', endDate);
  await downloadAdminCsv(`/api/admin/employees/export.pdf?${params.toString()}`, 'aiims_employees_export.pdf', btn);
}

async function handleExportHotelStaysCsv() {
  const btn = document.getElementById('btnExportHotelStaysCsv');
  const search = (document.getElementById('hotelStaysSearchInput')?.value || '').trim();
  const status = document.getElementById('hotelStaysStatusFilter')?.value || 'ALL';
  const params = new URLSearchParams();
  if (status !== 'ALL') params.set('status', status);
  if (search) params.set('search', search);
  await downloadAdminCsv(`/api/admin/hotel-stays/export.pdf?${params.toString()}`, 'aiims_hotel_stays_export.pdf', btn);
}

async function handleExportLeavesCsv() {
  const btn = document.getElementById('btnExportLeavesCsv');
  const date = (document.getElementById('leaveDateFilter')?.value || '').trim();
  const territory = document.getElementById('leaveTerritoryFilter')?.value || 'ALL';
  const params = new URLSearchParams();
  if (date) params.set('date', date);
  if (territory !== 'ALL') params.set('team_id', territory);
  await downloadAdminCsv(`/api/admin/leaves/export.pdf?${params.toString()}`, 'aiims_leaves_export.pdf', btn);
}

async function handleExportAuditLogsCsv() {
  const btn = document.getElementById('btnExportAuditLogsCsv');
  await downloadAdminCsv('/api/admin/audit-logs/export.pdf', 'aiims_audit_logs_export.pdf', btn);
}

async function handleExportTeamsCsv() {
  const btn = document.getElementById('btnExportTeamsCsv');
  const state = document.getElementById('teamFilterState')?.value || 'ALL';
  const district = document.getElementById('teamFilterDistrict')?.value || 'ALL';
  const params = new URLSearchParams();
  if (state !== 'ALL') params.set('state', state);
  if (district !== 'ALL') params.set('district', district);
  await downloadAdminCsv(`/api/teams/export.pdf?${params.toString()}`, 'aiims_teams_export.pdf', btn);
}

async function handleExportGeofencesCsv() {
  const btn = document.getElementById('btnExportGeofencesCsv');
  const activeBtn = document.querySelector('.gf-filter-btn.active');
  const gfType = activeBtn ? (activeBtn.getAttribute('data-filter') || 'ALL') : 'ALL';
  const state = document.getElementById('gfFilterState')?.value || 'ALL';
  const district = document.getElementById('gfFilterDistrict')?.value || 'ALL';
  const params = new URLSearchParams();
  if (gfType !== 'ALL') params.set('geofence_type', gfType);
  if (state !== 'ALL') params.set('state', state);
  if (district !== 'ALL') params.set('district', district);
  await downloadAdminCsv(`/api/admin/geofences/export.pdf?${params.toString()}`, 'aiims_geofences_export.pdf', btn);
}

/**
 * Email Complete Attendance Backup CSV
 */
async function handleEmailAttendanceBackup() {
  const btnEmail = document.getElementById('btnEmailAttendanceBackup');
  if (!btnEmail) return;

  const targetEmail = window.prompt(
    'Enter recipient email address for attendance backup CSV:\n(Default recipient: vanicder01@gmail.com)',
    'vanicder01@gmail.com'
  );
  if (targetEmail === null) return; // Cancelled

  const originalContent = btnEmail.innerHTML;
  btnEmail.disabled = true;
  btnEmail.innerHTML = `${window.Icons ? window.Icons.render('loader', { size: 14 }) : ''} <span>Sending Email...</span>`;

  try {
    const payload = {};
    if (targetEmail && targetEmail.trim()) {
      payload.recipient_email = targetEmail.trim();
    }

    const res = await adminFetch('/api/admin/attendance/send-backup-email', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });

    const data = await res.json();
    if (!data.success) {
      throw new Error(data.error || 'Failed to dispatch backup email');
    }

    alert(`Attendance backup CSV (${data.recordCount} records) has been emailed to ${data.recipient}.`);
  } catch (err) {
    console.error('Email backup error:', err);
    alert(`Could not send backup email: ${err.message}\n\nPlease check that SMTP_USER and SMTP_PASS (Gmail App Password) are set in your environment variables.`);
  } finally {
    btnEmail.disabled = false;
    btnEmail.innerHTML = originalContent;
  }
}

/**
 * Working Hours Color Coding & Category Calculator
 * - 8 or more hours: GREEN
 * - Between 6 and 8 hours: YELLOW
 * - Less than 6 hours: RED
 * - In Progress: BLUE
 */
function computeWorkingHoursMeta(r) {
  const isCheckedOut = Boolean(r.checkout_server_timestamp) || r.attendance_status === 'COMPLETED';
  if (!isCheckedOut) {
    return {
      hours: null,
      hoursStr: 'In Progress',
      badgeHtml: '<span class="badge-hours-progress">In Progress</span>',
      rowClass: 'att-row-progress',
      category: 'IN_PROGRESS',
      variance: null,
      variancePill: ''
    };
  }

  const sec = Number(r.net_working_seconds) || 0;
  const hrs = sec / 3600;
  const formatted = `${hrs.toFixed(2)}h`;
  const variance = Number((hrs - 8.0).toFixed(2));
  let variancePill = '';
  if (variance > 0.05) {
    variancePill = `<span class="variance-pill-pos" title="+${variance.toFixed(2)}h above standard 8.0h shift target">+${variance.toFixed(1)}h</span>`;
  } else if (variance < -0.05) {
    variancePill = `<span class="variance-pill-neg" title="${variance.toFixed(2)}h below standard 8.0h shift target">${variance.toFixed(1)}h</span>`;
  } else {
    variancePill = `<span class="variance-pill-pos" style="background: #f1f5f9; color: #475569; border-color: #cbd5e1;" title="Standard 8.0h target met">&plusmn;0.0h</span>`;
  }

  if (hrs >= 8) {
    // 8 or more hours: GREEN
    return {
      hours: hrs,
      hoursStr: formatted,
      badgeHtml: `<span class="badge-hours-green" title="Full Shift: ${formatted} (&ge; 8 hrs)">${formatted}</span>`,
      rowClass: 'att-row-green',
      category: 'GREEN',
      variance,
      variancePill
    };
  } else if (hrs >= 6) {
    // between 6 and 8 hours: YELLOW
    return {
      hours: hrs,
      hoursStr: formatted,
      badgeHtml: `<span class="badge-hours-yellow" title="Partial Shift: ${formatted} (6-8 hrs)">${formatted}</span>`,
      rowClass: 'att-row-yellow',
      category: 'YELLOW',
      variance,
      variancePill
    };
  } else {
    // less than 6 hours: RED
    return {
      hours: hrs,
      hoursStr: formatted,
      badgeHtml: `<span class="badge-hours-red" title="Short / Under Hours: ${formatted} (&lt; 6 hrs)">${formatted}</span>`,
      rowClass: 'att-row-red',
      category: 'RED',
      variance,
      variancePill
    };
  }
}

let attendanceViewMode = 'DAILY';
let attendancePerspective = 'INDIVIDUAL'; // 'INDIVIDUAL' | 'TEAM'
let viewModeToggleInitialized = false;
let currentAttendanceDateWindow = 'RECENT_WEEK'; // 'RECENT_WEEK' | 'TODAY' | 'ALL' | 'SPECIFIC_DATE'
let selectedHistoricalDate = null;

function initAttendanceViewModeToggle() {
  if (viewModeToggleInitialized) return;
  const btnDaily = document.getElementById('btnViewModeDaily');
  const btnUnified = document.getElementById('btnViewModeUnified');
  const btnPerspInd = document.getElementById('btnPerspectiveIndividual');
  const btnPerspTeam = document.getElementById('btnPerspectiveTeam');

  if (btnDaily && btnUnified) {
    btnDaily.onclick = () => {
      attendanceViewMode = 'DAILY';
      btnDaily.style.background = '#fff';
      btnDaily.style.color = 'var(--color-text-primary)';
      btnDaily.style.fontWeight = '600';
      btnDaily.style.boxShadow = '0 1px 2px rgba(0,0,0,0.08)';

      btnUnified.style.background = 'transparent';
      btnUnified.style.color = 'var(--color-text-secondary)';
      btnUnified.style.fontWeight = '500';
      btnUnified.style.boxShadow = 'none';

      const dailyWrap = document.getElementById('attendanceDailyTablesWrap');
      const unifiedWrap = document.getElementById('attendanceUnifiedTableWrap');
      if (dailyWrap) dailyWrap.style.display = 'block';
      if (unifiedWrap) unifiedWrap.style.display = 'none';
    };

    btnUnified.onclick = () => {
      attendanceViewMode = 'UNIFIED';
      btnUnified.style.background = '#fff';
      btnUnified.style.color = 'var(--color-text-primary)';
      btnUnified.style.fontWeight = '600';
      btnUnified.style.boxShadow = '0 1px 2px rgba(0,0,0,0.08)';

      btnDaily.style.background = 'transparent';
      btnDaily.style.color = 'var(--color-text-secondary)';
      btnDaily.style.fontWeight = '500';
      btnDaily.style.boxShadow = 'none';

      const dailyWrap = document.getElementById('attendanceDailyTablesWrap');
      const unifiedWrap = document.getElementById('attendanceUnifiedTableWrap');
      if (dailyWrap) dailyWrap.style.display = 'none';
      if (unifiedWrap) unifiedWrap.style.display = 'block';
    };
  }

  if (btnPerspInd && btnPerspTeam) {
    btnPerspInd.onclick = () => {
      attendancePerspective = 'INDIVIDUAL';
      btnPerspInd.style.background = '#fff';
      btnPerspInd.style.color = 'var(--color-text-primary)';
      btnPerspInd.style.fontWeight = '600';
      btnPerspInd.style.boxShadow = '0 1px 2px rgba(0,0,0,0.08)';

      btnPerspTeam.style.background = 'transparent';
      btnPerspTeam.style.color = 'var(--color-text-secondary)';
      btnPerspTeam.style.fontWeight = '500';
      btnPerspTeam.style.boxShadow = 'none';

      applyAttendanceFilters();
    };

    btnPerspTeam.onclick = () => {
      attendancePerspective = 'TEAM';
      btnPerspTeam.style.background = '#fff';
      btnPerspTeam.style.color = 'var(--color-text-primary)';
      btnPerspTeam.style.fontWeight = '600';
      btnPerspTeam.style.boxShadow = '0 1px 2px rgba(0,0,0,0.08)';

      btnPerspInd.style.background = 'transparent';
      btnPerspInd.style.color = 'var(--color-text-secondary)';
      btnPerspInd.style.fontWeight = '500';
      btnPerspInd.style.boxShadow = 'none';

      applyAttendanceFilters();
    };
  }

  viewModeToggleInitialized = true;
}

function setAttendanceDateWindow(mode) {
  currentAttendanceDateWindow = mode;
  selectedHistoricalDate = null;

  document.querySelectorAll('.date-window-btn').forEach(btn => btn.classList.remove('active'));
  if (mode === 'RECENT_WEEK') document.getElementById('btnDateFilterRecentWeek')?.classList.add('active');
  else if (mode === 'TODAY') document.getElementById('btnDateFilterToday')?.classList.add('active');
  else if (mode === 'ALL') document.getElementById('btnDateFilterAll')?.classList.add('active');

  const olderSelect = document.getElementById('selectOlderDate');
  if (olderSelect) olderSelect.value = '';

  if (typeof cachedAttendanceRecords !== 'undefined' && cachedAttendanceRecords.length > 0) {
    applyAttendanceFilters();
  }
}

function handleSelectOlderDate(dateVal) {
  if (!dateVal) {
    setAttendanceDateWindow('RECENT_WEEK');
    return;
  }
  currentAttendanceDateWindow = 'SPECIFIC_DATE';
  selectedHistoricalDate = dateVal;

  document.querySelectorAll('.date-window-btn').forEach(btn => btn.classList.remove('active'));

  if (typeof cachedAttendanceRecords !== 'undefined' && cachedAttendanceRecords.length > 0) {
    applyAttendanceFilters();
  }
}

window.setAttendanceDateWindow = setAttendanceDateWindow;
window.handleSelectOlderDate = handleSelectOlderDate;

/**
 * Render single attendance row (used by both Individual flat view and Dedicated Team-wise view)
 */
function renderAttendanceDailyRow(r, dateStr, isInsideDedicatedTeamGroup = false) {
  const checkinTime = new Date(r.checkin_server_timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  const checkoutTime = r.checkout_server_timestamp
    ? new Date(r.checkout_server_timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
    : '--:--';

  const hoursMeta = computeWorkingHoursMeta(r);

  const statusBadge = r.attendance_status === 'COMPLETED'
    ? '<span class="badge badge-neutral">Completed</span>'
    : (r.attendance_status === 'ON_BREAK'
      ? '<span class="badge badge-warning">On Break</span>'
      : '<span class="badge badge-success">Working</span>');

  const checkinPhoto = r.checkin_photo
    ? `<img src="${getAuthenticatedPhotoUrl(r.checkin_photo)}" class="table-photo-thumb" alt="Checkin" onclick="event.stopPropagation(); openPhotoLightbox('${r.checkin_photo}')" title="Click to view full photo">`
    : '<span style="color: var(--color-text-muted);">None</span>';

  const checkoutPhoto = r.checkout_photo
    ? `<img src="${getAuthenticatedPhotoUrl(r.checkout_photo)}" class="table-photo-thumb" alt="Checkout" onclick="event.stopPropagation(); openPhotoLightbox('${r.checkout_photo}')" title="Click to view full photo">`
    : '<span style="color: var(--color-text-muted);">--</span>';

  const isTravel = r.work_mode === 'TRAVEL';
  const isField = r.work_mode === 'FIELD_WORK';
  const isHotel = (r.punch_location_type === 'HOTEL_STAY') || Boolean(r.hotel_name);

  const mapPinUrl = r.exact_coordinates_url || (r.checkin_lat != null && r.checkin_lng != null ? `https://www.google.com/maps?q=${Number(r.checkin_lat).toFixed(6)},${Number(r.checkin_lng).toFixed(6)}&t=k` : '');
  const mapPinHtml = mapPinUrl ? `
    <div style="margin-top: 3px;">
      <a href="${mapPinUrl}" target="_blank" rel="noopener noreferrer" class="exact-map-pin-link" onclick="event.stopPropagation();" title="View exact GPS pin in Google Maps Satellite view">
        <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 10c0 7-9 13-9 13s-9-6-9-13a9 9 0 0 1 18 0z"></path><circle cx="12" cy="10" r="3"></circle></svg>
        <span>${Number(r.checkin_lat).toFixed(5)}°, ${Number(r.checkin_lng).toFixed(5)}°</span>
      </a>
    </div>
  ` : '';

  let locationHtml = '';
  if (isHotel) {
    locationHtml = `
      <span class="badge-location-hotel" style="margin-bottom: 2px;">
        <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 21h18M5 21V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v16M9 9h1m4 0h1M9 13h1m4 0h1M9 17h1m4 0h1"/></svg>
        <span>Hotel: ${escapeHtml(r.hotel_name || 'Hotel Stay')} ${r.hotel_room ? '(Rm ' + escapeHtml(r.hotel_room) + ')' : ''}</span>
      </span>
      <div style="font-size: 11px; color: var(--color-text-primary); max-width: 220px; line-height: 1.3;">
        ${escapeHtml(r.checkin_address || (r.checkin_lat != null ? `${Number(r.checkin_lat).toFixed(4)}°, ${Number(r.checkin_lng).toFixed(4)}°` : 'Hotel Lodging'))}
      </div>
      ${r.hotel_phone ? `<div style="font-size: 10px; color: #4338ca; margin-top: 1px;">Reception: ${escapeHtml(r.hotel_phone)}</div>` : ''}
      ${mapPinHtml}
    `;
  } else if (isTravel) {
    locationHtml = `
      <span class="badge" style="background: #fdf2f8; color: #be185d; border: 1px solid #fbcfe8; font-size: 10px; margin-bottom: 2px; display: inline-flex; align-items: center; gap: 4px;">
        <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="3 11 22 2 13 21 11 13 3 11"/></svg>
        <span>Travel / Transit ${r.field_site_notes ? '· ' + escapeHtml(r.field_site_notes) : ''}</span>
      </span>
      <div style="font-size: 11px; color: var(--color-text-primary); max-width: 220px; line-height: 1.3;">
        ${escapeHtml(r.checkin_address || (r.checkin_lat != null ? `${Number(r.checkin_lat).toFixed(4)}°, ${Number(r.checkin_lng).toFixed(4)}°` : 'Transit Origin'))}
      </div>
      <div style="font-size: 10px; color: var(--color-text-muted); font-family: var(--font-mono);">Official Transit Duty</div>
      ${mapPinHtml}
    `;
  } else if (isField) {
    locationHtml = `
      <span class="badge-location-field" style="margin-bottom: 2px;">
        <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="3 11 22 2 13 21 11 13 3 11"/></svg>
        <span>Field Site ${r.field_site_notes ? '· ' + escapeHtml(r.field_site_notes) : ''}</span>
      </span>
      <div style="font-size: 11px; color: var(--color-text-primary); max-width: 220px; line-height: 1.3;">
        ${escapeHtml(r.checkin_address || (r.checkin_lat != null ? `${Number(r.checkin_lat).toFixed(4)}°, ${Number(r.checkin_lng).toFixed(4)}°` : 'Premises'))}
      </div>
      <div style="font-size: 10px; color: var(--color-text-muted); font-family: var(--font-mono);">±${r.checkin_accuracy}m accuracy</div>
      ${mapPinHtml}
    `;
  } else {
    locationHtml = `
      <span class="badge badge-neutral" style="font-size: 10px; margin-bottom: 2px;">Office Premises</span>
      <div style="font-size: 11px; color: var(--color-text-secondary); max-width: 200px;">${escapeHtml(r.checkin_address || 'Office Premises')}</div>
      ${mapPinHtml}
    `;
  }

  const isDedicatedTeam = Boolean(r.dedicated_team_id || (r.team_name && r.team_name !== 'Direct Assignment'));

  let teamTerritoryColumn = '';
  if (isInsideDedicatedTeamGroup) {
    teamTerritoryColumn = `
      <div>
        <div style="font-weight: 600; font-size: 12px; color: var(--color-text-primary);">${escapeHtml(r.designation || 'Field Staff')}</div>
        <div style="font-size: 11px; color: var(--color-text-secondary);">${escapeHtml(r.department || 'CDER')}</div>
        <span class="team-chip-tag" style="margin-top: 2px; display: inline-flex; align-items: center; gap: 4px;">
          ${window.Icons ? window.Icons.render('mapPin', { size: 10 }) : ''}
          <span>${r.district ? `${escapeHtml(r.district)}, ${escapeHtml(r.state || '')}` : (escapeHtml(r.state) || 'Assigned Territory')}</span>
        </span>
      </div>
    `;
  } else {
    teamTerritoryColumn = `
      <div>
        <div style="font-weight: 600; font-size: 12px; color: var(--color-text-primary);">${escapeHtml(r.team_name || 'Direct Assignment')}</div>
        <div>
          ${isDedicatedTeam
            ? '<span class="badge badge-primary" style="font-size: 10px; padding: 1px 6px; margin-top: 2px;">Dedicated Team</span>'
            : '<span class="badge badge-neutral" style="font-size: 10px; padding: 1px 6px; margin-top: 2px;">Direct Assignment</span>'}
        </div>
        <span class="team-chip-tag" style="margin-top: 3px; display: inline-flex; align-items: center; gap: 4px;">
          ${window.Icons ? window.Icons.render('mapPin', { size: 10 }) : ''}
          <span>${r.district ? `${escapeHtml(r.district)}, ${escapeHtml(r.state || '')}` : (escapeHtml(r.state) || 'Territory Unspecified')}</span>
        </span>
      </div>
    `;
  }

  return `
    <tr id="att-row-${r.id}" class="${hoursMeta.rowClass}" onclick="openAttendanceDrawer('${r.id}')" style="cursor: pointer;">
      <td>
        <div style="display: flex; align-items: center; gap: 8px;">
          <div class="table-emp-avatar">${escapeHtml(fmtPersonName(r.employee_name || 'E').charAt(0).toUpperCase())}</div>
          <div>
            <div style="font-weight: 600; color: var(--color-text-primary);">${escapeHtml(fmtPersonName(r.employee_name) || 'Staff')}</div>
            <div style="font-size: 11px; color: var(--color-text-muted); font-family: var(--font-mono);">${escapeHtml(r.employee_id || '')} · ${escapeHtml(r.department || 'CDER')}</div>
            ${r.is_holiday_work ? `
              <div style="margin-top: 3px;">
                <span class="badge-compoff" style="font-size: 10px; padding: 1px 6px;" title="Comp-Off Earned: ${escapeHtml(r.holiday_name || 'Holiday Duty')}">
                  <svg width="9" height="9" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/></svg>
                  <span>Comp-Off Credit</span>
                </span>
              </div>
            ` : ''}
            ${r.is_regularized ? `
              <div style="margin-top: 3px;">
                <span class="badge badge-regularized" style="font-size: 10px; padding: 1px 6px;" title="Regularized by Admin: ${escapeHtml(r.regularization_notes || '')}">
                  <span>Regularized</span>
                </span>
              </div>
            ` : ''}
          </div>
        </div>
      </td>
      <td>
        ${teamTerritoryColumn}
      </td>
      <td style="font-family: var(--font-mono); font-size: 12px; white-space: nowrap;">${checkinTime}</td>
      <td>${checkinPhoto}</td>
      <td>${locationHtml}</td>
      <td style="font-family: var(--font-mono); font-size: 12px; white-space: nowrap;">${checkoutTime}</td>
      <td>${checkoutPhoto}</td>
      <td>
        ${(() => {
          if (!r.checkout_server_timestamp) {
            return '<span style="color: var(--color-text-muted); font-size: 12px;">--</span>';
          }
          const checkoutPinUrl = (r.checkout_lat != null && r.checkout_lng != null)
            ? `https://www.google.com/maps?q=${Number(r.checkout_lat).toFixed(6)},${Number(r.checkout_lng).toFixed(6)}&t=k`
            : '';
          const checkoutPinHtml = checkoutPinUrl ? `
            <div style="margin-top: 3px;">
              <a href="${checkoutPinUrl}" target="_blank" rel="noopener noreferrer" class="exact-map-pin-link" onclick="event.stopPropagation();" title="View exact checkout GPS pin in Google Maps Satellite view">
                <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 10c0 7-9 13-9 13s-9-6-9-13a9 9 0 0 1 18 0z"></path><circle cx="12" cy="10" r="3"></circle></svg>
                <span>${Number(r.checkout_lat).toFixed(5)}°, ${Number(r.checkout_lng).toFixed(5)}°</span>
              </a>
            </div>
          ` : '';
          const addrText = r.checkout_address || (r.checkout_lat != null ? `${Number(r.checkout_lat).toFixed(4)}°, ${Number(r.checkout_lng).toFixed(4)}°` : 'Checkout Recorded');
          const accText = r.checkout_accuracy ? `±${r.checkout_accuracy}m accuracy` : 'Recorded';
          const distBadgeHtml = r.checkin_checkout_distance_km != null
            ? `<div style="margin-top: 3px;"><span class="badge" style="background: #eff6ff; color: #1d4ed8; border: 1px solid #bfdbfe; font-size: 10px; font-family: var(--font-mono); white-space: nowrap;">${Number(r.checkin_checkout_distance_km).toFixed(2)} km from check-in</span></div>`
            : '';
          return `
            <span class="badge badge-neutral" style="font-size: 10px; margin-bottom: 2px;">Checkout Point</span>
            <div style="font-size: 11px; color: var(--color-text-primary); font-weight: 500; max-width: 210px; white-space: normal; line-height: 1.3;">
              ${escapeHtml(addrText)}
            </div>
            <div style="font-size: 10px; color: var(--color-text-muted); font-family: var(--font-mono);">${escapeHtml(accText)}</div>
            ${distBadgeHtml}
            ${checkoutPinHtml}
          `;
        })()}
      </td>
      <td style="white-space: nowrap;">
        <div style="display: inline-flex; align-items: center; gap: 4px;">
          ${hoursMeta.badgeHtml}
          ${hoursMeta.variancePill || ''}
        </div>
      </td>
      <td>${statusBadge}</td>
      <td style="white-space: nowrap; text-align: right;">
        <div style="display: inline-flex; align-items: center; gap: 4px;">
          <button class="btn btn-secondary" style="padding: 3px 8px; font-size: 11px;" onclick="event.stopPropagation(); openAttendanceDrawer('${r.id}')" title="Inspect full audit drawer">
            View
          </button>
          ${isReadOnlyAdmin() ? '' : `<button class="btn btn-secondary" style="padding: 3px 8px; font-size: 11px;" onclick="event.stopPropagation(); openAlterAttendanceModal('${escapeHtml(r.employee_id)}', '${escapeHtml(dateStr)}', '${r.id}')" title="Alter attendance details">
            Alter
          </button>`}
          <button class="btn btn-secondary" style="padding: 3px 8px; font-size: 11px;" onclick="event.stopPropagation(); openPersonTimesheet('${escapeHtml(r.employee_id)}')" title="View cumulative timesheet for this employee">
            Timesheet
          </button>
          ${isReadOnlyAdmin() ? '' : `<button class="btn btn-danger" style="padding: 3px 8px; font-size: 11px;" onclick="event.stopPropagation(); handleDeleteAttendance('${r.id}', '${escapeHtml(fmtPersonName(r.employee_name))}')" title="Delete attendance record">
            <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"></polyline><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path></svg>
          </button>`}
        </div>
      </td>
    </tr>
  `;
}

/**
 * Per-Table Pagination & Scroll Helpers for Attendance Tables
 */
const attendanceTablePageMap = new Map();
let attendanceRowsPerPage = 10;
let lastFilteredAttendanceRecords = [];

function paginateAttendanceRows(tableKey, rows) {
  const total = Array.isArray(rows) ? rows.length : 0;
  const pageSize = Math.max(5, Number(attendanceRowsPerPage) || 10);
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const rawPage = Number(attendanceTablePageMap.get(tableKey) || 1);
  const currentPage = Math.min(Math.max(1, rawPage), totalPages);
  attendanceTablePageMap.set(tableKey, currentPage);

  const startIdx = (currentPage - 1) * pageSize;
  const endIdx = Math.min(total, startIdx + pageSize);
  const pageRows = rows.slice(startIdx, endIdx);

  const safeKey = String(tableKey).replace(/'/g, "\\'");
  const controlsHtml = `
    <div class="table-pagination-bar">
      <div style="display: flex; align-items: center; gap: 10px; flex-wrap: wrap;">
        <span>Showing <strong>${total === 0 ? 0 : startIdx + 1}&ndash;${endIdx}</strong> of <strong>${total}</strong> record${total === 1 ? '' : 's'}</span>
        <label style="display: inline-flex; align-items: center; gap: 5px; font-size: 11px; color: var(--color-text-tertiary);">
          <span>Rows:</span>
          <select class="form-select" style="width: 68px; padding: 3px 6px; font-size: 11px;" onchange="changeAttendanceRowsPerPage(this.value)">
            ${[10, 20, 50, 100].map(sz => `<option value="${sz}" ${sz === pageSize ? 'selected' : ''}>${sz}</option>`).join('')}
          </select>
        </label>
      </div>
      <div class="table-pagination-controls">
        <button type="button" class="btn btn-secondary btn-sm" style="padding: 3px 10px; font-size: 11px;" ${currentPage <= 1 ? 'disabled' : ''} onclick="changeAttendanceTablePage('${safeKey}', ${currentPage - 1})">Previous</button>
        <span style="padding: 0 6px; font-weight: 600; color: var(--color-text-primary);">Page ${currentPage} of ${totalPages}</span>
        <button type="button" class="btn btn-secondary btn-sm" style="padding: 3px 10px; font-size: 11px;" ${currentPage >= totalPages ? 'disabled' : ''} onclick="changeAttendanceTablePage('${safeKey}', ${currentPage + 1})">Next</button>
      </div>
    </div>
  `;

  return { pageRows, controlsHtml };
}

window.changeAttendanceTablePage = function(tableKey, nextPage) {
  attendanceTablePageMap.set(tableKey, Math.max(1, Number(nextPage) || 1));
  if (lastFilteredAttendanceRecords.length > 0) {
    renderDailyAttendanceTables(lastFilteredAttendanceRecords);
  }
};

window.changeAttendanceRowsPerPage = function(newSize) {
  const parsed = parseInt(newSize, 10);
  if ([10, 20, 50, 100].includes(parsed)) {
    attendanceRowsPerPage = parsed;
    attendanceTablePageMap.clear();
    if (lastFilteredAttendanceRecords.length > 0) {
      renderDailyAttendanceTables(lastFilteredAttendanceRecords);
    }
  }
};

/**
 * Render Day-by-Day Attendance Tables (Table 1: 16 Sept, Table 2: 17 Sept, etc.)
 */
function renderDailyAttendanceTables(records) {
  lastFilteredAttendanceRecords = Array.isArray(records) ? records : [];
  const container = document.getElementById('attendanceDailyTablesContainer');
  if (!container) return;

  if (!records || records.length === 0) {
    container.innerHTML = '<div style="text-align: center; color: var(--color-text-muted); padding: 48px;">No matching attendance records found.</div>';
    return;
  }

  // 1. Group records by check-in date (YYYY-MM-DD)
  const dateMap = new Map();
  for (const r of records) {
    let dateStr = 'UNKNOWN';
    if (r.checkin_server_timestamp) {
      try {
        dateStr = new Date(r.checkin_server_timestamp).toISOString().split('T')[0];
      } catch (e) {
        dateStr = 'UNKNOWN';
      }
    }
    if (!dateMap.has(dateStr)) {
      dateMap.set(dateStr, []);
    }
    dateMap.get(dateStr).push(r);
  }

  // 2. Sort dates in descending order (most recent date first)
  const allDates = Array.from(dateMap.keys()).sort((a, b) => b.localeCompare(a));

  // 3. Define Recent Week window (last 7 active dates / past 7 days)
  const todayMs = Date.now();
  const sevenDaysAgoStr = new Date(todayMs - 7 * 24 * 60 * 60 * 1000).toISOString().split('T')[0];
  const recentDatesList = allDates.filter((d, i) => d >= sevenDaysAgoStr || i < 7);
  const recentDatesSet = new Set(recentDatesList);
  const olderDatesList = allDates.filter(d => !recentDatesSet.has(d));

  // 4. Update the Older Dates Dropdown Selector
  const olderSelect = document.getElementById('selectOlderDate');
  if (olderSelect) {
    const currentVal = selectedHistoricalDate || '';
    let optionsHtml = '<option value="">-- Browse Older Dates --</option>';
    for (const d of olderDatesList) {
      const count = dateMap.get(d).length;
      let label = d;
      try {
        const dObj = new Date(d + 'T00:00:00Z');
        label = dObj.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' });
      } catch (e) {}
      optionsHtml += `<option value="${d}" ${d === currentVal ? 'selected' : ''}>${label} (${count} record${count === 1 ? '' : 's'})</option>`;
    }
    olderSelect.innerHTML = optionsHtml;
  }

  // 5. Determine which dates to display in this window
  let displayedDates = [];
  let filterNote = '';

  if (currentAttendanceDateWindow === 'TODAY') {
    const todayStr = new Date().toISOString().split('T')[0];
    if (dateMap.has(todayStr)) {
      displayedDates = [todayStr];
    } else {
      displayedDates = [];
      filterNote = 'No attendance records logged for today yet.';
    }
  } else if (currentAttendanceDateWindow === 'SPECIFIC_DATE' && selectedHistoricalDate) {
    if (dateMap.has(selectedHistoricalDate)) {
      displayedDates = [selectedHistoricalDate];
    } else {
      displayedDates = [];
      filterNote = `No matching attendance records found for date ${selectedHistoricalDate}.`;
    }
  } else if (currentAttendanceDateWindow === 'ALL') {
    // Newest table on top
    displayedDates = allDates.slice().sort((a, b) => b.localeCompare(a));
  } else {
    // Default: RECENT_WEEK with newest table on top (e.g. Wednesday / Today = Table 1, Tuesday = Table 2)
    displayedDates = recentDatesList.slice().sort((a, b) => b.localeCompare(a));
  }

  if (displayedDates.length === 0) {
    container.innerHTML = `
      <div style="text-align: center; color: var(--color-text-muted); padding: 48px; background: #fff; border: 1px dashed var(--color-border-default); border-radius: 8px;">
        <div style="font-weight: 600; font-size: 14px; margin-bottom: 6px;">${escapeHtml(filterNote || 'No records in the selected date window.')}</div>
        <div style="font-size: 12px; color: var(--color-text-secondary); margin-bottom: 12px;">You can view older records or switch back to All Recorded Days.</div>
        <button type="button" class="btn btn-secondary" onclick="setAttendanceDateWindow('ALL')" style="font-size: 12px;">View All Days</button>
      </div>
    `;
    return;
  }

  // 6. Render Day-by-Day Tables (Table 1: 16 Sept, Table 2: 17 Sept, etc.)
  const tablesHtml = displayedDates.map((dateStr, index) => {
    const dayRecords = dateMap.get(dateStr) || [];
    const totalWorkers = dayRecords.length;
    const completedRecords = dayRecords.filter(r => r.checkout_server_timestamp || r.attendance_status === 'COMPLETED');
    const activeWorking = dayRecords.filter(r => r.attendance_status === 'CHECKED_IN' || r.attendance_status === 'ON_BREAK');
    const totalSec = completedRecords.reduce((acc, r) => acc + (Number(r.net_working_seconds) || 0), 0);
    const totalHrs = totalSec / 3600;
    const avgHrs = completedRecords.length > 0 ? (totalHrs / completedRecords.length) : 0;


    // Check if this date was an official holiday or Sunday
    const holidayRecord = dayRecords.find(r => r.is_holiday_work);
    const isHolidayDay = Boolean(holidayRecord);
    const holidayName = holidayRecord ? (holidayRecord.holiday_name || 'Holiday / Sunday Duty') : '';

    let formattedDate = dateStr;
    let weekdayStr = '';
    try {
      const dObj = new Date(dateStr + 'T00:00:00Z');
      formattedDate = dObj.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' });
      weekdayStr = dObj.toLocaleDateString('en-GB', { weekday: 'long' });
    } catch (e) {}

    let dayContentHtml = '';

    // Grouping & Perspective rendering:
    if (attendancePerspective === 'TEAM') {
      const dedicatedTeamMap = new Map();
      const directRecords = [];

      for (const r of dayRecords) {
        const isDedicated = Boolean(r.dedicated_team_id || (r.team_name && r.team_name !== 'Direct Assignment'));
        if (isDedicated) {
          const tName = r.team_name || 'Dedicated Team';
          if (!dedicatedTeamMap.has(tName)) {
            dedicatedTeamMap.set(tName, {
              teamName: tName,
              teamId: r.dedicated_team_id || r.team_id,
              state: r.state || '',
              district: r.district || '',
              records: []
            });
          }
          dedicatedTeamMap.get(tName).records.push(r);
        } else {
          directRecords.push(r);
        }
      }

      const teamCardsHtml = Array.from(dedicatedTeamMap.values()).map(tGroup => {
        const tCompleted = tGroup.records.filter(r => r.checkout_server_timestamp || r.attendance_status === 'COMPLETED');
        const tActive = tGroup.records.filter(r => r.attendance_status === 'CHECKED_IN' || r.attendance_status === 'ON_BREAK');
        const tSec = tCompleted.reduce((acc, r) => acc + (Number(r.net_working_seconds) || 0), 0);
        const tHrs = tSec / 3600;
        const tAvgHrs = tCompleted.length > 0 ? (tHrs / tCompleted.length) : 0;
        const teamKey = `day_${dateStr}_team_${String(tGroup.teamId || tGroup.teamName).replace(/[^a-zA-Z0-9_-]/g, '_')}`;
        const teamPaged = paginateAttendanceRows(teamKey, tGroup.records);
        const tRowsHtml = teamPaged.pageRows.map(r => renderAttendanceDailyRow(r, dateStr, true)).join('');

        return `
          <div class="team-attendance-group dedicated-team" style="margin-top: 14px;">
            <div class="team-group-header">
              <div class="team-group-title">
                <span class="badge badge-primary" style="font-size: 11px; padding: 2px 8px; display: inline-flex; align-items: center; gap: 4px;">
                  <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M23 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/></svg>
                  <span>Dedicated Team</span>
                </span>
                <span class="team-group-name">${escapeHtml(tGroup.teamName)}</span>
                <span class="team-group-meta">
                  ${window.Icons ? window.Icons.render('mapPin', { size: 12 }) : ''}
                  <span>${escapeHtml(tGroup.district ? `${tGroup.district}, ${tGroup.state}` : (tGroup.state || 'Assigned Territory'))}</span>
                </span>
              </div>
              <div class="team-group-stats">
                <span class="team-group-stat-pill" title="Staff logged in this team today">
                  <strong>${tGroup.records.length}</strong> Staff
                </span>
                <span class="team-group-stat-pill" style="color: #059669;" title="Completed Shifts">
                  <strong>${tCompleted.length}</strong> Done
                </span>
                ${tActive.length > 0 ? `
                  <span class="team-group-stat-pill" style="color: #2563eb; background: #eff6ff;" title="Currently Working">
                    <strong>${tActive.length}</strong> Working
                  </span>
                ` : ''}
                <span class="team-group-stat-pill" title="Total hours worked by this team">
                  ${tHrs.toFixed(1)}h Total · Avg ${tAvgHrs.toFixed(1)}h
                </span>
              </div>
            </div>
            <div class="table-responsive-wrap attendance-table-scroll">
              <table class="data-table">
                <thead>
                  <tr>
                    <th>Field Worker</th>
                    <th>Role &amp; Details</th>
                    <th>Check-In</th>
                    <th>Check-In Photo</th>
                    <th>Check-In Location</th>
                    <th>Checkout</th>
                    <th>Checkout Photo</th>
                    <th>Checkout Location</th>
                    <th>Working Hours</th>
                    <th>Status</th>
                    <th style="text-align: right;">Actions</th>
                  </tr>
                </thead>
                <tbody>
                  ${tRowsHtml}
                </tbody>
              </table>
            </div>
            ${teamPaged.controlsHtml}
          </div>
        `;
      }).join('');

      let directCardHtml = '';
      if (directRecords.length > 0) {
        const dCompleted = directRecords.filter(r => r.checkout_server_timestamp || r.attendance_status === 'COMPLETED');
        const dActive = directRecords.filter(r => r.attendance_status === 'CHECKED_IN' || r.attendance_status === 'ON_BREAK');
        const directPaged = paginateAttendanceRows(`day_${dateStr}_direct`, directRecords);
        const dRowsHtml = directPaged.pageRows.map(r => renderAttendanceDailyRow(r, dateStr, false)).join('');

        directCardHtml = `
          <div class="team-attendance-group direct-assignment" style="margin-top: 14px;">
            <div class="team-group-header">
              <div class="team-group-title">
                <span class="badge badge-neutral" style="font-size: 11px; padding: 2px 8px;">Direct Assignment</span>
                <span class="team-group-name">Direct / Individual Field Personnel</span>
                <span class="team-group-meta">Independent HQ Deployment</span>
              </div>
              <div class="team-group-stats">
                <span class="team-group-stat-pill">
                  <strong>${directRecords.length}</strong> Staff
                </span>
                <span class="team-group-stat-pill" style="color: #059669;">
                  <strong>${dCompleted.length}</strong> Done
                </span>
                ${dActive.length > 0 ? `
                  <span class="team-group-stat-pill" style="color: #2563eb;">
                    <strong>${dActive.length}</strong> Working
                  </span>
                ` : ''}
              </div>
            </div>
            <div class="table-responsive-wrap attendance-table-scroll">
              <table class="data-table">
                <thead>
                  <tr>
                    <th>Field Worker</th>
                    <th>Territory</th>
                    <th>Check-In</th>
                    <th>Check-In Photo</th>
                    <th>Check-In Location</th>
                    <th>Checkout</th>
                    <th>Checkout Photo</th>
                    <th>Checkout Location</th>
                    <th>Working Hours</th>
                    <th>Status</th>
                    <th style="text-align: right;">Actions</th>
                  </tr>
                </thead>
                <tbody>
                  ${dRowsHtml}
                </tbody>
              </table>
            </div>
            ${directPaged.controlsHtml}
          </div>
        `;
      }

      dayContentHtml = (teamCardsHtml || '') + (directCardHtml || '');
    } else {
      // Individual View (flat chronological roster)
      const dayPaged = paginateAttendanceRows(`day_${dateStr}`, dayRecords);
      const rowsHtml = dayPaged.pageRows.map(r => renderAttendanceDailyRow(r, dateStr, false)).join('');
      dayContentHtml = `
        <div class="table-responsive-wrap attendance-table-scroll">
          <table class="data-table">
            <thead>
              <tr>
                <th>Field Worker</th>
                <th>Team &amp; Territory</th>
                <th>Check-In</th>
                <th>Check-In Photo</th>
                <th>Check-In Location</th>
                <th>Checkout</th>
                <th>Checkout Photo</th>
                <th>Checkout Location</th>
                <th>Working Hours</th>
                <th>Status</th>
                <th style="text-align: right;">Actions</th>
              </tr>
            </thead>
            <tbody>
              ${rowsHtml}
            </tbody>
          </table>
        </div>
        ${dayPaged.controlsHtml}
      `;
    }

    const dedicatedTeamsInDay = new Set(dayRecords.filter(r => Boolean(r.dedicated_team_id || (r.team_name && r.team_name !== 'Direct Assignment'))).map(r => r.team_name || 'Dedicated Team'));

    return `
      <div class="day-attendance-card" id="day-card-${escapeHtml(dateStr)}">
        <div class="day-attendance-header">
          <!-- Left: Table Identifier & Date Title -->
          <div style="display: flex; align-items: center; gap: 12px; flex-wrap: wrap;">
            <div class="day-card-badge">
              Table ${index + 1}
            </div>
            <div>
              <div style="display: flex; align-items: center; gap: 8px;">
                <h3 style="margin: 0; font-size: 15px; font-weight: 700; color: var(--color-text-primary);">
                  ${escapeHtml(weekdayStr)}, ${escapeHtml(formattedDate)}
                </h3>
                <span class="badge badge-neutral" style="font-family: var(--font-mono); font-size: 11px;">
                  ${escapeHtml(dateStr)}
                </span>
                ${isHolidayDay ? `
                  <span class="badge-compoff" title="Official Holiday Duty: ${escapeHtml(holidayName)}">
                    <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/></svg>
                    <span>Comp-Off Day (${escapeHtml(holidayName)})</span>
                  </span>
                ` : ''}
              </div>
              <div style="font-size: 11px; color: var(--color-text-muted); margin-top: 2px;">
                Daily field dispatch attendance verification log · ${attendancePerspective === 'TEAM' ? 'Dedicated Team-Wise Grouping Active' : 'Individual Staff View'}
              </div>
            </div>
          </div>

          <!-- Right: Daily KPIs Strip -->
          <div style="display: flex; align-items: center; gap: 8px; flex-wrap: wrap;">
            ${dedicatedTeamsInDay.size > 0 ? `
              <span class="day-kpi-pill" style="background: #eff6ff; color: #1d4ed8; border-color: #bfdbfe;" title="Dedicated Regional Teams Active">
                <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M23 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/></svg>
                <span><strong>${dedicatedTeamsInDay.size}</strong> Dedicated Team${dedicatedTeamsInDay.size === 1 ? '' : 's'}</span>
              </span>
            ` : ''}

            <span class="day-kpi-pill" title="Total Personnel Logged Today">
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"></path><circle cx="9" cy="7" r="4"></circle><path d="M23 21v-2a4 4 0 0 0-3-3.87"></path><path d="M16 3.13a4 4 0 0 1 0 7.75"></path></svg>
              <span><strong>${totalWorkers}</strong> Staff Present</span>
            </span>

            <span class="day-kpi-pill" title="Completed Shifts">
              <span style="display: inline-block; width: 8px; height: 8px; border-radius: 50%; background: #10b981;"></span>
              <span><strong>${completedRecords.length}</strong> Completed</span>
            </span>

            ${activeWorking.length > 0 ? `
              <span class="day-kpi-pill" style="color: #2563eb; border-color: #bfdbfe; background: #eff6ff;" title="Currently working live on the clock">
                <span style="display: inline-block; width: 8px; height: 8px; border-radius: 50%; background: #3b82f6;"></span>
                <span><strong>${activeWorking.length}</strong> On Clock</span>
              </span>
            ` : ''}

            <span class="day-kpi-pill" title="Average working hours per completed worker today">
              Avg: <strong>${avgHrs.toFixed(2)}h / shift</strong>
            </span>

          </div>
        </div>

        ${dayContentHtml}
      </div>
    `;
  }).join('');

  // 7. If older dates are available and user is on RECENT_WEEK, append informative archive pill
  let olderBannerHtml = '';
  if (olderDatesList.length > 0 && currentAttendanceDateWindow === 'RECENT_WEEK') {
    olderBannerHtml = `
      <div style="display: flex; align-items: center; justify-content: space-between; padding: 12px 18px; background: #f1f5f9; border: 1px solid var(--color-border-default); border-radius: 8px; flex-wrap: wrap; gap: 10px;">
        <div style="font-size: 12px; color: var(--color-text-secondary);">
          <strong>${olderDatesList.length} Older Day Table${olderDatesList.length === 1 ? '' : 's'}</strong> available in historical records.
        </div>
        <div style="display: flex; align-items: center; gap: 8px;">
          <button type="button" class="btn btn-secondary" onclick="setAttendanceDateWindow('ALL')" style="font-size: 11px; padding: 5px 12px;">
            Show All Recorded Days
          </button>
        </div>
      </div>
    `;
  }

  container.innerHTML = tablesHtml + olderBannerHtml;
}

/**
 * Filter & Render Attendance Table
 */
function renderAttendanceTable(records) {
  initAttendanceViewModeToggle();

  const countLabel = document.getElementById('attendanceCountLabel');
  if (countLabel) {
    countLabel.textContent = `Showing ${records.length} record${records.length === 1 ? '' : 's'}`;
  }

  // Render Mode 1: Daily Attendance Tables (By Date)
  renderDailyAttendanceTables(records);

  // Render Mode 2: Unified Consolidated Table
  const tbody = document.getElementById('attendanceMainTableBody');
  if (!tbody) return;

  if (records.length === 0) {
    tbody.innerHTML = `<tr><td colspan="12" style="text-align: center; color: var(--color-text-muted); padding: 32px;">No matching attendance records found.</td></tr>`;
    return;
  }

  let displayRecords = records;
  if (attendancePerspective === 'TEAM') {
    // When in team perspective, sort so dedicated team members are clustered together by team name
    displayRecords = records.slice().sort((a, b) => {
      const isDedA = Boolean(a.dedicated_team_id || (a.team_name && a.team_name !== 'Direct Assignment'));
      const isDedB = Boolean(b.dedicated_team_id || (b.team_name && b.team_name !== 'Direct Assignment'));
      if (isDedA && !isDedB) return -1;
      if (!isDedA && isDedB) return 1;
      const tComp = (a.team_name || '').localeCompare(b.team_name || '');
      if (tComp !== 0) return tComp;
      return (b.checkin_server_timestamp || '').localeCompare(a.checkin_server_timestamp || '');
    });
  }

  tbody.innerHTML = displayRecords.map(r => {
    const dStr = r.checkin_server_timestamp ? r.checkin_server_timestamp.split('T')[0] : '';
    return renderAttendanceDailyRow(r, dStr, false);
  }).join('');
}

function renderAttendanceMainTable(records) {
  return renderAttendanceTable(records);
}

/**
 * Slide-out Attendance Detail Drawer (Section 29)
 */
function initDrawer() {
  const backdrop = document.getElementById('attendanceDrawerBackdrop');
  const closeBtn = document.getElementById('btnCloseDrawer');

  closeBtn.addEventListener('click', closeAttendanceDrawer);
  backdrop.addEventListener('click', (e) => {
    if (e.target === backdrop) closeAttendanceDrawer();
  });
}

function closeAttendanceDrawer() {
  document.getElementById('attendanceDrawerBackdrop').classList.remove('active');
  if (drawerMapInstance) {
    drawerMapInstance.remove();
    drawerMapInstance = null;
  }
}

async function openAttendanceDrawer(recordId) {
  if (!currentEmployerSession) return;

  try {
    const res = await adminFetch(`/api/admin/attendance/${recordId}?employer_id=${currentEmployerSession.employer_id}`);
    const data = await res.json();
    if (!data.success) return;

    const { record, breaks } = data;

    document.getElementById('drawerEmployeeName').textContent = `${fmtPersonName(record.employee_name)} (${record.department})`;
    document.getElementById('drawerRecordMeta').textContent = `Record ID: ${record.id} · Server Timestamp: ${new Date(record.checkin_server_timestamp).toLocaleString()}`;

    // Team & Territory
    const teamEl = document.getElementById('drwTeamName');
    const territoryBadge = document.getElementById('drwTerritoryBadge');
    if (teamEl) teamEl.textContent = record.team_name || 'Direct Assignment';
    if (territoryBadge) {
      territoryBadge.innerHTML = record.district
        ? `${window.Icons ? window.Icons.render('mapPin', { size: 10 }) : ''} <span>${record.district}, ${record.state}</span>`
        : (record.state ? `${window.Icons ? window.Icons.render('mapPin', { size: 10 }) : ''} <span>${record.state}</span>` : 'Territory Unspecified');
    }

    // Hours summary
    document.getElementById('drwGrossTime').textContent = `${((record.gross_working_seconds || 0) / 3600).toFixed(2)}h`;
    document.getElementById('drwBreakTime').textContent = `${Math.round((record.break_seconds || 0) / 60)}m`;
    document.getElementById('drwNetTime').textContent = `${((record.net_working_seconds || 0) / 3600).toFixed(2)}h`;
    document.getElementById('drwOvertime').textContent = `${((record.overtime_seconds || 0) / 3600).toFixed(2)}h`;

    const statusBadge = document.getElementById('drawerStatusBadge');
    if (record.is_regularized) {
      statusBadge.textContent = 'Regularized (Admin Altered)';
      statusBadge.className = 'badge badge-regularized';
    } else {
      statusBadge.textContent = record.attendance_status === 'COMPLETED' ? 'Completed Shift' : (record.attendance_status === 'ON_BREAK' ? 'On Break' : 'Active Working');
      statusBadge.className = `badge ${record.attendance_status === 'COMPLETED' ? 'badge-neutral' : 'badge-success'}`;
    }

    // Photos
    document.getElementById('drwCheckinPhoto').src = getAuthenticatedPhotoUrl(record.checkin_photo);
    document.getElementById('drwCheckinPhotoTime').textContent = `Time: ${new Date(record.checkin_server_timestamp).toLocaleTimeString()}`;
    document.getElementById('drwCheckinPhotoAcc').textContent = `GPS: ±${record.checkin_accuracy}m accuracy`;

    const checkoutBox = document.getElementById('drwCheckoutBox');
    if (record.checkout_photo && record.checkout_server_timestamp) {
      checkoutBox.style.opacity = '1';
      document.getElementById('drwCheckoutPhoto').src = getAuthenticatedPhotoUrl(record.checkout_photo);
      document.getElementById('drwCheckoutPhotoTime').textContent = `Time: ${new Date(record.checkout_server_timestamp).toLocaleTimeString()}`;
      document.getElementById('drwCheckoutPhotoAcc').textContent = `GPS: ±${record.checkout_accuracy}m accuracy`;
    } else {
      checkoutBox.style.opacity = '0.45';
      document.getElementById('drwCheckoutPhoto').src = 'data:image/svg+xml,<svg xmlns=%22http://www.w3.org/2000/svg%22 width=%22100%22 height=%22100%22><rect width=%22100%22 height=%22100%22 fill=%22%23e2e8f0%22/><text x=%2250%22 y=%2255%22 font-size=%2212%22 fill=%22%2394a3b8%22 text-anchor=%22middle%22>Pending</text></svg>';
      document.getElementById('drwCheckoutPhotoTime').textContent = 'Awaiting checkout photo';
      document.getElementById('drwCheckoutPhotoAcc').textContent = 'Fresh GPS required at checkout';
    }

    // Geofence & Map
    const isHotel = (record.punch_location_type === 'HOTEL_STAY') || Boolean(record.hotel_name);
    const isTravel = record.work_mode === 'TRAVEL';
    const isField = record.work_mode === 'FIELD_WORK';
    const geoBadge = document.getElementById('drwGeofenceBadge');

    if (isHotel) {
      geoBadge.innerHTML = `<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 21h18M5 21V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v16M9 9h1m4 0h1M9 13h1m4 0h1M9 17h1m4 0h1"/></svg> <span>Hotel Stay Lodging Verified</span>`;
      geoBadge.className = 'badge-location-hotel';
      geoBadge.style.background = '#eef2ff';
      geoBadge.style.color = '#4338ca';
      geoBadge.style.border = '1px solid #c7d2fe';
    } else if (isTravel) {
      geoBadge.innerHTML = `<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="3 11 22 2 13 21 11 13 3 11"/></svg> <span>Official Travel / Transit (${record.field_site_notes || 'Transit Verified'})</span>`;
      geoBadge.className = 'badge';
      geoBadge.style.background = '#fdf2f8';
      geoBadge.style.color = '#be185d';
      geoBadge.style.border = '1px solid #fbcfe8';
    } else if (isField) {
      geoBadge.innerHTML = `${window.Icons ? window.Icons.render('car', { size: 11 }) : ''} <span>Field Duty (${record.field_site_notes || 'On-Site Verified'})</span>`;
      geoBadge.className = 'badge badge-success';
      geoBadge.style.background = '';
      geoBadge.style.color = '';
      geoBadge.style.border = '';
    } else {
      geoBadge.innerHTML = record.checkin_geofence_status === 'WITHIN_GEOFENCE' 
        ? `${window.Icons ? window.Icons.render('check', { size: 11 }) : ''} <span>Within Geofence</span>` 
        : `${window.Icons ? window.Icons.render('alertTriangle', { size: 11 }) : ''} <span>Outside Geofence (${Math.round(record.checkin_geofence_distance || 0)}m)</span>`;
      geoBadge.className = `badge ${record.checkin_geofence_status === 'WITHIN_GEOFENCE' ? 'badge-success' : 'badge-warning'}`;
      geoBadge.style.background = '';
      geoBadge.style.color = '';
      geoBadge.style.border = '';
    }
    document.getElementById('drwAddressText').textContent = record.checkin_address || (record.checkin_lat != null ? `Coordinates: ${Number(record.checkin_lat).toFixed(5)}° N, ${Number(record.checkin_lng).toFixed(5)}° E` : 'Coordinates unspecified');

    // Hotel Stay Details in Drawer
    const hotelBox = document.getElementById('drwHotelStayDetailsBlock');
    if (hotelBox) {
      if (isHotel) {
        hotelBox.style.display = 'block';
        const nameEl = document.getElementById('drwHotelName');
        const roomEl = document.getElementById('drwHotelRoom');
        const phoneEl = document.getElementById('drwHotelPhone');
        if (nameEl) nameEl.textContent = record.hotel_name || 'Hotel Stay';
        if (roomEl) roomEl.textContent = record.hotel_room ? `Room ${record.hotel_room}` : 'Room Unspecified';
        if (phoneEl) phoneEl.textContent = record.hotel_phone ? `Reception Contact: ${record.hotel_phone}` : 'Reception desk phone not recorded';
      } else {
        hotelBox.style.display = 'none';
      }
    }

    // Google Maps Satellite Link in Drawer
    const mapLinkEl = document.getElementById('drwGoogleMapsLink');
    const coordsTextEl = document.getElementById('drwCoordsText');
    if (mapLinkEl && record.checkin_lat != null && record.checkin_lng != null) {
      const pinUrl = record.exact_coordinates_url || `https://www.google.com/maps?q=${Number(record.checkin_lat).toFixed(6)},${Number(record.checkin_lng).toFixed(6)}&t=k`;
      mapLinkEl.href = pinUrl;
      mapLinkEl.style.display = 'inline-flex';
      if (coordsTextEl) {
        coordsTextEl.textContent = `Check-In Pin (${Number(record.checkin_lat).toFixed(4)}°, ${Number(record.checkin_lng).toFixed(4)}°)`;
      }
    } else if (mapLinkEl) {
      mapLinkEl.style.display = 'none';
    }

    // Checkout Location in Drawer
    const checkoutLocBlock = document.getElementById('drwCheckoutLocationBlock');
    const checkoutAddrEl = document.getElementById('drwCheckoutAddressText');
    const checkoutMapLinkEl = document.getElementById('drwCheckoutGoogleMapsLink');
    const checkoutCoordsTextEl = document.getElementById('drwCheckoutCoordsText');

    if (checkoutLocBlock) {
      if (record.checkout_server_timestamp && (record.checkout_address || record.checkout_lat != null)) {
        checkoutLocBlock.style.display = 'block';
        if (checkoutAddrEl) {
          const addr = record.checkout_address || (record.checkout_lat != null ? `Coordinates: ${Number(record.checkout_lat).toFixed(5)}° N, ${Number(record.checkout_lng).toFixed(5)}° E` : 'Coordinates unspecified');
          const accStr = record.checkout_accuracy ? ` · ±${record.checkout_accuracy}m accuracy` : '';
          checkoutAddrEl.textContent = `${addr}${accStr}`;
        }
        if (checkoutMapLinkEl && record.checkout_lat != null && record.checkout_lng != null) {
          checkoutMapLinkEl.href = `https://www.google.com/maps?q=${Number(record.checkout_lat).toFixed(6)},${Number(record.checkout_lng).toFixed(6)}&t=k`;
          checkoutMapLinkEl.style.display = 'inline-flex';
          if (checkoutCoordsTextEl) {
            checkoutCoordsTextEl.textContent = `Check-Out Pin (${Number(record.checkout_lat).toFixed(4)}°, ${Number(record.checkout_lng).toFixed(4)}°)`;
          }
        } else if (checkoutMapLinkEl) {
          checkoutMapLinkEl.style.display = 'none';
        }
      } else {
        checkoutLocBlock.style.display = 'none';
      }
    }

    const distanceBlock = document.getElementById('drwDistanceBlock');
    const distanceValueEl = document.getElementById('drwDistanceValue');
    if (distanceBlock && distanceValueEl) {
      if (record.checkin_checkout_distance_km != null) {
        distanceValueEl.textContent = `${Number(record.checkin_checkout_distance_km).toFixed(2)} km`;
        distanceBlock.style.display = 'flex';
      } else {
        distanceBlock.style.display = 'none';
      }
    }

    // Breaks list
    const breaksContainer = document.getElementById('drwBreaksList');
    document.getElementById('drwBreakCountLabel').textContent = `${breaks.length} break${breaks.length === 1 ? '' : 's'}`;
    if (breaks && breaks.length > 0) {
      breaksContainer.innerHTML = breaks.map((b, i) => `
        <div style="display: flex; justify-content: space-between; padding: 6px 0; border-bottom: 1px solid var(--color-border-subtle);">
          <span>Break #${i + 1}: ${new Date(b.start_server_timestamp).toLocaleTimeString()} &rarr; ${b.end_server_timestamp ? new Date(b.end_server_timestamp).toLocaleTimeString() : 'In Progress'}</span>
          <span style="font-weight: 600;">${Math.round(b.duration_seconds / 60)} min</span>
        </div>
      `).join('');
    } else {
      breaksContainer.innerHTML = 'No breaks recorded during this shift.';
    }

    // Wire up drawer action buttons
    const drawerDeleteBtn = document.getElementById('btnDrawerDeleteAttendance');
    if (drawerDeleteBtn) {
      drawerDeleteBtn.onclick = () => handleDeleteAttendance(record.id, fmtPersonName(record.employee_name));
    }
    const drawerTimesheetBtn = document.getElementById('btnDrawerOpenTimesheet');
    if (drawerTimesheetBtn) {
      drawerTimesheetBtn.onclick = () => {
        closeAttendanceDrawer();
        openPersonTimesheet(record.employee_id);
      };
    }

    // Open drawer
    document.getElementById('attendanceDrawerBackdrop').classList.add('active');

    // Render Map
    setTimeout(() => {
      renderDrawerMap(record);
    }, 180);

  } catch (err) {
    console.error('Error opening drawer:', err);
  }
}

function renderDrawerMap(record) {
  if (typeof L === 'undefined') return;

  const mapContainer = document.getElementById('drawerMap');
  if (drawerMapInstance) {
    drawerMapInstance.remove();
    drawerMapInstance = null;
  }

  const hasCheckin = record.checkin_lat != null && record.checkin_lng != null;
  const hasCheckout = record.checkout_lat != null && record.checkout_lng != null;

  if (!hasCheckin && !hasCheckout) return;

  const centerLat = hasCheckin ? record.checkin_lat : record.checkout_lat;
  const centerLng = hasCheckin ? record.checkin_lng : record.checkout_lng;

  drawerMapInstance = L.map(mapContainer, {
    center: [centerLat, centerLng],
    zoom: 15,
    zoomControl: false,
    attributionControl: false
  });

  L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19 }).addTo(drawerMapInstance);

  // Office geofence boundary circle (if within office range or reference)
  if (record.office_lat && record.office_lng) {
    L.circle([record.office_lat, record.office_lng], {
      color: '#0f172a',
      fillColor: '#2563eb',
      fillOpacity: 0.1,
      weight: 1.5,
      radius: record.geofence_radius_m || 100
    }).addTo(drawerMapInstance);
  }

  const markers = [];

  // Check-In Pin
  if (hasCheckin) {
    const isTravel = record.work_mode === 'TRAVEL';
    const isField = record.work_mode === 'FIELD_WORK';
    const checkinPopup = isTravel
      ? `<b>Check-In: ${escapeHtml(fmtPersonName(record.employee_name))}</b><br><span style="color:#be185d;font-weight:600;display:inline-flex;align-items:center;gap:4px;"><svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="3 11 22 2 13 21 11 13 3 11"/></svg> <span>Official Travel / Transit</span></span>${record.field_site_notes ? ': ' + escapeHtml(record.field_site_notes) : ''}<br><small>${escapeHtml(record.checkin_address || '')}</small><br>Accuracy: ±${record.checkin_accuracy}m`
      : (isField
        ? `<b>Check-In: ${escapeHtml(fmtPersonName(record.employee_name))}</b><br><span style="color:#0284c7;font-weight:600;display:inline-flex;align-items:center;gap:4px;">${window.Icons ? window.Icons.render('car', { size: 11 }) : ''} <span>Field Work</span></span>${record.field_site_notes ? ': ' + escapeHtml(record.field_site_notes) : ''}<br><small>${escapeHtml(record.checkin_address || '')}</small><br>Accuracy: ±${record.checkin_accuracy}m`
        : `<b>Check-In: ${escapeHtml(fmtPersonName(record.employee_name))}</b><br>${escapeHtml(record.checkin_address || 'Office')}<br>Accuracy: ±${record.checkin_accuracy}m`);

    const checkinMarker = L.marker([record.checkin_lat, record.checkin_lng]).addTo(drawerMapInstance)
      .bindPopup(checkinPopup);
    markers.push(checkinMarker);
  }

  // Check-Out Pin
  if (hasCheckout) {
    const checkoutPopup = `<b>Check-Out: ${escapeHtml(fmtPersonName(record.employee_name))}</b><br><small>${escapeHtml(record.checkout_address || 'Checkout Recorded')}</small><br>Accuracy: ±${record.checkout_accuracy || 0}m`;
    const checkoutMarker = L.marker([record.checkout_lat, record.checkout_lng]).addTo(drawerMapInstance)
      .bindPopup(checkoutPopup);
    markers.push(checkoutMarker);
  }

  // If both checkin and checkout exist, draw connecting dashed route polyline and fit bounds
  if (hasCheckin && hasCheckout) {
    const routeLine = L.polyline([
      [record.checkin_lat, record.checkin_lng],
      [record.checkout_lat, record.checkout_lng]
    ], {
      color: '#4f46e5',
      weight: 3,
      dashArray: '6, 6',
      opacity: 0.85
    }).addTo(drawerMapInstance);

    const group = L.featureGroup([...markers, routeLine]);
    drawerMapInstance.fitBounds(group.getBounds().pad(0.25));
  } else if (markers.length > 0) {
    markers[0].openPopup();
  }
}

function escapeHtml(str) {
  if (!str) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

let cachedAbsentees = [];
let absFiltersInitialized = false;

function initAbsenteesControls() {
  if (absFiltersInitialized) return;
  absFiltersInitialized = true;

  const dateEl = document.getElementById('absFilterDate');
  const searchEl = document.getElementById('absFilterSearch');
  const stateEl = document.getElementById('absFilterState');
  const distEl = document.getElementById('absFilterDistrict');
  const resetBtn = document.getElementById('btnResetAbsFilters');
  const refreshBtn = document.getElementById('btnRefreshAbsentees');
  const exportBtn = document.getElementById('btnExportAbsenteesPdf');

  if (dateEl && !dateEl.value) {
    dateEl.value = new Date().toISOString().split('T')[0];
  }
  if (dateEl) dateEl.addEventListener('change', () => loadAbsenteesView());
  if (searchEl) searchEl.addEventListener('input', renderAbsenteesTable);
  if (stateEl) {
    stateEl.addEventListener('change', () => {
      populateAbsDistrictOptions(stateEl.value);
      renderAbsenteesTable();
    });
  }
  if (distEl) distEl.addEventListener('change', renderAbsenteesTable);
  if (resetBtn) {
    resetBtn.addEventListener('click', () => {
      if (searchEl) searchEl.value = '';
      if (stateEl) stateEl.value = 'ALL';
      populateAbsDistrictOptions('ALL');
      renderAbsenteesTable();
    });
  }
  if (refreshBtn) refreshBtn.addEventListener('click', () => loadAbsenteesView());
  if (exportBtn) exportBtn.addEventListener('click', handleExportAbsenteesPdf);
}

function populateAbsFilterOptions(list) {
  const stateEl = document.getElementById('absFilterState');
  if (!stateEl) return;
  const prev = stateEl.value || 'ALL';
  const states = Array.from(new Set(list.map(e => String(e.state || '').trim()).filter(Boolean))).sort((a, b) => a.localeCompare(b));
  stateEl.innerHTML = `<option value="ALL">All States / UTs</option>` + states.map(s => `<option value="${escapeHtml(s)}">${escapeHtml(s)}</option>`).join('');
  if (states.includes(prev)) stateEl.value = prev;
  populateAbsDistrictOptions(stateEl.value || 'ALL');
}

function populateAbsDistrictOptions(selectedState) {
  const distEl = document.getElementById('absFilterDistrict');
  if (!distEl) return;
  const prev = distEl.value || 'ALL';
  const pool = (!selectedState || selectedState === 'ALL')
    ? cachedAbsentees
    : cachedAbsentees.filter(e => String(e.state || '').trim().toLowerCase() === selectedState.toLowerCase());
  const districts = Array.from(new Set(pool.map(e => String(e.district || '').trim()).filter(Boolean))).sort((a, b) => a.localeCompare(b));
  distEl.innerHTML = `<option value="ALL">All Districts</option>` + districts.map(d => `<option value="${escapeHtml(d)}">${escapeHtml(d)}</option>`).join('');
  distEl.disabled = districts.length === 0;
  if (districts.includes(prev)) distEl.value = prev;
}

async function loadAbsenteesView() {
  if (!currentEmployerSession) return;
  initAbsenteesControls();

  const tbody = document.getElementById('absenteesTableBody');
  const dateEl = document.getElementById('absFilterDate');
  const targetDate = (dateEl && dateEl.value) ? dateEl.value : new Date().toISOString().split('T')[0];

  try {
    const res = await adminFetch(`/api/admin/absentees?date=${encodeURIComponent(targetDate)}`);
    const data = await res.json();
    if (!res.ok || !data.success) {
      if (tbody) tbody.innerHTML = `<tr><td colspan="7" style="text-align: center; color: var(--color-danger); padding: 24px;">Failed to load absentees: ${escapeHtml(data.error || 'Server error')}</td></tr>`;
      return;
    }

    if (dateEl && data.date && dateEl.value !== data.date) dateEl.value = data.date;
    cachedAbsentees = data.absentees || [];

    const regEl = document.getElementById('absSummaryRegistered');
    const presEl = document.getElementById('absSummaryPresent');
    const absEl = document.getElementById('absSummaryAbsent');
    if (regEl) regEl.textContent = `Registered: ${data.total_registered ?? 0}`;
    if (presEl) presEl.textContent = `Checked In: ${data.total_present ?? 0}`;
    if (absEl) absEl.textContent = `Not Checked In: ${data.total_absent ?? 0}`;

    populateAbsFilterOptions(cachedAbsentees);
    renderAbsenteesTable();
  } catch (err) {
    console.error('Error loading absentees:', err);
    if (tbody) tbody.innerHTML = `<tr><td colspan="7" style="text-align: center; color: var(--color-danger); padding: 24px;">Error loading absentees: ${escapeHtml(err.message)}</td></tr>`;
  }
}

function renderAbsenteesTable() {
  const tbody = document.getElementById('absenteesTableBody');
  if (!tbody) return;

  const search = (document.getElementById('absFilterSearch')?.value || '').trim().toLowerCase();
  const state = document.getElementById('absFilterState')?.value || 'ALL';
  const dist = document.getElementById('absFilterDistrict')?.value || 'ALL';

  const filtered = cachedAbsentees.filter(e => {
    if (search) {
      const hay = `${e.name || ''} ${e.id || ''} ${e.email || ''} ${e.department || ''} ${e.designation || ''} ${e.phone || ''}`.toLowerCase();
      if (!hay.includes(search)) return false;
    }
    if (state !== 'ALL' && String(e.state || '').trim().toLowerCase() !== state.toLowerCase()) return false;
    if (dist !== 'ALL' && String(e.district || '').trim().toLowerCase() !== dist.toLowerCase()) return false;
    return true;
  });

  const countEl = document.getElementById('absCountLabel');
  if (countEl) {
    countEl.textContent = filtered.length === cachedAbsentees.length
      ? `Showing all ${cachedAbsentees.length} absent member${cachedAbsentees.length === 1 ? '' : 's'}`
      : `Showing ${filtered.length} of ${cachedAbsentees.length} absent members`;
  }

  if (filtered.length === 0) {
    tbody.innerHTML = `<tr><td colspan="7" style="text-align: center; color: var(--color-text-muted); padding: 32px;">${cachedAbsentees.length === 0 ? 'All registered members have checked in for this date.' : 'No absent members match the selected filters.'}</td></tr>`;
    return;
  }

  tbody.innerHTML = filtered.map(e => `
    <tr>
      <td>
        <div class="table-user-cell">
          <div class="user-avatar">${escapeHtml(e.name ? fmtPersonName(e.name).charAt(0).toUpperCase() : '?')}</div>
          <div>
            <div style="font-weight: 600;">${escapeHtml(fmtPersonName(e.name))}</div>
            <div style="font-size: 11px; color: var(--color-text-muted);">${escapeHtml(e.email || '')}</div>
          </div>
        </div>
      </td>
      <td style="font-family: var(--font-mono); font-size: 12px;">${escapeHtml(e.id || '')}</td>
      <td>${escapeHtml(e.designation || 'Staff')}</td>
      <td>${escapeHtml(e.department || 'CDER')}</td>
      <td style="font-size: 12px;">${escapeHtml([e.district, e.state].filter(Boolean).join(', ') || '-')}</td>
      <td style="font-family: var(--font-mono); font-size: 12px;">${escapeHtml(e.phone || '-')}</td>
      <td><span class="badge badge-danger" style="white-space: nowrap;">Not Checked In</span></td>
    </tr>
  `).join('');
}

async function handleExportAbsenteesPdf() {
  const btn = document.getElementById('btnExportAbsenteesPdf');
  const date = (document.getElementById('absFilterDate')?.value || '').trim();
  const search = (document.getElementById('absFilterSearch')?.value || '').trim();
  const state = document.getElementById('absFilterState')?.value || 'ALL';
  const dist = document.getElementById('absFilterDistrict')?.value || 'ALL';

  const params = new URLSearchParams();
  if (date) params.set('date', date);
  if (search) params.set('search', search);
  if (state !== 'ALL') params.set('state', state);
  if (dist !== 'ALL') params.set('district', dist);

  await downloadAdminCsv(`/api/admin/absentees/export.pdf?${params.toString()}`, `aiims_absentees_${date || 'today'}.pdf`, btn);
}

/**
 * Load Employees Directory
 */
let cachedEmployeesList = [];
let empFiltersInitialized = false;

function initEmployeeFilterListeners() {
  if (empFiltersInitialized) return;
  empFiltersInitialized = true;
  const searchEl = document.getElementById('empFilterSearch');
  const desigEl = document.getElementById('empFilterDesignation');
  const stateEl = document.getElementById('empFilterState');
  const distEl = document.getElementById('empFilterDistrict');
  const startEl = document.getElementById('empFilterStartDate');
  const endEl = document.getElementById('empFilterEndDate');
  const resetBtn = document.getElementById('btnResetEmpFilters');

  if (searchEl) searchEl.addEventListener('input', applyEmployeeFilters);
  if (desigEl) desigEl.addEventListener('change', applyEmployeeFilters);
  if (stateEl) {
    stateEl.addEventListener('change', () => {
      populateEmployeeDistrictOptions(stateEl.value);
      applyEmployeeFilters();
    });
  }
  if (distEl) distEl.addEventListener('change', applyEmployeeFilters);
  if (startEl) startEl.addEventListener('change', applyEmployeeFilters);
  if (endEl) endEl.addEventListener('change', applyEmployeeFilters);
  if (resetBtn) {
    resetBtn.addEventListener('click', () => {
      if (searchEl) searchEl.value = '';
      if (desigEl) desigEl.value = 'ALL';
      if (stateEl) stateEl.value = 'ALL';
      populateEmployeeDistrictOptions('ALL');
      if (startEl) startEl.value = '';
      if (endEl) endEl.value = '';
      applyEmployeeFilters();
    });
  }
}

function populateEmployeeFilterOptions(employees) {
  const desigEl = document.getElementById('empFilterDesignation');
  const stateEl = document.getElementById('empFilterState');

  if (desigEl) {
    const prev = desigEl.value || 'ALL';
    const desigs = Array.from(new Set(employees.map(e => String(e.designation || '').trim()).filter(Boolean))).sort((a, b) => a.localeCompare(b));
    desigEl.innerHTML = `<option value="ALL">All Designations</option>` + desigs.map(d => `<option value="${escapeHtml(d)}">${escapeHtml(d)}</option>`).join('');
    if (desigs.includes(prev)) desigEl.value = prev;
  }

  if (stateEl) {
    const prev = stateEl.value || 'ALL';
    const states = Array.from(new Set(employees.map(e => String(e.state || '').trim()).filter(Boolean))).sort((a, b) => a.localeCompare(b));
    stateEl.innerHTML = `<option value="ALL">All States / UTs</option>` + states.map(s => `<option value="${escapeHtml(s)}">${escapeHtml(s)}</option>`).join('');
    if (states.includes(prev)) stateEl.value = prev;
    populateEmployeeDistrictOptions(stateEl.value || 'ALL');
  }
}

function populateEmployeeDistrictOptions(selectedState) {
  const distEl = document.getElementById('empFilterDistrict');
  if (!distEl) return;
  const prev = distEl.value || 'ALL';
  const filtered = (!selectedState || selectedState === 'ALL')
    ? cachedEmployeesList
    : cachedEmployeesList.filter(e => String(e.state || '').trim().toLowerCase() === selectedState.toLowerCase());
  const districts = Array.from(new Set(filtered.map(e => String(e.district || '').trim()).filter(Boolean))).sort((a, b) => a.localeCompare(b));
  distEl.innerHTML = `<option value="ALL">All Districts</option>` + districts.map(d => `<option value="${escapeHtml(d)}">${escapeHtml(d)}</option>`).join('');
  distEl.disabled = districts.length === 0;
  if (districts.includes(prev)) distEl.value = prev;
}

function applyEmployeeFilters() {
  const search = (document.getElementById('empFilterSearch')?.value || '').trim().toLowerCase();
  const desig = document.getElementById('empFilterDesignation')?.value || 'ALL';
  const state = document.getElementById('empFilterState')?.value || 'ALL';
  const dist = document.getElementById('empFilterDistrict')?.value || 'ALL';
  const startDate = document.getElementById('empFilterStartDate')?.value || '';
  const endDate = document.getElementById('empFilterEndDate')?.value || '';

  const filtered = cachedEmployeesList.filter(e => {
    if (search) {
      const hay = `${e.name || ''} ${e.email || ''} ${e.id || ''} ${e.department || ''} ${e.designation || ''}`.toLowerCase();
      if (!hay.includes(search)) return false;
    }
    if (desig !== 'ALL' && String(e.designation || '').trim().toLowerCase() !== desig.toLowerCase()) return false;
    if (state !== 'ALL' && String(e.state || '').trim().toLowerCase() !== state.toLowerCase()) return false;
    if (dist !== 'ALL' && String(e.district || '').trim().toLowerCase() !== dist.toLowerCase()) return false;
    if (startDate || endDate) {
      const regDate = e.created_at ? String(e.created_at).split('T')[0] : '';
      if (startDate && (!regDate || regDate < startDate)) return false;
      if (endDate && (!regDate || regDate > endDate)) return false;
    }
    return true;
  });

  renderEmployeesTable(filtered);
  const countLabel = document.getElementById('employeesCountLabel');
  if (countLabel) {
    countLabel.textContent = filtered.length === cachedEmployeesList.length
      ? `Showing all ${cachedEmployeesList.length} employees`
      : `Showing ${filtered.length} of ${cachedEmployeesList.length} employees`;
  }
}

function renderEmployeesTable(employees) {
  const tbody = document.getElementById('employeesTableBody');
  if (!tbody) return;
  if (!employees || employees.length === 0) {
    tbody.innerHTML = '<tr><td colspan="7" style="text-align: center; color: var(--color-text-muted); padding: 32px;">No employees match the selected filters.</td></tr>';
    return;
  }
  tbody.innerHTML = employees.map(e => `
      <tr id="emp-row-${escapeHtml(e.id)}">
        <td>
          <div class="table-user-cell">
            <div class="user-avatar">${escapeHtml(e.name ? fmtPersonName(e.name).charAt(0).toUpperCase() : '?')}</div>
            <div>
              <div style="font-weight: 600;">${escapeHtml(fmtPersonName(e.name))}</div>
              <div style="font-size: 11px; color: var(--color-text-muted);">${escapeHtml(e.email)}</div>
            </div>
          </div>
        </td>
        <td style="font-family: var(--font-mono); font-size: 12px;">${escapeHtml(e.id)}</td>
        <td>${escapeHtml(e.department || 'CDER')}</td>
        <td>${escapeHtml(e.designation || 'Staff')}</td>
        <td><span class="badge badge-neutral">Standard Shift (8h)</span></td>
        <td><span class="badge badge-success"><span class="badge-dot"></span>Active</span></td>
        <td>
          <div style="display: inline-flex; gap: 6px; align-items: center;">
            <button class="btn btn-primary" onclick="openPersonTimesheet('${escapeHtml(e.id)}')" style="padding: 4px 10px; font-size: 11px; display: inline-flex; align-items: center; gap: 4px;">
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/></svg>
              <span>Timesheet</span>
            </button>
            <button class="btn btn-secondary" onclick="handleEditEmployee('${escapeHtml(e.id)}', '${escapeHtml(fmtPersonName(e.name))}', '${escapeHtml(e.department || '')}', '${escapeHtml(e.designation || '')}')" style="padding: 4px 10px; font-size: 11px;">Edit Profile</button>
            <button class="btn btn-secondary" onclick="handleChangeEmployeePassword('${escapeHtml(e.id)}', '${escapeHtml(fmtPersonName(e.name))}')" style="padding: 4px 10px; font-size: 11px;">${(Number(e.password_reset_enabled) === 1 && e.password_reset_expires_at && new Date(e.password_reset_expires_at).getTime() > Date.now()) ? 'Reset Enabled' : 'Reset Password'}</button>
            <button class="btn btn-danger" onclick="handleDeleteEmployee('${escapeHtml(e.id)}', '${escapeHtml(fmtPersonName(e.name))}')" style="padding: 4px 10px; font-size: 11px;">Delete</button>
          </div>
        </td>
      </tr>
    `).join('');
}

async function loadEmployees() {
  if (!currentEmployerSession) return;
  initEmployeeFilterListeners();

  try {
    const res = await adminFetch(`/api/employees?employer_id=${currentEmployerSession.employer_id}`);
    const data = await res.json();
    if (!data.success) return;

    cachedEmployeesList = data.employees || [];
    populateEmployeeFilterOptions(cachedEmployeesList);
    applyEmployeeFilters();
  } catch (err) {
    console.error('Error loading employees:', err);
  }
}

/**
 * Delete Attendance Record Handler
 */
window.handleDeleteAttendance = async function(recordId, employeeName) {
  if (!recordId) return;

  await showConfirmModal({
    title: 'Delete Attendance Record',
    message: 'Are you sure you want to permanently delete this attendance record? This will delete the check-in and checkout timestamps, geofence logs, break records, and uploaded photos.',
    itemDetails: `${employeeName || 'Staff Member'} · Record #${recordId}`,
    confirmText: 'Delete Record',
    cancelText: 'Keep Record',
    loadingText: 'Deleting Record...',
    variant: 'danger',
    onConfirm: async () => {
      const res = await adminFetch(`/api/admin/attendance/${encodeURIComponent(recordId)}`, {
        method: 'DELETE'
      });
      const data = await res.json();
      if (!data.success) {
        throw new Error(data.error || 'Server error deleting attendance record');
      }

      // Close drawer if open
      closeAttendanceDrawer();

      // Optimistically remove table row immediately
      const row = document.getElementById(`att-row-${recordId}`);
      if (row) row.remove();

      // Update in-memory cache if available
      if (typeof cachedAttendanceRecords !== 'undefined' && Array.isArray(cachedAttendanceRecords)) {
        cachedAttendanceRecords = cachedAttendanceRecords.filter(r => r.id !== recordId);
        applyAttendanceFilters();
      }

      // Reload list and refresh dashboard metrics
      await loadAttendanceRecords();
      loadDashboardData();
    }
  });
};

/**
 * Delete Employee Handler
 */
window.handleDeleteEmployee = async function(empId, empName) {
  if (!empId) return;

  await showConfirmModal({
    title: 'Delete Employee Profile',
    message: 'Are you sure you want to delete this employee? This will permanently delete their profile, attendance logs, leave records, and active sessions.',
    itemDetails: `${empName || 'Employee'} · ID: ${empId}`,
    confirmText: 'Delete Employee',
    cancelText: 'Keep Employee',
    loadingText: 'Deleting Employee...',
    variant: 'danger',
    requireTypedConfirmation: 'delete',
    typedConfirmationPrompt: 'Type "delete" to permanently confirm employee deletion:',
    onConfirm: async () => {
      const res = await adminFetch(`/api/employees/${encodeURIComponent(empId)}`, {
        method: 'DELETE'
      });
      const data = await res.json();
      if (!data.success) {
        throw new Error(data.error || 'Server error deleting employee');
      }

      // Optimistically remove table row immediately
      const row = document.getElementById(`emp-row-${empId}`);
      if (row) row.remove();

      // Reload list and refresh dashboard counts
      await loadEmployees();
      loadDashboardData();
    }
  });
};

/**
 * Edit Employee Handler
 */
let editEmployeeModalBound = false;

function closeEditEmployeeModal() {
  const modal = document.getElementById('editEmployeeModal');
  if (modal) {
    modal.classList.remove('active');
    modal.style.display = 'none';
  }
  const errEl = document.getElementById('editEmployeeError');
  if (errEl) errEl.style.display = 'none';
}

function populateEditEmpStateOptions(selectedState = '', selectedDistrict = '') {
  const stateEl = document.getElementById('editEmpState');
  const distEl = document.getElementById('editEmpDistrict');
  if (!stateEl || !distEl) return;

  const states = (typeof window.getAllIndianStates === 'function')
    ? window.getAllIndianStates()
    : (window.INDIA_STATES_DISTRICTS ? Object.keys(window.INDIA_STATES_DISTRICTS).sort() : []);

  const canonicalState = (typeof window.normalizeIndianStateName === 'function' && selectedState)
    ? (window.normalizeIndianStateName(selectedState) || selectedState)
    : (selectedState || '');

  stateEl.innerHTML = '<option value="">Select State / UT</option>' +
    states.map((st) => `<option value="${escapeHtml(st)}">${escapeHtml(st)}</option>`).join('');

  if (canonicalState) {
    const match = states.find((st) => st.toLowerCase() === canonicalState.toLowerCase());
    stateEl.value = match || '';
  } else {
    stateEl.value = '';
  }

  populateEditEmpDistrictOptions(stateEl.value, selectedDistrict);
}

function populateEditEmpDistrictOptions(selectedState = '', selectedDistrict = '') {
  const distEl = document.getElementById('editEmpDistrict');
  if (!distEl) return;

  if (!selectedState) {
    distEl.innerHTML = '<option value="">Select State First</option>';
    distEl.disabled = true;
    return;
  }

  const districts = (typeof window.getDistrictsForIndianState === 'function')
    ? window.getDistrictsForIndianState(selectedState)
    : ((window.INDIA_STATES_DISTRICTS && window.INDIA_STATES_DISTRICTS[selectedState]) || []);

  distEl.innerHTML = '<option value="">Select District</option>' +
    districts.map((d) => `<option value="${escapeHtml(d)}">${escapeHtml(d)}</option>`).join('');
  distEl.disabled = districts.length === 0;

  if (selectedDistrict) {
    const match = districts.find((d) => d.toLowerCase() === String(selectedDistrict).trim().toLowerCase());
    distEl.value = match || '';
  } else {
    distEl.value = '';
  }
}

function bindEditEmployeeModal() {
  if (editEmployeeModalBound) return;
  editEmployeeModalBound = true;

  const modal = document.getElementById('editEmployeeModal');
  const form = document.getElementById('editEmployeeForm');
  const btnClose = document.getElementById('btnCloseEditEmployeeModal');
  const btnCancel = document.getElementById('btnCancelEditEmployee');
  const stateSelect = document.getElementById('editEmpState');
  const centralChk = document.getElementById('editEmpCentralTeam');

  if (stateSelect) {
    stateSelect.addEventListener('change', () => {
      populateEditEmpDistrictOptions(stateSelect.value, '');
    });
  }
  if (centralChk) {
    centralChk.addEventListener('change', () => {
      syncEditEmpCentralTeamState(centralChk.checked);
    });
  }

  if (btnClose) btnClose.addEventListener('click', closeEditEmployeeModal);
  if (btnCancel) btnCancel.addEventListener('click', closeEditEmployeeModal);
  if (modal) {
    modal.addEventListener('click', (e) => {
      if (e.target === modal) closeEditEmployeeModal();
    });
  }
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && modal && modal.style.display === 'flex') {
      closeEditEmployeeModal();
    }
  });

  if (form) {
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const errEl = document.getElementById('editEmployeeError');
      const saveBtn = document.getElementById('btnSaveEditEmployee');
      if (errEl) errEl.style.display = 'none';

      const empId = document.getElementById('editEmpId').value.trim();
      const payload = {
        name: document.getElementById('editEmpName').value.trim(),
        department: document.getElementById('editEmpDept').value.trim(),
        designation: document.getElementById('editEmpDesig').value.trim()
      };

      const isCentral = Boolean(document.getElementById('editEmpCentralTeam')?.checked);
      payload.is_central_team = isCentral;

      if (!isCentral) {
        const stateVal = document.getElementById('editEmpState').value.trim();
        const districtVal = document.getElementById('editEmpDistrict').value.trim();
        if (stateVal || districtVal) {
          payload.state = stateVal;
          payload.district = districtVal;
        }
      }

      const newPass = document.getElementById('editEmpPassword').value.trim();
      if (newPass) {
        payload.password = newPass;
      }

      const origText = saveBtn ? saveBtn.textContent : 'Save Changes';
      if (saveBtn) {
        saveBtn.disabled = true;
        saveBtn.textContent = 'Saving...';
      }

      try {
        const res = await adminFetch(`/api/employees/${encodeURIComponent(empId)}`, {
          method: 'PUT',
          body: JSON.stringify(payload)
        });
        const data = await res.json().catch(() => ({ success: false, error: 'Server error' }));
        if (!res.ok || !data.success) {
          if (errEl) {
            errEl.textContent = data.error || 'Update failed.';
            errEl.style.display = 'block';
          }
          return;
        }
        closeEditEmployeeModal();
        await loadEmployees();
      } catch (err) {
        if (errEl) {
          errEl.textContent = `Error updating employee: ${err.message}`;
          errEl.style.display = 'block';
        }
      } finally {
        if (saveBtn) {
          saveBtn.disabled = false;
          saveBtn.textContent = origText;
        }
      }
    });
  }
}

function syncEditEmpCentralTeamState(isCentral) {
  const stateEl = document.getElementById('editEmpState');
  const distEl = document.getElementById('editEmpDistrict');
  if (stateEl) {
    stateEl.disabled = Boolean(isCentral);
    stateEl.style.opacity = isCentral ? '0.6' : '1';
  }
  if (distEl) {
    distEl.disabled = Boolean(isCentral) || distEl.options.length <= 1;
    distEl.style.opacity = isCentral ? '0.6' : '1';
  }
}

window.handleEditEmployee = function(empId, currentName, currentDept, currentDesig) {
  bindEditEmployeeModal();

  const cached = Array.isArray(cachedEmployeesList)
    ? cachedEmployeesList.find((item) => item.id === empId)
    : null;

  const isCentral = Boolean(
    cached && (
      String(cached.state || '').trim().toLowerCase() === 'central team' ||
      String(cached.team_name || '').trim().toLowerCase() === 'central team'
    )
  );

  document.getElementById('editEmpId').value = empId || '';
  document.getElementById('editEmpIdBadge').textContent = empId || '';
  document.getElementById('editEmpName').value = fmtPersonName(currentName || (cached && cached.name) || '');
  document.getElementById('editEmpDept').value = currentDept || (cached && cached.department) || 'CDER';
  document.getElementById('editEmpDesig').value = currentDesig || (cached && cached.designation) || '';
  const centralChk = document.getElementById('editEmpCentralTeam');
  if (centralChk) centralChk.checked = isCentral;
  populateEditEmpStateOptions(isCentral ? '' : ((cached && cached.state) || ''), isCentral ? '' : ((cached && cached.district) || ''));
  syncEditEmpCentralTeamState(isCentral);
  document.getElementById('editEmpPassword').value = '';

  const errEl = document.getElementById('editEmployeeError');
  if (errEl) errEl.style.display = 'none';

  const modal = document.getElementById('editEmployeeModal');
  if (modal) {
    modal.style.display = 'flex';
    modal.classList.add('active');
    setTimeout(() => document.getElementById('editEmpName')?.focus(), 50);
  }
};

/**
 * Reset Employee Password Access Handler (Admin Level — JWT One-Time Reset Flow)
 */
window.handleChangeEmployeePassword = async function(empId, currentName) {
  await showConfirmModal({
    title: 'Enable Password Reset Access',
    message: `Allow ${currentName || 'this employee'} to set a new password using "Forgot Password" on the login page? For security, this grants one-time reset access valid for 24 hours and signs out their current session.`,
    itemDetails: `${currentName || 'Employee'} (${empId})`,
    confirmText: 'Enable Reset Access',
    cancelText: 'Cancel',
    loadingText: 'Enabling...',
    variant: 'warning',
    onConfirm: async () => {
      const res = await adminFetch(`/api/admin/employees/${encodeURIComponent(empId)}/enable-password-reset`, {
        method: 'POST'
      });
      const data = await res.json().catch(() => ({ success: false, error: 'Server error' }));
      if (!res.ok || !data.success) {
        throw new Error(data.error || 'Failed to enable password reset access.');
      }
      await loadEmployees();
      alert(data.message || `Password reset access enabled for ${currentName} (${empId}).`);
    }
  });
};

/**
 * Settings & Organization
 */
async function loadSettings() {
  if (!currentEmployerSession) return;

  try {
    const res = await adminFetch(`/api/admin/settings?employer_id=${currentEmployerSession.employer_id}`);
    const data = await res.json();
    if (!data.success || !data.settings) return;

    const s = data.settings;
    document.getElementById('settingOfficeName').value = s.office_name;
    document.getElementById('settingOfficeLat').value = s.office_lat;
    document.getElementById('settingOfficeLng').value = s.office_lng;
    document.getElementById('settingGeofenceRadius').value = s.geofence_radius_m;
    document.getElementById('settingMaxAccuracy').value = s.max_gps_accuracy_m;
    document.getElementById('settingGeofencePolicy').value = s.geofence_policy;
    document.getElementById('settingShiftHours').value = s.shift_hours;
    document.getElementById('settingTimezone').value = s.timezone;
    loadGeofences();
    loadAdmin2faStatus();
  } catch (err) {
    console.error('Error loading settings:', err);
  }
}

async function handleSettingsSubmit(e) {
  e.preventDefault();
  if (!currentEmployerSession) return;

  const feedback = document.getElementById('saveSettingsFeedback');
  feedback.style.display = 'none';

  const payload = {
    office_name: document.getElementById('settingOfficeName').value,
    office_lat: parseFloat(document.getElementById('settingOfficeLat').value),
    office_lng: parseFloat(document.getElementById('settingOfficeLng').value),
    geofence_radius_m: parseFloat(document.getElementById('settingGeofenceRadius').value),
    max_gps_accuracy_m: parseFloat(document.getElementById('settingMaxAccuracy').value),
    geofence_policy: document.getElementById('settingGeofencePolicy').value,
    shift_hours: parseFloat(document.getElementById('settingShiftHours').value),
    timezone: document.getElementById('settingTimezone').value
  };

  try {
    const res = await adminFetch('/api/admin/settings', {
      method: 'POST',
      body: JSON.stringify(payload)
    });
    const data = await res.json();
    if (data.success) {
      feedback.style.display = 'inline';
      setTimeout(() => { feedback.style.display = 'none'; }, 4000);
      loadDashboardData();
    }
  } catch (err) {
    alert('Failed to save settings');
  }
}

/**
 * ---------------------------------------------------------------------------
 * Approved Workplace & Hotel Geofences Controller
 * ---------------------------------------------------------------------------
 */
let cachedGeofences = [];
let activeGeofenceFilter = 'ALL';
let geofenceMap = null;
let geofenceMarker = null;
let geofenceCircle = null;

function initGeofenceControls() {
  const btnOpen = document.getElementById('btnOpenAddGeofence');
  if (btnOpen) btnOpen.addEventListener('click', () => openGeofenceModal());

  const btnClose = document.getElementById('btnCloseGeofenceModal');
  if (btnClose) btnClose.addEventListener('click', closeGeofenceModal);

  const btnCancel = document.getElementById('btnCancelGeofence');
  if (btnCancel) btnCancel.addEventListener('click', closeGeofenceModal);

  const form = document.getElementById('geofenceForm');
  if (form) form.addEventListener('submit', handleGeofenceSubmit);

  const filterBtns = document.querySelectorAll('.gf-filter-btn');
  filterBtns.forEach(btn => {
    btn.addEventListener('click', () => {
      filterBtns.forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      activeGeofenceFilter = btn.getAttribute('data-filter') || 'ALL';
      renderGeofencesTable();
    });
  });

  const gfStateEl = document.getElementById('gfFilterState');
  const gfDistEl = document.getElementById('gfFilterDistrict');
  const gfResetBtn = document.getElementById('btnResetGfFilters');
  if (gfStateEl) {
    gfStateEl.addEventListener('change', () => {
      populateGeofenceDistrictOptions(gfStateEl.value);
      renderGeofencesTable();
    });
  }
  if (gfDistEl) {
    gfDistEl.addEventListener('change', () => renderGeofencesTable());
  }
  if (gfResetBtn) {
    gfResetBtn.addEventListener('click', () => {
      if (gfStateEl) gfStateEl.value = 'ALL';
      populateGeofenceDistrictOptions('ALL');
      activeGeofenceFilter = 'ALL';
      filterBtns.forEach(b => b.classList.toggle('active', b.getAttribute('data-filter') === 'ALL'));
      renderGeofencesTable();
    });
  }

  ['gfLat', 'gfLng', 'gfRadius'].forEach(id => {
    const el = document.getElementById(id);
    if (el) {
      el.addEventListener('input', () => {
        const lat = parseFloat(document.getElementById('gfLat').value);
        const lng = parseFloat(document.getElementById('gfLng').value);
        const radius = parseFloat(document.getElementById('gfRadius').value) || 150;
        if (!isNaN(lat) && !isNaN(lng)) {
          previewGeofenceOnMap(lat, lng, radius, document.getElementById('gfName').value || 'Current Geofence');
        }
      });
    }
  });
}

function initGeofenceMap(lat = 28.5672, lng = 77.2100, radius = 150) {
  const container = document.getElementById('geofenceMapPreview');
  if (!container || typeof L === 'undefined') return;

  if (!geofenceMap) {
    geofenceMap = L.map('geofenceMapPreview').setView([lat, lng], 15);
    L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
      attribution: '© OpenStreetMap contributors',
      maxZoom: 19
    }).addTo(geofenceMap);

    geofenceMarker = L.marker([lat, lng]).addTo(geofenceMap);
    geofenceCircle = L.circle([lat, lng], {
      color: '#4f46e5',
      fillColor: '#818cf8',
      fillOpacity: 0.25,
      radius: radius
    }).addTo(geofenceMap);
  } else {
    geofenceMap.invalidateSize();
    geofenceMarker.setLatLng([lat, lng]);
    geofenceCircle.setLatLng([lat, lng]);
    geofenceCircle.setRadius(radius);
    geofenceMap.setView([lat, lng], 15);
  }
}

function previewGeofenceOnMap(lat, lng, radius = 150, name = '') {
  if (isNaN(lat) || isNaN(lng)) return;
  initGeofenceMap(lat, lng, radius);
  if (geofenceMap) {
    setTimeout(() => {
      geofenceMap.invalidateSize();
      geofenceMarker.setLatLng([lat, lng]);
      geofenceCircle.setLatLng([lat, lng]);
      geofenceCircle.setRadius(radius);
      geofenceMap.setView([lat, lng], 15);
      if (name) {
        geofenceMarker.bindPopup(`<b>${escapeHtml(name)}</b><br>Radius: ${radius}m`).openPopup();
      }
      const label = document.getElementById('mapPreviewLabel');
      if (label) label.textContent = `Viewing: ${name} (${radius}m radius)`;
    }, 50);
  }
}

async function loadGeofences() {
  if (!currentEmployerSession) return;
  const tbody = document.getElementById('geofencesTableBody');
  if (!tbody) return;

  try {
    const res = await adminFetch(`/api/admin/geofences?employer_id=${encodeURIComponent(currentEmployerSession.employer_id)}`);
    const data = await res.json();
    if (!data.success) {
      tbody.innerHTML = `<tr><td colspan="6" style="text-align: center; color: var(--color-danger); padding: 20px;">Failed to load geofences: ${escapeHtml(data.error || 'Server error')}</td></tr>`;
      return;
    }

    cachedGeofences = data.geofences || [];

    if (cachedGeofences.length === 0 && data.organization && data.organization.office_lat != null) {
      cachedGeofences.push({
        id: 'primary-office-baseline',
        isPrimaryOffice: true,
        name: data.organization.office_name || 'Primary Office Base',
        geofence_type: 'WORKPLACE',
        latitude: data.organization.office_lat,
        longitude: data.organization.office_lng,
        radius_meters: data.organization.geofence_radius_m || 100,
        policy: data.organization.geofence_policy || 'ALLOW_WITH_FLAG',
        address: 'Default Organization Workplace Coordinates',
        state: 'Delhi',
        district: 'New Delhi'
      });
    }

    populateGeofenceFilterOptions(cachedGeofences);
    renderGeofencesTable();

    if (cachedGeofences.length > 0) {
      const first = cachedGeofences[0];
      previewGeofenceOnMap(parseFloat(first.latitude), parseFloat(first.longitude), parseFloat(first.radius_meters || 150), first.name);
    }
  } catch (err) {
    console.error('Failed to load geofences:', err);
    tbody.innerHTML = `<tr><td colspan="6" style="text-align: center; color: var(--color-danger); padding: 20px;">Error loading geofences: ${escapeHtml(err.message)}</td></tr>`;
  }
}

function populateGeofenceFilterOptions(geofences) {
  const stateEl = document.getElementById('gfFilterState');
  if (!stateEl) return;
  const prev = stateEl.value || 'ALL';
  const states = Array.from(new Set(geofences.map(g => String(g.state || '').trim()).filter(Boolean))).sort((a, b) => a.localeCompare(b));
  stateEl.innerHTML = `<option value="ALL">All States / UTs</option>` + states.map(s => `<option value="${escapeHtml(s)}">${escapeHtml(s)}</option>`).join('');
  if (states.includes(prev)) stateEl.value = prev;
  populateGeofenceDistrictOptions(stateEl.value || 'ALL');
}

function populateGeofenceDistrictOptions(selectedState) {
  const distEl = document.getElementById('gfFilterDistrict');
  if (!distEl) return;
  const prev = distEl.value || 'ALL';
  const pool = (!selectedState || selectedState === 'ALL')
    ? cachedGeofences
    : cachedGeofences.filter(g => String(g.state || '').trim().toLowerCase() === selectedState.toLowerCase());
  const districts = Array.from(new Set(pool.map(g => String(g.district || '').trim()).filter(Boolean))).sort((a, b) => a.localeCompare(b));
  distEl.innerHTML = `<option value="ALL">All Districts</option>` + districts.map(d => `<option value="${escapeHtml(d)}">${escapeHtml(d)}</option>`).join('');
  distEl.disabled = districts.length === 0;
  if (districts.includes(prev)) distEl.value = prev;
}

function renderGeofencesTable() {
  const tbody = document.getElementById('geofencesTableBody');
  if (!tbody) return;

  const selectedState = document.getElementById('gfFilterState')?.value || 'ALL';
  const selectedDist = document.getElementById('gfFilterDistrict')?.value || 'ALL';

  let list = cachedGeofences;
  if (activeGeofenceFilter !== 'ALL') {
    list = list.filter(g => String(g.geofence_type).toUpperCase() === activeGeofenceFilter);
  }
  if (selectedState !== 'ALL') {
    list = list.filter(g => String(g.state || '').trim().toLowerCase() === selectedState.toLowerCase());
  }
  if (selectedDist !== 'ALL') {
    list = list.filter(g => String(g.district || '').trim().toLowerCase() === selectedDist.toLowerCase());
  }

  if (list.length === 0) {
    tbody.innerHTML = `<tr><td colspan="7" style="text-align: center; color: var(--color-text-muted); padding: 24px;">No geofences match the selected filters. Click "Add Approved Geofence" to register one.</td></tr>`;
    return;
  }

  tbody.innerHTML = list.map(g => {
    const lat = parseFloat(g.latitude);
    const lng = parseFloat(g.longitude);
    const radius = parseFloat(g.radius_meters || 150);
    const gType = String(g.geofence_type).toUpperCase();
    const regionLabel = [g.district, g.state].filter(Boolean).join(', ') || '-';
    const typeBadge = gType === 'HOTEL'
      ? `<span class="badge" style="background: rgba(245, 158, 11, 0.15); color: #d97706; font-weight: 600;">HOTEL</span>`
      : gType === 'DISTRICT'
        ? `<span class="badge" style="background: rgba(99, 102, 241, 0.14); color: #4338ca; font-weight: 600;">DISTRICT</span>`
        : gType === 'CENTRAL_TEAM'
          ? `<span class="badge" style="background: rgba(16, 185, 129, 0.14); color: #047857; font-weight: 600;">CENTRAL TEAM</span>`
          : `<span class="badge" style="background: rgba(59, 130, 246, 0.15); color: #2563eb; font-weight: 600;">WORKPLACE</span>`;

    const isStrict = g.policy === 'STRICT_BLOCK';
    const policyBadge = isStrict
      ? `<span class="badge badge-danger" style="white-space: nowrap;">Strict Block</span>`
      : `<span class="badge badge-warning" style="white-space: nowrap;">Allow &amp; Flag</span>`;

    return `
      <tr>
        <td style="min-width: 200px;">
          <div style="font-weight: 600; color: var(--color-text-primary); line-height: 1.3;">${escapeHtml(g.name)}</div>
          ${g.address ? `<div style="font-size: 11px; color: var(--color-text-muted); margin-top: 2px; line-height: 1.3;">${escapeHtml(g.address)}</div>` : ''}
          ${g.isPrimaryOffice ? `<span style="display: inline-block; margin-top: 3px; font-size: 10px; background: var(--color-surface-subtle); padding: 2px 6px; border-radius: 4px; color: var(--color-text-tertiary);">Primary Base</span>` : ''}
        </td>
        <td style="font-size: 12px; color: var(--color-text-secondary); white-space: nowrap;">${escapeHtml(regionLabel)}</td>
        <td style="white-space: nowrap;">${typeBadge}</td>
        <td style="font-family: var(--font-mono); font-size: 12px; white-space: nowrap;">${lat.toFixed(4)}°N, ${lng.toFixed(4)}°E</td>
        <td style="white-space: nowrap;"><span style="font-weight: 500;">${Math.round(radius)}m</span></td>
        <td style="white-space: nowrap;">${policyBadge}</td>
        <td style="text-align: right; white-space: nowrap;">
          <div style="display: inline-flex; gap: 6px; align-items: center;">
            <button type="button" class="btn btn-secondary btn-sm" onclick="previewGeofenceOnMap(${lat}, ${lng}, ${radius}, '${escapeHtml(g.name)}')">Preview</button>
            ${!g.isPrimaryOffice ? `
              <button type="button" class="btn btn-secondary btn-sm" onclick="openGeofenceModal('${g.id}')">Edit</button>
              <button type="button" class="btn btn-danger btn-sm" onclick="handleDeleteGeofence('${g.id}', '${escapeHtml(g.name)}')">Delete</button>
            ` : ''}
          </div>
        </td>
      </tr>
    `;
  }).join('');
}

function openGeofenceModal(geofenceId = null) {
  const modal = document.getElementById('geofenceModal');
  const title = document.getElementById('geofenceModalTitle');
  const form = document.getElementById('geofenceForm');
  if (!modal || !form) return;

  form.reset();
  document.getElementById('geofenceId').value = '';

  if (geofenceId) {
    const gf = cachedGeofences.find(g => g.id === geofenceId);
    if (gf) {
      title.textContent = 'Edit Approved Geofence';
      document.getElementById('geofenceId').value = gf.id;
      document.getElementById('gfName').value = gf.name || '';
      document.getElementById('gfType').value = gf.geofence_type || 'WORKPLACE';
      document.getElementById('gfPolicy').value = gf.policy || 'ALLOW_WITH_FLAG';
      document.getElementById('gfLat').value = gf.latitude;
      document.getElementById('gfLng').value = gf.longitude;
      document.getElementById('gfRadius').value = gf.radius_meters || 150;
      document.getElementById('gfState').value = gf.state || '';
      document.getElementById('gfDistrict').value = gf.district || '';
      document.getElementById('gfAddress').value = gf.address || '';
    }
  } else {
    title.textContent = 'Add Approved Geofence';
    const defaultLat = document.getElementById('settingOfficeLat')?.value || '28.5672';
    const defaultLng = document.getElementById('settingOfficeLng')?.value || '77.2100';
    document.getElementById('gfLat').value = defaultLat;
    document.getElementById('gfLng').value = defaultLng;
    document.getElementById('gfRadius').value = '150';
  }

  modal.style.display = 'flex';
}

function closeGeofenceModal() {
  const modal = document.getElementById('geofenceModal');
  if (modal) modal.style.display = 'none';
}

async function handleGeofenceSubmit(e) {
  e.preventDefault();
  if (!currentEmployerSession) return;

  const id = document.getElementById('geofenceId').value;
  const payload = {
    name: document.getElementById('gfName').value.trim(),
    geofence_type: document.getElementById('gfType').value,
    policy: document.getElementById('gfPolicy').value,
    latitude: parseFloat(document.getElementById('gfLat').value),
    longitude: parseFloat(document.getElementById('gfLng').value),
    radius_meters: parseFloat(document.getElementById('gfRadius').value),
    state: (document.getElementById('gfState')?.value || '').trim(),
    district: (document.getElementById('gfDistrict')?.value || '').trim(),
    address: document.getElementById('gfAddress').value.trim()
  };

  const btnSave = document.getElementById('btnSaveGeofence');
  if (btnSave) {
    btnSave.disabled = true;
    btnSave.textContent = 'Saving...';
  }

  try {
    const url = id ? `/api/admin/geofences/${encodeURIComponent(id)}` : '/api/admin/geofences';
    const method = id ? 'PUT' : 'POST';

    const res = await adminFetch(url, {
      method,
      body: JSON.stringify(payload)
    });
    const data = await res.json();

    if (!res.ok || !data.success) {
      alert(`Error saving geofence: ${data.error || 'Failed to save'}`);
      return;
    }

    closeGeofenceModal();
    await loadGeofences();
    previewGeofenceOnMap(payload.latitude, payload.longitude, payload.radius_meters, payload.name);
  } catch (err) {
    alert(`Request error: ${err.message}`);
  } finally {
    if (btnSave) {
      btnSave.disabled = false;
      btnSave.textContent = 'Save Geofence';
    }
  }
}

async function handleDeleteGeofence(id, name) {
  await showConfirmModal({
    title: 'Delete Approved Geofence',
    message: 'Are you sure you want to delete this geofence? Employees checking in at this location will no longer be verified against this perimeter.',
    itemDetails: `Geofence: ${name || id}`,
    confirmText: 'Delete Geofence',
    cancelText: 'Cancel',
    loadingText: 'Deleting...',
    variant: 'danger',
    onConfirm: async () => {
      const res = await adminFetch(`/api/admin/geofences/${encodeURIComponent(id)}`, {
        method: 'DELETE'
      });
      const data = await res.json();
      if (!res.ok || !data.success) {
        throw new Error(data.error || 'Failed to delete geofence');
      }
      await loadGeofences();
    }
  });
}

window.previewGeofenceOnMap = previewGeofenceOnMap;
window.openGeofenceModal = openGeofenceModal;
window.handleDeleteGeofence = handleDeleteGeofence;

/**
 * Security Audit Logs
 */
async function loadAuditLogs() {
  if (!currentEmployerSession) return;

  try {
    const res = await adminFetch(`/api/admin/audit-logs?employer_id=${currentEmployerSession.employer_id}&limit=50`);
    const data = await res.json();
    if (!data.success) return;

    const tbody = document.getElementById('auditTableBody');
    const logs = data.logs || [];

    if (logs.length === 0) {
      tbody.innerHTML = '<tr><td colspan="6" style="text-align:center; padding: 24px; color: var(--color-text-muted);">No audit logs found.</td></tr>';
      return;
    }

    tbody.innerHTML = logs.map(l => {
      const getStatusBadge = (status) => {
        if (status === 'SUCCESS') return '<span class="badge badge-success"><span class="badge-dot"></span>Success</span>';
        if (status === 'BLOCKED') return '<span class="badge badge-danger"><span class="badge-dot"></span>Blocked</span>';
        return '<span class="badge badge-warning"><span class="badge-dot"></span>Warning</span>';
      };

      return `
        <tr>
          <td style="font-family: var(--font-mono); font-size: 11px;">${new Date(l.timestamp).toISOString()}</td>
          <td><strong>${l.event_type}</strong></td>
          <td>${escapeHtml(l.employee_name ? fmtPersonName(l.employee_name) : (l.employee_id || 'System'))}</td>
          <td>${getStatusBadge(l.status)}</td>
          <td style="font-family: var(--font-mono); font-size: 11px; color: var(--color-text-muted);">${l.client_ip}</td>
          <td style="font-family: var(--font-mono); font-size: 11px; max-width: 320px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;" title="${l.details_json}">
            ${l.details_json || '—'}
          </td>
        </tr>
      `;
    }).join('');
  } catch (err) {
    console.error('Error fetching audit logs:', err);
  }
}

/**
 * REDCap Data Viewer
 */
async function loadRedcapData() {
  if (!currentEmployerSession) return;

  try {
    const res = await adminFetch(`/api/admin/redcap/records?employer_id=${currentEmployerSession.employer_id}`);
    const data = await res.json();
    if (!data.success) return;

    const tbody = document.getElementById('redcapRecordsBody');
    const records = data.records || [];

    if (records.length === 0) {
      tbody.innerHTML = '<tr><td colspan="6" style="text-align:center; padding: 24px; color: var(--color-text-muted); padding: 24px;">No records synced to REDCap for this employer yet.</td></tr>';
      return;
    }

    tbody.innerHTML = records.map(r => `
      <tr>
        <td style="font-family: var(--font-mono); font-size: 11px;">${r.attendance_record_id}</td>
        <td><strong>${r.employee_id}</strong></td>
        <td style="font-family: var(--font-mono); font-size: 11px;">${r.checkin_latitude || '—'}, ${r.checkin_longitude || '—'}</td>
        <td style="font-family: var(--font-mono); font-size: 11px;">${r.checkin_server_timestamp || '—'}</td>
        <td><strong>${r.net_working_seconds || '0'}s</strong></td>
        <td><span class="badge badge-success"><span class="badge-dot"></span>Synced</span></td>
      </tr>
    `).join('');
  } catch (err) {
    console.error('Error loading REDCap data:', err);
  }
}

/**
 * --- STATE & DISTRICT TEAMS & OPERATIONS MATRIX ---
 */

function initTerritoryAndTeamControls() {
  // 1. Setup cascade for team creation form
  const teamStateEl = document.getElementById('teamStateSelect');
  const teamDistEl = document.getElementById('teamDistrictSelect');
  if (teamStateEl && teamDistEl && window.setupStateDistrictCascade) {
    window.setupStateDistrictCascade(teamStateEl, teamDistEl, {
      allowAll: false,
      defaultStateText: 'Select State / UT',
      defaultDistrictText: 'Select District'
    });
  }

  // 2. Setup cascade for team list filtering
  const teamFilterStateEl = document.getElementById('teamFilterState');
  const teamFilterDistEl = document.getElementById('teamFilterDistrict');
  if (teamFilterStateEl && teamFilterDistEl && window.setupStateDistrictCascade) {
    window.setupStateDistrictCascade(teamFilterStateEl, teamFilterDistEl, {
      allowAll: true,
      defaultStateText: 'All States / UTs',
      defaultDistrictText: 'All Districts',
      onStateChange: () => filterTeamsTable(),
      onDistrictChange: () => filterTeamsTable()
    });
  }

  // 3. Setup cascade for attendance table filtering
  const attStateEl = document.getElementById('attendanceFilterState');
  const attDistEl = document.getElementById('attendanceFilterDistrict');
  if (attStateEl && attDistEl && window.setupStateDistrictCascade) {
    window.setupStateDistrictCascade(attStateEl, attDistEl, {
      allowAll: true,
      defaultStateText: 'All States / UTs',
      defaultDistrictText: 'All Districts',
      onStateChange: () => applyAttendanceFilters(),
      onDistrictChange: () => applyAttendanceFilters()
    });
  }

  // 4. Form submit listener
  const formTeam = document.getElementById('formCreateTeam');
  if (formTeam) {
    formTeam.addEventListener('submit', handleCreateTeam);
  }
}

/**
 * Simultaneous Multi-State and District Operations Matrix
 */
async function loadMultiStateMatrix() {
  if (!currentEmployerSession) return;
  const badge = document.getElementById('badgeActiveStatesCount');
  const container = document.getElementById('containerStateMatrix');
  if (!container) return;

  try {
    const res = await adminFetch(`/api/admin/attendance/matrix?employer_id=${currentEmployerSession.employer_id}`);
    const data = await res.json();
    if (!data.success || !data.matrix) return;

    const m = data.matrix;
    if (badge) {
      badge.textContent = `${m.total_states_active} State${m.total_states_active === 1 ? '' : 's'} Active Today`;
      badge.className = `badge ${m.total_states_active > 0 ? 'badge-success' : 'badge-neutral'}`;
    }

    if (!m.states || m.states.length === 0) {
      container.innerHTML = `<div style="grid-column: 1 / -1; text-align: center; color: var(--color-text-muted); padding: 24px;">No regional territories configured yet.</div>`;
      return;
    }

    container.innerHTML = m.states.map(s => {
      const isStateActive = s.total_active > 0;
      return `
        <div class="state-matrix-card">
          <div class="state-matrix-header">
            <div class="state-matrix-title">
              <span class="ui-icon ui-icon-xs">${window.Icons ? window.Icons.raw('landmark') : ''}</span>
              <span>${s.state}</span>
            </div>
            <span class="state-matrix-badge ${isStateActive ? 'badge-success' : 'badge-neutral'}">
              ${isStateActive ? `<span class="badge-dot" style="background: #10b981; margin-right: 4px;"></span><span>${s.total_active} Active</span>` : `<span>${s.total_records} Records</span>`}
            </span>
          </div>

          <div class="district-pill-list">
            ${s.districts.map(d => {
              const hasActive = d.active > 0 || d.on_break > 0;
              return `
                <div class="district-pill-item" onclick="filterByDistrict('${s.state}', '${d.district}')" title="Filter attendance for ${d.district}, ${s.state}">
                  <div class="district-pill-name" style="display: flex; align-items: center;">
                    <span class="badge-dot" style="background: ${hasActive ? '#10b981' : '#94a3b8'}; margin-right: 6px; display: inline-block; flex-shrink: 0;"></span>
                    <span>${d.district}</span>
                  </div>
                  <div class="district-pill-stat">
                    ${d.active} working · ${d.completed} done
                  </div>
                </div>
                ${d.teams && d.teams.length > 0 ? `
                  <div style="display: flex; flex-wrap: wrap; gap: 4px; padding: 2px 4px 6px;">
                    ${d.teams.map(t => `<span class="team-chip-tag" onclick="filterByTeam('${t.id}')" style="cursor: pointer; display: inline-flex; align-items: center; gap: 4px;" title="Filter by ${t.name}"><span class="ui-icon ui-icon-xs">${window.Icons ? window.Icons.raw('users') : ''}</span><span>${t.name}</span></span>`).join('')}
                  </div>
                ` : ''}
              `;
            }).join('')}
          </div>
        </div>
      `;
    }).join('');
  } catch (err) {
    console.error('Error loading state matrix:', err);
  }
}

/**
 * Filter attendance table by clicking on a District pill
 */
function filterByDistrict(state, district) {
  switchView('viewAttendance');
  const stateSelect = document.getElementById('attendanceFilterState');
  const distSelect = document.getElementById('attendanceFilterDistrict');
  if (stateSelect && distSelect) {
    stateSelect.value = state;
    distSelect.innerHTML = '';
    const optAll = document.createElement('option');
    optAll.value = 'ALL';
    optAll.textContent = 'All Districts';
    distSelect.appendChild(optAll);

    const districts = window.getDistrictsForIndianState(state);
    districts.forEach(d => {
      const opt = document.createElement('option');
      opt.value = d;
      opt.textContent = d;
      if (d.toLowerCase() === district.toLowerCase()) opt.selected = true;
      distSelect.appendChild(opt);
    });
    distSelect.disabled = false;
    applyAttendanceFilters();
  }
}

/**
 * Filter attendance table by Team ID
 */
function filterByTeam(teamId) {
  switchView('viewAttendance');
  const teamSelect = document.getElementById('attendanceFilterTeam');
  if (teamSelect) {
    teamSelect.value = teamId;
    applyAttendanceFilters();
  }
}

window.filterByDistrict = filterByDistrict;
window.filterByTeam = filterByTeam;

/**
 * Teams Directory View
 */
async function loadTeamsView() {
  if (!currentEmployerSession) return;
  try {
    const res = await adminFetch(`/api/teams?employer_id=${currentEmployerSession.employer_id}`);
    const data = await res.json();
    if (!data.success) return;

    cachedTeams = data.teams || [];
    renderTeamsTable(cachedTeams);
    populateTeamFilterDropdown(cachedTeams);
  } catch (err) {
    console.error('Error loading teams:', err);
  }
}

function renderTeamsTable(teams) {
  const tbody = document.getElementById('teamsTableBody');
  const label = document.getElementById('teamCountLabel');
  if (label) label.textContent = `Showing ${teams.length} teams`;

  if (!tbody) return;

  if (teams.length === 0) {
    tbody.innerHTML = `<tr><td colspan="6" style="text-align: center; color: var(--color-text-muted); padding: 32px;">No regional teams found.</td></tr>`;
    return;
  }

  tbody.innerHTML = teams.map(t => {
    return `
      <tr>
        <td>
          <div style="font-weight: 600; color: var(--color-text-primary); font-size: 13px;">${t.name}</div>
          <div style="font-size: 11px; color: var(--color-text-muted);">${t.description || 'Regional field & operations unit'}</div>
        </td>
        <td><span class="badge badge-neutral" style="font-size: 11px; display: inline-flex; align-items: center; gap: 4px;"><span class="ui-icon ui-icon-xs">${window.Icons ? window.Icons.raw('landmark') : ''}</span><span>${t.state}</span></span></td>
        <td><span style="font-weight: 500; font-size: 12px;">${t.district}</span></td>
        <td style="font-family: var(--font-mono); font-weight: 600;">${t.member_count} member${t.member_count === 1 ? '' : 's'}</td>
        <td>
          <span class="badge ${t.active_attendance_count > 0 ? 'badge-success' : 'badge-neutral'}">
            ${t.active_attendance_count > 0 ? `<span class="badge-dot" style="background: #10b981; margin-right: 4px;"></span><span>${t.active_attendance_count} Active</span>` : '0 Active'}
          </span>
        </td>
        <td>
          <button class="btn btn-secondary" style="padding: 3px 8px; font-size: 11px; display: inline-flex; align-items: center; gap: 4px;" onclick="filterByTeam('${t.id}')">
            <span>View Attendance</span>
            <span class="ui-icon ui-icon-xs">${window.Icons ? window.Icons.raw('arrowRight') : ''}</span>
          </button>
        </td>
      </tr>
    `;
  }).join('');
}

function filterTeamsTable() {
  const stateVal = (document.getElementById('teamFilterState') || {}).value || 'ALL';
  const distVal = (document.getElementById('teamFilterDistrict') || {}).value || 'ALL';

  const filtered = cachedTeams.filter(t => {
    const matchState = stateVal === 'ALL' || t.state === stateVal;
    const matchDist = distVal === 'ALL' || t.district === distVal;
    return matchState && matchDist;
  });

  renderTeamsTable(filtered);
}

function populateTeamFilterDropdown(teams) {
  const select = document.getElementById('attendanceFilterTeam');
  if (!select) return;

  const currentVal = select.value;
  select.innerHTML = '<option value="ALL">All Teams</option>';

  teams.forEach(t => {
    const opt = document.createElement('option');
    opt.value = t.id;
    opt.textContent = `${t.name} (${t.district})`;
    if (currentVal === t.id) opt.selected = true;
    select.appendChild(opt);
  });
}

async function handleCreateTeam(e) {
  e.preventDefault();
  if (!currentEmployerSession) return;

  const state = document.getElementById('teamStateSelect').value;
  const district = document.getElementById('teamDistrictSelect').value;
  const name = document.getElementById('teamNameInput').value;
  const description = document.getElementById('teamDescInput').value;
  const btn = document.getElementById('btnSubmitCreateTeam');

  if (!state || !district || !name) {
    alert('Please select both State, District and provide a Team Name.');
    return;
  }

  btn.disabled = true;
  btn.textContent = 'Creating Team...';

  try {
    const res = await adminFetch('/api/teams', {
      method: 'POST',
      body: JSON.stringify({
        employer_id: currentEmployerSession.employer_id,
        state,
        district,
        name,
        description
      })
    });

    const data = await res.json();
    if (!data.success) {
      alert(`Failed to create team: ${data.error}`);
      return;
    }

    // Reset form
    document.getElementById('formCreateTeam').reset();
    const teamDistEl = document.getElementById('teamDistrictSelect');
    if (teamDistEl) {
      teamDistEl.innerHTML = '<option value="">Select State First</option>';
      teamDistEl.disabled = true;
    }

    // Reload teams and matrix
    await loadTeamsView();
    await loadMultiStateMatrix();
    alert(`Team "${name}" created successfully in ${district}, ${state}!`);
  } catch (err) {
    alert(`Error creating team: ${err.message}`);
  } finally {
    btn.disabled = false;
    btn.textContent = '+ Add Regional Team';
  }
}

/**
 * Photo Lightbox — opens full-resolution photo in a dark overlay.
 * Called from attendance table thumbnails (checkin & checkout photos).
 * @param {string} src  - Photo URL
 * @param {string} [label] - Optional label shown at bottom
 */
function openPhotoLightbox(src, label) {
  const overlay = document.getElementById('photoLightboxOverlay');
  const img     = document.getElementById('photoLightboxImg');
  const lbl     = document.getElementById('photoLightboxLabel');
  if (!overlay || !img) return;
  img.src = getAuthenticatedPhotoUrl(src);
  if (lbl) lbl.textContent = label || '';
  overlay.classList.add('active');
  document.body.style.overflow = 'hidden';
  overlay.onclick = (e) => { if (e.target === overlay) closePhotoLightbox(); };
}

function closePhotoLightbox() {
  const overlay = document.getElementById('photoLightboxOverlay');
  const img     = document.getElementById('photoLightboxImg');
  if (!overlay) return;
  overlay.classList.remove('active');
  document.body.style.overflow = '';
  if (img) img.src = '';
}

// Close lightbox on Escape key
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') closePhotoLightbox();
});

/**
 * ==========================================================================
 * Cumulative Individual Timesheet Feature
 * ==========================================================================
 */
let currentTimesheetEmpId = null;
let cachedTimesheetData = null;
let timesheetListenersBound = false;

async function loadTimesheetsView(preselectedEmpId) {
  if (!currentEmployerSession) return;

  const empSelect = document.getElementById('timesheetEmployeeSelect');
  if (!empSelect) return;

  // Bind controls once
  if (!timesheetListenersBound) {
    timesheetListenersBound = true;

    empSelect.addEventListener('change', (e) => {
      const selectedId = e.target.value;
      if (selectedId) {
        loadEmployeeTimesheet(selectedId);
      } else {
        const contentArea = document.getElementById('timesheetContentArea');
        const emptyPlaceholder = document.getElementById('timesheetEmptyPlaceholder');
        const btnExport = document.getElementById('btnExportIndividualTimesheetCsv');
        const btnPrint = document.getElementById('btnPrintTimesheet');
        if (contentArea) contentArea.style.display = 'none';
        if (emptyPlaceholder) emptyPlaceholder.style.display = 'block';
        if (btnExport) btnExport.disabled = true;
        if (btnPrint) btnPrint.disabled = true;
        currentTimesheetEmpId = null;
      }
    });

    const btnFilter = document.getElementById('btnApplyTimesheetFilter');
    if (btnFilter) {
      btnFilter.addEventListener('click', () => {
        if (currentTimesheetEmpId) {
          loadEmployeeTimesheet(currentTimesheetEmpId);
        }
      });
    }

    const btnExport = document.getElementById('btnExportIndividualTimesheetCsv');
    if (btnExport) {
      btnExport.addEventListener('click', () => {
        if (currentTimesheetEmpId) {
          exportPersonTimesheetCsv(currentTimesheetEmpId);
        }
      });
    }

    const searchInput = document.getElementById('tsSearchInput');
    if (searchInput) {
      searchInput.addEventListener('input', () => {
        applyTimesheetSearchFilter();
      });
    }
  }

  // Populate Employee Select Dropdown
  try {
    const res = await adminFetch(`/api/employees?employer_id=${currentEmployerSession.employer_id}`);
    const data = await res.json();
    if (data.success && Array.isArray(data.employees)) {
      const activeId = preselectedEmpId || currentTimesheetEmpId || empSelect.value;
      empSelect.innerHTML = '<option value="">-- Choose Field Worker / Employee --</option>' +
        data.employees.map(e => `
          <option value="${escapeHtml(e.id)}" ${e.id === activeId ? 'selected' : ''}>
            ${escapeHtml(fmtPersonName(e.name))} (${escapeHtml(e.id)}) · ${escapeHtml(e.department || 'CDER')}
          </option>
        `).join('');

      if (activeId) {
        empSelect.value = activeId;
        await loadEmployeeTimesheet(activeId);
      }
    }
  } catch (err) {
    console.error('Error loading employees for timesheet:', err);
  }
}

window.loadTimesheetsView = loadTimesheetsView;

window.openPersonTimesheet = function(empId) {
  if (!empId) return;
  currentTimesheetEmpId = empId;
  switchView('viewTimesheets', empId);

  const empSelect = document.getElementById('timesheetEmployeeSelect');
  if (empSelect) {
    empSelect.value = empId;
  }

  // Load and display this employee's timesheet immediately
  loadEmployeeTimesheet(empId);

  // Scroll smoothly to top of the timesheet section
  const timesheetPanel = document.getElementById('viewTimesheets');
  if (timesheetPanel) {
    timesheetPanel.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }
};

async function loadEmployeeTimesheet(empId) {
  if (!empId) return;
  currentTimesheetEmpId = empId;

  const contentArea = document.getElementById('timesheetContentArea');
  const emptyPlaceholder = document.getElementById('timesheetEmptyPlaceholder');
  const btnExport = document.getElementById('btnExportIndividualTimesheetCsv');
  const btnPrint = document.getElementById('btnPrintTimesheet');
  const tableBody = document.getElementById('tsTableBody');
  const empSelect = document.getElementById('timesheetEmployeeSelect');

  if (empSelect && empSelect.value !== empId) {
    empSelect.value = empId;
  }

  // Immediately reveal timesheet content area and hide empty placeholder
  if (contentArea) contentArea.style.display = 'block';
  if (emptyPlaceholder) emptyPlaceholder.style.display = 'none';

  if (tableBody) {
    tableBody.innerHTML = '<tr><td colspan="13" style="text-align: center; color: var(--color-text-muted); padding: 32px;">Loading cumulative records for this worker...</td></tr>';
  }

  const startDate = document.getElementById('timesheetStartDate')?.value || '';
  const endDate = document.getElementById('timesheetEndDate')?.value || '';
  const status = document.getElementById('timesheetStatusFilter')?.value || 'ALL';

  let url = `/api/admin/employees/${encodeURIComponent(empId)}/timesheet?status=${encodeURIComponent(status)}`;
  if (startDate) url += `&start_date=${encodeURIComponent(startDate)}`;
  if (endDate) url += `&end_date=${encodeURIComponent(endDate)}`;

  try {
    const res = await adminFetch(url);
    const data = await res.json();

    if (!data.success) {
      alert(`Could not load timesheet: ${data.error || 'Server error'}`);
      return;
    }

    cachedTimesheetData = data;
    const { employee, summary, records } = data;

    // Show content container
    if (contentArea) contentArea.style.display = 'block';
    if (emptyPlaceholder) emptyPlaceholder.style.display = 'none';
    if (btnExport) btnExport.disabled = false;
    if (btnPrint) btnPrint.disabled = false;

    // Populate Employee Profile Header
    document.getElementById('tsEmployeeName').textContent = fmtPersonName(employee.name) || 'Unnamed Employee';
    document.getElementById('tsEmployeeId').textContent = employee.id || empId;
    document.getElementById('tsDepartment').textContent = employee.department || 'CDER';
    document.getElementById('tsDesignation').textContent = employee.designation || 'Field Research Staff';
    document.getElementById('tsTeam').textContent = employee.team_name || 'Direct Assignment';
    document.getElementById('tsTerritory').textContent = (employee.district ? `${employee.district}, ` : '') + (employee.state || 'AIIMS HQ');
    document.getElementById('tsEmail').textContent = employee.email || 'N/A';
    document.getElementById('tsAvatar').textContent = employee.name ? fmtPersonName(employee.name).charAt(0).toUpperCase() : '?';

    // Populate 6 Cumulative KPI Metric Cards
    document.getElementById('tsStatTotalShifts').textContent = summary.totalRecords || 0;
    document.getElementById('tsStatCompletedShifts').textContent = `${summary.completedRecords || 0} completed · ${summary.inProgressRecords || 0} active`;

    document.getElementById('tsStatTotalHours').textContent = summary.totalNetWorkingHours != null ? summary.totalNetWorkingHours.toFixed(2) : '0.00';
    document.getElementById('tsStatNetFormatted').textContent = `Net time: ${summary.totalNetWorkingFormatted || '0h 00m'}`;

    document.getElementById('tsStatAvgHours').textContent = summary.avgWorkingHoursPerShift != null ? summary.avgWorkingHoursPerShift.toFixed(2) : '0.00';
    document.getElementById('tsStatAvgFormatted').textContent = `Avg shift length: ${summary.avgWorkingFormatted || '0h 00m'}`;

    document.getElementById('tsStatTotalBreaks').textContent = summary.totalBreakMinutes || 0;
    document.getElementById('tsStatBreakHours').textContent = `${summary.totalBreakHours || '0.00'} cumulative break hours`;

    document.getElementById('tsStatOvertimeHours').textContent = summary.totalOvertimeHours != null ? summary.totalOvertimeHours.toFixed(2) : '0.00';
    document.getElementById('tsStatOvertimeFormatted').textContent = `Total overtime: ${summary.totalOvertimeFormatted || '0h 00m'}`;

    document.getElementById('tsStatCompletionRate').textContent = `${summary.completionRate || 0}%`;
    const dateRangeStr = (summary.firstRecordDate && summary.lastRecordDate) 
      ? `${summary.firstRecordDate} to ${summary.lastRecordDate}` 
      : 'All historical sessions';
    document.getElementById('tsStatDateRange').textContent = dateRangeStr;

    // Populate Hours Balance Bank & Comp-Off KPI Cards
    const balEl = document.getElementById('tsStatHoursBalance');
    const balDescEl = document.getElementById('tsStatHoursBalanceDesc');
    if (balEl && balDescEl) {
      const bal = summary.hoursBalance != null ? summary.hoursBalance : 0;
      balEl.textContent = (bal > 0 ? '+' : '') + bal.toFixed(2);
      if (bal > 0.05) {
        balEl.style.color = '#059669';
        balDescEl.textContent = `Surplus banked vs ${summary.targetShiftHours || 8}h shift target`;
      } else if (bal < -0.05) {
        balEl.style.color = '#dc2626';
        balDescEl.textContent = `Deficit hours vs ${summary.targetShiftHours || 8}h shift target`;
      } else {
        balEl.style.color = '#2563eb';
        balDescEl.textContent = `Balanced shifts vs ${summary.targetShiftHours || 8}h target`;
      }
    }

    const compOffEl = document.getElementById('tsStatCompOffDays');
    const compOffDescEl = document.getElementById('tsStatCompOffDesc');
    if (compOffEl && compOffDescEl) {
      const cDays = summary.totalCompOffEarned != null ? summary.totalCompOffEarned : 0;
      compOffEl.textContent = cDays;
      compOffDescEl.textContent = `${cDays} day${cDays === 1 ? '' : 's'} earned for holiday duty`;
    }

    // Render Detailed Table
    renderTimesheetSessions(records);

  } catch (err) {
    console.error('Error fetching individual timesheet:', err);
    alert(`Failed to load cumulative timesheet: ${err.message}`);
  }
}

function renderTimesheetSessions(records) {
  const tableBody = document.getElementById('tsTableBody');
  if (!tableBody) return;

  if (!records || records.length === 0) {
    tableBody.innerHTML = '<tr><td colspan="13" style="text-align: center; color: var(--color-text-muted); padding: 32px;">No attendance sessions found for the selected period.</td></tr>';
    return;
  }

  const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

  tableBody.innerHTML = records.map(r => {
    const dIn = r.checkin_server_timestamp ? new Date(r.checkin_server_timestamp) : null;
    const dateStr = dIn ? dIn.toISOString().split('T')[0] : 'N/A';
    const dayStr = dIn ? days[dIn.getUTCDay()] : '';
    const checkinTime = dIn ? dIn.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', second: '2-digit' }) : 'N/A';

    const dOut = r.checkout_server_timestamp ? new Date(r.checkout_server_timestamp) : null;
    const checkoutTime = dOut 
      ? dOut.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', second: '2-digit' }) 
      : '<span class="badge badge-warning" style="font-size: 10px;">In Progress</span>';

    const netHours = r.net_working_seconds != null ? (r.net_working_seconds / 3600).toFixed(2) + 'h' : '0.00h';
    const grossHours = r.gross_working_seconds != null ? (r.gross_working_seconds / 3600).toFixed(2) + 'h' : '0.00h';
    const breakMins = r.break_seconds != null ? Math.round(r.break_seconds / 60) + 'm' : '0m';
    const overtime = (r.overtime_seconds && r.overtime_seconds > 0) ? `+${(r.overtime_seconds / 3600).toFixed(2)}h` : '0h';

    // Photos
    const checkinPhoto = r.checkin_photo 
      ? `<img src="${getAuthenticatedPhotoUrl(r.checkin_photo)}" class="timesheet-photo-thumb" onclick="openPhotoLightbox('${r.checkin_photo}', 'Check-in: ${escapeHtml(fmtPersonName(r.employee_name || ''))} (${dateStr})')" title="View check-in photo" alt="Checkin">`
      : '<span style="color: var(--color-text-muted); font-size: 11px;">--</span>';

    const checkoutPhoto = r.checkout_photo 
      ? `<img src="${getAuthenticatedPhotoUrl(r.checkout_photo)}" class="timesheet-photo-thumb" onclick="openPhotoLightbox('${r.checkout_photo}', 'Checkout: ${escapeHtml(fmtPersonName(r.employee_name || ''))} (${dateStr})')" title="View checkout photo" alt="Checkout">`
      : '<span style="color: var(--color-text-muted); font-size: 11px;">--</span>';

    // Location coordinates
    const inPinUrl = r.exact_coordinates_url || (r.checkin_lat != null && r.checkin_lng != null ? `https://www.google.com/maps?q=${Number(r.checkin_lat).toFixed(6)},${Number(r.checkin_lng).toFixed(6)}&t=k` : '');
    const inPinHtml = inPinUrl ? `
      <div style="margin-top: 3px;">
        <a href="${inPinUrl}" target="_blank" rel="noopener noreferrer" class="exact-map-pin-link" onclick="event.stopPropagation();" title="View exact GPS pin on Google Maps Satellite">
          <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 10c0 7-9 13-9 13s-9-6-9-13a9 9 0 0 1 18 0z"></path><circle cx="12" cy="10" r="3"></circle></svg>
          <span>${Number(r.checkin_lat).toFixed(5)}°, ${Number(r.checkin_lng).toFixed(5)}°</span>
        </a>
      </div>
    ` : '';

    const isHotelPunch = (r.punch_location_type === 'HOTEL_STAY') || Boolean(r.hotel_name);

    const checkinLoc = `
      ${isHotelPunch ? `
        <span class="badge-location-hotel" style="font-size: 10px; margin-bottom: 2px;">
          <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 21h18M5 21V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v16M9 9h1m4 0h1M9 13h1m4 0h1M9 17h1m4 0h1"/></svg>
          <span>Hotel Stay</span>
        </span>
      ` : ''}
      <div style="font-size: 11px; font-weight: 500; color: var(--color-text-primary); line-height: 1.3;">
        ${escapeHtml(r.checkin_address || (r.checkin_lat != null ? `${Number(r.checkin_lat).toFixed(4)}°, ${Number(r.checkin_lng).toFixed(4)}°` : 'Premises'))}
      </div>
      <div style="font-size: 10px; color: var(--color-text-muted); font-family: var(--font-mono);">
        ${r.checkin_accuracy != null ? `±${Math.round(r.checkin_accuracy)}m accuracy` : ''}
      </div>
      ${inPinHtml}
    `;

    const outPinUrl = (r.checkout_lat != null && r.checkout_lng != null ? `https://www.google.com/maps?q=${Number(r.checkout_lat).toFixed(6)},${Number(r.checkout_lng).toFixed(6)}&t=k` : '');
    const outPinHtml = outPinUrl ? `
      <div style="margin-top: 3px;">
        <a href="${outPinUrl}" target="_blank" rel="noopener noreferrer" class="exact-map-pin-link" onclick="event.stopPropagation();" title="View exact GPS pin on Google Maps Satellite">
          <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 10c0 7-9 13-9 13s-9-6-9-13a9 9 0 0 1 18 0z"></path><circle cx="12" cy="10" r="3"></circle></svg>
          <span>${Number(r.checkout_lat).toFixed(5)}°, ${Number(r.checkout_lng).toFixed(5)}°</span>
        </a>
      </div>
    ` : '';

    const checkoutLoc = r.checkout_server_timestamp ? `
      <div style="font-size: 11px; font-weight: 500; color: var(--color-text-primary); line-height: 1.3;">
        ${escapeHtml(r.checkout_address || (r.checkout_lat != null ? `${Number(r.checkout_lat).toFixed(4)}°, ${Number(r.checkout_lng).toFixed(4)}°` : 'Premises'))}
      </div>
      <div style="font-size: 10px; color: var(--color-text-muted); font-family: var(--font-mono);">
        ${r.checkout_accuracy != null ? `±${Math.round(r.checkout_accuracy)}m accuracy` : ''}
      </div>
      ${outPinHtml}
    ` : '<span style="color: var(--color-text-muted); font-size: 11px;">--</span>';

    // Status badge
    let statusBadge = '<span class="badge badge-neutral">UNKNOWN</span>';
    if (r.attendance_status === 'PRESENT') statusBadge = '<span class="badge badge-success"><span class="badge-dot"></span>Present</span>';
    else if (r.attendance_status === 'HALF_DAY') statusBadge = '<span class="badge badge-warning">Half Day</span>';
    else if (r.attendance_status === 'OVERTIME') statusBadge = '<span class="badge" style="background: #f5f3ff; color: #7c3aed; border: 1px solid #ddd6fe;">Overtime</span>';
    else if (r.attendance_status === 'CHECKED_IN') statusBadge = '<span class="badge badge-primary">Active Shift</span>';

    const hoursMeta = computeWorkingHoursMeta(r);

    return `
      <tr id="ts-row-${r.id}" class="${hoursMeta.rowClass}">
        <td>
          <div style="font-weight: 600; font-size: 12px; color: var(--color-text-primary);">${dateStr}</div>
          <div style="font-size: 11px; color: var(--color-text-tertiary);">${dayStr}</div>
          ${r.is_holiday_work ? `
            <div style="margin-top: 3px;">
              <span class="badge-compoff" title="Compensatory Off Day Earned: ${escapeHtml(r.holiday_name || 'Holiday Duty')}">
                <svg width="9" height="9" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/></svg>
                <span>Comp-Off (${escapeHtml(r.holiday_name || 'Holiday Duty')})</span>
              </span>
            </div>
          ` : ''}
        </td>
        <td style="font-family: var(--font-mono); font-size: 12px;">${checkinTime}</td>
        <td style="max-width: 170px;">${checkinLoc}</td>
        <td style="font-family: var(--font-mono); font-size: 12px;">${checkoutTime}</td>
        <td style="max-width: 170px;">${checkoutLoc}</td>
        <td style="white-space: nowrap;">
          <div style="display: inline-flex; align-items: center; gap: 4px;">
            ${hoursMeta.badgeHtml}
            ${hoursMeta.variancePill || ''}
          </div>
        </td>
        <td style="font-family: var(--font-mono); font-size: 12px; color: var(--color-text-secondary);">${grossHours}</td>
        <td style="font-size: 12px;">${breakMins}</td>
        <td style="font-size: 12px; font-weight: 600; color: #7c3aed;">${overtime}</td>
        <td style="max-width: 160px; font-size: 11px; color: var(--color-text-secondary); line-height: 1.3;">
          ${isHotelPunch ? `
            <span class="badge-location-hotel" style="font-size: 10px; margin-bottom: 2px;">
              <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 21h18M5 21V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v16M9 9h1m4 0h1M9 13h1m4 0h1M9 17h1m4 0h1"/></svg>
              <span>${escapeHtml(r.hotel_name || 'Hotel Stay')} ${r.hotel_room ? '(Rm ' + escapeHtml(r.hotel_room) + ')' : ''}</span>
            </span><br>
          ` : (r.work_mode === 'TRAVEL' ? `
            <span class="badge" style="background: #fdf2f8; color: #be185d; border: 1px solid #fbcfe8; font-size: 10px; margin-bottom: 2px; display: inline-flex; align-items: center; gap: 4px;">
              <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="3 11 22 2 13 21 11 13 3 11"/></svg>
              <span>Transit / Travel</span>
            </span><br>` : '')}
          ${escapeHtml(r.field_site_notes || (isHotelPunch ? (r.hotel_name || 'Hotel Lodging Stay') : (r.work_mode === 'TRAVEL' ? 'Official Travel / Transit' : 'Routine Field Work')))}
        </td>
        <td>
          <div style="display: flex; gap: 4px; align-items: center;">
            ${checkinPhoto}
            ${checkoutPhoto}
          </div>
        </td>
        <td>${statusBadge}</td>
        <td style="text-align: right; white-space: nowrap;">
          <button class="btn btn-secondary" style="padding: 4px 8px; font-size: 11px;" onclick="openAttendanceDrawer('${r.id}')">
            <span>Inspect</span>
          </button>
        </td>
      </tr>
    `;
  }).join('');
}

function applyTimesheetSearchFilter() {
  if (!cachedTimesheetData || !cachedTimesheetData.records) return;
  const q = (document.getElementById('tsSearchInput')?.value || '').toLowerCase().trim();
  if (!q) {
    renderTimesheetSessions(cachedTimesheetData.records);
    return;
  }
  const filtered = cachedTimesheetData.records.filter(r => {
    return (
      (r.id && r.id.toLowerCase().includes(q)) ||
      (r.work_mode && r.work_mode.toLowerCase().includes(q)) ||
      (r.checkin_server_timestamp && r.checkin_server_timestamp.toLowerCase().includes(q)) ||
      (r.field_site_notes && r.field_site_notes.toLowerCase().includes(q)) ||
      (r.checkin_address && r.checkin_address.toLowerCase().includes(q)) ||
      (r.checkout_address && r.checkout_address.toLowerCase().includes(q)) ||
      (r.attendance_status && r.attendance_status.toLowerCase().includes(q))
    );
  });
  renderTimesheetSessions(filtered);
}

async function exportPersonTimesheetCsv(empId) {
  if (!empId) return;
  const startDate = document.getElementById('timesheetStartDate')?.value || '';
  const endDate = document.getElementById('timesheetEndDate')?.value || '';
  const status = document.getElementById('timesheetStatusFilter')?.value || 'ALL';
  const btn = document.getElementById('btnExportIndividualTimesheetCsv');

  const params = new URLSearchParams();
  if (status !== 'ALL') params.set('status', status);
  if (startDate) params.set('start_date', startDate);
  if (endDate) params.set('end_date', endDate);

  await downloadAdminCsv(`/api/admin/employees/${encodeURIComponent(empId)}/timesheet/export.pdf?${params.toString()}`, `timesheet_${empId}.pdf`, btn);
}

window.exportPersonTimesheetCsv = exportPersonTimesheetCsv;

/**
 * Official Organization Holidays & Comp-Off Modal Management
 */
async function openHolidaysModal() {
  const modal = document.getElementById('modalManageHolidays');
  if (!modal) return;
  modal.style.display = 'flex';
  modal.classList.add('active');

  const dateInput = document.getElementById('inputHolidayDate');
  if (dateInput && !dateInput.value) {
    dateInput.value = new Date().toISOString().split('T')[0];
  }

  await loadHolidaysList();
}

function closeHolidaysModal() {
  const modal = document.getElementById('modalManageHolidays');
  if (!modal) return;
  modal.style.display = 'none';
  modal.classList.remove('active');
}

window.openHolidaysModal = openHolidaysModal;
window.closeHolidaysModal = closeHolidaysModal;

async function loadHolidaysList() {
  const container = document.getElementById('holidaysListContainer');
  if (!container) return;
  container.innerHTML = '<div style="text-align: center; padding: 24px; color: var(--color-text-muted);">Loading official holidays...</div>';

  try {
    const res = await authFetch('/api/admin/holidays');
    const data = await res.json();
    if (!res.ok || !data.success) {
      container.innerHTML = `<div style="text-align: center; padding: 24px; color: #dc2626;">Failed to load holidays: ${escapeHtml(data.error || 'Unknown error')}</div>`;
      return;
    }

    const holidays = data.holidays || [];
    if (holidays.length === 0) {
      container.innerHTML = '<div style="text-align: center; padding: 24px; color: var(--color-text-muted);">No official holidays registered yet. Add one above.</div>';
      return;
    }

    container.innerHTML = `
      <div style="display: flex; flex-direction: column;">
        ${holidays.map(h => `
          <div class="holiday-list-item" style="display: flex; align-items: center; justify-content: space-between; padding: 10px 14px; border-bottom: 1px solid var(--color-border-subtle);">
            <div>
              <div style="display: flex; align-items: center; gap: 8px;">
                <span style="font-weight: 700; font-size: 13px; color: var(--color-text-primary);">${escapeHtml(h.name)}</span>
                <span class="badge badge-neutral" style="font-size: 10px; text-transform: uppercase;">${escapeHtml(h.holiday_type || 'OFFICIAL')}</span>
              </div>
              <div style="font-size: 11px; color: var(--color-text-muted); font-family: var(--font-mono); margin-top: 2px;">
                ${h.holiday_date} &middot; Automatic Comp-Off active
              </div>
            </div>
            <button class="btn btn-danger" style="padding: 3px 8px; font-size: 11px;" onclick="handleDeleteHoliday('${escapeHtml(h.id)}', '${escapeHtml(h.name)}')" title="Delete this holiday">
              Delete
            </button>
          </div>
        `).join('')}
      </div>
    `;
  } catch (err) {
    console.error('Error fetching holidays:', err);
    container.innerHTML = `<div style="text-align: center; padding: 24px; color: #dc2626;">Network error: ${escapeHtml(err.message)}</div>`;
  }
}

async function handleAddHoliday() {
  const dateInput = document.getElementById('inputHolidayDate');
  const nameInput = document.getElementById('inputHolidayName');
  const typeSelect = document.getElementById('selectHolidayType');

  if (!dateInput || !nameInput) return;
  const holidayDate = dateInput.value;
  const name = nameInput.value.trim();
  const holidayType = typeSelect ? typeSelect.value : 'NATIONAL';

  if (!holidayDate || !name) {
    alert('Please enter both holiday date and title.');
    return;
  }

  try {
    const res = await authFetch('/api/admin/holidays', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ holiday_date: holidayDate, name, holiday_type: holidayType })
    });
    const data = await res.json();
    if (!res.ok || !data.success) {
      alert(`Error saving holiday: ${data.error || 'Server error'}`);
      return;
    }

    nameInput.value = '';
    await loadHolidaysList();
    if (document.getElementById('viewAttendance') && document.getElementById('viewAttendance').style.display !== 'none') {
      loadAttendanceRecords();
    }
  } catch (err) {
    console.error('Error creating holiday:', err);
    alert(`Failed to add holiday: ${err.message}`);
  }
}

async function handleDeleteHoliday(id, name) {
  await showConfirmModal({
    title: 'Remove Official Holiday',
    message: 'Are you sure you want to remove this holiday from the official holidays calendar? Attendance marking and comp-off calculations for this date may be affected.',
    itemDetails: `Holiday: ${name || 'Official Holiday'}`,
    confirmText: 'Remove Holiday',
    cancelText: 'Cancel',
    loadingText: 'Removing...',
    variant: 'danger',
    onConfirm: async () => {
      const res = await authFetch(`/api/admin/holidays/${encodeURIComponent(id)}`, {
        method: 'DELETE'
      });
      const data = await res.json();
      if (!res.ok || !data.success) {
        throw new Error(data.error || 'Server error removing holiday');
      }

      await loadHolidaysList();
      if (document.getElementById('viewAttendance') && document.getElementById('viewAttendance').style.display !== 'none') {
        loadAttendanceRecords();
      }
    }
  });
}

window.handleAddHoliday = handleAddHoliday;
window.handleDeleteHoliday = handleDeleteHoliday;

/**
 * Field Worker Hotel & Lodging Directory Modal Management
 */
let cachedHotelStays = [];

async function openHotelStaysModal() {
  const modal = document.getElementById('modalManageHotelStays');
  if (!modal) return;
  modal.style.display = 'flex';
  modal.classList.add('active');

  const searchInput = document.getElementById('inputSearchHotelStays');
  if (searchInput) searchInput.value = '';

  await loadHotelStaysList();
}

function closeHotelStaysModal() {
  const modal = document.getElementById('modalManageHotelStays');
  if (!modal) return;
  modal.style.display = 'none';
  modal.classList.remove('active');
}

async function loadHotelStaysList() {
  const container = document.getElementById('hotelStaysListContainer');
  if (!container) return;
  container.innerHTML = '<div style="text-align: center; padding: 24px; color: var(--color-text-muted);">Loading hotel stays...</div>';

  try {
    const res = await authFetch('/api/admin/hotel-stays');
    const data = await res.json();
    if (!res.ok || !data.success) {
      container.innerHTML = `<div style="text-align: center; padding: 24px; color: #dc2626;">Failed to load hotel stays: ${escapeHtml(data.error || 'Unknown error')}</div>`;
      return;
    }

    cachedHotelStays = data.stays || [];
    renderHotelStaysList(cachedHotelStays);
  } catch (err) {
    console.error('Error loading hotel stays:', err);
    container.innerHTML = `<div style="text-align: center; padding: 24px; color: #dc2626;">Failed to load hotel stays: ${escapeHtml(err.message)}</div>`;
  }
}

function filterHotelStaysList() {
  const q = (document.getElementById('inputSearchHotelStays')?.value || '').toLowerCase().trim();
  if (!q) {
    renderHotelStaysList(cachedHotelStays);
    return;
  }

  const filtered = cachedHotelStays.filter(s => {
    return (s.employee_name && s.employee_name.toLowerCase().includes(q)) ||
      (s.employee_id && s.employee_id.toLowerCase().includes(q)) ||
      (s.hotel_name && s.hotel_name.toLowerCase().includes(q)) ||
      (s.room_number && s.room_number.toLowerCase().includes(q)) ||
      (s.hotel_address && s.hotel_address.toLowerCase().includes(q)) ||
      (s.hotel_phone && s.hotel_phone.toLowerCase().includes(q));
  });

  renderHotelStaysList(filtered);
}

function renderHotelStaysList(stays) {
  const container = document.getElementById('hotelStaysListContainer');
  if (!container) return;

  if (!stays || stays.length === 0) {
    container.innerHTML = '<div style="text-align: center; padding: 28px; color: var(--color-text-muted);">No hotel stays registered yet. Field personnel can register their active hotel details directly on the mobile punch portal.</div>';
    return;
  }

  container.innerHTML = stays.map(s => {
    const checkinDate = s.checkin_date || '--';
    const checkoutDate = s.checkout_date || '--';
    const hasGps = s.hotel_lat != null && s.hotel_lng != null;
    const mapPinUrl = hasGps ? `https://www.google.com/maps?q=${Number(s.hotel_lat).toFixed(6)},${Number(s.hotel_lng).toFixed(6)}&t=k` : null;
    const isHomeStay = s.stay_type === 'HOME_STAY' || s.place_id === 'home-stay-gps';

    return `
      <div class="hotel-stay-card" style="display: flex; justify-content: space-between; align-items: flex-start; gap: 14px; padding: 12px 16px; border: 1px solid var(--color-border-default); border-radius: 8px; background: #ffffff; box-shadow: 0 1px 3px rgba(0,0,0,0.03);">
        <div style="flex: 1; min-width: 0;">
          <!-- Top Row: Employee & Stay Status -->
          <div style="display: flex; align-items: center; justify-content: space-between; margin-bottom: 6px;">
            <div style="display: flex; align-items: center; gap: 8px;">
              <span style="font-weight: 700; font-size: 13px; color: var(--color-text-primary);">${escapeHtml(fmtPersonName(s.employee_name) || 'Staff Member')}</span>
              <span class="badge badge-neutral" style="font-size: 10px; font-family: var(--font-mono);">${escapeHtml(s.employee_id || '')}</span>
              <span style="font-size: 11px; color: var(--color-text-tertiary);">${escapeHtml(s.department || 'CDER')}</span>
              <span class="badge ${isHomeStay ? 'badge-info' : 'badge-neutral'}" style="font-size: 10px; ${isHomeStay ? 'background: #e0f2fe; color: #0369a1;' : ''}">${isHomeStay ? 'Home Stay' : 'Hotel Stay'}</span>
            </div>
            <div style="display: flex; align-items: center; gap: 6px;">
              ${s.verification_status === 'VERIFIED'
                ? `<span class="badge badge-success" style="font-size: 10px;">GPS Verified (${Math.round(s.distance_meters || 0)}m)</span>`
                : s.is_manual_override
                  ? `<span class="badge badge-info" style="font-size: 10px; background: #e0f2fe; color: #0284c7;">Admin Approved</span>`
                  : s.verification_status === 'MANUAL_REVIEW'
                    ? `<span class="badge badge-warning" style="font-size: 10px; background: #fef3c7; color: #b45309;">Review Requested</span>`
                    : `<span class="badge badge-neutral" style="font-size: 10px;">${escapeHtml(s.verification_status || 'Unverified')}</span>`}
              <span class="${s.stay_status === 'ACTIVE' ? 'badge badge-success' : 'badge badge-neutral'}" style="font-size: 10px;">
                ${s.stay_status === 'ACTIVE' ? 'Active Lodging' : 'Past Stay'}
              </span>
            </div>
          </div>

          <!-- Hotel Name & Room -->
          <div style="display: flex; align-items: center; gap: 8px; margin-bottom: 4px;">
            <div style="font-weight: 700; font-size: 14px; color: #3730a3; display: flex; align-items: center; gap: 6px;">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 21h18M5 21V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v16M9 9h1m4 0h1M9 13h1m4 0h1M9 17h1m4 0h1"/></svg>
              <span>${escapeHtml(s.hotel_name)}</span>
            </div>
            ${s.room_number ? `
              <span style="font-weight: 700; font-size: 12px; padding: 2px 8px; background: #e0e7ff; color: #3730a3; border-radius: 4px;">
                Room ${escapeHtml(s.room_number)}
              </span>
            ` : ''}
          </div>

          <!-- Address -->
          ${s.hotel_address ? `
            <div style="font-size: 12px; color: var(--color-text-secondary); margin-bottom: 4px; line-height: 1.3;">
              ${escapeHtml(s.hotel_address)}
            </div>
          ` : ''}

          <!-- Verified Match Details if present -->
          ${s.verified_place_name ? `
            <div style="font-size: 11px; color: #16a34a; margin-bottom: 4px; display: flex; align-items: center; gap: 4px;">
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="m9 12 2 2 4-4"/><circle cx="12" cy="12" r="10"/></svg>
              <span>Map Match: <strong>${escapeHtml(s.verified_place_name)}</strong></span>
            </div>
          ` : ''}

          <!-- Phone & Stay Dates Strip -->
          <div style="display: flex; align-items: center; gap: 16px; font-size: 11px; color: var(--color-text-tertiary); margin-top: 6px; flex-wrap: wrap;">
            ${s.hotel_phone ? `
              <div style="display: inline-flex; align-items: center; gap: 4px; color: #4338ca; font-weight: 600;">
                <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72 12.84 12.84 0 0 0 .7 2.81 2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45 12.84 12.84 0 0 0 2.81.7A2 2 0 0 1 22 16.92z"/></svg>
                <span>Reception: ${escapeHtml(s.hotel_phone)}</span>
              </div>
            ` : ''}
            <div style="display: inline-flex; align-items: center; gap: 4px;">
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="18" rx="2" ry="2"></rect><line x1="16" y1="2" x2="16" y2="6"></line><line x1="8" y1="2" x2="8" y2="6"></line><line x1="3" y1="10" x2="21" y2="10"></line></svg>
              <span>Stay: ${escapeHtml(checkinDate)} &rarr; ${escapeHtml(checkoutDate)}</span>
            </div>
            ${s.booking_ref ? `
              <div>Booking Ref: <strong>${escapeHtml(s.booking_ref)}</strong></div>
            ` : ''}
          </div>

          <!-- Notes -->
          ${s.notes ? `
            <div style="font-size: 11px; color: var(--color-text-muted); font-style: italic; margin-top: 4px;">
              Notes: ${escapeHtml(s.notes)}
            </div>
          ` : ''}
        </div>

        <!-- Right Side: Satellite GPS Map Link & Action -->
        <div style="display: flex; flex-direction: column; align-items: flex-end; gap: 8px; white-space: nowrap;">
          ${mapPinUrl ? `
            <a href="${mapPinUrl}" target="_blank" rel="noopener noreferrer" class="exact-map-pin-link" title="Open Hotel Satellite GPS Pin in Google Maps">
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 10c0 7-9 13-9 13s-9-6-9-13a9 9 0 0 1 18 0z"></path><circle cx="12" cy="10" r="3"></circle></svg>
              <span>${Number(s.hotel_lat).toFixed(4)}°, ${Number(s.hotel_lng).toFixed(4)}°</span>
            </a>
          ` : `
            <span style="font-size: 11px; color: var(--color-text-muted);">No GPS coordinates</span>
          `}
          ${s.verification_status === 'MANUAL_REVIEW' ? `
            <button type="button" class="btn btn-primary" style="padding: 4px 10px; font-size: 11px; background: #0284c7;" onclick="adminApproveHotelStay('${escapeHtml(s.id)}')">
              Approve Review
            </button>
          ` : ''}
          <button type="button" class="btn btn-secondary" style="padding: 4px 10px; font-size: 11px;" onclick="closeHotelStaysModal(); openPersonTimesheet('${escapeHtml(s.employee_id)}')">
            Timesheet &rarr;
          </button>
        </div>
      </div>
    `;
  }).join('');
}

window.openHotelStaysModal = openHotelStaysModal;
window.closeHotelStaysModal = closeHotelStaysModal;
window.loadHotelStaysList = loadHotelStaysList;
window.filterHotelStaysList = filterHotelStaysList;

/**
 * Dedicated Hotel Stays Page View
 */
let cachedHotelStaysPage = [];

async function loadHotelStaysPageView() {
  const container = document.getElementById('adminHotelStaysPageList');
  if (!container) return;
  container.innerHTML = '<div style="text-align: center; padding: 32px; color: var(--color-text-muted);">Loading field worker hotel directory...</div>';

  try {
    const res = await authFetch('/api/admin/hotel-stays');
    const data = await res.json();
    if (!res.ok || !data.success) {
      container.innerHTML = `<div style="text-align: center; padding: 24px; color: #dc2626;">Failed to load hotel stays: ${escapeHtml(data.error || 'Server error')}</div>`;
      return;
    }

    cachedHotelStaysPage = data.stays || [];
    updateHotelStaysMetrics(cachedHotelStaysPage);
    renderHotelStaysPageView();
  } catch (err) {
    console.error('Error loading hotel stays page view:', err);
    container.innerHTML = `<div style="text-align: center; padding: 24px; color: #dc2626;">Failed to load hotel stays: ${escapeHtml(err.message)}</div>`;
  }
}

function updateHotelStaysMetrics(stays) {
  const total = stays.length;
  const activeStays = stays.filter(s => s.stay_status === 'ACTIVE');
  const activeCount = activeStays.length;
  const uniqueWorkersInActive = new Set(activeStays.map(s => s.employee_id)).size;

  const elTotal = document.getElementById('metricTotalHotelStays');
  const elActive = document.getElementById('metricActiveHotelStays');
  const elWorkers = document.getElementById('metricWorkersInHotels');

  if (elTotal) elTotal.textContent = String(total);
  if (elActive) elActive.textContent = String(activeCount);
  if (elWorkers) elWorkers.textContent = String(uniqueWorkersInActive);
}

function renderHotelStaysPageView() {
  const container = document.getElementById('adminHotelStaysPageList');
  const badge = document.getElementById('hotelStaysCountBadge');
  if (!container) return;

  const searchVal = (document.getElementById('hotelStaysSearchInput')?.value || '').toLowerCase().trim();
  const statusVal = document.getElementById('hotelStaysStatusFilter')?.value || 'ACTIVE';

  let filtered = cachedHotelStaysPage;

  if (statusVal && statusVal !== 'ALL') {
    filtered = filtered.filter(s => s.stay_status === statusVal);
  }

  if (searchVal) {
    filtered = filtered.filter(s => {
      return (s.employee_name && s.employee_name.toLowerCase().includes(searchVal)) ||
        (s.employee_id && s.employee_id.toLowerCase().includes(searchVal)) ||
        (s.department && s.department.toLowerCase().includes(searchVal)) ||
        (s.hotel_name && s.hotel_name.toLowerCase().includes(searchVal)) ||
        (s.room_number && s.room_number.toLowerCase().includes(searchVal)) ||
        (s.hotel_address && s.hotel_address.toLowerCase().includes(searchVal)) ||
        (s.hotel_phone && s.hotel_phone.toLowerCase().includes(searchVal));
    });
  }

  if (badge) {
    badge.textContent = `${filtered.length} Record${filtered.length === 1 ? '' : 's'}`;
    badge.className = filtered.length > 0 ? 'badge badge-primary' : 'badge badge-neutral';
  }

  if (!filtered || filtered.length === 0) {
    container.innerHTML = `
      <div style="text-align: center; padding: 40px 20px; color: var(--color-text-muted);">
        <div style="font-size: 14px; font-weight: 600; color: var(--color-text-secondary); margin-bottom: 6px;">No Hotel Stays Found</div>
        <div style="font-size: 12px; max-width: 420px; margin: 0 auto;">
          No lodging records match your active search or filter criteria. Field staff can register hotel details directly from their dedicated mobile portal.
        </div>
      </div>
    `;
    return;
  }

  container.innerHTML = `
    <div style="display: flex; flex-direction: column; gap: 12px;">
      ${filtered.map(s => {
        const checkinDate = s.checkin_date ? s.checkin_date.split('T')[0] : '--';
        const checkoutDate = s.checkout_date ? s.checkout_date.split('T')[0] : 'Ongoing';
        const hasGps = s.hotel_lat != null && s.hotel_lng != null;
        const mapPinUrl = hasGps ? `https://www.google.com/maps?q=${Number(s.hotel_lat).toFixed(6)},${Number(s.hotel_lng).toFixed(6)}&t=k` : null;
        const isActive = s.stay_status === 'ACTIVE';
        const isHomeStay = s.stay_type === 'HOME_STAY' || s.place_id === 'home-stay-gps';

        return `
          <div class="hotel-stay-row-card" style="border: 1px solid var(--color-border-default); border-radius: 8px; padding: 14px 18px; background: #ffffff; transition: box-shadow 0.15s ease;">
            <div style="display: flex; justify-content: space-between; align-items: flex-start; gap: 16px; flex-wrap: wrap;">
              
              <!-- Left: Worker Info & Stay Identity -->
              <div style="flex: 1; min-width: 260px;">
                <div style="display: flex; align-items: center; gap: 8px; margin-bottom: 6px; flex-wrap: wrap;">
                  <span style="font-weight: 700; font-size: 14px; color: var(--color-text-primary);">${escapeHtml(fmtPersonName(s.employee_name) || 'Staff Member')}</span>
                  <span class="badge badge-neutral" style="font-size: 10px; font-family: var(--font-mono);">${escapeHtml(s.employee_id || '')}</span>
                  <span style="font-size: 11px; color: var(--color-text-tertiary);">${escapeHtml(s.department || 'Field Ops')}</span>
                  ${s.team_name ? `<span class="badge badge-neutral" style="font-size: 10px;">${escapeHtml(s.team_name)}</span>` : ''}
                  <span class="badge ${isHomeStay ? 'badge-info' : 'badge-neutral'}" style="font-size: 10px; ${isHomeStay ? 'background: #e0f2fe; color: #0369a1;' : ''}">${isHomeStay ? 'Home Stay (Local)' : 'Hotel Stay'}</span>
                  <span class="${isActive ? 'badge badge-success' : 'badge badge-neutral'}" style="font-size: 10px; margin-left: auto;">
                    ${isActive ? 'Active Stay' : 'Completed Stay'}
                  </span>
                </div>

                <!-- Hotel Name & Room -->
                <div style="display: flex; align-items: center; gap: 8px; margin-bottom: 6px; flex-wrap: wrap;">
                  <div style="font-weight: 700; font-size: 14px; color: #1e40af; display: inline-flex; align-items: center; gap: 6px;">
                    <span class="ui-icon ui-icon-xs"><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M2 4v16"/><path d="M2 8h18a2 2 0 0 1 2 2v10"/><path d="M2 17h20"/><path d="M6 8v9"/></svg></span>
                    <span>${escapeHtml(s.hotel_name)}</span>
                  </div>
                  ${s.room_number ? `
                    <span style="font-weight: 700; font-size: 11px; padding: 2px 8px; background: #dbeafe; color: #1e40af; border-radius: 4px;">
                      Room ${escapeHtml(s.room_number)}
                    </span>
                  ` : ''}
                </div>

                <!-- Address -->
                ${s.hotel_address ? `
                  <div style="font-size: 12px; color: var(--color-text-secondary); margin-bottom: 6px; line-height: 1.35;">
                    ${escapeHtml(s.hotel_address)}
                  </div>
                ` : ''}

                <!-- Contact & Stay Dates -->
                <div style="display: flex; align-items: center; gap: 14px; font-size: 11px; color: var(--color-text-tertiary); flex-wrap: wrap;">
                  ${s.hotel_phone ? `
                    <div style="display: inline-flex; align-items: center; gap: 4px; color: #1e3a8a; font-weight: 600;">
                      <span class="ui-icon ui-icon-xs"><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72 12.84 12.84 0 0 0 .7 2.81 2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45 12.84 12.84 0 0 0 2.81.7A2 2 0 0 1 22 16.92z"/></svg></span>
                      <span>${isHomeStay ? 'Contact' : 'Hotel Reception'}: ${escapeHtml(s.hotel_phone)}</span>
                    </div>
                  ` : ''}
                  <div style="display: inline-flex; align-items: center; gap: 4px;">
                    <span class="ui-icon ui-icon-xs"><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect width="18" height="18" x="3" y="4" rx="2" ry="2"/><line x1="16" y1="2" x2="16" y2="6"/><line x1="8" y1="2" x2="8" y2="6"/><line x1="3" y1="10" x2="21" y2="10"/></svg></span>
                    <span>Duration: <strong>${escapeHtml(checkinDate)}</strong> &rarr; <strong>${escapeHtml(checkoutDate)}</strong></span>
                  </div>
                  ${s.booking_ref ? `<div>Ref: <strong>${escapeHtml(s.booking_ref)}</strong></div>` : ''}
                </div>

                ${s.notes ? `
                  <div style="font-size: 11px; color: var(--color-text-muted); font-style: italic; margin-top: 5px;">
                    Note: ${escapeHtml(s.notes)}
                  </div>
                ` : ''}
              </div>

              <!-- Right: GPS Satellite Link & Worker Timesheet Action -->
              <div style="display: flex; flex-direction: column; align-items: flex-end; justify-content: space-between; gap: 10px; min-width: 140px;">
                ${mapPinUrl ? `
                  <a href="${mapPinUrl}" target="_blank" rel="noopener noreferrer" class="exact-map-pin-link" style="font-size: 12px; font-weight: 600; padding: 4px 8px; background: #eff6ff; border: 1px solid #bfdbfe; border-radius: 4px;" title="Open Hotel Satellite GPS Pin in Google Maps">
                    <span class="ui-icon ui-icon-xs"><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 10c0 6-8 12-8 12s-8-6-8-12a8 8 0 0 1 16 0Z"/><circle cx="12" cy="10" r="3"/></svg></span>
                    <span>${Number(s.hotel_lat).toFixed(4)}°, ${Number(s.hotel_lng).toFixed(4)}°</span>
                  </a>
                ` : `
                  <span style="font-size: 11px; color: var(--color-text-muted);">No GPS coordinates</span>
                `}

                <button type="button" class="btn btn-secondary" style="padding: 5px 12px; font-size: 11px; display: inline-flex; align-items: center; gap: 4px;" onclick="openPersonTimesheet('${escapeHtml(s.employee_id)}')">
                  <span>View Timesheet</span>
                  <span class="ui-icon ui-icon-xs"><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="9 18 15 12 9 6"/></svg></span>
                </button>
              </div>

            </div>
          </div>
        `;
      }).join('')}
    </div>
  `;
}

// Wire events for the Hotel Stays page
document.addEventListener('DOMContentLoaded', () => {
  const inputSearch = document.getElementById('hotelStaysSearchInput');
  const selectStatus = document.getElementById('hotelStaysStatusFilter');
  const btnRefresh = document.getElementById('btnRefreshHotelStays');

  if (inputSearch) inputSearch.addEventListener('input', renderHotelStaysPageView);
  if (selectStatus) selectStatus.addEventListener('change', renderHotelStaysPageView);
  if (btnRefresh) btnRefresh.addEventListener('click', loadHotelStaysPageView);
});

window.loadHotelStaysPageView = loadHotelStaysPageView;
window.renderHotelStaysPageView = renderHotelStaysPageView;

/* ==========================================================================
   Leave Management & Attendance Alteration System
   ========================================================================== */
let cachedLeavesData = null;
let currentLeaveDate = '';
let currentLeaveTab = 'UNMARKED'; // 'UNMARKED' | 'RECORDED'

function initLeavesControls() {
  const dateInput = document.getElementById('leaveDatePicker');
  if (dateInput) {
    if (!dateInput.value) {
      const todayStr = new Date().toISOString().split('T')[0];
      dateInput.value = todayStr;
      currentLeaveDate = todayStr;
    }
    dateInput.addEventListener('change', () => {
      currentLeaveDate = dateInput.value;
      loadLeavesView(currentLeaveDate);
    });
  }

  const btnToday = document.getElementById('btnLeaveDateToday');
  if (btnToday) {
    btnToday.addEventListener('click', () => {
      const todayStr = new Date().toISOString().split('T')[0];
      if (dateInput) dateInput.value = todayStr;
      currentLeaveDate = todayStr;
      loadLeavesView(currentLeaveDate);
    });
  }

  const btnYesterday = document.getElementById('btnLeaveDateYesterday');
  if (btnYesterday) {
    btnYesterday.addEventListener('click', () => {
      const yDate = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString().split('T')[0];
      if (dateInput) dateInput.value = yDate;
      currentLeaveDate = yDate;
      loadLeavesView(currentLeaveDate);
    });
  }

  const searchInput = document.getElementById('leaveSearchInput');
  if (searchInput) {
    searchInput.addEventListener('input', () => filterLeavesTables());
  }

  const territoryFilter = document.getElementById('leaveTerritoryFilter');
  if (territoryFilter) {
    territoryFilter.addEventListener('change', () => filterLeavesTables());
  }

  const btnRefresh = document.getElementById('btnRefreshLeaves');
  if (btnRefresh) {
    btnRefresh.addEventListener('click', () => loadLeavesView(currentLeaveDate));
  }

  const btnSync = document.getElementById('btnSyncUnmarkedLeaves');
  if (btnSync) {
    btnSync.addEventListener('click', handleSyncUnmarkedLeaves);
  }

  const btnRecord = document.getElementById('btnOpenRecordLeaveModal');
  if (btnRecord) {
    btnRecord.addEventListener('click', () => openRecordLeaveModal());
  }

  const btnTabUnmarked = document.getElementById('btnTabUnmarkedLeaves');
  const btnTabRecorded = document.getElementById('btnTabRecordedLeaves');

  if (btnTabUnmarked && btnTabRecorded) {
    btnTabUnmarked.addEventListener('click', () => switchLeaveTab('UNMARKED'));
    btnTabRecorded.addEventListener('click', () => switchLeaveTab('RECORDED'));
  }
}

function switchLeaveTab(tabName) {
  currentLeaveTab = tabName;
  const btnTabUnmarked = document.getElementById('btnTabUnmarkedLeaves');
  const btnTabRecorded = document.getElementById('btnTabRecordedLeaves');
  const panelUnmarked = document.getElementById('panelUnmarkedLeaves');
  const panelRecorded = document.getElementById('panelRecordedLeaves');

  if (tabName === 'UNMARKED') {
    if (btnTabUnmarked) btnTabUnmarked.classList.add('active');
    if (btnTabRecorded) btnTabRecorded.classList.remove('active');
    if (panelUnmarked) panelUnmarked.style.display = 'block';
    if (panelRecorded) panelRecorded.style.display = 'none';
  } else {
    if (btnTabUnmarked) btnTabUnmarked.classList.remove('active');
    if (btnTabRecorded) btnTabRecorded.classList.add('active');
    if (panelUnmarked) panelUnmarked.style.display = 'none';
    if (panelRecorded) panelRecorded.style.display = 'block';
  }
}

async function loadLeavesView(dateStr) {
  if (!currentEmployerSession) return;
  const targetDate = dateStr || currentLeaveDate || new Date().toISOString().split('T')[0];
  currentLeaveDate = targetDate;

  const dateInput = document.getElementById('leaveDatePicker');
  if (dateInput) dateInput.value = targetDate;

  try {
    const res = await adminFetch(`/api/admin/leaves?employer_id=${currentEmployerSession.employer_id}&date=${targetDate}`);
    const data = await res.json();
    if (!data.success) {
      console.warn('Leaves fetch error:', data.error);
      return;
    }

    cachedLeavesData = data;
    renderLeavesMetrics(data.metrics);
    populateLeaveTerritoriesDropdown(data.unmarkedEmployees, data.leaves);
    filterLeavesTables();
  } catch (err) {
    console.error('Error loading leaves view:', err);
  }
}

function renderLeavesMetrics(m) {
  if (!m) return;
  const setTxt = (id, val) => {
    const el = document.getElementById(id);
    if (el) el.textContent = val != null ? String(val) : '--';
  };
  setTxt('metricLeaveTotalStaff', m.totalFieldEmployees);
  setTxt('metricLeavePresent', m.presentCount);
  setTxt('metricLeaveUnmarked', m.unmarkedCount);
  setTxt('metricLeaveOnLeave', m.onLeaveCount);
  setTxt('metricLeaveRegularized', m.regularizedCount);

  const badgeUnmarked = document.getElementById('badgeTabUnmarkedCount');
  if (badgeUnmarked) badgeUnmarked.textContent = String(m.unmarkedCount || 0);

  const badgeRecorded = document.getElementById('badgeTabLeavesCount');
  if (badgeRecorded) badgeRecorded.textContent = String(m.onLeaveCount || 0);
}

function populateLeaveTerritoriesDropdown(unmarkedList = [], leavesList = []) {
  const select = document.getElementById('leaveTerritoryFilter');
  if (!select) return;

  const currentVal = select.value || 'ALL';
  const territories = new Set();
  [...unmarkedList, ...leavesList].forEach(item => {
    if (item.district) territories.add(item.district);
    else if (item.state) territories.add(item.state);
    else if (item.team_name && item.team_name !== 'Direct Assignment') territories.add(item.team_name);
  });

  const sorted = Array.from(territories).sort();
  select.innerHTML = '<option value="ALL">All Territories</option>' +
    sorted.map(t => `<option value="${escapeHtml(t)}" ${t === currentVal ? 'selected' : ''}>${escapeHtml(t)}</option>`).join('');
}

function filterLeavesTables() {
  if (!cachedLeavesData) return;

  const searchTerm = (document.getElementById('leaveSearchInput')?.value || '').toLowerCase().trim();
  const territoryFilter = document.getElementById('leaveTerritoryFilter')?.value || 'ALL';

  const matchesFilter = (item) => {
    const name = (item.name || item.employee_name || '').toLowerCase();
    const id = (item.id || item.employee_id || '').toLowerCase();
    const dept = (item.department || '').toLowerCase();
    const team = (item.team_name || '').toLowerCase();
    const state = (item.state || '').toLowerCase();
    const dist = (item.district || '').toLowerCase();

    const matchesSearch = !searchTerm || name.includes(searchTerm) || id.includes(searchTerm) ||
      dept.includes(searchTerm) || team.includes(searchTerm) || dist.includes(searchTerm) || state.includes(searchTerm);

    const matchesTerritory = territoryFilter === 'ALL' ||
      item.district === territoryFilter ||
      item.state === territoryFilter ||
      item.team_name === territoryFilter;

    return matchesSearch && matchesTerritory;
  };

  const filteredUnmarked = (cachedLeavesData.unmarkedEmployees || []).filter(matchesFilter);
  const filteredLeaves = (cachedLeavesData.leaves || []).filter(matchesFilter);

  renderUnmarkedStaffTable(filteredUnmarked);
  renderRecordedLeavesTable(filteredLeaves);
}

function renderUnmarkedStaffTable(list) {
  const tbody = document.getElementById('bodyUnmarkedStaff');
  const countBadge = document.getElementById('unmarkedTableCountBadge');
  if (countBadge) countBadge.textContent = `${list.length} field worker${list.length === 1 ? '' : 's'}`;
  if (!tbody) return;

  if (list.length === 0) {
    tbody.innerHTML = `<tr><td colspan="6" style="text-align: center; color: var(--color-text-muted); padding: 32px;">No unmarked personnel found for this selection. All active field workers have completed their attendance!</td></tr>`;
    return;
  }

  tbody.innerHTML = list.map(emp => {
    const isMissingCheckout = emp.unmarked_status === 'MISSING_CHECKOUT';
    const statusPill = isMissingCheckout
      ? `<span class="badge" style="background: #fffbeb; color: #b45309; border: 1px solid #fde68a; font-size: 11px;">Checked In (Missing Checkout)</span>`
      : `<span class="badge-leave-unmarked">No Punch (Absent)</span>`;

    const leaveStatusHtml = emp.is_recorded_on_leave
      ? `<span class="badge badge-leave-casual" title="Already added to leaves list">${escapeHtml(emp.leave_type || 'On Leave')}</span>`
      : `<span style="font-size: 11px; color: var(--color-text-muted);">Not on leave</span>`;

    const territory = emp.district
      ? `${escapeHtml(emp.district)}, ${escapeHtml(emp.state || '')}`
      : (emp.state ? escapeHtml(emp.state) : 'Unassigned');

    return `
      <tr>
        <td>
          <div style="display: flex; align-items: center; gap: 9px;">
            <div class="table-emp-avatar">${escapeHtml(fmtPersonName(emp.name || 'E').charAt(0).toUpperCase())}</div>
            <div>
              <div style="font-weight: 600; color: var(--color-text-primary);">${escapeHtml(fmtPersonName(emp.name || ''))}</div>
              <div style="font-size: 11px; color: var(--color-text-muted); font-family: var(--font-mono);">${escapeHtml(emp.id || '')}</div>
            </div>
          </div>
        </td>
        <td>
          <div style="font-size: 12px; font-weight: 500; color: var(--color-text-primary);">${escapeHtml(emp.designation || 'Field Staff')}</div>
          <div style="font-size: 11px; color: var(--color-text-muted);">${escapeHtml(emp.department || 'CDER')}</div>
        </td>
        <td>
          <div style="font-size: 12px; font-weight: 500; color: var(--color-text-primary);">${escapeHtml(emp.team_name || 'Direct Assignment')}</div>
          <div style="font-size: 11px; color: var(--color-text-muted); display: inline-flex; align-items: center; gap: 3px;">
            <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 10c0 6-8 12-8 12s-8-6-8-12a8 8 0 0 1 16 0Z"/><circle cx="12" cy="10" r="3"/></svg>
            <span>${territory}</span>
          </div>
        </td>
        <td>${statusPill}</td>
        <td>${leaveStatusHtml}</td>
        <td style="text-align: right; white-space: nowrap;">
          <div style="display: inline-flex; align-items: center; gap: 6px;">
            <button type="button" class="btn btn-primary" style="padding: 4px 10px; font-size: 11px; display: inline-flex; align-items: center; gap: 4px;" onclick="openAlterAttendanceModal('${escapeHtml(emp.id)}', '${escapeHtml(currentLeaveDate)}', '${emp.attendance_id || ''}')" title="Alter and regularize verified attendance for this field worker">
              <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z"/></svg>
              <span>Alter Attendance</span>
            </button>
            ${!emp.is_recorded_on_leave ? `
              <button type="button" class="btn btn-secondary" style="padding: 4px 10px; font-size: 11px; display: inline-flex; align-items: center; gap: 4px;" onclick="openRecordLeaveModal('${escapeHtml(emp.id)}')" title="Add this worker to leave roster">
                <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="18" rx="2" ry="2"/><line x1="16" y1="2" x2="16" y2="6"/><line x1="8" y1="2" x2="8" y2="6"/><line x1="3" y1="10" x2="21" y2="10"/></svg>
                <span>Add to Leaves</span>
              </button>
            ` : ''}
          </div>
        </td>
      </tr>
    `;
  }).join('');
}

function renderRecordedLeavesTable(list) {
  const tbody = document.getElementById('bodyRecordedLeaves');
  const countBadge = document.getElementById('leavesTableCountBadge');
  if (countBadge) countBadge.textContent = `${list.length} record${list.length === 1 ? '' : 's'}`;
  if (!tbody) return;

  if (list.length === 0) {
    tbody.innerHTML = `<tr><td colspan="7" style="text-align: center; color: var(--color-text-muted); padding: 32px;">No recorded leaves found for this date.</td></tr>`;
    return;
  }

  tbody.innerHTML = list.map(lev => {
    let typeBadge = `<span class="badge badge-neutral">${escapeHtml(lev.leave_type)}</span>`;
    if (lev.leave_type === 'UNMARKED_ABSENCE') typeBadge = `<span class="badge-leave-unmarked">Field Absence</span>`;
    else if (lev.leave_type === 'CASUAL_LEAVE') typeBadge = `<span class="badge-leave-casual">Casual Leave</span>`;
    else if (lev.leave_type === 'SICK_LEAVE') typeBadge = `<span class="badge-leave-sick">Sick Leave</span>`;
    else if (lev.leave_type === 'DUTY_TRANSIT') typeBadge = `<span class="badge-leave-duty">Duty Transit</span>`;
    else if (lev.leave_type === 'COMP_OFF') typeBadge = `<span class="badge-leave-compoff">Comp-Off</span>`;

    let statusBadge = `<span class="badge-leave-status-pending">Pending Review</span>`;
    if (lev.status === 'APPROVED') statusBadge = `<span class="badge-leave-status-approved">Approved</span>`;
    else if (lev.status === 'REGULARIZED') statusBadge = `<span class="badge badge-regularized">Regularized to Attendance</span>`;
    else if (lev.status === 'REJECTED') statusBadge = `<span class="badge badge-danger">Rejected</span>`;

    const territory = lev.district
      ? `${escapeHtml(lev.district)}, ${escapeHtml(lev.state || '')}`
      : (lev.state ? escapeHtml(lev.state) : 'Unassigned');

    return `
      <tr>
        <td>
          <div style="display: flex; align-items: center; gap: 9px;">
            <div class="table-emp-avatar">${escapeHtml(fmtPersonName(lev.employee_name || 'E').charAt(0).toUpperCase())}</div>
            <div>
              <div style="font-weight: 600; color: var(--color-text-primary);">${escapeHtml(fmtPersonName(lev.employee_name || ''))}</div>
              <div style="font-size: 11px; color: var(--color-text-muted); font-family: var(--font-mono);">${escapeHtml(lev.employee_id || '')} · ${escapeHtml(lev.department || 'CDER')}</div>
            </div>
          </div>
        </td>
        <td>
          <div style="font-size: 12px; font-weight: 500; color: var(--color-text-primary);">${escapeHtml(lev.team_name || 'Direct Assignment')}</div>
          <div style="font-size: 11px; color: var(--color-text-muted);">${territory}</div>
        </td>
        <td style="font-family: var(--font-mono); font-size: 12px;">${lev.leave_date ? String(lev.leave_date).split('T')[0] : ''}</td>
        <td>${typeBadge}</td>
        <td>${statusBadge}</td>
        <td>
          <div style="font-size: 12px; color: var(--color-text-primary);">${escapeHtml(lev.reason || 'No remarks provided')}</div>
          ${lev.admin_remarks ? `<div style="font-size: 11px; color: var(--color-text-muted); margin-top: 2px;">Admin: ${escapeHtml(lev.admin_remarks)}</div>` : ''}
        </td>
        <td style="text-align: right; white-space: nowrap;">
          <div style="display: inline-flex; align-items: center; gap: 5px;">
            <button type="button" class="btn btn-primary" style="padding: 3px 8px; font-size: 11px; display: inline-flex; align-items: center; gap: 4px;" onclick="openAlterAttendanceModal('${escapeHtml(lev.employee_id)}', '${lev.leave_date ? String(lev.leave_date).split('T')[0] : ''}', '${lev.regularized_attendance_id || ''}', '${lev.id}')" title="Alter and regularize verified attendance for this leave">
              <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z"/></svg>
              <span>Alter</span>
            </button>
            ${lev.status !== 'APPROVED' && lev.status !== 'REGULARIZED' ? `
              <button type="button" class="btn btn-secondary" style="padding: 3px 8px; font-size: 11px;" onclick="handleApproveLeave('${lev.id}', 'APPROVED')" title="Approve leave">Approve</button>
            ` : ''}
            <button type="button" class="btn btn-danger" style="padding: 3px 8px; font-size: 11px;" onclick="handleDeleteLeave('${lev.id}', '${escapeHtml(fmtPersonName(lev.employee_name))}')" title="Delete leave record">
              <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"></polyline><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path></svg>
            </button>
          </div>
        </td>
      </tr>
    `;
  }).join('');
}

async function handleSyncUnmarkedLeaves() {
  if (!currentEmployerSession) return;
  const targetDate = currentLeaveDate || new Date().toISOString().split('T')[0];
  const btn = document.getElementById('btnSyncUnmarkedLeaves');
  const origText = btn ? btn.innerHTML : '';

  await showConfirmModal({
    title: 'Sync Unmarked Absences',
    message: `Add all field workers without marked check-in / check-out on ${targetDate} to the official Leave Roster as pending regularization?`,
    itemDetails: `Roster Date: ${targetDate} · Auto-detected unmarked staff`,
    confirmText: 'Sync to Leave Roster',
    cancelText: 'Cancel',
    loadingText: 'Syncing to Roster...',
    variant: 'warning',
    onConfirm: async () => {
      if (btn) {
        btn.disabled = true;
        btn.innerHTML = `<span class="ui-icon ui-icon-xs">${window.Icons ? window.Icons.raw('loader') : ''}</span> <span>Adding to Leaves...</span>`;
      }
      try {
        const res = await adminFetch('/api/admin/leaves/sync-unmarked', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            date: targetDate,
            leave_type: 'UNMARKED_ABSENCE',
            reason: 'Unmarked Field Check-In/Check-Out (Pending Regularization)'
          })
        });
        const data = await res.json();
        if (!data.success) throw new Error(data.error || 'Failed to sync leaves');

        await loadLeavesView(targetDate);
        switchLeaveTab('RECORDED');
      } finally {
        if (btn) {
          btn.disabled = false;
          btn.innerHTML = origText;
        }
      }
    }
  });
}

function openAlterAttendanceModal(employeeId, defaultDate, attendanceId, leaveId) {
  const modal = document.getElementById('modalAlterAttendance');
  if (!modal) return;

  const targetDate = defaultDate || currentLeaveDate || new Date().toISOString().split('T')[0];
  document.getElementById('alterEmpId').value = employeeId || '';
  document.getElementById('alterDate').value = targetDate;
  document.getElementById('alterAttendanceId').value = attendanceId || '';
  document.getElementById('alterLeaveId').value = leaveId || '';

  // Find employee metadata
  let emp = null;
  if (cachedLeavesData) {
    emp = (cachedLeavesData.unmarkedEmployees || []).find(e => e.id === employeeId) ||
          (cachedLeavesData.leaves || []).find(l => (l.employee_id === employeeId || l.id === leaveId));
  }
  if (!emp && cachedAttendanceRecords) {
    emp = cachedAttendanceRecords.find(r => r.employee_id === employeeId);
  }

  const nameEl = document.getElementById('alterModalEmpName');
  const metaEl = document.getElementById('alterModalEmpMeta');
  const stateInp = document.getElementById('alterState');
  const distInp = document.getElementById('alterDistrict');
  const siteInp = document.getElementById('alterSiteNotes');
  const statusEl = document.getElementById('alterModalCurrentStatus');

  if (nameEl) nameEl.textContent = emp ? (fmtPersonName(emp.name || emp.employee_name) || employeeId) : employeeId;
  if (metaEl) {
    metaEl.textContent = emp
      ? `${employeeId} · ${emp.department || 'Field Department'} · ${emp.team_name || 'Field Unit'}`
      : `${employeeId} · Field Personnel`;
  }
  if (stateInp) stateInp.value = emp ? (emp.state || 'Jammu and Kashmir') : 'Jammu and Kashmir';
  if (distInp) distInp.value = emp ? (emp.district || 'Srinagar') : 'Srinagar';
  if (siteInp) siteInp.value = emp && emp.field_site_notes ? emp.field_site_notes : 'Field Duty Assignment';

  if (statusEl) {
    if (attendanceId) {
      statusEl.textContent = 'Existing Attendance Record';
      statusEl.className = 'badge badge-success';
    } else if (emp && emp.is_recorded_on_leave) {
      statusEl.textContent = 'On Leave Roster (Will Regularize)';
      statusEl.className = 'badge badge-leave-casual';
    } else {
      statusEl.textContent = 'Unmarked Field Absence';
      statusEl.className = 'badge-leave-unmarked';
    }
  }

  // Pre-fill existing attendance details if altering an existing attendance record
  if (attendanceId && cachedAttendanceRecords) {
    const existingRec = cachedAttendanceRecords.find(r => r.id === attendanceId);
    if (existingRec) {
      if (existingRec.checkin_server_timestamp) {
        const d = new Date(existingRec.checkin_server_timestamp);
        const hh = String(d.getHours()).padStart(2, '0');
        const mm = String(d.getMinutes()).padStart(2, '0');
        document.getElementById('alterCheckinTime').value = `${hh}:${mm}`;
      }
      if (existingRec.checkout_server_timestamp) {
        const d = new Date(existingRec.checkout_server_timestamp);
        const hh = String(d.getHours()).padStart(2, '0');
        const mm = String(d.getMinutes()).padStart(2, '0');
        document.getElementById('alterCheckoutTime').value = `${hh}:${mm}`;
      }
      if (existingRec.work_mode) document.getElementById('alterWorkMode').value = existingRec.work_mode;
      if (existingRec.regularization_notes) document.getElementById('alterReason').value = existingRec.regularization_notes;
    }
  }

  calculateAlterHoursPreview();
  modal.style.display = 'flex';
}

function closeAlterAttendanceModal() {
  const modal = document.getElementById('modalAlterAttendance');
  if (modal) modal.style.display = 'none';
}

function calculateAlterHoursPreview() {
  const checkinVal = document.getElementById('alterCheckinTime')?.value || '09:00';
  const checkoutVal = document.getElementById('alterCheckoutTime')?.value || '17:30';
  const label = document.getElementById('alterShiftDurationLabel');
  const pill = document.getElementById('alterShiftPill');

  const [inH, inM] = checkinVal.split(':').map(Number);
  const [outH, outM] = checkoutVal.split(':').map(Number);

  let diffMins = (outH * 60 + outM) - (inH * 60 + inM);
  if (diffMins < 0) diffMins += 24 * 60;

  const diffHours = (diffMins / 60);
  const formatted = diffHours.toFixed(2);

  if (label) label.textContent = `Calculated Shift: ${formatted} hours`;

  if (pill) {
    if (diffHours >= 8.0) {
      pill.className = 'badge-hours-green';
      pill.textContent = `Full Shift (${formatted}h >= 8.0h Target)`;
    } else if (diffHours >= 6.0) {
      pill.className = 'badge-hours-yellow';
      pill.textContent = `Partial Shift (${formatted}h)`;
    } else {
      pill.className = 'badge-hours-red';
      pill.textContent = `Short Hours (${formatted}h < 6.0h)`;
    }
  }
}

async function handleSaveAlterAttendance() {
  const empId = document.getElementById('alterEmpId').value;
  const date = document.getElementById('alterDate').value;
  const checkinTime = document.getElementById('alterCheckinTime').value;
  const checkoutTime = document.getElementById('alterCheckoutTime').value;
  const workMode = document.getElementById('alterWorkMode').value;
  const state = document.getElementById('alterState').value;
  const district = document.getElementById('alterDistrict').value;
  const siteNotes = document.getElementById('alterSiteNotes').value;
  const reason = document.getElementById('alterReason').value;
  const attendanceId = document.getElementById('alterAttendanceId').value;
  const leaveId = document.getElementById('alterLeaveId').value;

  if (!empId || !date) {
    alert('Employee ID and Date are required.');
    return;
  }
  if (!reason || !reason.trim()) {
    alert('Please enter an Alteration Reason / Audit Remark for compliance.');
    return;
  }

  const btn = document.getElementById('btnSubmitAlterAttendance');
  const origHtml = btn ? btn.innerHTML : '';
  if (btn) {
    btn.disabled = true;
    btn.innerHTML = `<span class="ui-icon ui-icon-xs">${window.Icons ? window.Icons.raw('loader') : ''}</span> <span>Saving...</span>`;
  }

  try {
    const res = await adminFetch('/api/admin/attendance/alter', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        employee_id: empId,
        date,
        checkin_time: checkinTime,
        checkout_time: checkoutTime,
        work_mode: workMode,
        state,
        district,
        field_site_notes: siteNotes,
        alteration_reason: reason.trim(),
        attendance_status: 'COMPLETED',
        attendance_id: attendanceId || null,
        leave_id: leaveId || null
      })
    });

    const data = await res.json();
    if (!data.success) throw new Error(data.error || 'Failed to alter attendance');

    closeAlterAttendanceModal();
    alert(data.message || 'Attendance altered and verified successfully.');

    // Reload leaves and attendance caches
    await loadLeavesView(date);
    if (typeof loadAttendanceRecords === 'function') {
      await loadAttendanceRecords();
    }
  } catch (err) {
    alert(`Could not alter attendance: ${err.message}`);
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.innerHTML = origHtml;
    }
  }
}

async function openRecordLeaveModal(prefillEmpId) {
  const modal = document.getElementById('modalRecordLeave');
  if (!modal) return;

  const dateInp = document.getElementById('recordLeaveDate');
  if (dateInp) dateInp.value = currentLeaveDate || new Date().toISOString().split('T')[0];

  const select = document.getElementById('recordLeaveEmployeeSelect');
  if (select) {
    // Populate with employees
    try {
      const res = await adminFetch(`/api/employees?employer_id=${currentEmployerSession.employer_id}`);
      const data = await res.json();
      if (data.success && data.employees) {
        select.innerHTML = '<option value="">-- Select Field Worker --</option>' +
          data.employees.map(e => `
            <option value="${escapeHtml(e.id)}" ${e.id === prefillEmpId ? 'selected' : ''}>
              ${escapeHtml(fmtPersonName(e.name))} (${escapeHtml(e.id)} - ${escapeHtml(e.department || 'Field')})
            </option>
          `).join('');
      }
    } catch (e) {
      console.warn('Could not populate employee select:', e);
    }
  }

  modal.style.display = 'flex';
}

function closeRecordLeaveModal() {
  const modal = document.getElementById('modalRecordLeave');
  if (modal) modal.style.display = 'none';
}

async function handleSaveRecordLeave() {
  const empId = document.getElementById('recordLeaveEmployeeSelect').value;
  const date = document.getElementById('recordLeaveDate').value;
  const type = document.getElementById('recordLeaveType').value;
  const status = document.getElementById('recordLeaveStatus').value;
  const reason = document.getElementById('recordLeaveReason').value;

  if (!empId || !date) {
    alert('Please select an employee and leave date.');
    return;
  }

  const btn = document.getElementById('btnSubmitRecordLeave');
  const origHtml = btn ? btn.innerHTML : '';
  if (btn) {
    btn.disabled = true;
    btn.innerHTML = 'Saving...';
  }

  try {
    const res = await adminFetch('/api/admin/leaves', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        employee_id: empId,
        leave_date: date,
        leave_type: type,
        status,
        reason: reason || 'Manual leave entry'
      })
    });
    const data = await res.json();
    if (!data.success) throw new Error(data.error || 'Failed to record leave');

    closeRecordLeaveModal();
    alert('Leave recorded successfully.');
    await loadLeavesView(date);
    switchLeaveTab('RECORDED');
  } catch (err) {
    alert(`Error recording leave: ${err.message}`);
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.innerHTML = origHtml;
    }
  }
}

async function handleApproveLeave(leaveId, newStatus) {
  try {
    const res = await adminFetch(`/api/admin/leaves/${leaveId}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: newStatus })
    });
    const data = await res.json();
    if (!data.success) throw new Error(data.error || 'Failed to update leave');
    await loadLeavesView(currentLeaveDate);
  } catch (err) {
    alert(`Could not update leave: ${err.message}`);
  }
}

async function handleDeleteLeave(leaveId, empName) {
  await showConfirmModal({
    title: 'Remove Leave Record',
    message: `Are you sure you want to permanently remove this leave record from the roster? This action cannot be undone.`,
    itemDetails: `Employee: ${empName || 'Staff Member'} · Record #${leaveId}`,
    confirmText: 'Remove Leave',
    cancelText: 'Keep Record',
    loadingText: 'Removing...',
    variant: 'danger',
    onConfirm: async () => {
      const res = await adminFetch(`/api/admin/leaves/${encodeURIComponent(leaveId)}`, { method: 'DELETE' });
      const data = await res.json();
      if (!data.success) throw new Error(data.error || 'Failed to delete leave');
      await loadLeavesView(currentLeaveDate);
    }
  });
}

window.openAlterAttendanceModal = openAlterAttendanceModal;
window.closeAlterAttendanceModal = closeAlterAttendanceModal;
window.calculateAlterHoursPreview = calculateAlterHoursPreview;
window.handleSaveAlterAttendance = handleSaveAlterAttendance;
window.openRecordLeaveModal = openRecordLeaveModal;
window.closeRecordLeaveModal = closeRecordLeaveModal;
window.handleSaveRecordLeave = handleSaveRecordLeave;
window.handleDeleteLeave = handleDeleteLeave;
window.handleApproveLeave = handleApproveLeave;
window.loadLeavesView = loadLeavesView;

// ---------------------------------------------------------------------------
// Admin Two-Factor Authentication (TOTP / RFC 6238) Client Controllers
// ---------------------------------------------------------------------------
let pendingAdminChallengeToken = null;
let pending2faSetupData = null;

function init2FAControls() {
  const otpForm = document.getElementById('adminOtpForm');
  if (otpForm) otpForm.addEventListener('submit', handleAdminOtpSubmit);

  const recoveryForm = document.getElementById('adminRecoveryForm');
  if (recoveryForm) recoveryForm.addEventListener('submit', handleAdminRecoverySubmit);

  const linkUseRecovery = document.getElementById('linkUseRecoveryCode');
  if (linkUseRecovery) {
    linkUseRecovery.addEventListener('click', (e) => {
      e.preventDefault();
      document.getElementById('adminOtpModal').style.display = 'none';
      document.getElementById('adminOtpModal').classList.remove('active');
      const recModal = document.getElementById('adminRecoveryCodeModal');
      const recErr = document.getElementById('adminRecoveryError');
      if (recErr) recErr.style.display = 'none';
      recModal.style.display = 'flex';
      recModal.classList.add('active');
      const recInput = document.getElementById('adminRecoveryInput');
      if (recInput) {
        recInput.value = '';
        setTimeout(() => recInput.focus(), 100);
      }
    });
  }

  const linkBackToOtp = document.getElementById('linkBackToOtp');
  if (linkBackToOtp) {
    linkBackToOtp.addEventListener('click', (e) => {
      e.preventDefault();
      document.getElementById('adminRecoveryCodeModal').style.display = 'none';
      document.getElementById('adminRecoveryCodeModal').classList.remove('active');
      const otpModal = document.getElementById('adminOtpModal');
      const otpErr = document.getElementById('adminOtpError');
      if (otpErr) otpErr.style.display = 'none';
      otpModal.style.display = 'flex';
      otpModal.classList.add('active');
      const otpInput = document.getElementById('adminOtpCode');
      if (otpInput) setTimeout(() => otpInput.focus(), 100);
    });
  }

  const linkBackLogin1 = document.getElementById('linkBackToAdminLogin');
  if (linkBackLogin1) {
    linkBackLogin1.addEventListener('click', (e) => {
      e.preventDefault();
      pendingAdminChallengeToken = null;
      document.getElementById('adminOtpModal').style.display = 'none';
      document.getElementById('adminOtpModal').classList.remove('active');
      showAdminLoginModal();
    });
  }

  const linkBackLogin2 = document.getElementById('linkCancelRecovery');
  if (linkBackLogin2) {
    linkBackLogin2.addEventListener('click', (e) => {
      e.preventDefault();
      pendingAdminChallengeToken = null;
      document.getElementById('adminRecoveryCodeModal').style.display = 'none';
      document.getElementById('adminRecoveryCodeModal').classList.remove('active');
      showAdminLoginModal();
    });
  }

  const btnSetup = document.getElementById('btnSetup2FA');
  if (btnSetup) btnSetup.addEventListener('click', handleStart2faSetup);

  const btnCloseSetup = document.getElementById('btnClose2faSetupModal');
  if (btnCloseSetup) {
    btnCloseSetup.addEventListener('click', () => {
      document.getElementById('admin2faSetupModal').style.display = 'none';
      document.getElementById('admin2faSetupModal').classList.remove('active');
    });
  }

  const setupForm = document.getElementById('setup2faForm');
  if (setupForm) setupForm.addEventListener('submit', handleConfirm2faSetup);

  const chkSaved = document.getElementById('chkSavedRecoveryCodes');
  const btnFinish = document.getElementById('btnFinish2faSetup');
  if (chkSaved && btnFinish) {
    chkSaved.addEventListener('change', () => {
      btnFinish.disabled = !chkSaved.checked;
    });
    btnFinish.addEventListener('click', () => {
      document.getElementById('admin2faSetupModal').style.display = 'none';
      document.getElementById('admin2faSetupModal').classList.remove('active');
      loadAdmin2faStatus();
    });
  }

  const btnCopySec = document.getElementById('btnCopy2faSecret');
  if (btnCopySec) {
    btnCopySec.addEventListener('click', () => {
      const secInput = document.getElementById('setup2faSecretText');
      if (secInput && secInput.value) {
        navigator.clipboard.writeText(secInput.value).then(() => {
          btnCopySec.textContent = 'Copied!';
          setTimeout(() => { btnCopySec.textContent = 'Copy Key'; }, 2000);
        }).catch(() => {});
      }
    });
  }

  const btnCopyCodes = document.getElementById('btnCopyRecoveryCodes');
  if (btnCopyCodes) {
    btnCopyCodes.addEventListener('click', () => {
      if (pending2faSetupData && pending2faSetupData.recovery_codes) {
        const text = pending2faSetupData.recovery_codes.join('\n');
        navigator.clipboard.writeText(text).then(() => {
          btnCopyCodes.textContent = 'Copied!';
          setTimeout(() => { btnCopyCodes.textContent = 'Copy Codes'; }, 2000);
        }).catch(() => {});
      }
    });
  }

  const btnDownloadCodes = document.getElementById('btnDownloadRecoveryCodes');
  if (btnDownloadCodes) {
    btnDownloadCodes.addEventListener('click', () => {
      if (pending2faSetupData && pending2faSetupData.recovery_codes) {
        const text = 'AIIMS CDER Operations - Emergency Backup Recovery Codes\n' +
          'Generated on: ' + new Date().toISOString() + '\n\n' +
          pending2faSetupData.recovery_codes.join('\n') + '\n\n' +
          'Keep these codes safe and private. Each code can be used once.\n';
        const blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = 'aiims_admin_2fa_recovery_codes.txt';
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        URL.revokeObjectURL(url);
      }
    });
  }

  const btnDisable = document.getElementById('btnDisable2FA');
  if (btnDisable) btnDisable.addEventListener('click', handleDisable2FA);

  const btnRegen = document.getElementById('btnRegenRecoveryCodes');
  if (btnRegen) btnRegen.addEventListener('click', handleRegenerateRecoveryCodes);
}

async function handleAdminOtpSubmit(e) {
  e.preventDefault();
  const errorEl = document.getElementById('adminOtpError');
  errorEl.style.display = 'none';

  const otpInput = document.getElementById('adminOtpCode');
  const otp = otpInput ? otpInput.value.trim() : '';

  if (!otp || !/^\d{6}$/.test(otp)) {
    errorEl.textContent = 'Please enter a valid 6-digit verification code.';
    errorEl.style.display = 'block';
    return;
  }

  try {
    const res = await fetch('/api/auth/employer/verify-otp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        challenge_token: pendingAdminChallengeToken,
        otp
      })
    });

    let data;
    try {
      data = await res.json();
    } catch (_parseErr) {
      data = { success: false, error: `Server error (${res.status}): Please check backend service.` };
    }

    if (res.status === 409 && data.code === 'ACTIVE_SESSION_EXISTS') {
      errorEl.textContent = data.error || 'This administrator account is already logged in elsewhere.';
      errorEl.style.display = 'block';
      return;
    }

    if (!data.success) {
      errorEl.textContent = data.error || 'Invalid verification code.';
      errorEl.style.display = 'block';
      return;
    }

    pendingAdminChallengeToken = null;
    currentEmployerSession = {
      token: data.token || (data.admin_session && data.admin_session.token),
      employer: data.employer,
      admin_username: data.admin_session.admin_username,
      employer_id: data.employer.id
    };

    localStorage.setItem('apex_employer_admin_session', JSON.stringify(currentEmployerSession));
    const otpModal = document.getElementById('adminOtpModal');
    otpModal.style.display = 'none';
    otpModal.classList.remove('active');
    setupLoggedInAdmin(currentEmployerSession);

  } catch (err) {
    errorEl.textContent = `Connection error: ${err.message || 'Unable to reach backend server.'}`;
    errorEl.style.display = 'block';
  }
}

async function handleAdminRecoverySubmit(e) {
  e.preventDefault();
  const errorEl = document.getElementById('adminRecoveryError');
  errorEl.style.display = 'none';

  const recInput = document.getElementById('adminRecoveryInput');
  const code = recInput ? recInput.value.trim().toUpperCase() : '';

  if (!code) {
    errorEl.textContent = 'Please enter a recovery code.';
    errorEl.style.display = 'block';
    return;
  }

  try {
    const res = await fetch('/api/auth/employer/use-recovery-code', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        challenge_token: pendingAdminChallengeToken,
        recovery_code: code
      })
    });

    let data;
    try {
      data = await res.json();
    } catch (_parseErr) {
      data = { success: false, error: `Server error (${res.status}): Please check backend service.` };
    }

    if (res.status === 409 && data.code === 'ACTIVE_SESSION_EXISTS') {
      errorEl.textContent = data.error || 'This administrator account is already logged in elsewhere.';
      errorEl.style.display = 'block';
      return;
    }

    if (!data.success) {
      errorEl.textContent = data.error || 'Invalid recovery code.';
      errorEl.style.display = 'block';
      return;
    }

    pendingAdminChallengeToken = null;
    currentEmployerSession = {
      token: data.token || (data.admin_session && data.admin_session.token),
      employer: data.employer,
      admin_username: data.admin_session.admin_username,
      employer_id: data.employer.id
    };

    localStorage.setItem('apex_employer_admin_session', JSON.stringify(currentEmployerSession));
    const recModal = document.getElementById('adminRecoveryCodeModal');
    recModal.style.display = 'none';
    recModal.classList.remove('active');
    setupLoggedInAdmin(currentEmployerSession);

  } catch (err) {
    errorEl.textContent = `Connection error: ${err.message || 'Unable to reach backend server.'}`;
    errorEl.style.display = 'block';
  }
}

async function loadAdmin2faStatus() {
  if (!currentEmployerSession) return;
  try {
    const res = await adminFetch('/api/admin/2fa/status');
    const data = await res.json();
    if (!data.success) return;

    const badge = document.getElementById('admin2faStatusBadge');
    const details = document.getElementById('admin2faDetailsText');
    const btnSetup = document.getElementById('btnSetup2FA');
    const btnDisable = document.getElementById('btnDisable2FA');
    const btnRegen = document.getElementById('btnRegenRecoveryCodes');

    if (data.totp_enabled) {
      if (badge) {
        badge.textContent = 'Active (TOTP Protected)';
        badge.className = 'badge badge-success';
      }
      if (details) {
        details.textContent = `Two-factor authentication is active. ${data.remaining_recovery_codes} backup recovery code(s) remaining.`;
      }
      if (btnSetup) btnSetup.style.display = 'none';
      if (btnDisable) btnDisable.style.display = 'inline-flex';
      if (btnRegen) btnRegen.style.display = 'inline-flex';
    } else {
      if (badge) {
        badge.textContent = 'Disabled';
        badge.className = 'badge badge-secondary';
      }
      if (details) {
        details.textContent = 'Status: Not configured. Enable 2FA to protect administrative operations with mandatory TOTP verification.';
      }
      if (btnSetup) btnSetup.style.display = 'inline-flex';
      if (btnDisable) btnDisable.style.display = 'none';
      if (btnRegen) btnRegen.style.display = 'none';
    }
  } catch (err) {
    console.error('Error loading 2FA status:', err);
  }
}

async function handleStart2faSetup() {
  const modal = document.getElementById('admin2faSetupModal');
  const step1 = document.getElementById('setup2faStep1');
  const step2 = document.getElementById('setup2faStep2');
  const errEl = document.getElementById('setup2faError');
  const qrContainer = document.getElementById('setup2faQrContainer');
  const otpInput = document.getElementById('setup2faOtp');

  if (errEl) errEl.style.display = 'none';
  if (otpInput) otpInput.value = '';
  if (step1) step1.style.display = 'block';
  if (step2) step2.style.display = 'none';

  try {
    const res = await adminFetch('/api/admin/2fa/setup-begin', { method: 'POST' });
    const data = await res.json();
    if (!data.success) {
      alert(data.error || 'Failed to start 2FA configuration.');
      return;
    }

    pending2faSetupData = data;
    document.getElementById('setup2faSecretText').value = data.secret;

    qrContainer.innerHTML = '';
    if (window.QRCode) {
      new window.QRCode(qrContainer, {
        text: data.provisioning_uri,
        width: 180,
        height: 180,
        colorDark: '#000000',
        colorLight: '#ffffff',
        correctLevel: window.QRCode.CorrectLevel.M
      });
    } else {
      qrContainer.innerHTML = '<div style="padding: 16px; text-align: center; color: var(--color-text-secondary); font-size: 13px;">' +
        'Enter this key in your authenticator app:<br>' +
        '<code style="font-size: 14px; font-weight: bold; letter-spacing: 1px; color: var(--color-primary);">' + data.secret + '</code>' +
        '</div>';
    }

    modal.style.display = 'flex';
    modal.classList.add('active');
    setTimeout(() => { if (otpInput) otpInput.focus(); }, 150);

  } catch (err) {
    alert(`Error initiating 2FA setup: ${err.message}`);
  }
}

async function handleConfirm2faSetup(e) {
  e.preventDefault();
  const errEl = document.getElementById('setup2faError');
  errEl.style.display = 'none';

  const otpInput = document.getElementById('setup2faOtp');
  const otp = otpInput ? otpInput.value.trim() : '';

  if (!otp || !/^\d{6}$/.test(otp)) {
    errEl.textContent = 'Please enter the 6-digit code shown in your authenticator app.';
    errEl.style.display = 'block';
    return;
  }

  try {
    const res = await adminFetch('/api/admin/2fa/setup-confirm', {
      method: 'POST',
      body: JSON.stringify({ otp })
    });
    const data = await res.json();

    if (!data.success) {
      errEl.textContent = data.error || 'Verification failed.';
      errEl.style.display = 'block';
      return;
    }

    pending2faSetupData = data;

    // Show Step 2 (Recovery Codes)
    document.getElementById('setup2faStep1').style.display = 'none';
    const step2 = document.getElementById('setup2faStep2');
    step2.style.display = 'block';

    const list = document.getElementById('setup2faRecoveryList');
    list.innerHTML = '';
    (data.recovery_codes || []).forEach(code => {
      const item = document.createElement('div');
      item.textContent = code;
      list.appendChild(item);
    });

    const chk = document.getElementById('chkSavedRecoveryCodes');
    if (chk) chk.checked = false;
    const btnFinish = document.getElementById('btnFinish2faSetup');
    if (btnFinish) btnFinish.disabled = true;

  } catch (err) {
    errEl.textContent = `Error verifying setup code: ${err.message}`;
    errEl.style.display = 'block';
  }
}

async function handleDisable2FA() {
  const pwd = prompt('Enter your administrator password to disable Two-Factor Authentication:');
  if (!pwd) return;

  const otp = prompt('Enter your current 6-digit authenticator code (optional):') || '';

  try {
    const res = await adminFetch('/api/admin/2fa/disable', {
      method: 'POST',
      body: JSON.stringify({ password: pwd, otp: otp.trim() })
    });
    const data = await res.json();
    if (!data.success) {
      alert(data.error || 'Failed to disable 2FA.');
      return;
    }
    alert('Two-factor authentication has been disabled.');
    loadAdmin2faStatus();
  } catch (err) {
    alert(`Error disabling 2FA: ${err.message}`);
  }
}

async function handleRegenerateRecoveryCodes() {
  const otp = prompt('Enter your current 6-digit authenticator code to regenerate recovery codes:');
  if (!otp || !/^\d{6}$/.test(otp.trim())) {
    if (otp) alert('Please provide a valid 6-digit code.');
    return;
  }

  try {
    const res = await adminFetch('/api/admin/2fa/regenerate-recovery-codes', {
      method: 'POST',
      body: JSON.stringify({ otp: otp.trim() })
    });
    const data = await res.json();
    if (!data.success) {
      alert(data.error || 'Failed to regenerate recovery codes.');
      return;
    }

    const codes = (data.recovery_codes || []).join('\n');
    alert('New Emergency Recovery Codes (store these securely):\n\n' + codes);
    loadAdmin2faStatus();
  } catch (err) {
    alert(`Error regenerating recovery codes: ${err.message}`);
  }
}


