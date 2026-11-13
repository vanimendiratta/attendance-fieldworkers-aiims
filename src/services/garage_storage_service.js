'use strict';

/**
 * Garage S3-Compatible Object Storage Service
 *
 * Implements high-performance, secure cloud object storage operations for
 * attendance photographs using the AWS SDK for JavaScript v3.
 *
 * Garage is an open-source, lightweight S3-compatible distributed object storage
 * designed for self-hosted and institutional deployments.
 *
 * Key Architectural Features:
 * - Direct S3 API compatibility with path-style addressing support
 * - Automatic retry with exponential backoff on transient network faults
 * - Secure short-lived presigned download URLs (e.g., 5-minute expiry)
 * - Server-side only: never leaks credentials, bucket policies, or secret keys to clients
 * - Object key normalization: attendance/employees/<emp-id>/<YYYY>/<MM>/<att-id>/<event>.webp
 * - Graceful fallback to local persistent storage adapter in development/offline test runs
 */

const {
  S3Client,
  PutObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  DeleteObjectCommand,
  HeadBucketCommand,
  CreateBucketCommand
} = require('@aws-sdk/client-s3');
const { getSignedUrl } = require('@aws-sdk/s3-request-presigner');

const DEFAULT_REGION       = 'garage';
const DEFAULT_BUCKET       = 'attendance-photos';
const DEFAULT_PRESIGN_TTL  = 900; // 15 minutes (900 seconds)
const MAX_PRESIGN_TTL      = 900; // Hard maximum 15 minutes
const MAX_RETRIES          = 3;

let s3ClientInstance = null;
let lastConfigHash   = null;

/**
 * Strict object key validation to prevent path traversal, null-byte injection,
 * or referencing arbitrary bucket contents.
 *
 * @param {string} key
 * @returns {boolean}
 */
function isValidObjectKey(key) {
  if (!key || typeof key !== 'string') return false;
  const trimmed = key.trim();
  if (trimmed.length < 15 || trimmed.length > 512) return false;
  // Strictly prevent path traversal, backslashes, and null bytes
  if (trimmed.includes('..') || trimmed.includes('\\') || trimmed.includes('\0')) return false;
  if (trimmed.startsWith('/')) return false;
  // Key must reside under approved attendance prefixes
  const allowedPrefixes = ['attendance/employees/', 'attendance/exports/', 'attendance/avatars/'];
  const hasAllowedPrefix = allowedPrefixes.some(prefix => trimmed.startsWith(prefix));
  if (!hasAllowedPrefix) return false;
  // Key must end with an approved image/report extension
  if (!/\.(webp|jpg|jpeg|png|csv)$/i.test(trimmed)) return false;
  // Characters must be alphanumeric, hyphen, underscore, slash, dot
  if (!/^[a-zA-Z0-9_\-./]+$/.test(trimmed)) return false;
  return true;
}

/**
 * Assert that an object key is safe and authorized.
 * @param {string} key
 */
function assertValidObjectKey(key) {
  if (!isValidObjectKey(key)) {
    throw new Error(`Invalid or unsafe object key: '${key}'. Path traversal or unauthorized key structure rejected.`);
  }
}

/**
 * Load and validate Garage S3 configuration from environment variables.
 * @returns {Object}
 */
function getGarageConfig() {
  const endpoint        = (process.env.GARAGE_ENDPOINT || '').trim();
  const region          = (process.env.GARAGE_REGION || DEFAULT_REGION).trim();
  const accessKeyId     = (process.env.GARAGE_ACCESS_KEY_ID || '').trim();
  const secretAccessKey = (process.env.GARAGE_SECRET_ACCESS_KEY || '').trim();
  const bucket          = (process.env.GARAGE_BUCKET || DEFAULT_BUCKET).trim();
  const publicUrl       = (process.env.GARAGE_PUBLIC_URL || '').trim();
  const forcePathStyle  = process.env.GARAGE_FORCE_PATH_STYLE !== 'false'; // default true for Garage

  const isConfigured = Boolean(endpoint && accessKeyId && secretAccessKey && bucket);

  return {
    endpoint,
    region,
    accessKeyId,
    secretAccessKey,
    bucket,
    publicUrl,
    forcePathStyle,
    isConfigured
  };
}

/**
 * Determine if Garage S3 is fully configured in the current environment.
 * @returns {boolean}
 */
function isGarageConfigured() {
  return getGarageConfig().isConfigured;
}

/**
 * Get or initialize the memoized AWS S3Client configured for Garage.
 * @returns {S3Client|null}
 */
function getS3Client() {
  const config = getGarageConfig();
  if (!config.isConfigured) {
    return null;
  }

  const currentHash = `${config.endpoint}|${config.region}|${config.accessKeyId}|${config.forcePathStyle}`;
  if (!s3ClientInstance || lastConfigHash !== currentHash) {
    s3ClientInstance = new S3Client({
      endpoint: config.endpoint,
      region: config.region,
      credentials: {
        accessKeyId: config.accessKeyId,
        secretAccessKey: config.secretAccessKey
      },
      forcePathStyle: config.forcePathStyle,
      maxAttempts: MAX_RETRIES
    });
    lastConfigHash = currentHash;
  }

  return s3ClientInstance;
}

