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

  var NAME_SALUTATIONS = {
    dr: 'Dr.',
    'dr.': 'Dr.',
    mr: 'Mr.',
    'mr.': 'Mr.',
    mrs: 'Mrs.',
    'mrs.': 'Mrs.',
    ms: 'Ms.',
    'ms.': 'Ms.',
    prof: 'Prof.',
    'prof.': 'Prof.',
    shri: 'Shri',
    'shri.': 'Shri',
    smt: 'Smt.',
    'smt.': 'Smt.'
  };

  function capitalizeSegment(seg) {
    if (!seg) return '';
    return seg.charAt(0).toUpperCase() + seg.slice(1).toLowerCase();
  }

  function formatPersonName(rawName) {
    if (rawName == null) return '';
    var cleaned = String(rawName).trim().replace(/\s+/g, ' ');
    if (!cleaned) return '';
    return cleaned.split(' ').map(function(word) {
      var lower = word.toLowerCase();
      if (Object.prototype.hasOwnProperty.call(NAME_SALUTATIONS, lower)) {
        return NAME_SALUTATIONS[lower];
      }
      if (word.indexOf('-') !== -1) {
        return word.split('-').map(capitalizeSegment).join('-');
      }
      return capitalizeSegment(word);
    }).join(' ');
  }

  function formatGreetingName(rawName) {
    var formatted = formatPersonName(rawName);
    if (!formatted) return '';
    var parts = formatted.split(' ').filter(Boolean);
    if (parts.length === 0) return '';
    var firstLower = parts[0].toLowerCase();
    if (Object.prototype.hasOwnProperty.call(NAME_SALUTATIONS, firstLower) && parts.length > 1) {
      return parts[0] + ' ' + parts[1];
    }
    return parts[0];
  }

  global.formatPersonName = formatPersonName;
  global.formatGreetingName = formatGreetingName;

  function readCookie(name) {
    try {
      var cookies = (global.document && global.document.cookie) ? global.document.cookie.split(';') : [];
      var prefix = name + '=';
      for (var i = 0; i < cookies.length; i++) {
        var part = cookies[i].trim();
        if (part.indexOf(prefix) === 0) {
          return decodeURIComponent(part.slice(prefix.length));
        }
      }
    } catch (_) {}
    return '';
  }

  function getHeader(headers, targetName) {
    if (!headers) return '';
    var lower = targetName.toLowerCase();
    if (typeof Headers !== 'undefined' && headers instanceof Headers) {
      return headers.get(targetName) || '';
    }
    if (Array.isArray(headers)) {
      for (var i = 0; i < headers.length; i++) {
        if (headers[i] && String(headers[i][0]).toLowerCase() === lower) {
          return String(headers[i][1] || '');
        }
      }
      return '';
    }
    var keys = Object.keys(headers);
    for (var j = 0; j < keys.length; j++) {
      if (keys[j].toLowerCase() === lower) {
        return String(headers[keys[j]] || '');
      }
    }
    return '';
  }

  function mergeHeaders(baseHeaders, extra) {
    if (typeof Headers !== 'undefined') {
      var h = new Headers(baseHeaders || undefined);
      var extraKeys = Object.keys(extra);
      for (var i = 0; i < extraKeys.length; i++) {
        h.set(extraKeys[i], extra[extraKeys[i]]);
      }
      return h;
    }
    var out = {};
    if (baseHeaders && typeof baseHeaders === 'object') {
      var keys = Object.keys(baseHeaders);
      for (var k = 0; k < keys.length; k++) {
        out[keys[k]] = baseHeaders[keys[k]];
      }
    }
    var eKeys = Object.keys(extra);
    for (var m = 0; m < eKeys.length; m++) {
      out[eKeys[m]] = extra[eKeys[m]];
    }
    return out;
  }

  function isSameOriginApiPath(pathname) {
    if (!pathname) return false;
    if (pathname === '/api' || pathname.indexOf('/api/') === 0) return true;
    if (basePath && (pathname === basePath + '/api' || pathname.indexOf(basePath + '/api/') === 0)) {
      return true;
    }
    return false;
  }

  if (typeof global.fetch === 'function') {
    var nativeFetch = global.fetch.bind(global);
    var cachedCsrfToken = '';
    var csrfPromise = null;

    function ensureCsrfToken(forceRefresh) {
      if (!forceRefresh) {
        var fromCookie = readCookie('XSRF-TOKEN');
        if (fromCookie) {
          cachedCsrfToken = fromCookie;
          return Promise.resolve(fromCookie);
        }
        if (cachedCsrfToken) {
          return Promise.resolve(cachedCsrfToken);
        }
      } else {
        cachedCsrfToken = '';
      }

      if (csrfPromise && !forceRefresh) {
        return csrfPromise;
      }

      csrfPromise = nativeFetch(appUrl('/api/csrf-token'), {
        method: 'GET',
        credentials: 'same-origin'
      }).then(function(res) {
        return res.json().catch(function() { return {}; });
      }).then(function(data) {
        var token = (data && data.csrfToken) || readCookie('XSRF-TOKEN') || '';
        if (token) cachedCsrfToken = token;
        csrfPromise = null;
        return token;
      }).catch(function() {
        csrfPromise = null;
        return readCookie('XSRF-TOKEN') || '';
      });

      return csrfPromise;
    }

    global.fetch = function(input, init) {
      var targetInput = input;
      var targetPath = '';

      if (typeof input === 'string') {
        if (basePath && (input === '/api' || input.indexOf('/api/') === 0 || input === '/ems' || input.indexOf('/ems/') === 0)) {
          targetInput = appUrl(input);
        }
        try {
          var origin = (global.location && global.location.origin) || 'http://localhost';
          var parsedStr = new URL(targetInput, origin);
          if (!global.location || parsedStr.origin === origin) {
            targetPath = parsedStr.pathname;
          }
        } catch (_) {
          targetPath = targetInput.split('?')[0];
        }
      } else if (typeof Request !== 'undefined' && input instanceof Request) {
        try {
          var u = new URL(input.url);
          var reqOrigin = (global.location && global.location.origin) || u.origin;
          if (u.origin === reqOrigin) {
            targetPath = u.pathname;
            if (basePath && (u.pathname === '/api' || u.pathname.indexOf('/api/') === 0 || u.pathname === '/ems' || u.pathname.indexOf('/ems/') === 0)) {
              if (u.pathname.indexOf(basePath + '/') !== 0) {
                var rewrittenPath = appUrl(u.pathname);
                targetInput = new Request(rewrittenPath + u.search, input);
                targetPath = rewrittenPath;
              }
            }
          }
        } catch (_) {}
      }

      var method = ((init && init.method) || (typeof Request !== 'undefined' && targetInput instanceof Request && targetInput.method) || 'GET').toUpperCase();
      var isUnsafe = method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS';

      if (!isUnsafe || !isSameOriginApiPath(targetPath)) {
        return nativeFetch(targetInput, init);
      }

      var existingHeaders = (init && init.headers) || (typeof Request !== 'undefined' && targetInput instanceof Request && targetInput.headers) || undefined;
      var authHeader = getHeader(existingHeaders, 'Authorization');
      var explicitCsrf = getHeader(existingHeaders, 'X-CSRF-Token') || getHeader(existingHeaders, 'X-XSRF-Token');

      if ((authHeader && authHeader.toLowerCase().indexOf('bearer ') === 0) || explicitCsrf) {
        return nativeFetch(targetInput, init);
      }

      function sendWithCsrf(token) {
        if (!token) {
          return nativeFetch(targetInput, init);
        }
        if (typeof Request !== 'undefined' && targetInput instanceof Request && !init) {
          var reqWithCsrf = new Request(targetInput, {
            headers: mergeHeaders(targetInput.headers, { 'X-CSRF-Token': token })
          });
          return nativeFetch(reqWithCsrf);
        }
        var nextInit = Object.assign({}, init || {}, {
          headers: mergeHeaders(existingHeaders, { 'X-CSRF-Token': token })
        });
        return nativeFetch(targetInput, nextInit);
      }

      return ensureCsrfToken(false).then(function(token) {
        return sendWithCsrf(token);
      }).then(function(res) {
        if (res && res.status === 403 && typeof res.clone === 'function') {
          return res.clone().json().catch(function() { return null; }).then(function(errBody) {
            if (errBody && errBody.code === 'CSRF_TOKEN_INVALID') {
              return ensureCsrfToken(true).then(function(freshToken) {
                return freshToken ? sendWithCsrf(freshToken) : res;
              });
            }
            return res;
          });
        }
        return res;
      });
    };
  }
})(window);
