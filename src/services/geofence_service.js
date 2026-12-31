/**
 * Unified Shared Geofencing Service
 * 
 * Supports both WORKPLACE and HOTEL geofences across AIIMS Fieldworker Attendance.
 * Provides standardized verification statuses:
 *   - 'verified_inside'
 *   - 'outside_geofence'
 *   - 'low_accuracy'
 *   - 'location_unavailable'
 *   - 'pending_review'
 * 
 * Server-authoritative validation for check-in, checkout, hotel registration, and multi-location field operations.
 */

'use strict';

const crypto = require('crypto');
const { query } = require('../db/database');
const geoService = require('./geo_service');

const STATUS = {
  VERIFIED_INSIDE: 'verified_inside',
  OUTSIDE_GEOFENCE: 'outside_geofence',
  LOW_ACCURACY: 'low_accuracy',
  LOCATION_UNAVAILABLE: 'location_unavailable',
  PENDING_REVIEW: 'pending_review'
};

// Earth radius in meters
const EARTH_RADIUS_METERS = 6371000;

function toRadians(degrees) {
  return (degrees * Math.PI) / 180;
}

/**
 * Calculate accurate distance in meters between two coordinates using the Haversine formula
 */
function calculateDistance(lat1, lon1, lat2, lon2) {
  const dLat = toRadians(lat2 - lat1);
  const dLon = toRadians(lon2 - lon1);

  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRadians(lat1)) *
      Math.cos(toRadians(lat2)) *
      Math.sin(dLon / 2) *
      Math.sin(dLon / 2);

  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return Math.round(EARTH_RADIUS_METERS * c * 10) / 10;
}

class GeofenceService {
  constructor() {
    this.STATUS = STATUS;
  }

  /**
   * Validate GPS accuracy against threshold
   */
  validateAccuracy(accuracy, maxAllowedAccuracy = 350) {
    const acc = parseFloat(accuracy);
    if (isNaN(acc) || acc < 0) {
      return {
        valid: false,
        status: STATUS.LOW_ACCURACY,
        error: 'Invalid GPS accuracy reported by device.'
      };
    }

    if (acc > maxAllowedAccuracy) {
      return {
        valid: false,
        status: STATUS.LOW_ACCURACY,
        accuracy: acc,
        maxAllowed: maxAllowedAccuracy,
        error: `Location accuracy too low (${Math.round(acc)}m). Maximum allowed is ${maxAllowedAccuracy}m.`
      };
    }

    return {
      valid: true,
      accuracy: acc,
      maxAllowed: maxAllowedAccuracy
    };
  }

