'use strict';

/**
 * Shared helpers for optional subpath deployments (e.g., /attdnohs behind Apache ProxyPass).
 * Supports APP_BASE_PATH in .env as well as X-Forwarded-Prefix from reverse proxies.
 */

const SAFE_BASE_PATH_RE = /^\/[a-zA-Z0-9._-]+(?:\/[a-zA-Z0-9._-]+)*$/;

function normalizeBasePath(rawValue) {
  if (!rawValue || typeof rawValue !== 'string') return '';
  const first = rawValue.split(',')[0].trim();
  if (!first || first === '/') return '';
  const normalized = '/' + first.replace(/^\/+/, '').replace(/\/+$/, '');
  if (normalized === '/' || !SAFE_BASE_PATH_RE.test(normalized) || /(?:^|\/)\.\.?(?:\/|$)/.test(normalized)) {
    return '';
  }
  return normalized;
}

function getEnvBasePath() {
  return normalizeBasePath(process.env.APP_BASE_PATH || '');
}

function getRequestBasePath(req) {
  const envBase = getEnvBasePath();
  if (envBase) return envBase;
  if (req && req.appBasePath) return normalizeBasePath(req.appBasePath);
  const forwardedPrefix = req && req.headers ? req.headers['x-forwarded-prefix'] : '';
  return normalizeBasePath(forwardedPrefix);
}

function getCookiePath(req) {
  return getRequestBasePath(req) || '/';
}

module.exports = {
  normalizeBasePath,
  getEnvBasePath,
  getRequestBasePath,
  getCookiePath
};
