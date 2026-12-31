'use strict';

/**
 * Standalone Employee Authentication Controller (Sign In & Sign Up).
 * Served exclusively when unauthenticated so workspace HTML/JS stays hidden on the server.
 */

let signupCameraStream = null;
let signupSimCanvas = null;
let signupSimAnim = null;
let enrolledSignupFace = { photo: null, descriptor: null };
let currentSignupPreIssued = { employee_id: '', id_token: '' };
let pendingPasswordResetJwt = null;

window.openForgotPasswordPanel = function() {
  pendingPasswordResetJwt = null;
  const signInPanel = document.getElementById('authSignInPanel');
  const signUpPanel = document.getElementById('authSignUpPanel');
  const forgotPanel = document.getElementById('authForgotPasswordPanel');
  if (signInPanel) signInPanel.style.display = 'none';
  if (signUpPanel) signUpPanel.style.display = 'none';
  if (forgotPanel) forgotPanel.style.display = 'block';

  const checkForm = document.getElementById('forgotCheckForm');
  const completeForm = document.getElementById('forgotCompleteForm');
  const contactCard = document.getElementById('forgotContactAdminCard');
  const banner = document.getElementById('forgotInfoBanner');
  if (checkForm) checkForm.style.display = 'block';
  if (completeForm) completeForm.style.display = 'none';
  if (contactCard) contactCard.style.display = 'none';
  if (banner) banner.style.display = 'none';

  const loginId = (document.getElementById('loginEmployeeId')?.value || '').trim();
  const forgotInput = document.getElementById('forgotIdentifier');
  if (forgotInput && loginId && !forgotInput.value) forgotInput.value = loginId;
  setTimeout(() => forgotInput?.focus(), 50);
};

window.closeForgotPasswordPanel = function() {
  pendingPasswordResetJwt = null;
  const forgotPanel = document.getElementById('authForgotPasswordPanel');
  const signInPanel = document.getElementById('authSignInPanel');
  if (forgotPanel) forgotPanel.style.display = 'none';
  if (signInPanel) signInPanel.style.display = 'block';
};

function showForgotBanner(msg, isError = false) {
  const banner = document.getElementById('forgotInfoBanner');
  if (!banner) return;
  banner.textContent = msg;
  banner.style.display = 'block';
  banner.style.background = isError ? '#fef2f2' : '#f0fdf4';
  banner.style.border = isError ? '1px solid #fecaca' : '1px solid #bbf7d0';
  banner.style.color = isError ? '#991b1b' : '#166534';
}

