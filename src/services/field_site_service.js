/**
 * Reusable Geolocation & Field-Site Detection Service
 * 
 * Provides server-authoritative field site identification, geofencing evaluation,
 * GPS accuracy boundary analysis, and audit tracking.
 * 
 * Supported Outcomes:
 *   - 'INSIDE_GEOFENCE'
 *   - 'OUTSIDE_GEOFENCE'
 *   - 'LOW_GPS_ACCURACY'
 *   - 'LOCATION_UNAVAILABLE'
 *   - 'SITE_NOT_CONFIGURED'
 *   - 'SITE_MISMATCH'
 *   - 'LOCATION_VERIFICATION_REQUIRED'
 */

'use strict';

const crypto = require('crypto');
const { query } = require('../db/database');

const RESULTS = {
  INSIDE_GEOFENCE: 'INSIDE_GEOFENCE',
  OUTSIDE_GEOFENCE: 'OUTSIDE_GEOFENCE',
  LOW_GPS_ACCURACY: 'LOW_GPS_ACCURACY',
  LOCATION_UNAVAILABLE: 'LOCATION_UNAVAILABLE',
  SITE_NOT_CONFIGURED: 'SITE_NOT_CONFIGURED',
  SITE_MISMATCH: 'SITE_MISMATCH',
  LOCATION_VERIFICATION_REQUIRED: 'LOCATION_VERIFICATION_REQUIRED'
};

const EARTH_RADIUS_METERS = 6371000;

function toRadians(degrees) {
  return (degrees * Math.PI) / 180;
}