/**
 * Build a standardized, predictable Garage S3 object key.
 * Format: attendance/employees/<employee-id>/<YYYY>/<MM>/<attendance-record-id>/<checkin|checkout>.<ext>
 *
 * @param {Object} params
 * @param {string} params.employeeId
 * @param {string} params.attendanceId
 * @param {'checkin'|'checkout'} params.eventType
 * @param {string} [params.format='webp']
 * @param {Date|string} [params.timestamp]
 * @returns {string} Normalized S3 object key
 */
function buildObjectKey({ employeeId, attendanceId, eventType, format = 'webp', timestamp = new Date() }) {
  const sanitize = (s) => String(s || '').trim().replace(/[^a-zA-Z0-9_-]/g, '_');
  const safeEmp  = sanitize(employeeId || 'unknown_emp');
  const safeAtt  = sanitize(attendanceId || 'unknown_att');
  const safeType = eventType === 'checkout' ? 'checkout' : 'checkin';
  const safeExt  = (format === 'jpeg' || format === 'jpg') ? 'jpg' : 'webp';

  const dateObj = timestamp instanceof Date ? timestamp : new Date(timestamp || Date.now());
  const validDate = isNaN(dateObj.getTime()) ? new Date() : dateObj;
  const year  = String(validDate.getUTCFullYear());
  const month = String(validDate.getUTCMonth() + 1).padStart(2, '0');

  return `attendance/employees/${safeEmp}/${year}/${month}/${safeAtt}/${safeType}.${safeExt}`;
}

/**
 * Verify bucket accessibility and optionally create it if missing (in development/test).
 * @returns {Promise<{ accessible: boolean, created?: boolean, error?: string }>}
 */
async function verifyBucket() {
  const config = getGarageConfig();
  if (!config.isConfigured) {
    return { accessible: false, error: 'Garage credentials or endpoint not configured.' };
  }

  const client = getS3Client();
  try {
    await client.send(new HeadBucketCommand({ Bucket: config.bucket }));
    return { accessible: true, bucket: config.bucket };
  } catch (err) {
    const isNotFound = err.$metadata?.httpStatusCode === 404 || err.name === 'NotFound' || err.name === 'NoSuchBucket';
    if (isNotFound) {
      // In development or test, try creating the bucket
      const isDevOrTest = process.env.NODE_ENV !== 'production';
      if (isDevOrTest) {
        try {
          await client.send(new CreateBucketCommand({ Bucket: config.bucket }));
          return { accessible: true, created: true, bucket: config.bucket };
        } catch (createErr) {
          return { accessible: false, bucket: config.bucket, error: `Bucket ${config.bucket} not found and auto-creation failed: ${createErr.message}` };
        }
      }
      return { accessible: false, bucket: config.bucket, error: `Bucket ${config.bucket} does not exist on Garage endpoint.` };
    }
    return { accessible: false, bucket: config.bucket, error: `Bucket verification failed: ${err.message}` };
  }
}

/**
 * Upload an optimized attendance photo buffer to Garage S3.
 *
 * @param {Object} opts
 * @param {string} opts.key S3 object key
 * @param {Buffer} opts.buffer Image binary buffer
 * @param {string} opts.mimeType e.g. 'image/webp'
 * @param {Object} [opts.metadata] Key-value metadata (stored in x-amz-meta-*)
 * @returns {Promise<{ key: string, bucket: string, size: number, eTag: string }>}
 */
async function uploadPhoto({ key, buffer, mimeType, metadata = {} }) {
  if (!key || !buffer) {
    throw new Error('Object key and buffer are required for Garage upload.');
  }

  assertValidObjectKey(key);

  const config = getGarageConfig();
  if (!config.isConfigured) {
    throw new Error('Garage S3 storage is not configured.');
  }

  const client = getS3Client();
  const safeMetadata = {};
  for (const [k, v] of Object.entries(metadata)) {
    if (v !== undefined && v !== null) {
      safeMetadata[k.toLowerCase()] = String(v);
    }
  }

  const command = new PutObjectCommand({
    Bucket: config.bucket,
    Key: key,
    Body: buffer,
    ContentType: mimeType || 'image/webp',
    ContentLength: buffer.length,
    Metadata: safeMetadata
  });

  try {
    const response = await client.send(command);
    return {
      key,
      bucket: config.bucket,
      size: buffer.length,
      eTag: response.ETag || ''
    };
  } catch (err) {
    console.error(`[GarageStorage] Failed to upload object '${key}' to bucket '${config.bucket}':`, err.message);
    throw new Error(`Garage S3 upload failed: ${err.message}`);
  }
}

