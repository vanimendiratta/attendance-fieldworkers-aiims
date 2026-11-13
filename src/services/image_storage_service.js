'use strict';

/**
 * Image Storage & Optimization Service
 *
 * Implements high-performance, secure image processing and hybrid storage:
 * - Content-based MIME inspection (magic bytes + Sharp metadata)
 * - Auto-orientation correction before EXIF stripping
 * - Proportional dimension downscaling (max 1280x1280, no distortion, no enlargement)
 * - Intelligent WebP compression (quality: 88) with JPEG fallback (quality: 90)
 * - Complete EXIF / GPS / sensor metadata stripping
 * - Garage S3 Object Storage as primary destination
 * - Normalized object keys: attendance/employees/<emp-id>/<YYYY>/<MM>/<att-id>/<event>.webp
 * - Local filesystem adapter as offline/development fallback
 * - Path-traversal prevention and strict key sanitization
 */

const fs     = require('fs');
const path   = require('path');
const crypto = require('crypto');
const os     = require('os');
const sharp  = require('sharp');
const garageStorage = require('./garage_storage_service');

// Configuration
const DEFAULT_MAX_WIDTH    = 1280;
const DEFAULT_MAX_HEIGHT   = 1280;
const DEFAULT_WEBP_QUALITY = 88;
const DEFAULT_JPEG_QUALITY = 90;
const MIN_IMAGE_BYTES      = 50;
const MAX_IMAGE_BYTES      = 15 * 1024 * 1024; // 15 MB max upload

/**
 * Get the configured root storage directory for local fallback.
 * Configurable via ATTENDANCE_STORAGE_PATH or STORAGE_PATH.
 * @returns {string} Absolute path to storage root
 */
function getStorageRoot() {
  const isServerless = Boolean(process.env.VERCEL || process.env.AWS_LAMBDA_FUNCTION_NAME);
  const configured = process.env.ATTENDANCE_STORAGE_PATH || process.env.STORAGE_PATH;
  if (configured && configured.trim()) {
    return path.resolve(configured.trim());
  }
  if (isServerless) {
    return path.join(os.tmpdir(), 'attendance_storage');
  }
  return path.resolve(__dirname, '../../storage');
}

/**
 * Validate image buffer headers (magic bytes)
 * @param {Buffer} buffer
 * @returns {{ valid: boolean, mime?: string, ext?: string, error?: string }}
 */
function inspectMagicBytes(buffer) {
  if (!buffer || buffer.length < 12) {
    return { valid: false, error: 'Empty or severely truncated image data.' };
  }

  // JPEG: FF D8 FF
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return { valid: true, mime: 'image/jpeg', ext: 'jpg' };
  }

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47
  ) {
    return { valid: true, mime: 'image/png', ext: 'png' };
  }

  // WebP: RIFF .... WEBP
  if (
    buffer[0] === 0x52 &&
    buffer[1] === 0x49 &&
    buffer[2] === 0x46 &&
    buffer[3] === 0x46 &&
    buffer[8] === 0x57 &&
    buffer[9] === 0x45 &&
    buffer[10] === 0x42 &&
    buffer[11] === 0x50
  ) {
    return { valid: true, mime: 'image/webp', ext: 'webp' };
  }

  return {
    valid: false,
    error: 'Unsupported image format. Only genuine JPEG, PNG, or WebP images are permitted.'
  };
}

/**
 * Parse and validate incoming photo payload (Base64 data URL, raw Base64, or Buffer).
 * Validates payload size, magic bytes, and Sharp decodeability.
 * Protects against decompression bombs via limitInputPixels.
 *
 * @param {Buffer|string} inputData
 * @returns {Promise<{ buffer: Buffer, mime: string, ext: string, size: number, metadata: Object }>}
 */
async function parseAndValidateImage(inputData) {
  let buffer;

  if (Buffer.isBuffer(inputData)) {
    buffer = inputData;
  } else if (typeof inputData === 'string') {
    const trimmed = inputData.trim();
    const match = trimmed.match(/^data:image\/(jpeg|png|webp);base64,(.+)$/i);
    if (match) {
      buffer = Buffer.from(match[2], 'base64');
    } else {
      buffer = Buffer.from(trimmed, 'base64');
    }
  } else {
    throw new Error('Photo payload is missing or unreadable.');
  }

  if (buffer.length < MIN_IMAGE_BYTES) {
    throw new Error('Image payload is suspiciously tiny or truncated.');
  }

  if (buffer.length > MAX_IMAGE_BYTES) {
    throw new Error(`Image size exceeds the maximum permitted limit of ${MAX_IMAGE_BYTES / (1024 * 1024)}MB.`);
  }

  const magic = inspectMagicBytes(buffer);
  if (!magic.valid) {
    throw new Error(magic.error);
  }

  // Verify that Sharp can actually read and parse the image headers
  // limitInputPixels (16 megapixels) protects against decompression bombs
  let metadata;
  try {
    metadata = await sharp(buffer, { limitInputPixels: 16777216 }).metadata();
    if (!metadata || !metadata.format) {
      throw new Error('Unparseable image metadata or invalid image stream.');
    }
  } catch (err) {
    throw new Error(`Corrupted or unreadable image data: ${err.message}`);
  }

  return {
    buffer,
    mime: magic.mime,
    ext: magic.ext,
    size: buffer.length,
    metadata
  };
}

