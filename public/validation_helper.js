'use strict';

/**
 * Universal Form Validation & User Experience Helper
 *
 * Provides real-time field validation, error message placement,
 * duplicate submission suppression, and valid value retention across forms.
 */

window.ValidationHelper = {
  // Validators
  isValidEmail(email) {
    if (!email || typeof email !== 'string') return false;
    const re = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    return re.test(email.trim());
  },

  isCderEmail(email) {
    if (!this.isValidEmail(email)) return false;
    return email.toLowerCase().includes('cder');
  },

  isValidPhone(phone) {
    if (!phone || typeof phone !== 'string') return false;
    const clean = phone.replace(/[\s\-\(\)\+]/g, '');
    return /^[6-9]\d{9}$/.test(clean.slice(-10));
  },

  isValidPassword(pwd) {
    if (!pwd || typeof pwd !== 'string' || pwd.length < 8) return false;
    const hasUpper = /[A-Z]/.test(pwd);
    const hasLower = /[a-z]/.test(pwd);
    const hasDigit = /[0-9]/.test(pwd);
    const hasSpecial = /[^A-Za-z0-9]/.test(pwd);
    return hasUpper && hasLower && hasDigit && hasSpecial;
  },

  isValidDob(dobStr) {
    if (!dobStr || !/^\d{4}-\d{2}-\d{2}$/.test(dobStr)) return false;
    const birth = new Date(dobStr);
    if (isNaN(birth.getTime())) return false;
    const today = new Date();
    let age = today.getFullYear() - birth.getFullYear();
    const m = today.getMonth() - birth.getMonth();
    if (m < 0 || (m === 0 && today.getDate() < birth.getDate())) age--;
    return age >= 18;
  },

  // DOM Helpers
  showFieldError(elementOrId, message) {
    const el = typeof elementOrId === 'string' ? document.getElementById(elementOrId) : elementOrId;
    if (!el) return;

    el.classList.add('is-invalid');
    el.classList.remove('is-valid');

    // Find or create feedback element
    const container = el.closest('.form-group') || el.parentNode;
    let feedback = container.querySelector('.form-feedback-error');
    if (!feedback) {
      feedback = document.createElement('div');
      feedback.className = 'form-feedback-error';
      container.appendChild(feedback);
    }
    feedback.textContent = message;
    feedback.style.display = 'block';
  },

  clearFieldError(elementOrId) {
    const el = typeof elementOrId === 'string' ? document.getElementById(elementOrId) : elementOrId;
    if (!el) return;

    el.classList.remove('is-invalid');
    const container = el.closest('.form-group') || el.parentNode;
    const feedback = container.querySelector('.form-feedback-error');
    if (feedback) {
      feedback.textContent = '';
      feedback.style.display = 'none';
    }
  },

  clearAllErrors(formOrContainer) {
    const container = typeof formOrContainer === 'string' ? document.getElementById(formOrContainer) : formOrContainer;
    if (!container) return;

    container.querySelectorAll('.is-invalid').forEach(el => el.classList.remove('is-invalid'));
    container.querySelectorAll('.form-feedback-error').forEach(el => {
      el.textContent = '';
      el.style.display = 'none';
    });
  },

  /**
   * Disable a button during processing and show loading state to prevent double clicks
   *
   * @param {HTMLButtonElement|string} buttonOrId
   * @param {boolean} isProcessing
   * @param {string} [loadingText='Processing...']
   */
  setButtonProcessing(buttonOrId, isProcessing, loadingText = 'Processing...') {
    const btn = typeof buttonOrId === 'string' ? document.getElementById(buttonOrId) : buttonOrId;
    if (!btn) return;

    if (isProcessing) {
      if (!btn.dataset.originalText) {
        btn.dataset.originalText = btn.innerHTML;
      }
      btn.disabled = true;
      btn.classList.add('btn-processing');
      btn.innerHTML = `<span class="spinner" style="display:inline-block; width:12px; height:12px; border:2px solid #fff; border-top-color:transparent; border-radius:50%; animation:spin 0.6s linear infinite; margin-right:6px; vertical-align:middle;"></span>${loadingText}`;
    } else {
      btn.disabled = false;
      btn.classList.remove('btn-processing');
      if (btn.dataset.originalText) {
        btn.innerHTML = btn.dataset.originalText;
        delete btn.dataset.originalText;
      }
    }
  }
};

