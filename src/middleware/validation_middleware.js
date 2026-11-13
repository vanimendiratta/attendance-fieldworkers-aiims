'use strict';

/**
 * Zod Schema Validation Middleware Generator
 *
 * @param {Object} schemas
 * @param {import('zod').ZodSchema} [schemas.body]
 * @param {import('zod').ZodSchema} [schemas.query]
 * @param {import('zod').ZodSchema} [schemas.params]
 */
function validateRequest(schemas = {}) {
  return async (req, res, next) => {
    try {
      if (schemas.params) {
        req.params = await schemas.params.parseAsync(req.params);
      }
      if (schemas.query) {
        req.query = await schemas.query.parseAsync(req.query);
      }
      if (schemas.body) {
        req.body = await schemas.body.parseAsync(req.body);
      }
      next();
    } catch (err) {
      if (err.name === 'ZodError') {
        const details = (err.issues || []).map(issue => ({
          field: issue.path.join('.'),
          message: issue.message
        }));
        const primaryMessage = details.length > 0 ? details[0].message : 'Validation failed';

        if (typeof res.apiError === 'function') {
          return res.apiError(primaryMessage, 400, 'VALIDATION_ERROR', details);
        }
        return res.status(400).json({
          success: false,
          error: primaryMessage,
          message: primaryMessage,
          code: 'VALIDATION_ERROR',
          details
        });
      }
      next(err);
    }
  };
}

module.exports = {
  validateRequest
};