document.addEventListener('DOMContentLoaded', () => {
  const checkForm = document.getElementById('forgotCheckForm');
  const completeForm = document.getElementById('forgotCompleteForm');

  if (checkForm) {
    checkForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      const btn = document.getElementById('btnCheckResetAccess');
      const contactCard = document.getElementById('forgotContactAdminCard');
      const banner = document.getElementById('forgotInfoBanner');
      if (contactCard) contactCard.style.display = 'none';
      if (banner) banner.style.display = 'none';

      const identifier = (document.getElementById('forgotIdentifier')?.value || '').trim();
      const employer_id = document.getElementById('loginEmployerSelect')?.value || 'ORG-001';
      if (!identifier) {
        showForgotBanner('Please enter your Employee ID or registered email address.', true);
        return;
      }

      if (btn) { btn.disabled = true; btn.textContent = 'Checking...'; }
      try {
        const res = await fetch('/api/auth/employee/password-reset/check', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ employer_id, identifier })
        });
        const data = await res.json().catch(() => ({ success: false, error: 'Server error' }));
        if (!res.ok || !data.success) {
          showForgotBanner(data.error || 'Unable to verify reset access.', true);
          return;
        }
        if (!data.reset_allowed) {
          if (contactCard) contactCard.style.display = 'block';
          return;
        }

        pendingPasswordResetJwt = data.reset_token;
        checkForm.style.display = 'none';
        if (completeForm) completeForm.style.display = 'block';
        const verifiedNameEl = document.getElementById('forgotVerifiedName');
        if (verifiedNameEl) verifiedNameEl.textContent = `${data.employee_name || ''} (${data.employee_id || ''})`.trim();
        setTimeout(() => document.getElementById('forgotNewPassword')?.focus(), 50);
      } catch (err) {
        showForgotBanner(`Connection error: ${err.message}`, true);
      } finally {
        if (btn) { btn.disabled = false; btn.textContent = 'Check Reset Access'; }
      }
    });
  }

  if (completeForm) {
    completeForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      const btn = document.getElementById('btnCompleteReset');
      const newPassword = document.getElementById('forgotNewPassword')?.value || '';
      const confirmPassword = document.getElementById('forgotConfirmPassword')?.value || '';

      if (newPassword !== confirmPassword) {
        showForgotBanner('New password and confirm password do not match.', true);
        return;
      }
      if (!pendingPasswordResetJwt) {
        showForgotBanner('Reset session expired. Please check reset access again.', true);
        return;
      }

      if (btn) { btn.disabled = true; btn.textContent = 'Updating Password...'; }
      try {
        const res = await fetch('/api/auth/employee/password-reset/complete', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            reset_token: pendingPasswordResetJwt,
            new_password: newPassword,
            confirm_password: confirmPassword
          })
        });
        const data = await res.json().catch(() => ({ success: false, error: 'Server error' }));
        if (!res.ok || !data.success) {
          showForgotBanner(data.error || 'Failed to update password.', true);
          return;
        }

        pendingPasswordResetJwt = null;
        completeForm.reset();
        completeForm.style.display = 'none';
        showForgotBanner(data.message || 'Password updated successfully! You can now sign in.', false);
        setTimeout(() => window.closeForgotPasswordPanel(), 1800);
      } catch (err) {
        showForgotBanner(`Connection error: ${err.message}`, true);
      } finally {
        if (btn) { btn.disabled = false; btn.textContent = 'Update Password & Return to Sign In'; }
      }
    });
  }
});

const loginErrorBanner = document.getElementById('loginErrorBanner');
const loginErrorMessage = document.getElementById('loginErrorMessage');
const employeeLoginForm = document.getElementById('employeeLoginForm');
const employeeSignUpForm = document.getElementById('employeeSignUpForm');

window.togglePasswordVisibility = function(inputId, btn) {
  const input = document.getElementById(inputId);
  if (!input) return;
  const isPass = input.type === 'password';
  input.type = isPass ? 'text' : 'password';
  const icon = btn ? btn.querySelector('.eye-icon') : null;
  if (icon && window.Icons) {
    icon.innerHTML = isPass ? window.Icons.raw('eyeOff') : window.Icons.raw('eye');
  }
  if (btn) {
    btn.setAttribute('aria-label', isPass ? 'Hide password' : 'Show password');
    btn.setAttribute('title', isPass ? 'Hide password' : 'Show password');
  }
};

window.handleStateChange = function(selectedState, selectedDistrict = '') {
  const distEl = document.getElementById('signupDistrict');
  const stateEl = document.getElementById('signupState');
  if (!distEl) return;
  distEl.innerHTML = '';
  if (!selectedState) {
    distEl.innerHTML = '<option value="">Select State First</option>';
    distEl.disabled = true;
    return;
  }

  const canonicalState = (typeof window.normalizeIndianStateName === 'function')
    ? (window.normalizeIndianStateName(selectedState) || selectedState)
    : selectedState;

  if (stateEl && stateEl.value !== canonicalState) {
    stateEl.value = canonicalState;
  }

  const placeholder = document.createElement('option');
  placeholder.value = '';
  placeholder.textContent = 'Select District';
  distEl.appendChild(placeholder);

  const districts = (typeof window.getDistrictsForIndianState === 'function')
    ? window.getDistrictsForIndianState(canonicalState)
    : [];

  districts.forEach(d => {
    const opt = document.createElement('option');
    opt.value = d;
    opt.textContent = d;
    if (selectedDistrict && selectedDistrict.toLowerCase() === d.toLowerCase()) {
      opt.selected = true;
    }
    distEl.appendChild(opt);
  });
  distEl.disabled = false;
};

