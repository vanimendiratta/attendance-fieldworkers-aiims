'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const db = require('../src/db/database');
const geofenceService = require('../src/services/geofence_service');

test('syncAutoGeofencesFromCheckins creates Central Team and District geofences idempotently and verifies policies', async (t) => {
  const org = {
    id: 'ORG-001',
    name: 'AIIMS',
    office_name: 'AIIMS, New Delhi',
    office_lat: 28.5672,
    office_lng: 77.2100,
    geofence_radius_m: 500,
    geofence_policy: 'ALLOW_WITH_FLAG'
  };

  const geofences = [];

  db.setTestQueryProvider(async (sql, params = []) => {
    const s = String(sql).replace(/\s+/g, ' ').trim();

    if (/FROM organizations WHERE id = \$1/i.test(s)) {
      return { rows: [org], rowCount: 1 };
    }
    if (/ROUND\(AVG\(a\.checkin_lat\)/i.test(s)) {
      return {
        rows: [
          { state: 'Punjab', district: 'Jalandhar', avg_lat: '31.3260000', avg_lng: '75.5762000', checkin_count: '10' },
          { state: 'Uttar Pradesh', district: 'Ballia', avg_lat: '25.7584000', avg_lng: '84.1486000', checkin_count: '4' }
        ],
        rowCount: 2
      };
    }
    if (/SELECT id FROM geofences WHERE employer_id = \$1 AND is_active = 1 AND LOWER\(COALESCE\(state/i.test(s)) {
      const found = geofences.filter(
        (g) =>
          g.employer_id === params[0] &&
          g.is_active === 1 &&
          String(g.state || '').toLowerCase() === String(params[1] || '').toLowerCase() &&
          String(g.district || '').toLowerCase() === String(params[2] || '').toLowerCase()
      );
      return { rows: found.map((g) => ({ id: g.id })), rowCount: found.length };
    }
    if (/SELECT \* FROM geofences WHERE employer_id = \$1 AND is_active = 1 AND geofence_type IN/i.test(s)) {
      const found = geofences.filter(
        (g) =>
          g.employer_id === params[0] &&
          g.is_active === 1 &&
          ['DISTRICT', 'CENTRAL_TEAM', 'WORKPLACE'].includes(g.geofence_type) &&
          String(g.state || '').toLowerCase() === String(params[1] || '').toLowerCase() &&
          String(g.district || '').toLowerCase() === String(params[2] || '').toLowerCase()
      );
      return { rows: found, rowCount: found.length };
    }
    if (/INSERT INTO geofences/i.test(s)) {
      const isCentral = s.includes("'CENTRAL_TEAM'");
      const row = isCentral
        ? {
            id: params[0],
            employer_id: params[1],
            name: params[2],
            geofence_type: 'CENTRAL_TEAM',
            latitude: params[3],
            longitude: params[4],
            radius_meters: params[5],
            policy: params[6],
            address: params[7],
            state: 'Central Team',
            district: params[8],
            is_active: 1
          }
        : {
            id: params[0],
            employer_id: params[1],
            name: params[2],
            geofence_type: 'DISTRICT',
            latitude: params[3],
            longitude: params[4],
            radius_meters: 5000,
            policy: 'ALLOW_WITH_FLAG',
            address: params[5],
            state: params[6],
            district: params[7],
            is_active: 1
          };
      if (!geofences.some((g) => g.id === row.id)) {
        geofences.push(row);
        return { rows: [row], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    }
    if (/SELECT \* FROM geofences WHERE id = \$1/i.test(s)) {
      const found = geofences.find((g) => g.id === params[0]);
      return { rows: found ? [found] : [], rowCount: found ? 1 : 0 };
    }
    return { rows: [], rowCount: 0 };
  });

  t.after(() => db.setTestQueryProvider(null));

  // 1. First sync creates Central Team + 2 District geofences
  const first = await geofenceService.syncAutoGeofencesFromCheckins('ORG-001');
  assert.equal(first.centralEnsured, true);
  assert.equal(first.created, 2);
  assert.equal(geofences.length, 3);

  const central = geofences.find((g) => g.geofence_type === 'CENTRAL_TEAM');
  const jalandhar = geofences.find((g) => g.district === 'Jalandhar');
  const ballia = geofences.find((g) => g.district === 'Ballia');

  assert.ok(central && central.state === 'Central Team');
  assert.ok(jalandhar && jalandhar.policy === 'ALLOW_WITH_FLAG' && jalandhar.radius_meters === 5000);
  assert.ok(ballia && ballia.policy === 'ALLOW_WITH_FLAG');

  // 2. Admin edits Jalandhar to STRICT_BLOCK with 1000m radius; second sync must preserve it
  jalandhar.policy = 'STRICT_BLOCK';
  jalandhar.radius_meters = 1000;
  const second = await geofenceService.syncAutoGeofencesFromCheckins('ORG-001');
  assert.equal(second.created, 0);
  assert.equal(geofences.length, 3);
  assert.equal(jalandhar.policy, 'STRICT_BLOCK');
  assert.equal(jalandhar.radius_meters, 1000);

  // 3. Employee inside Jalandhar radius -> allowed & verified_inside
  const insideRes = await geofenceService.verifyLocation({
    latitude: 31.3265,
    longitude: 75.5765,
    accuracy: 25,
    employerId: 'ORG-001',
    state: 'Punjab',
    district: 'Jalandhar'
  });
  assert.equal(insideRes.allowed, true);
  assert.equal(insideRes.isInside, true);
  assert.equal(insideRes.status, 'verified_inside');

  // 4. Employee outside Jalandhar (STRICT_BLOCK) -> blocked
  const blockedRes = await geofenceService.verifyLocation({
    latitude: 31.5000,
    longitude: 75.8000,
    accuracy: 25,
    employerId: 'ORG-001',
    state: 'Punjab',
    district: 'Jalandhar'
  });
  assert.equal(blockedRes.allowed, false);
  assert.equal(blockedRes.status, 'outside_geofence');

  // 5. Employee outside Ballia (ALLOW_WITH_FLAG) -> allowed & flagged
  const flaggedRes = await geofenceService.verifyLocation({
    latitude: 25.9500,
    longitude: 84.3500,
    accuracy: 25,
    employerId: 'ORG-001',
    state: 'Uttar Pradesh',
    district: 'Ballia'
  });
  assert.equal(flaggedRes.allowed, true);
  assert.equal(flaggedRes.isInside, false);
  assert.equal(flaggedRes.flagged, true);
  assert.equal(flaggedRes.status, 'pending_review');
});