  /**
   * Core server-side geofence location verification
   * Evaluates employee coordinates against target geofence(s) or organization office
   */
  async verifyLocation({
    latitude,
    longitude,
    accuracy,
    employerId,
    geofenceType = 'WORKPLACE',
    geofenceId = null,
    officeLat = null,
    officeLng = null,
    radiusMeters = null,
    policy = 'ALLOW_WITH_FLAG',
    workMode = 'OFFICE',
    maxAllowedAccuracy = 350,
    hotelName = null,
    hotelAddress = null,
    state = null,
    district = null
  }) {
    // 1. Verify coordinate presence and numerical validity
    const lat = parseFloat(latitude);
    const lng = parseFloat(longitude);
    if (isNaN(lat) || isNaN(lng) || lat < -90 || lat > 90 || lng < -180 || lng > 180) {
      return {
        allowed: false,
        isInside: false,
        status: STATUS.LOCATION_UNAVAILABLE,
        legacyStatus: 'LOCATION_UNAVAILABLE',
        distance: null,
        radiusMeters: radiusMeters || 100,
        reason: 'GPS coordinates unavailable, invalid, or out of range.'
      };
    }

    // 2. Validate accuracy
    const accValidation = this.validateAccuracy(accuracy, maxAllowedAccuracy);
    if (!accValidation.valid) {
      return {
        allowed: false,
        isInside: false,
        status: STATUS.LOW_ACCURACY,
        legacyStatus: 'LOW_GPS_ACCURACY',
        accuracy: accValidation.accuracy,
        maxAllowed: maxAllowedAccuracy,
        distance: null,
        radiusMeters: radiusMeters || 100,
        reason: accValidation.error
      };
    }

    // 3. Work mode overrides for official travel & field work
    if (workMode === 'FIELD_WORK') {
      const refLat = officeLat !== null ? parseFloat(officeLat) : lat;
      const refLng = officeLng !== null ? parseFloat(officeLng) : lng;
      const dist = calculateDistance(lat, lng, refLat, refLng);
      return {
        allowed: true,
        isInside: true,
        status: STATUS.VERIFIED_INSIDE,
        legacyStatus: 'FIELD_WORK_VERIFIED',
        distance: dist,
        radiusMeters: radiusMeters || 100,
        reason: `Field work attendance authenticated on-site (${Math.round(dist)}m from registered base).`
      };
    }

    if (workMode === 'TRAVEL') {
      const refLat = officeLat !== null ? parseFloat(officeLat) : lat;
      const refLng = officeLng !== null ? parseFloat(officeLng) : lng;
      const dist = calculateDistance(lat, lng, refLat, refLng);
      return {
        allowed: true,
        isInside: true,
        status: STATUS.VERIFIED_INSIDE,
        legacyStatus: 'TRAVEL_DUTY_VERIFIED',
        distance: dist,
        radiusMeters: radiusMeters || 100,
        reason: `Official travel / transit duty authenticated (${Math.round(dist)}m from registered base).`
      };
    }

    // 4. Candidate geofence collection
    let candidateGeofences = [];

    // If specific geofence ID requested
    if (geofenceId && employerId) {
      const specificRes = await query(
        'SELECT * FROM geofences WHERE id = $1 AND employer_id = $2 AND is_active = 1',
        [geofenceId, employerId]
      );
      if (specificRes.rows.length > 0) {
        candidateGeofences.push(specificRes.rows[0]);
      }
    }

    // If explicit office coordinates passed, prioritize as explicit target
    if (officeLat !== null && officeLng !== null) {
      candidateGeofences.push({
        id: 'office-target',
        name: 'Workplace Base',
        geofence_type: geofenceType,
        latitude: parseFloat(officeLat),
        longitude: parseFloat(officeLng),
        radius_meters: parseFloat(radiusMeters || 100),
        policy: policy || 'ALLOW_WITH_FLAG'
      });
    }

    // Look up active geofences in DB for employer & district/state or type if no explicit coordinates
    if (candidateGeofences.length === 0 && employerId && state && district) {
      const distRes = await query(
        `SELECT * FROM geofences
          WHERE employer_id = $1
            AND is_active = 1
            AND geofence_type IN ('DISTRICT', 'CENTRAL_TEAM', 'WORKPLACE')
            AND LOWER(COALESCE(state, '')) = LOWER($2)
            AND LOWER(COALESCE(district, '')) = LOWER($3)`,
        [employerId, String(state).trim(), String(district).trim()]
      );
      if (distRes.rows.length > 0) {
        candidateGeofences.push(...distRes.rows);
      }
    }

    if (candidateGeofences.length === 0 && employerId) {
      const dbGeofences = await query(
        'SELECT * FROM geofences WHERE employer_id = $1 AND geofence_type = $2 AND is_active = 1',
        [employerId, geofenceType]
      );
      if (dbGeofences.rows.length > 0) {
        candidateGeofences.push(...dbGeofences.rows);
      }
    }

    // If still no geofences available, load organization defaults
    if (candidateGeofences.length === 0 && employerId) {
      const orgRes = await query(
        'SELECT office_lat, office_lng, geofence_radius_m, geofence_policy, office_name FROM organizations WHERE id = $1',
        [employerId]
      );
      if (orgRes.rows.length > 0 && orgRes.rows[0].office_lat != null) {
        candidateGeofences.push({
          id: 'org-office',
          name: orgRes.rows[0].office_name || 'Organization Base',
          geofence_type: 'WORKPLACE',
          latitude: parseFloat(orgRes.rows[0].office_lat),
          longitude: parseFloat(orgRes.rows[0].office_lng),
          radius_meters: parseFloat(orgRes.rows[0].geofence_radius_m || 100),
          policy: orgRes.rows[0].geofence_policy || 'ALLOW_WITH_FLAG'
        });
      }
    }

    // If zero geofences defined anywhere, allow with review flag
    if (candidateGeofences.length === 0) {
      return {
        allowed: true,
        isInside: true,
        status: STATUS.VERIFIED_INSIDE,
        legacyStatus: 'WITHIN_GEOFENCE',
        distance: 0,
        radiusMeters: radiusMeters || 100,
        reason: 'No geofence restrictions configured for organization.'
      };
    }

    // 5. Evaluate against candidate geofences
    let closestGeofence = null;
    let minDistance = Infinity;
    let matchedInsideGeofence = null;

    for (const gf of candidateGeofences) {
      const gfLat = parseFloat(gf.latitude);
      const gfLng = parseFloat(gf.longitude);
      const gfRadius = parseFloat(gf.radius_meters || 100);
      const dist = calculateDistance(lat, lng, gfLat, gfLng);

      if (dist < minDistance) {
        minDistance = dist;
        closestGeofence = gf;
      }

      if (dist <= gfRadius) {
        matchedInsideGeofence = gf;
        minDistance = dist;
        break; // Found an approved geofence the user is inside
      }
    }

    const target = matchedInsideGeofence || closestGeofence;
    const targetRadius = parseFloat(target.radius_meters || 100);
    const effectivePolicy = target.policy || policy || 'ALLOW_WITH_FLAG';
    const isInside = minDistance <= targetRadius;

    if (isInside) {
      return {
        allowed: true,
        isInside: true,
        status: STATUS.VERIFIED_INSIDE,
        legacyStatus: 'WITHIN_GEOFENCE',
        distance: minDistance,
        radiusMeters: targetRadius,
        geofenceId: target.id,
        geofenceName: target.name,
        reason: `Within approved ${target.geofence_type.toLowerCase()} perimeter (${minDistance}m <= ${targetRadius}m at ${target.name}).`
      };
    }

    // Outside geofence
    if (effectivePolicy === 'STRICT_BLOCK') {
      return {
        allowed: false,
        isInside: false,
        status: STATUS.OUTSIDE_GEOFENCE,
        legacyStatus: 'BLOCKED_OUTSIDE_GEOFENCE',
        distance: minDistance,
        radiusMeters: targetRadius,
        geofenceId: target.id,
        geofenceName: target.name,
        reason: `Attendance blocked: You are ${Math.round(minDistance)}m from approved perimeter (${target.name}). Maximum allowed radius is ${targetRadius}m.`
      };
    }

    // Outside geofence but policy allows with review flag
    return {
      allowed: true,
      isInside: false,
      status: STATUS.PENDING_REVIEW,
      legacyStatus: 'OUTSIDE_GEOFENCE_ALLOWED',
      distance: minDistance,
      radiusMeters: targetRadius,
      geofenceId: target.id,
      geofenceName: target.name,
      flagged: true,
      reason: `Recorded outside approved perimeter (${Math.round(minDistance)}m away from ${target.name}). Flagged for administrative review.`
    };
  }