function initSignupDropdowns() {
  const stateEl = document.getElementById('signupState');
  const distEl = document.getElementById('signupDistrict');
  if (!stateEl || !distEl) return;

  if (stateEl.options.length <= 1) {
    stateEl.innerHTML = '<option value="">Select State / UT</option>';
    const states = (typeof window.getAllIndianStates === 'function')
      ? window.getAllIndianStates()
      : (window.INDIA_STATES_DISTRICTS ? Object.keys(window.INDIA_STATES_DISTRICTS).sort() : []);
    states.forEach(st => {
      const opt = document.createElement('option');
      opt.value = st;
      opt.textContent = st;
      stateEl.appendChild(opt);
    });
  }

  if (!stateEl.dataset.cascadeAttached) {
    stateEl.dataset.cascadeAttached = 'true';
    stateEl.addEventListener('change', () => window.handleStateChange(stateEl.value, ''));
    stateEl.addEventListener('input', () => window.handleStateChange(stateEl.value, ''));
  }

  if (stateEl.value) {
    const canonical = (typeof window.normalizeIndianStateName === 'function')
      ? (window.normalizeIndianStateName(stateEl.value) || stateEl.value)
      : stateEl.value;
    stateEl.value = canonical;
    window.handleStateChange(canonical);
  }
}

async function prepareSignupEmployeeId(forceRefresh = false) {
  const empIdInput = document.getElementById('signupEmployeeId');
  if (!empIdInput) return;
  if (!forceRefresh && currentSignupPreIssued.employee_id && empIdInput.value === currentSignupPreIssued.employee_id) {
    return;
  }
  empIdInput.value = '';
  empIdInput.placeholder = 'Generating Employee ID...';
  try {
    const res = await fetch('/api/auth/employee/next-id');
    const data = await res.json();
    if (data && data.success && data.employee_id) {
      currentSignupPreIssued.employee_id = data.employee_id;
      currentSignupPreIssued.id_token = data.id_token || '';
      empIdInput.value = data.employee_id;
      empIdInput.placeholder = data.employee_id;
    } else {
      empIdInput.placeholder = 'Auto-assigned upon registration';
    }
  } catch (_) {
    empIdInput.placeholder = 'Auto-assigned upon registration';
  }
}

window.switchAuthTab = function(tab) {
  if (loginErrorBanner) loginErrorBanner.style.display = 'none';
  const tabSignIn = document.getElementById('tabAuthSignIn');
  const tabSignUp = document.getElementById('tabAuthSignUp');
  const panelSignIn = document.getElementById('authSignInPanel');
  const panelSignUp = document.getElementById('authSignUpPanel');

  if (tab === 'signin') {
    tabSignIn.classList.add('active');
    tabSignUp.classList.remove('active');
    panelSignIn.style.display = 'block';
    panelSignUp.style.display = 'none';
    stopSignupCamera();
  } else {
    tabSignUp.classList.add('active');
    tabSignIn.classList.remove('active');
    panelSignUp.style.display = 'block';
    panelSignIn.style.display = 'none';
    initSignupDropdowns();
    prepareSignupEmployeeId();
  }
};

function stopSignupCamera() {
  if (signupSimAnim) {
    cancelAnimationFrame(signupSimAnim);
    signupSimAnim = null;
  }
  if (signupCameraStream) {
    if (signupCameraStream.getTracks) {
      signupCameraStream.getTracks().forEach(t => t.stop());
    }
    signupCameraStream = null;
  }
  if (signupSimCanvas) {
    signupSimCanvas.style.display = 'none';
  }
}