/**
 * Optimize an image buffer using Sharp:
 * 1. Correct orientation via EXIF tag before stripping
 * 2. Downscale to max dimensions (1280x1280) preserving aspect ratio without distortion or enlargement
 * 3. Strip all EXIF / GPS / device metadata for employee privacy and audit compliance
 * 4. Encode as high-quality WebP (quality 88) with JPEG fallback (quality 90)
 *
 * @param {Buffer} buffer
 * @param {Object} [options]
 * @returns {Promise<{ buffer: Buffer, width: number, height: number, format: string, mimeType: string, size: number }>}
 */
async function optimizeImage(buffer, options = {}) {
  const maxWidth    = options.maxWidth    || parseInt(process.env.IMAGE_MAX_WIDTH, 10)    || DEFAULT_MAX_WIDTH;
  const maxHeight   = options.maxHeight   || parseInt(process.env.IMAGE_MAX_HEIGHT, 10)   || DEFAULT_MAX_HEIGHT;
  const webpQuality = options.webpQuality || parseInt(process.env.IMAGE_WEBP_QUALITY, 10) || DEFAULT_WEBP_QUALITY;
  const jpegQuality = options.jpegQuality || parseInt(process.env.IMAGE_JPEG_QUALITY, 10) || DEFAULT_JPEG_QUALITY;
  const preferJpeg  = Boolean(options.preferJpeg || (process.env.IMAGE_DEFAULT_FORMAT || '').toLowerCase() === 'jpeg');

  try {
    let pipeline = sharp(buffer, { limitInputPixels: 16777216 })
      .rotate() // Auto-orient based on EXIF orientation tag before EXIF is stripped
      .resize({
        width: maxWidth,
        height: maxHeight,
        fit: 'inside',              // Maintain aspect ratio, never distort or crop
        withoutEnlargement: true    // Never upscale smaller images
      });

    let optimizedBuffer;
    let info;

    if (preferJpeg) {
      const result = await pipeline
        .jpeg({ quality: jpegQuality, mozjpeg: true })
        .toBuffer({ resolveWithObject: true });
      optimizedBuffer = result.data;
      info = result.info;
    } else {
      try {
        const result = await pipeline
          .webp({ quality: webpQuality, effort: 4 })
          .toBuffer({ resolveWithObject: true });
        optimizedBuffer = result.data;
        info = result.info;
      } catch (webpErr) {
        console.warn('[ImageStorage] WebP conversion failed, falling back to optimized JPEG:', webpErr.message);
        const fallbackResult = await sharp(buffer, { limitInputPixels: 16777216 })
          .rotate()
          .resize({ width: maxWidth, height: maxHeight, fit: 'inside', withoutEnlargement: true })
          .jpeg({ quality: jpegQuality, mozjpeg: true })
          .toBuffer({ resolveWithObject: true });
        optimizedBuffer = fallbackResult.data;
        info = fallbackResult.info;
      }
    }

    const format = info.format || (preferJpeg ? 'jpeg' : 'webp');
    const mimeType = format === 'webp' ? 'image/webp' : 'image/jpeg';

    return {
      buffer: optimizedBuffer,
      width: info.width,
      height: info.height,
      format,
      mimeType,
      size: optimizedBuffer.length
    };
  } catch (err) {
    console.error(`[ImageStorage] Sharp optimization failed: ${err.message}`);
    throw new Error(`Image optimization failed: ${err.message}`);
  }
}

/**
 * Sanitize an identifier to ensure path safety.
 * @param {string} id
 * @returns {string}
 */
function sanitizePathComponent(id) {
  if (!id) return 'unknown';
  const sanitized = String(id).trim().replace(/[^a-zA-Z0-9_-]/g, '_');
  return sanitized.length > 0 ? sanitized : 'unknown';
}

