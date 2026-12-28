(function(global) {
  'use strict';

  function normalizeBasePath(raw) {
    if (!raw || typeof raw !== 'string') return '';
    var cleaned = raw.trim().replace(/\/+$/, '');
    if (!cleaned || cleaned === '/') return '';
    if (cleaned.charAt(0) !== '/') cleaned = '/' + cleaned;
    return cleaned;
  }

  function detectBasePath() {
    if (typeof global.__APP_BASE_PATH__ === 'string') {
      return normalizeBasePath(global.__APP_BASE_PATH__);
    }
    var p = (global.location && global.location.pathname) || '/';
    var stripped = p.replace(
      /\/(?:index\.html|login\.html|admin-login\.html|admin\.html|admin\/?|ems(?:\/index\.html|\/)?)$/,
      ''
    );
    return normalizeBasePath(stripped);
  }

  var basePath = detectBasePath();
  global.APP_BASE_PATH = basePath;

  function appUrl(path) {
    if (path == null) return '';
    var str = String(path);
    if (
      !str ||
      /^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i.test(str)
    ) {
      return str;
    }
    if (!basePath) return str;
    if (str === basePath || str.indexOf(basePath + '/') === 0 || str.indexOf(basePath + '?') === 0) {
      return str;
    }
    if (str.charAt(0) === '/') {
      return basePath + str;
    }
    return str;
  }

  global.appUrl = appUrl;

  if (typeof global.fetch === 'function' && basePath) {
    var nativeFetch = global.fetch.bind(global);
    global.fetch = function(input, init) {
      if (typeof input === 'string' && (input === '/api' || input.indexOf('/api/') === 0 || input === '/ems' || input.indexOf('/ems/') === 0)) {
        input = appUrl(input);
      } else if (typeof Request !== 'undefined' && input instanceof Request) {
        try {
          var u = new URL(input.url);
          if (u.origin === global.location.origin && (u.pathname === '/api' || u.pathname.indexOf('/api/') === 0 || u.pathname === '/ems' || u.pathname.indexOf('/ems/') === 0)) {
            if (u.pathname.indexOf(basePath + '/') !== 0) {
              input = new Request(appUrl(u.pathname) + u.search, input);
            }
          }
        } catch (_) {}
      }
      return nativeFetch(input, init);
    };
  }
})(window);