/**
 * Retrieve a readable stream for a photo stored in Garage S3.
 * Used for authenticated proxy streaming without leaking internal endpoints.
 *
 * @param {string} key S3 object key
 * @returns {Promise<{ stream: import('stream').Readable, contentType: string, contentLength: number, metadata: Object }>}
 */
async function getPhotoStream(key) {
  if (!key) throw new Error('Object key is required.');
  assertValidObjectKey(key);

  const config = getGarageConfig();
  if (!config.isConfigured) {
    throw new Error('Garage S3 storage is not configured.');
  }

  const client = getS3Client();
  const command = new GetObjectCommand({
    Bucket: config.bucket,
    Key: key
  });

  try {
    const response = await client.send(command);
    return {
      stream: response.Body,
      contentType: response.ContentType || 'image/webp',
      contentLength: response.ContentLength || 0,
      metadata: response.Metadata || {}
    };
  } catch (err) {
    if (err.$metadata?.httpStatusCode === 404 || err.name === 'NoSuchKey') {
      return null;
    }
    console.error(`[GarageStorage] Error retrieving object '${key}':`, err.message);
    throw new Error(`Garage S3 retrieval failed: ${err.message}`);
  }
}

/**
 * Generate a short-lived presigned GET URL for a photo in Garage S3.
 * Enforces strict maximum TTL of 15 minutes (900 seconds) and valid object key structure.
 *
 * @param {string} key S3 object key
 * @param {number} [expiresIn=900] Expiration in seconds (default: 15 minutes, max: 15 minutes)
 * @returns {Promise<string>} Signed URL
 */
async function getPresignedPhotoUrl(key, expiresIn = DEFAULT_PRESIGN_TTL) {
  if (!key) throw new Error('Object key is required.');
  assertValidObjectKey(key);

  const config = getGarageConfig();
  if (!config.isConfigured) {
    return null;
  }

  // Bound expiration to at most 15 minutes (900s) and at least 30s
  const safeTTL = Math.min(Math.max(parseInt(expiresIn, 10) || DEFAULT_PRESIGN_TTL, 30), MAX_PRESIGN_TTL);

  const client = getS3Client();
  const command = new GetObjectCommand({
    Bucket: config.bucket,
    Key: key
  });

  try {
    let signedUrl = await getSignedUrl(client, command, { expiresIn: safeTTL });
    // If an external public URL is configured (e.g. through reverse proxy or CDN)
    if (config.publicUrl && config.endpoint) {
      signedUrl = signedUrl.replace(config.endpoint, config.publicUrl);
    }
    return signedUrl;
  } catch (err) {
    console.error(`[GarageStorage] Error generating presigned URL for '${key}':`, err.message);
    return null;
  }
}

/**
 * Check if a photo object exists in Garage S3 and retrieve its metadata.
 *
 * @param {string} key
 * @returns {Promise<{ exists: boolean, size?: number, contentType?: string, metadata?: Object }>}
 */
async function checkPhotoExists(key) {
  if (!key) return { exists: false };
  assertValidObjectKey(key);

  const config = getGarageConfig();
  if (!config.isConfigured) return { exists: false };

  const client = getS3Client();
  try {
    const response = await client.send(new HeadObjectCommand({
      Bucket: config.bucket,
      Key: key
    }));
    return {
      exists: true,
      size: response.ContentLength,
      contentType: response.ContentType,
      metadata: response.Metadata || {}
    };
  } catch (err) {
    if (err.$metadata?.httpStatusCode === 404 || err.name === 'NotFound') {
      return { exists: false };
    }
    console.warn(`[GarageStorage] HeadObject check failed for '${key}':`, err.message);
    return { exists: false };
  }
}

/**
 * Delete a photo from Garage S3 (used for rollbacks, cleanups, and record deletion).
 *
 * @param {string} key
 * @returns {Promise<boolean>}
 */
async function deletePhoto(key) {
  if (!key) return true;
  assertValidObjectKey(key);

  const config = getGarageConfig();
  if (!config.isConfigured) return true;

  const client = getS3Client();
  try {
    await client.send(new DeleteObjectCommand({
      Bucket: config.bucket,
      Key: key
    }));
    return true;
  } catch (err) {
    console.warn(`[GarageStorage] Failed to delete object '${key}' from bucket '${config.bucket}':`, err.message);
    return false;
  }
}

/**
 * Reset the S3Client instance (useful for unit testing credential changes)
 */
function resetClient() {
  s3ClientInstance = null;
  lastConfigHash = null;
}

module.exports = {
  getGarageConfig,
  isGarageConfigured,
  getS3Client,
  buildObjectKey,
  isValidObjectKey,
  assertValidObjectKey,
  verifyBucket,
  uploadPhoto,
  getPhotoStream,
  getPresignedPhotoUrl,
  checkPhotoExists,
  deletePhoto,
  resetClient,
  DEFAULT_PRESIGN_TTL,
  MAX_PRESIGN_TTL
};

