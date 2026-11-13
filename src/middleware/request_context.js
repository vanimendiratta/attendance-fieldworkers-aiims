'use strict';

const crypto = require('crypto');
const { sendSuccess, sendError } = require('../utils/api_response');

/**
 * Request Context Middleware
 *
 * 1. Generates or preserves a unique Request ID for every incoming HTTP request.
 * 2. Emits X-Request-Id response header for end-to-end distributed tracing.
 * 3. Mounts res.apiSuccess and res.apiError convenience methods onto the response object.
 */
function requestContextMiddleware(req, res, next) {
  const incomingId = req.headers['x-request-id'];
  req.id = (incomingId && typeof incomingId === 'string' && incomingId.trim())
    ? incomingId.trim()
    : crypto.randomUUID();

  res.setHeader('X-Request-Id', req.id);

  res.apiSuccess = function(data, message, statusCode = 200, meta = {}) {
    return sendSuccess(res, data, message, statusCode, meta);
  };

  res.apiError = function(message, statusCode = 400, code = 'ERROR', details = [], meta = {}) {
    return sendError(res, message, statusCode, code, details, meta);
  };

  next();
}

module.exports = requestContextMiddleware;

