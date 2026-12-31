'use strict';

/**
 * Standalone Employer Administrator Authentication Controller.
 * Served exclusively when unauthenticated so admin dashboard HTML/JS stays hidden on the server.
 */

let pendingAdminChallengeToken = null;

function showLoginModal() {
  const loginModal = document.getElementById('adminLoginModal');
  if (loginModal) {
    loginModal.style.display = 'flex';
    loginModal.classList.add('active');
  }
}

function saveSessionAndRedirect(data) {
  const session = {
    token: data.token || (data.admin_session && data.admin_session.token),
    employer: data.employer,
    admin_username: data.admin_session.admin_username,
    display_name: data.admin_session.display_name || data.admin_session.admin_username,
    role: data.admin_session.role || 'super_admin',
    permissions: data.admin_session.permissions || ['*'],
    is_readonly: Boolean(data.admin_session.is_readonly),
    employer_id: data.employer.id
  };
  localStorage.setItem('apex_employer_admin_session', JSON.stringify(session));
  window.location.replace(window.appUrl ? window.appUrl('/admin.html') : 'admin.html');
}

document.addEventListener('DOMContentLoaded', () => {
  localStorage.removeItem('apex_employer_admin_session');

  const loginForm = document.getElementById('adminLoginForm');
  const otpForm = document.getElementById('adminOtpForm');
  const recoveryForm = document.getElementById('adminRecoveryForm');

  if (loginForm) {
    loginForm.addEventListener('submit', async (e) => {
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
        const data = await res.json().catch(() => ({ success: false, error: `Server error (${res.status}): Please check backend service.` }));

        if (!res.ok || !data.success) {
          errorEl.textContent = data.error || 'Authentication failed.';
          errorEl.style.display = 'block';
          return;
        }

        if (data.requires_2fa) {
          pendingAdminChallengeToken = data.challenge_token;
          const loginModal = document.getElementById('adminLoginModal');
          loginModal.classList.remove('active');
          loginModal.style.display = 'none';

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

        saveSessionAndRedirect(data);
      } catch (err) {
        errorEl.textContent = `Connection error: ${err.message || 'Unable to reach backend server.'}`;
        errorEl.style.display = 'block';
      }
    });
  }

  if (otpForm) {
    otpForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      const errorEl = document.getElementById('adminOtpError');
      errorEl.style.display = 'none';

      const otp = (document.getElementById('adminOtpCode')?.value || '').trim();
      if (!/^\d{6}$/.test(otp)) {
        errorEl.textContent = 'Please enter a valid 6-digit verification code.';
        errorEl.style.display = 'block';
        return;
      }

      try {
        const res = await fetch('/api/auth/employer/verify-otp', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ challenge_token: pendingAdminChallengeToken, otp })
        });
        const data = await res.json().catch(() => ({ success: false, error: `Server error (${res.status}): Please check backend service.` }));

        if (!res.ok || !data.success) {
          errorEl.textContent = data.error || 'Invalid verification code.';
          errorEl.style.display = 'block';
          return;
        }

        pendingAdminChallengeToken = null;
        saveSessionAndRedirect(data);
      } catch (err) {
        errorEl.textContent = `Connection error: ${err.message || 'Unable to reach backend server.'}`;
        errorEl.style.display = 'block';
      }
    });
  }

  if (recoveryForm) {
    recoveryForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      const errorEl = document.getElementById('adminRecoveryError');
      errorEl.style.display = 'none';

      const code = (document.getElementById('adminRecoveryInput')?.value || '').trim().toUpperCase();
      if (!code) {
        errorEl.textContent = 'Please enter a recovery code.';
        errorEl.style.display = 'block';
        return;
      }

      try {
        const res = await fetch('/api/auth/employer/use-recovery-code', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ challenge_token: pendingAdminChallengeToken, recovery_code: code })
        });
        const data = await res.json().catch(() => ({ success: false, error: `Server error (${res.status}): Please check backend service.` }));

        if (!res.ok || !data.success) {
          errorEl.textContent = data.error || 'Invalid recovery code.';
          errorEl.style.display = 'block';
          return;
        }

        pendingAdminChallengeToken = null;
        saveSessionAndRedirect(data);
      } catch (err) {
        errorEl.textContent = `Connection error: ${err.message || 'Unable to reach backend server.'}`;
        errorEl.style.display = 'block';
      }
    });
  }

  document.getElementById('linkUseRecoveryCode')?.addEventListener('click', (e) => {
    e.preventDefault();
    const otpModal = document.getElementById('adminOtpModal');
    otpModal.style.display = 'none';
    otpModal.classList.remove('active');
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

  document.getElementById('linkBackToOtp')?.addEventListener('click', (e) => {
    e.preventDefault();
    const recModal = document.getElementById('adminRecoveryCodeModal');
    recModal.style.display = 'none';
    recModal.classList.remove('active');
    const otpModal = document.getElementById('adminOtpModal');
    const otpErr = document.getElementById('adminOtpError');
    if (otpErr) otpErr.style.display = 'none';
    otpModal.style.display = 'flex';
    otpModal.classList.add('active');
    const otpInput = document.getElementById('adminOtpCode');
    if (otpInput) setTimeout(() => otpInput.focus(), 100);
  });

  document.getElementById('linkBackToAdminLogin')?.addEventListener('click', (e) => {
    e.preventDefault();
    pendingAdminChallengeToken = null;
    const otpModal = document.getElementById('adminOtpModal');
    otpModal.style.display = 'none';
    otpModal.classList.remove('active');
    showLoginModal();
  });

  document.getElementById('linkCancelRecovery')?.addEventListener('click', (e) => {
    e.preventDefault();
    pendingAdminChallengeToken = null;
    const recModal = document.getElementById('adminRecoveryCodeModal');
    recModal.style.display = 'none';
    recModal.classList.remove('active');
    showLoginModal();
  });
});