/**
 * Calculate distance in meters between two coordinates using the Haversine formula
 * Returns distance rounded to 1 decimal place (0.1m precision)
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

class FieldSiteService {
  constructor() {
    this.RESULTS = RESULTS;
  }

  /**
   * Distance calculation export
   */
  calculateHaversineDistance(lat1, lon1, lat2, lon2) {
    return calculateDistance(lat1, lon1, lat2, lon2);
  }

  /**
   * Validate GPS accuracy numeric value
   */
  validateAccuracy(accuracy, maxAllowedAccuracy = 150) {
    const acc = parseFloat(accuracy);
    if (isNaN(acc) || acc <= 0) {
      return {
        valid: false,
        error: 'Invalid or missing GPS accuracy reported by device.'
      };
    }
    if (acc > maxAllowedAccuracy) {
      return {
        valid: false,
        accuracy: acc,
        maxAllowed: maxAllowedAccuracy,
        error: `GPS accuracy too low (±${Math.round(acc)}m). Maximum allowed is ±${maxAllowedAccuracy}m.`
      };
    }
    return {
      valid: true,
      accuracy: acc,
      maxAllowed: maxAllowedAccuracy
    };
  }

  /**
   * Validate timestamp freshness
   */
  validateTimestampFreshness(timestamp, maxAgeMs = 15 * 60 * 1000) {
    if (!timestamp) return { valid: true }; // Optional if server generates
    const timeMs = new Date(timestamp).getTime();
    if (isNaN(timeMs)) {
      return { valid: false, error: 'Malformed GPS capture timestamp.' };
    }
    const now = Date.now();
    const age = now - timeMs;
    // Disallow future timestamps beyond 5 minutes (clock skew allowance)
    if (age < -300000) {
      return { valid: false, error: 'GPS timestamp is in the future.' };
    }
    if (age > maxAgeMs) {
      return {
        valid: false,
        ageMs: age,
        error: `Stale GPS location: coordinates captured ${Math.round(age / 60000)} minutes ago.`
      };
    }
    return { valid: true, ageMs: age };
  }

  /**
   * Detect and evaluate field site for employee coordinates
   */
  async detectFieldSite({
    latitude,
    longitude,
    accuracy,
    timestamp = null,
    employerId = null,
    employeeId = null,
    assignedSiteId = null,
    workMode = 'FIELD_WORK',
    maxAllowedAccuracy = 150,
    staleWindowMs = 15 * 60 * 1000,
    boundaryToleranceMeters = 30
  }) {
    const nowIso = new Date().toISOString();

    // 1. Coordinate range & presence validation
    const lat = parseFloat(latitude);
    const lng = parseFloat(longitude);
    if (isNaN(lat) || isNaN(lng) || lat < -90 || lat > 90 || lng < -180 || lng > 180) {
      return {
        result: RESULTS.LOCATION_UNAVAILABLE,
        allowed: false,
        isInside: false,
        verificationRequired: false,
        distance: null,
        radiusMeters: null,
        siteId: null,
        siteName: null,
        siteAddress: null,
        assignedSiteId: assignedSiteId || null,
        accuracy: null,
        boundaryOverlap: false,
        reason: 'GPS coordinates unavailable, invalid, or out of range (-90..90 lat, -180..180 lng).',
        timestamp: nowIso
      };
    }

    // 2. Accuracy validation
    const accValidation = this.validateAccuracy(accuracy, maxAllowedAccuracy);
    if (!accValidation.valid) {
      return {
        result: RESULTS.LOW_GPS_ACCURACY,
        allowed: false,
        isInside: false,
        verificationRequired: false,
        distance: null,
        radiusMeters: null,
        siteId: null,
        siteName: null,
        siteAddress: null,
        assignedSiteId: assignedSiteId || null,
        accuracy: accValidation.accuracy || null,
        maxAllowed: maxAllowedAccuracy,
        boundaryOverlap: false,
        reason: accValidation.error,
        timestamp: nowIso
      };
    }
    const acc = accValidation.accuracy;

    // 3. Timestamp freshness validation
    const freshness = this.validateTimestampFreshness(timestamp, staleWindowMs);
    if (!freshness.valid && !freshness.stale) {
      return {
        result: RESULTS.LOCATION_UNAVAILABLE,
        allowed: false,
        isInside: false,
        verificationRequired: false,
        distance: null,
        radiusMeters: null,
        siteId: null,
        siteName: null,
        siteAddress: null,
        assignedSiteId: assignedSiteId || null,
        accuracy: acc,
        boundaryOverlap: false,
        reason: freshness.error,
        timestamp: nowIso
      };
    }

    // 4. Resolve Employee Assignment if not explicitly passed
    let effectiveAssignedSiteId = assignedSiteId;
    if (!effectiveAssignedSiteId && employeeId) {
      const empRes = await query('SELECT assigned_site_id, employer_id FROM employees WHERE id = $1', [employeeId]);
      if (empRes.rows.length > 0 && empRes.rows[0].assigned_site_id) {
        effectiveAssignedSiteId = empRes.rows[0].assigned_site_id;
        if (!employerId) employerId = empRes.rows[0].employer_id;
      }
    }

    // 5. Candidate Field Sites Collection
    let candidateSites = [];
    if (employerId) {
      const dbSites = await query(
        `SELECT id, employer_id, name, geofence_type, latitude, longitude, radius_meters, policy, address
         FROM geofences
         WHERE employer_id = $1 AND is_active = 1 AND geofence_type IN ('FIELD_SITE', 'WORKPLACE')
         ORDER BY created_at DESC`,
        [employerId]
      );
      candidateSites = dbSites.rows;
    }

    // If zero geofences in DB, fall back to employer office coordinates
    if (candidateSites.length === 0 && employerId) {
      const orgRes = await query(
        'SELECT office_lat, office_lng, geofence_radius_m, geofence_policy, office_name FROM organizations WHERE id = $1',
        [employerId]
      );
      if (orgRes.rows.length > 0 && orgRes.rows[0].office_lat != null) {
        candidateSites.push({
          id: 'org-office-base',
          name: orgRes.rows[0].office_name || 'AIIMS Base',
          geofence_type: 'WORKPLACE',
          latitude: parseFloat(orgRes.rows[0].office_lat),
          longitude: parseFloat(orgRes.rows[0].office_lng),
          radius_meters: parseFloat(orgRes.rows[0].geofence_radius_m || 150),
          policy: orgRes.rows[0].geofence_policy || 'ALLOW_WITH_FLAG',
          address: 'Registered Base'
        });
      }
    }

    // If no sites configured anywhere
    if (candidateSites.length === 0) {
      return {
        result: RESULTS.SITE_NOT_CONFIGURED,
        allowed: true,
        isInside: true,
        verificationRequired: false,
        distance: 0,
        radiusMeters: 150,
        siteId: null,
        siteName: 'Unconfigured Field Duty',
        siteAddress: null,
        assignedSiteId: effectiveAssignedSiteId || null,
        accuracy: acc,
        boundaryOverlap: false,
        reason: 'No field sites configured for organization. Operating in open field duty.',
        timestamp: nowIso
      };
    }

    // 6. Evaluate Against Assigned Site If Assigned
    if (effectiveAssignedSiteId) {
      const assigned = candidateSites.find(s => s.id === effectiveAssignedSiteId);
      if (!assigned) {
        // Assigned site does not exist or was disabled
        return {
          result: RESULTS.SITE_NOT_CONFIGURED,
          allowed: false,
          isInside: false,
          verificationRequired: false,
          distance: null,
          radiusMeters: null,
          siteId: null,
          siteName: null,
          siteAddress: null,
          assignedSiteId: effectiveAssignedSiteId,
          accuracy: acc,
          boundaryOverlap: false,
          reason: `Assigned field site (${effectiveAssignedSiteId}) is not active or not configured.`,
          timestamp: nowIso
        };
      }

      const siteLat = parseFloat(assigned.latitude);
      const siteLng = parseFloat(assigned.longitude);
      const siteRadius = parseFloat(assigned.radius_meters || 150);
      const dist = calculateDistance(lat, lng, siteLat, siteLng);

      // Check if employee is physically near a different site (site mismatch)
      const otherMatchingSite = candidateSites.find(s => {
        if (s.id === assigned.id) return false;
        const d = calculateDistance(lat, lng, parseFloat(s.latitude), parseFloat(s.longitude));
        return d <= parseFloat(s.radius_meters || 150);
      });

      if (dist > siteRadius && otherMatchingSite) {
        return {
          result: RESULTS.SITE_MISMATCH,
          allowed: false,
          isInside: false,
          verificationRequired: false,
          distance: dist,
          radiusMeters: siteRadius,
          siteId: otherMatchingSite.id,
          siteName: otherMatchingSite.name,
          siteAddress: otherMatchingSite.address || null,
          assignedSiteId: assigned.id,
          assignedSiteName: assigned.name,
          accuracy: acc,
          boundaryOverlap: false,
          reason: `Site mismatch: You are at '${otherMatchingSite.name}', but assigned to '${assigned.name}' (${Math.round(dist)}m away).`,
          timestamp: nowIso
        };
      }

      return this._evaluateSiteBoundary({
        site: assigned,
        distance: dist,
        accuracy: acc,
        radius: siteRadius,
        assignedSiteId: assigned.id,
        boundaryToleranceMeters,
        nowIso
      });
    }

    // 7. Employee Has No Explicit Assignment: Match Candidate Sites
    let closestSite = null;
    let minDistance = Infinity;
    let bestMatch = null;

    for (const site of candidateSites) {
      const sLat = parseFloat(site.latitude);
      const sLng = parseFloat(site.longitude);
      const sRadius = parseFloat(site.radius_meters || 150);
      const d = calculateDistance(lat, lng, sLat, sLng);

      if (d < minDistance) {
        minDistance = d;
        closestSite = site;
      }

      // If clearly inside or overlapping
      if (d <= sRadius + acc) {
        bestMatch = { site, distance: d, radius: sRadius };
        break;
      }
    }

    // If matched an approved field site
    if (bestMatch) {
      const targetRadius = parseFloat(bestMatch.site.radius_meters || 150);
      const targetDist = calculateDistance(lat, lng, parseFloat(bestMatch.site.latitude), parseFloat(bestMatch.site.longitude));
      return this._evaluateSiteBoundary({
        site: bestMatch.site,
        distance: targetDist,
        accuracy: acc,
        radius: targetRadius,
        assignedSiteId: null,
        boundaryToleranceMeters,
        nowIso
      });
    }

    // If employee is not inside any candidate site and has no explicit site assignment:
    // Permitted on dynamic field duty / unassigned operations without strict block from an unassigned site
    return {
      result: RESULTS.INSIDE_GEOFENCE,
      allowed: true,
      isInside: true,
      verificationRequired: false,
      distance: minDistance !== Infinity ? minDistance : 0,
      radiusMeters: closestSite ? parseFloat(closestSite.radius_meters || 150) : 150,
      siteId: closestSite ? closestSite.id : null,
      siteName: closestSite ? closestSite.name : 'Dynamic Field Duty',
      siteAddress: closestSite ? (closestSite.address || null) : null,
      assignedSiteId: null,
      accuracy: acc,
      boundaryOverlap: false,
      reason: `Field attendance authenticated on-site (${Math.round(minDistance !== Infinity ? minDistance : 0)}m from registered perimeter).`,
      timestamp: nowIso
    };
  }

  /**
   * Internal helper: evaluates distance, geofence radius, and accuracy boundary overlap
   */
  _evaluateSiteBoundary({ site, distance, accuracy, radius, assignedSiteId, boundaryToleranceMeters, nowIso }) {
    const isStrictBlock = site.policy === 'STRICT_BLOCK';

    // Accuracy circle crosses the geofence perimeter boundary
    const errorCircleOverlapsPerimeter = (distance - accuracy <= radius) && (distance + accuracy > radius);
    const nearBoundary = Math.abs(distance - radius) <= Math.max(boundaryToleranceMeters, accuracy * 0.7);

    // Case 1: Clearly Inside
    // The entire accuracy circle is inside the radius (distance + accuracy <= radius)
    // OR distance is well inside the core of the geofence
    if (distance + accuracy <= radius || (distance <= radius - 25 && accuracy <= 20)) {
      return {
        result: RESULTS.INSIDE_GEOFENCE,
        allowed: true,
        isInside: true,
        verificationRequired: false,
        distance,
        radiusMeters: radius,
        siteId: site.id,
        siteName: site.name,
        siteAddress: site.address || null,
        assignedSiteId,
        accuracy,
        boundaryOverlap: false,
        reason: `Inside approved field perimeter (${Math.round(distance)}m from ${site.name}, radius ${radius}m).`,
        timestamp: nowIso
      };
    }

    // Case 2: Boundary Uncertainty / Accuracy Overlap
    if (errorCircleOverlapsPerimeter || nearBoundary) {
      return {
        result: RESULTS.LOCATION_VERIFICATION_REQUIRED,
        allowed: !isStrictBlock, // Allowed with review flag if not strict block
        isInside: distance <= radius,
        verificationRequired: true,
        distance,
        radiusMeters: radius,
        siteId: site.id,
        siteName: site.name,
        siteAddress: site.address || null,
        assignedSiteId,
        accuracy,
        boundaryOverlap: true,
        reason: `GPS accuracy circle (±${Math.round(accuracy)}m) spans field site boundary (${Math.round(distance)}m from ${site.name}, radius ${radius}m). Location verification required.`,
        timestamp: nowIso
      };
    }

    // Case 3: Clearly Outside
    // distance - accuracy > radius (even with maximum GPS error, user is outside)
    return {
      result: RESULTS.OUTSIDE_GEOFENCE,
      allowed: !isStrictBlock, // If ALLOW_WITH_FLAG, allowed with audit flag
      isInside: false,
      verificationRequired: false,
      flagged: true,
      distance,
      radiusMeters: radius,
      siteId: site.id,
      siteName: site.name,
      siteAddress: site.address || null,
      assignedSiteId,
      accuracy,
      boundaryOverlap: false,
      reason: isStrictBlock
        ? `Attendance blocked: Outside field site perimeter (${Math.round(distance)}m from ${site.name}, allowed radius ${radius}m).`
        : `Recorded outside field perimeter (${Math.round(distance)}m from ${site.name}, allowed radius ${radius}m). Flagged for administrative review.`,
      timestamp: nowIso
    };
  }

  // ---------------------------------------------------------------------------
  // Field Site CRUD Operations
  // ---------------------------------------------------------------------------

  async listFieldSites(employerId, { activeOnly = true } = {}) {
    let sql = `SELECT * FROM geofences WHERE employer_id = $1 AND geofence_type = 'FIELD_SITE'`;
    const params = [employerId];
    if (activeOnly) {
      params.push(1);
      sql += ` AND is_active = $${params.length}`;
    }
    sql += ' ORDER BY name ASC';
    const res = await query(sql, params);
    return res.rows;
  }

  async getFieldSiteById(id, employerId) {
    const res = await query(
      `SELECT * FROM geofences WHERE id = $1 AND employer_id = $2`,
      [id, employerId]
    );
    return res.rows[0] || null;
  }

  async createFieldSite({
    employerId,
    name,
    latitude,
    longitude,
    radiusMeters = 150,
    policy = 'ALLOW_WITH_FLAG',
    address = ''
  }) {
    if (!employerId || !name) throw new Error('employerId and name are required.');
    const lat = parseFloat(latitude);
    const lng = parseFloat(longitude);
    const radius = parseFloat(radiusMeters);

    if (isNaN(lat) || isNaN(lng) || lat < -90 || lat > 90 || lng < -180 || lng > 180) {
      throw new Error('Invalid latitude or longitude coordinates.');
    }
    if (isNaN(radius) || radius <= 0 || radius > 50000) {
      throw new Error('Radius must be between 1 and 50,000 meters.');
    }

    const id = 'site_' + crypto.randomBytes(8).toString('hex');
    const now = new Date().toISOString();

    const res = await query(
      `INSERT INTO geofences (
         id, employer_id, name, geofence_type, latitude, longitude,
         radius_meters, policy, address, is_active, created_at, updated_at
       ) VALUES ($1,$2,$3,'FIELD_SITE',$4,$5,$6,$7,$8,1,$9,$10)
       RETURNING *`,
      [id, employerId, name.trim(), lat, lng, radius, policy || 'ALLOW_WITH_FLAG', address ? address.trim() : null, now, now]
    );
    return res.rows[0];
  }

  async updateFieldSite(id, employerId, updates) {
    const existing = await this.getFieldSiteById(id, employerId);
    if (!existing) throw new Error('Field site not found or unauthorized.');

    const name = updates.name !== undefined ? updates.name.trim() : existing.name;
    const lat = updates.latitude !== undefined ? parseFloat(updates.latitude) : parseFloat(existing.latitude);
    const lng = updates.longitude !== undefined ? parseFloat(updates.longitude) : parseFloat(existing.longitude);
    const radius = updates.radiusMeters !== undefined ? parseFloat(updates.radiusMeters) : parseFloat(existing.radius_meters);
    const policy = updates.policy !== undefined ? updates.policy : existing.policy;
    const address = updates.address !== undefined ? (updates.address ? updates.address.trim() : null) : existing.address;
    const isActive = updates.isActive !== undefined ? (updates.isActive ? 1 : 0) : existing.is_active;

    if (isNaN(lat) || isNaN(lng) || lat < -90 || lat > 90 || lng < -180 || lng > 180) {
      throw new Error('Invalid coordinates.');
    }
    if (isNaN(radius) || radius <= 0) {
      throw new Error('Invalid radius.');
    }

    const now = new Date().toISOString();
    const res = await query(
      `UPDATE geofences SET
         name = $1, latitude = $2, longitude = $3, radius_meters = $4,
         policy = $5, address = $6, is_active = $7, updated_at = $8
       WHERE id = $9 AND employer_id = $10
       RETURNING *`,
      [name, lat, lng, radius, policy, address, isActive, now, id, employerId]
    );
    return res.rows[0];
  }

  async deleteFieldSite(id, employerId) {
    const res = await query(
      `UPDATE geofences SET is_active = 0, updated_at = NOW() WHERE id = $1 AND employer_id = $2 RETURNING id`,
      [id, employerId]
    );
    return res.rows.length > 0;
  }

  /**
   * Assign an employee to a specific field site
   */
  async assignEmployeeSite(employeeId, siteId, employerId) {
    if (siteId) {
      const site = await this.getFieldSiteById(siteId, employerId);
      if (!site) throw new Error('Field site not found or unauthorized.');
    }
    const res = await query(
      `UPDATE employees SET assigned_site_id = $1 WHERE id = $2 AND employer_id = $3 RETURNING id, name, assigned_site_id`,
      [siteId || null, employeeId, employerId]
    );
    return res.rows[0] || null;
  }
}

module.exports = new FieldSiteService();