/**
 * Process, optimize, and store an attendance photograph.
 * Uploads to Garage S3 if configured, or falls back to local storage directory.
 *
 * Garage Object Key:
 *   attendance/employees/<employee-id>/YYYY/MM/<attendanceId>/<checkin|checkout>.<ext>
 *
 * @param {Object} params
 * @param {Buffer|string} params.inputData Base64 string or raw Buffer
 * @param {string} params.employeeId
 * @param {string} params.attendanceId
 * @param {'checkin'|'checkout'} params.photoType
 * @param {string|Date} [params.timestamp]
 * @param {Object} [params.options]
 * @returns {Promise<Object>} Metadata and storage details
 */
async function processAndStoreAttendancePhoto({
  inputData,
  employeeId,
  attendanceId,
  photoType = 'checkin',
  timestamp = new Date(),
  options = {}
}) {
  // 1. Validate incoming photo
  const validated = await parseAndValidateImage(inputData);
  const originalSize = validated.size;

  // Compute anti-replay SHA-256 hash across the raw incoming payload
  const rawHash = crypto.createHash('sha256').update(validated.buffer).digest('hex');

  // 2. Automatically optimize the image via Sharp
  const optimized = await optimizeImage(validated.buffer, options);

  // Compute SHA-256 hash of the optimized stored image for integrity verification
  const optimizedHash = crypto.createHash('sha256').update(optimized.buffer).digest('hex');

  const safeEmpId = sanitizePathComponent(employeeId);
  const safeAttId = sanitizePathComponent(attendanceId);
  const safeType  = photoType === 'checkout' ? 'checkout' : 'checkin';
  const fileExt   = optimized.format === 'webp' ? 'webp' : 'jpg';

  const dateObj = timestamp instanceof Date ? timestamp : new Date(timestamp || Date.now());
  const validDate = isNaN(dateObj.getTime()) ? new Date() : dateObj;
  const year = String(validDate.getUTCFullYear());
  const month = String(validDate.getUTCMonth() + 1).padStart(2, '0');

  // Calculate compression statistics
  const bytesSaved = Math.max(0, originalSize - optimized.size);
  const compressionRatio = originalSize > 0
    ? ((bytesSaved / originalSize) * 100).toFixed(2)
    : '0.00';

  const retrievalUrl = `/api/attendance/${safeAttId}/photo/${safeType}`;

  // 3. Check if Garage S3 is configured
  if (garageStorage.isGarageConfigured()) {
    const objectKey = garageStorage.buildObjectKey({
      employeeId: safeEmpId,
      attendanceId: safeAttId,
      eventType: safeType,
      format: optimized.format,
      timestamp: validDate
    });

    const garageUpload = await garageStorage.uploadPhoto({
      key: objectKey,
      buffer: optimized.buffer,
      mimeType: optimized.mimeType,
      metadata: {
        employeeId: safeEmpId,
        attendanceId: safeAttId,
        eventType: safeType,
        originalSize: String(originalSize),
        optimizedSize: String(optimized.size),
        sha256: rawHash
      }
    });

    return {
      storageProvider: 'garage',
      bucketName: garageUpload.bucket,
      objectKey,
      storagePath: objectKey,
      fullPath: null, // No permanent local disk storage
      filename: path.basename(objectKey),
      fileSize: optimized.size,
      originalSize,
      compressionRatio: `${compressionRatio}%`,
      bytesSaved,
      width: optimized.width,
      height: optimized.height,
      mimeType: optimized.mimeType,
      format: optimized.format,
      hash: rawHash, // Primary hash used for anti-replay detection
      optimizedHash,
      retrievalUrl
    };
  }

  // Enforce Garage requirement in production — NEVER silently fall back to local disk in production
  const isProduction = (process.env.NODE_ENV || process.env.APP_ENV || '').toLowerCase().trim() === 'production';
  if (isProduction) {
    throw new Error('Production operational error: Garage S3 object storage is mandatory in production. Local disk fallback is strictly disabled.');
  }

  // 4. Local filesystem fallback (strictly for offline dev/test environments)
  const storageRoot = getStorageRoot();
  const subDirectory = path.join('attendance', 'employees', safeEmpId, year, month, safeAttId);
  const targetDir    = path.join(storageRoot, subDirectory);
  const filename     = `${safeType}.${fileExt}`;
  const fullPath     = path.join(targetDir, filename);
  const storagePath  = path.join(subDirectory, filename).replace(/\\/g, '/');

  try {
    if (!fs.existsSync(targetDir)) {
      fs.mkdirSync(targetDir, { recursive: true });
    }
    const randomSuffix = crypto.randomBytes(4).toString('hex');
    const tempFile = `${fullPath}.tmp_${randomSuffix}`;
    fs.writeFileSync(tempFile, optimized.buffer);
    fs.renameSync(tempFile, fullPath);
  } catch (fsErr) {
    console.error(`[ImageStorage] Disk fallback write error at ${fullPath}:`, fsErr.message);
    throw new Error(`Failed to save attendance photograph to persistent storage: ${fsErr.message}`);
  }

  return {
    storageProvider: 'local',
    bucketName: 'local-filesystem',
    objectKey: storagePath,
    storagePath,
    fullPath,
    filename,
    fileSize: optimized.size,
    originalSize,
    compressionRatio: `${compressionRatio}%`,
    bytesSaved,
    width: optimized.width,
    height: optimized.height,
    mimeType: optimized.mimeType,
    format: optimized.format,
    hash: rawHash,
    optimizedHash,
    retrievalUrl
  };
}