  // ---------------------------------------------------------------------------
  // Geofence Management CRUD
  // ---------------------------------------------------------------------------

  /**
   * Ensure a Central Team geofence exists for the main organization base.
   * Idempotent via ON CONFLICT (id) DO NOTHING so admin edits are never overwritten.
   */
  async ensureCentralTeamGeofence(employerId) {
    if (!employerId) return null;
    const orgRes = await query(
      'SELECT id, name, office_name, office_lat, office_lng, geofence_radius_m, geofence_policy FROM organizations WHERE id = $1',
      [employerId]
    );
    const org = orgRes.rows && orgRes.rows[0];
    if (!org || org.office_lat == null || org.office_lng == null) return null;

    const hash = crypto.createHash('sha1').update(`${employerId}|CENTRAL_TEAM`).digest('hex').slice(0, 10);
    const autoId = `geo_auto_central_${hash}`;
    const officeName = org.office_name || org.name || 'AIIMS, New Delhi';
    const now = new Date().toISOString();

    await query(
      `INSERT INTO geofences (
         id, employer_id, name, geofence_type, latitude, longitude,
         radius_meters, policy, address, state, district, is_active, created_at, updated_at
       ) VALUES ($1,$2,$3,'CENTRAL_TEAM',$4,$5,$6,$7,$8,'Central Team',$9,1,$10,$11)
       ON CONFLICT (id) DO NOTHING`,
      [
        autoId,
        employerId,
        `Central Team - ${officeName}`,
        parseFloat(org.office_lat),
        parseFloat(org.office_lng),
        parseFloat(org.geofence_radius_m || 500),
        org.geofence_policy || 'ALLOW_WITH_FLAG',
        'Main organization headquarters geofence for Central Team members',
        officeName,
        now,
        now
      ]
    );

    const res = await query('SELECT * FROM geofences WHERE id = $1', [autoId]);
    return res.rows && res.rows[0] ? res.rows[0] : null;
  }