function startSimulatedSignupCamera() {
  const video = document.getElementById('signupFaceVideo');
  const thumb = document.getElementById('signupFaceThumb');
  const placeholder = document.getElementById('signupFacePlaceholder');
  const btnStart = document.getElementById('btnStartSignupCamera');
  const btnCapture = document.getElementById('btnCaptureSignupFace');
  const btnRetake = document.getElementById('btnRetakeSignupFace');
  const statusEl = document.getElementById('signupFaceStatus');
  const previewBox = document.getElementById('signupFacePreviewBox');

  if (!signupSimCanvas) {
    signupSimCanvas = document.createElement('canvas');
    signupSimCanvas.width = 320;
    signupSimCanvas.height = 320;
    signupSimCanvas.style.width = '100%';
    signupSimCanvas.style.height = '100%';
    signupSimCanvas.style.objectFit = 'cover';
  }

  const ctx = signupSimCanvas.getContext('2d');
  let frame = 0;

  const renderSim = () => {
    frame += 0.04;
    const grad = ctx.createLinearGradient(0, 0, 320, 320);
    grad.addColorStop(0, '#1e293b');
    grad.addColorStop(1, '#334155');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, 320, 320);

    const scanY = 65 + ((Math.sin(frame) + 1) / 2) * 150;
    ctx.strokeStyle = '#38bdf8';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(95, scanY);
    ctx.lineTo(225, scanY);
    ctx.stroke();

    ctx.fillStyle = '#38bdf8';
    ctx.font = 'bold 10px sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText('CAMERA READY', 160, 305);
    ctx.textAlign = 'start';

    if (signupCameraStream && signupCameraStream.isSimulated) {
      signupSimAnim = requestAnimationFrame(renderSim);
    }
  };

  signupCameraStream = { isSimulated: true, getTracks: () => [] };
  renderSim();

  let streamAttached = false;
  if (signupSimCanvas.captureStream) {
    try {
      const stream = signupSimCanvas.captureStream(25);
      stream.isSimulated = true;
      signupCameraStream = stream;
      video.srcObject = stream;
      video.style.display = 'block';
      signupSimCanvas.style.display = 'none';
      video.play().catch(() => {});
      streamAttached = true;
    } catch (_) {}
  }

  if (!streamAttached) {
    video.style.display = 'none';
    signupSimCanvas.style.display = 'block';
    if (previewBox && !previewBox.contains(signupSimCanvas)) {
      previewBox.appendChild(signupSimCanvas);
    }
  }

  thumb.style.display = 'none';
  placeholder.style.display = 'none';
  btnStart.style.display = 'none';
  btnCapture.style.display = 'inline-flex';
  btnRetake.style.display = 'none';
  statusEl.textContent = 'Camera active. Look inside circle and click Capture Face.';
}

async function startSignupFaceCamera() {
  const video = document.getElementById('signupFaceVideo');
  const thumb = document.getElementById('signupFaceThumb');
  const placeholder = document.getElementById('signupFacePlaceholder');
  const btnStart = document.getElementById('btnStartSignupCamera');
  const btnCapture = document.getElementById('btnCaptureSignupFace');
  const btnRetake = document.getElementById('btnRetakeSignupFace');
  const statusEl = document.getElementById('signupFaceStatus');

  stopSignupCamera();

  try {
    if (navigator.mediaDevices && navigator.mediaDevices.getUserMedia) {
      try {
        const stream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: 'user', width: { ideal: 320 }, height: { ideal: 320 } }
        });
        signupCameraStream = stream;
        video.srcObject = stream;
        video.style.display = 'block';
        if (signupSimCanvas) signupSimCanvas.style.display = 'none';
        thumb.style.display = 'none';
        placeholder.style.display = 'none';
        btnStart.style.display = 'none';
        btnCapture.style.display = 'inline-flex';
        btnRetake.style.display = 'none';
        statusEl.textContent = 'Look at camera and click Capture Face.';
        try { await video.play(); } catch (_) {}
        return;
      } catch (_) {}
    }
  } catch (_) {}

  startSimulatedSignupCamera();
}