/**
 * Resolve an image's physical file path safely, strictly preventing directory traversal.
 * Handles modern partitioned storage paths, Garage fallback paths, and legacy /uploads paths.
 *
 * @param {string} relativePath
 * @returns {string|null} Absolute file path or null if not found
 */
function resolvePhotoFilePath(relativePath) {
  if (!relativePath || typeof relativePath !== 'string') return null;

  const storageRoot = getStorageRoot();
  const cleanPath = relativePath.trim().replace(/^\/+/, '');

  // 1. Check in primary storage directory
  const candidatePrimary = path.resolve(storageRoot, cleanPath);
  const relPrimary = path.relative(storageRoot, candidatePrimary);

  if (!relPrimary.startsWith('..') && !path.isAbsolute(relPrimary)) {
    if (fs.existsSync(candidatePrimary) && fs.statSync(candidatePrimary).isFile()) {
      return candidatePrimary;
    }
  }

  // 2. Check legacy /uploads directory if path begins with uploads/
  if (cleanPath.startsWith('uploads/')) {
    const legacyRoot = path.resolve(__dirname, '../../uploads');
    const legacyRelative = cleanPath.replace(/^uploads\//, '');
    const candidateLegacy = path.resolve(legacyRoot, legacyRelative);
    const relLegacy = path.relative(legacyRoot, candidateLegacy);

    if (!relLegacy.startsWith('..') && !path.isAbsolute(relLegacy)) {
      if (fs.existsSync(candidateLegacy) && fs.statSync(candidateLegacy).isFile()) {
        return candidateLegacy;
      }
    }
  }

  // 3. Fallback: check if relativePath is an absolute path within storageRoot
  if (path.isAbsolute(relativePath)) {
    const relToStorage = path.relative(storageRoot, relativePath);
    if (!relToStorage.startsWith('..') && !path.isAbsolute(relToStorage)) {
      if (fs.existsSync(relativePath) && fs.statSync(relativePath).isFile()) {
        return relativePath;
      }
    }
  }

  return null;
}

/**
 * Delete a photo from storage (Garage S3 or local filesystem).
 * Used for transactional rollbacks, cleanups, or record deletion.
 *
 * @param {string} storageKey Object key or local relative path
 * @param {string} [provider='garage']
 * @returns {Promise<boolean>}
 */
async function deletePhotoFile(storageKey, provider = null) {
  if (!storageKey) return true;

  // If explicitly garage or if Garage S3 is configured and key follows Garage structure
  const isGarage = provider === 'garage' ||
    (garageStorage.isGarageConfigured() && storageKey.startsWith('attendance/employees/'));

  if (isGarage) {
    try {
      return await garageStorage.deletePhoto(storageKey);
    } catch (err) {
      console.warn(`[ImageStorage] Failed to delete Garage S3 object '${storageKey}':`, err.message);
      return false;
    }
  }

  // Otherwise local disk cleanup
  try {
    const absolutePath = resolvePhotoFilePath(storageKey);
    if (absolutePath && fs.existsSync(absolutePath)) {
      fs.unlinkSync(absolutePath);
      return true;
    }
  } catch (err) {
    console.warn('[ImageStorage] Local file deletion failed:', err.message);
  }
  return false;
}

module.exports = {
  getStorageRoot,
  inspectMagicBytes,
  parseAndValidateImage,
  optimizeImage,
  processAndStoreAttendancePhoto,
  resolvePhotoFilePath,
  deletePhotoFile,
  sanitizePathComponent,
  DEFAULT_MAX_WIDTH,
  DEFAULT_MAX_HEIGHT,
  DEFAULT_WEBP_QUALITY,
  DEFAULT_JPEG_QUALITY
};