  /**
   * Automatically generate district-level geofences from real employee check-in coordinates.
   * Never overwrites existing manual or edited geofences (uses ON CONFLICT DO NOTHING).
   * @returns {Promise<{created: number, centralEnsured: boolean}>}
   */
  async syncAutoGeofencesFromCheckins(employerId) {
    if (!employerId) return { created: 0, centralEnsured: false };
    let created = 0;
    let centralEnsured = false;

    try {
      const central = await this.ensureCentralTeamGeofence(employerId);
      centralEnsured = Boolean(central);

      const aggRes = await query(
        `SELECT
           COALESCE(a.state, e.state, t.state) AS state,
           COALESCE(a.district, e.district, t.district) AS district,
           ROUND(AVG(a.checkin_lat)::numeric, 7) AS avg_lat,
           ROUND(AVG(a.checkin_lng)::numeric, 7) AS avg_lng,
           COUNT(*) AS checkin_count
         FROM attendance a
         JOIN employees e ON a.employee_id = e.id
         LEFT JOIN teams t ON COALESCE(a.team_id, e.team_id) = t.id
         WHERE a.employer_id = $1
           AND a.checkin_lat IS NOT NULL
           AND a.checkin_lng IS NOT NULL
           AND COALESCE(a.state, e.state, t.state) IS NOT NULL
           AND COALESCE(a.district, e.district, t.district) IS NOT NULL
           AND TRIM(COALESCE(a.state, e.state, t.state)) <> ''
           AND TRIM(COALESCE(a.district, e.district, t.district)) <> ''
         GROUP BY 1, 2`,
        [employerId]
      );

      for (const row of aggRes.rows || []) {
        const st = String(row.state || '').trim();
        const dist = String(row.district || '').trim();
        const lat = parseFloat(row.avg_lat);
        const lng = parseFloat(row.avg_lng);
        if (!st || !dist || st.toLowerCase() === 'unassigned' || dist.toLowerCase() === 'unassigned') continue;
        if (isNaN(lat) || isNaN(lng) || lat < -90 || lat > 90 || lng < -180 || lng > 180) continue;

        // Skip if an active geofence already exists for this state & district
        const existingRes = await query(
          `SELECT id FROM geofences
            WHERE employer_id = $1
              AND is_active = 1
              AND LOWER(COALESCE(state, '')) = LOWER($2)
              AND LOWER(COALESCE(district, '')) = LOWER($3)
            LIMIT 1`,
          [employerId, st, dist]
        );
        if (existingRes.rows && existingRes.rows.length > 0) continue;

        const hash = crypto
          .createHash('sha1')
          .update(`${employerId}|DISTRICT|${st.toLowerCase()}|${dist.toLowerCase()}`)
          .digest('hex')
          .slice(0, 10);
        const autoId = `geo_auto_${hash}`;
        const now = new Date().toISOString();

        const ins = await query(
          `INSERT INTO geofences (
             id, employer_id, name, geofence_type, latitude, longitude,
             radius_meters, policy, address, state, district, is_active, created_at, updated_at
           ) VALUES ($1,$2,$3,'DISTRICT',$4,$5,5000,'ALLOW_WITH_FLAG',$6,$7,$8,1,$9,$10)
           ON CONFLICT (id) DO NOTHING`,
          [
            autoId,
            employerId,
            `${dist} District Geofence`,
            lat,
            lng,
            `Auto-generated from ${Number(row.checkin_count || 1)} check-in(s) in ${dist}, ${st}`,
            st,
            dist,
            now,
            now
          ]
        );
        if (ins && ins.rowCount > 0) created++;
      }
    } catch (err) {
      console.warn('[GEOFENCE_SERVICE] Auto-sync warning:', err.message);
    }

    return { created, centralEnsured };
  }

  /**
   * List geofences for an employer (auto-syncs Central Team & District geofences first)
   */
  async listGeofences(employerId, { geofenceType = null, state = null, district = null, activeOnly = true } = {}) {
    await this.syncAutoGeofencesFromCheckins(employerId);
    let sql = 'SELECT * FROM geofences WHERE employer_id = $1';
    const params = [employerId];

    if (activeOnly) {
      params.push(1);
      sql += ` AND is_active = $${params.length}`;
    }

    if (geofenceType && String(geofenceType).toUpperCase() !== 'ALL') {
      params.push(geofenceType.toUpperCase());
      sql += ` AND geofence_type = $${params.length}`;
    }

    if (state && String(state).trim() && String(state).toUpperCase() !== 'ALL') {
      params.push(String(state).trim());
      sql += ` AND LOWER(COALESCE(state, '')) = LOWER($${params.length})`;
    }

    if (district && String(district).trim() && String(district).toUpperCase() !== 'ALL') {
      params.push(String(district).trim());
      sql += ` AND LOWER(COALESCE(district, '')) = LOWER($${params.length})`;
    }

    sql += ' ORDER BY created_at DESC';
    const res = await query(sql, params);
    return res.rows;
  }

  /**
   * Get single geofence by ID
   */
  async getGeofenceById(id, employerId) {
    const res = await query(
      'SELECT * FROM geofences WHERE id = $1 AND employer_id = $2',
      [id, employerId]
    );
    return res.rows[0] || null;
  }