async function captureSignupFace() {
  const video = document.getElementById('signupFaceVideo');
  const thumb = document.getElementById('signupFaceThumb');
  const btnCapture = document.getElementById('btnCaptureSignupFace');
  const btnRetake = document.getElementById('btnRetakeSignupFace');
  const statusEl = document.getElementById('signupFaceStatus');

  const canvas = document.createElement('canvas');
  canvas.width = 160;
  canvas.height = 160;
  const ctx = canvas.getContext('2d');

  let drawn = false;
  if (video && video.style.display !== 'none' && video.videoWidth > 0 && video.videoHeight > 0) {
    try {
      const minDim = Math.min(video.videoWidth, video.videoHeight);
      const startX = (video.videoWidth - minDim) / 2;
      const startY = (video.videoHeight - minDim) / 2;
      ctx.drawImage(video, startX, startY, minDim, minDim, 0, 0, 160, 160);
      drawn = true;
    } catch (_) {}
  }

  if (!drawn && signupSimCanvas) {
    try {
      ctx.drawImage(signupSimCanvas, 0, 0, 160, 160);
      drawn = true;
    } catch (_) {}
  }

  if (!drawn) {
    const grad = ctx.createLinearGradient(0, 0, 160, 160);
    grad.addColorStop(0, '#0284c7');
    grad.addColorStop(1, '#0369a1');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, 160, 160);
    ctx.fillStyle = '#ffffff';
    ctx.beginPath();
    ctx.arc(80, 65, 35, 0, Math.PI * 2);
    ctx.arc(80, 160, 60, 0, Math.PI * 2);
    ctx.fill();
  }

  const photoBase64 = canvas.toDataURL('image/jpeg', 0.85);
  statusEl.textContent = 'Computing biometric signature...';

  let descriptor = null;
  if (window.FaceBiometric) {
    if (video && video.videoWidth > 0) {
      try { descriptor = window.FaceBiometric.computeDescriptorFromVideo(video); } catch (_) {}
    }
    if (!descriptor && canvas) {
      try {
        const ext = window.FaceBiometric.extractDescriptor(canvas);
        descriptor = ext ? ext.vector : null;
      } catch (_) {}
    }
  }

  enrolledSignupFace = { photo: photoBase64, descriptor: descriptor || null };

  thumb.src = photoBase64;
  thumb.style.display = 'block';
  video.style.display = 'none';
  if (signupSimCanvas) signupSimCanvas.style.display = 'none';
  btnCapture.style.display = 'none';
  btnRetake.style.display = 'inline-flex';
  statusEl.innerHTML = descriptor
    ? '<span style="color: #10b981; font-weight: 600;">Biometric Face ID Enrolled</span>'
    : '<span style="color: #f59e0b; font-weight: 600;">Photo captured. For instant Face ID login, ensure your face is clearly visible and well-lit.</span>';

  stopSignupCamera();
}

function retakeSignupFace() {
  enrolledSignupFace = { photo: null, descriptor: null };
  const thumb = document.getElementById('signupFaceThumb');
  if (thumb) thumb.style.display = 'none';
  startSignupFaceCamera();
}

function showError(msg) {
  if (loginErrorMessage) loginErrorMessage.textContent = msg;
  if (loginErrorBanner) {
    loginErrorBanner.style.display = 'flex';
    loginErrorBanner.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }
}

