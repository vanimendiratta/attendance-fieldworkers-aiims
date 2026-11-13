'use strict';

/**
 * Standardized API Response Formatter
 *
 * Provides uniform JSON envelopes for successful API responses and errors
 * across the entire Attendance + EMS application, including unique request tracing IDs.
 *
 * Maintains 100% backward compatibility by shallow-merging top-level keys
 * into the response object so existing clients and test suites are preserved.
 */

/**
 * Send a standardized success response.
 *
 * @param {import('express').Response} res
 * @param {Object} data - Primary payload data
 * @param {string} [message] - Human-readable success message
 * @param {number} [statusCode=200]
 * @param {Object} [meta={}] - Additional metadata (pagination, etc.)
 */
function sendSuccess(res, data = {}, message = 'Operation completed successfully', statusCode = 200, meta = {}) {
  const reqId = res.req ? (res.req.id || res.req.headers['x-request-id']) : undefined;

  const payload = {
    success: true,
    message,
    data,
    meta: {
      requestId: reqId || 'req_' + Date.now(),
      timestamp: new Date().toISOString(),
      ...meta
    },
    // Backwards compatibility: shallow merge primary keys to root
    ...(typeof data === 'object' && data !== null && !Array.isArray(data) ? data : {})
  };

  return res.status(statusCode).json(payload);
}

/**
 * Send a standardized error response.
 *
 * @param {import('express').Response} res
 * @param {string} message - Human-readable error description
 * @param {number} [statusCode=400] - HTTP status code
 * @param {string} [code='ERROR'] - Machine-readable error code
 * @param {Array<Object>} [details=[]] - Specific field-level error details
 * @param {Object} [meta={}] - Additional metadata
 */
function sendError(res, message = 'An error occurred', statusCode = 400, code = 'ERROR', details = [], meta = {}) {
  const reqId = res.req ? (res.req.id || res.req.headers['x-request-id']) : undefined;

  const payload = {
    success: false,
    message,
    // Backwards compatibility: root-level error string expected by existing test assertions
    error: message,
    code,
    errorDetails: {
      code,
      details: Array.isArray(details) ? details : [details]
    },
    meta: {
      requestId: reqId || 'req_' + Date.now(),
      timestamp: new Date().toISOString(),
      ...meta
    }
  };

  return res.status(statusCode).json(payload);
}

module.exports = {
  sendSuccess,
  sendError
};