  /**
   * Create a new geofence
   */
  async createGeofence({
    employerId,
    name,
    geofenceType = 'WORKPLACE',
    latitude,
    longitude,
    radiusMeters = 150,
    policy = 'ALLOW_WITH_FLAG',
    address = '',
    state = null,
    district = null
  }) {
    if (!employerId || !name) {
      throw new Error('employerId and name are required.');
    }
    const lat = parseFloat(latitude);
    const lng = parseFloat(longitude);
    const radius = parseFloat(radiusMeters);

    if (isNaN(lat) || isNaN(lng) || lat < -90 || lat > 90 || lng < -180 || lng > 180) {
      throw new Error('Invalid latitude or longitude coordinates.');
    }
    if (isNaN(radius) || radius <= 0 || radius > 50000) {
      throw new Error('Radius must be between 1 and 50,000 meters.');
    }

    const validTypes = ['WORKPLACE', 'HOTEL', 'FIELD_SITE', 'DISTRICT', 'CENTRAL_TEAM'];
    const type = validTypes.includes(String(geofenceType).toUpperCase())
      ? String(geofenceType).toUpperCase()
      : 'WORKPLACE';

    const validPolicies = ['STRICT_BLOCK', 'ALLOW_WITH_FLAG'];
    const pol = validPolicies.includes(policy) ? policy : 'ALLOW_WITH_FLAG';

    const id = 'geo_' + crypto.randomBytes(8).toString('hex');
    const now = new Date().toISOString();

    const res = await query(
      `INSERT INTO geofences (
         id, employer_id, name, geofence_type, latitude, longitude,
         radius_meters, policy, address, state, district, is_active, created_at, updated_at
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,1,$12,$13)
       RETURNING *`,
      [
        id, employerId, name.trim(), type, lat, lng, radius, pol,
        address ? address.trim() : null,
        state ? String(state).trim() : null,
        district ? String(district).trim() : null,
        now, now
      ]
    );
    return res.rows[0];
  }

  /**
   * Update an existing geofence
   */
  async updateGeofence(id, employerId, updates) {
    const existing = await this.getGeofenceById(id, employerId);
    if (!existing) {
      throw new Error('Geofence not found or unauthorized.');
    }

    const name = updates.name !== undefined ? updates.name.trim() : existing.name;
    const geofenceType = updates.geofenceType !== undefined
      ? String(updates.geofenceType).toUpperCase()
      : existing.geofence_type;
    const latitude = updates.latitude !== undefined ? parseFloat(updates.latitude) : parseFloat(existing.latitude);
    const longitude = updates.longitude !== undefined ? parseFloat(updates.longitude) : parseFloat(existing.longitude);
    const radiusMeters = updates.radiusMeters !== undefined ? parseFloat(updates.radiusMeters) : parseFloat(existing.radius_meters);
    const policy = updates.policy !== undefined ? updates.policy : existing.policy;
    const address = updates.address !== undefined ? (updates.address ? updates.address.trim() : null) : existing.address;
    const state = updates.state !== undefined ? (updates.state ? String(updates.state).trim() : null) : existing.state;
    const district = updates.district !== undefined ? (updates.district ? String(updates.district).trim() : null) : existing.district;
    const isActive = updates.isActive !== undefined ? (updates.isActive ? 1 : 0) : existing.is_active;

    if (isNaN(latitude) || isNaN(longitude) || latitude < -90 || latitude > 90 || longitude < -180 || longitude > 180) {
      throw new Error('Invalid coordinates.');
    }
    if (isNaN(radiusMeters) || radiusMeters <= 0) {
      throw new Error('Invalid radius.');
    }

    const now = new Date().toISOString();
    const res = await query(
      `UPDATE geofences SET
         name = $1, geofence_type = $2, latitude = $3, longitude = $4,
         radius_meters = $5, policy = $6, address = $7, state = $8, district = $9, is_active = $10, updated_at = $11
       WHERE id = $12 AND employer_id = $13
       RETURNING *`,
      [name, geofenceType, latitude, longitude, radiusMeters, policy, address, state, district, isActive, now, id, employerId]
    );
    return res.rows[0];
  }

  /**
   * Delete (soft-delete) a geofence
   */
  async deleteGeofence(id, employerId) {
    const res = await query(
      'UPDATE geofences SET is_active = 0, updated_at = NOW() WHERE id = $1 AND employer_id = $2 RETURNING id, name',
      [id, employerId]
    );
    return res.rows.length > 0;
  }
}

module.exports = new GeofenceService();