document.addEventListener('DOMContentLoaded', () => {
  localStorage.removeItem('apex_employee_session');

  const lastId = localStorage.getItem('attendance_last_login_id');
  const loginIdEl = document.getElementById('loginEmployeeId');
  if (lastId && loginIdEl) loginIdEl.value = lastId;

  const dobInput = document.getElementById('signupDob');
  if (dobInput) {
    dobInput.setAttribute('max', new Date().toISOString().split('T')[0]);
  }

  document.getElementById('btnStartSignupCamera')?.addEventListener('click', startSignupFaceCamera);
  document.getElementById('btnCaptureSignupFace')?.addEventListener('click', captureSignupFace);
  document.getElementById('btnRetakeSignupFace')?.addEventListener('click', retakeSignupFace);

  if (employeeLoginForm) {
    employeeLoginForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (loginErrorBanner) loginErrorBanner.style.display = 'none';
      const submitBtn = document.getElementById('btnSubmitLogin');
      submitBtn.disabled = true;
      submitBtn.textContent = 'Signing in...';

      const payload = {
        employer_id: document.getElementById('loginEmployerSelect').value,
        login_id: document.getElementById('loginEmployeeId').value.trim(),
        password: document.getElementById('loginEmployeePassword').value
      };

      try {
        const res = await fetch('/api/auth/employee/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload)
        });
        const data = await res.json().catch(() => null);
        if (!res.ok || !data || !data.success) {
          showError((data && data.error) || 'Authentication failed. Please check your credentials.');
          submitBtn.disabled = false;
          submitBtn.textContent = 'Sign In';
          return;
        }

        const sessionData = {
          token: data.token || null,
          employee: data.employee,
          employer: data.employer
        };
        localStorage.setItem('apex_employee_session', JSON.stringify(sessionData));
        try {
          if (data.employee && data.employee.id) {
            localStorage.setItem('attendance_last_login_id', data.employee.id);
          }
          localStorage.setItem('attendance_last_auth_method', 'creds');
        } catch (_) {}

        stopSignupCamera();
        window.location.replace(window.appUrl ? window.appUrl('/') : './');
      } catch (_) {
        showError('Connection error.');
        submitBtn.disabled = false;
        submitBtn.textContent = 'Sign In';
      }
    });
  }

  if (employeeSignUpForm) {
    employeeSignUpForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (loginErrorBanner) loginErrorBanner.style.display = 'none';

      const name = document.getElementById('signupName')?.value.trim();
      if (!name) return showError('Please enter your Full Name.');

      const dob = document.getElementById('signupDob')?.value.trim();
      if (!dob) return showError('Date of Birth is required.');
      const dobMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dob);
      if (!dobMatch) return showError('Date of Birth must be in YYYY-MM-DD format.');
      const year = parseInt(dobMatch[1], 10);
      const month = parseInt(dobMatch[2], 10);
      const day = parseInt(dobMatch[3], 10);
      if (year < 1900 || month < 1 || month > 12 || day < 1 || day > 31) {
        return showError('Please enter a valid Date of Birth.');
      }
      const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
      if (day > daysInMonth) return showError('Date of Birth contains an impossible calendar date.');
      const dobDate = new Date(Date.UTC(year, month - 1, day));
      const now = new Date();
      const todayUtc = new Date(Date.UTC(now.getFullYear(), now.getMonth(), now.getDate()));
      if (dobDate > todayUtc) return showError('Date of Birth cannot be in the future.');

      const rawPhone = document.getElementById('signupPhone')?.value.trim() || '';
      if (!rawPhone) return showError('Mobile number is required.');
      let cleanedPhone = rawPhone.replace(/[\s\-\(\)\.]/g, '');
      if (cleanedPhone.startsWith('+91')) cleanedPhone = cleanedPhone.slice(3);
      else if (cleanedPhone.startsWith('0') && cleanedPhone.length === 11) cleanedPhone = cleanedPhone.slice(1);
      else if (cleanedPhone.startsWith('91') && cleanedPhone.length === 12) cleanedPhone = cleanedPhone.slice(2);
      if (!/^[6-9]\d{9}$/.test(cleanedPhone)) return showError('Please enter a valid 10-digit mobile number.');

      const email = document.getElementById('signupEmail')?.value.trim() || '';
      if (!email) return showError('Email address is required.');
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return showError('Please enter a valid email address.');

      const pass = document.getElementById('signupPassword').value;
      const confirmPass = document.getElementById('signupConfirmPassword').value;
      if (pass !== confirmPass) return showError('Passwords do not match. Please re-enter your password.');

      const submitBtn = document.getElementById('btnSubmitSignup');
      submitBtn.disabled = true;
      submitBtn.textContent = 'Creating Account...';

      const empIdField = document.getElementById('signupEmployeeId');
      const chosenEmpId = (empIdField && empIdField.value.trim()) || currentSignupPreIssued.employee_id || null;
      const chosenIdToken = currentSignupPreIssued.id_token || null;

      const payload = {
        name,
        dob,
        email,
        phone: cleanedPhone,
        employee_id: chosenEmpId,
        id_token: chosenIdToken,
        employer_id: document.getElementById('signupEmployerSelect').value,
        department: document.getElementById('signupDepartment').value,
        designation: document.getElementById('signupDesignation').value.trim(),
        state: document.getElementById('signupState').value || null,
        district: document.getElementById('signupDistrict').value || null,
        password: pass,
        face_photo: enrolledSignupFace.photo,
        face_descriptor: enrolledSignupFace.descriptor
      };

      try {
        const res = await fetch('/api/auth/employee/signup', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload)
        });
        const data = await res.json().catch(() => null);
        if (!res.ok || !data || !data.success) {
          showError((data && data.error) || 'Registration failed.');
          submitBtn.disabled = false;
          submitBtn.textContent = 'Create Account & Enter Workspace';
          return;
        }

        const sessionData = {
          token: data.token || null,
          employee: data.employee,
          employer: data.employer
        };
        localStorage.setItem('apex_employee_session', JSON.stringify(sessionData));
        stopSignupCamera();
        window.location.replace(window.appUrl ? window.appUrl('/') : './');
      } catch (err) {
        showError('Connection error during registration: ' + err.message);
        submitBtn.disabled = false;
        submitBtn.textContent = 'Create Account & Enter Workspace';
      }
    });
  }
});
