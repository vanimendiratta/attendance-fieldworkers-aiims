'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const db = require('../src/db/database');
const teamService = require('../src/services/team_service');

test('syncAutoTeamsFromLocations auto-creates regional teams, preserves manual teams, and is idempotent', async (t) => {
  const teams = [
    {
      id: 'TEAM-MANUAL-LDH',
      employer_id: 'ORG-001',
      name: 'Ludhiana Field Unit A',
      state: 'Punjab',
      district: 'Ludhiana',
      description: 'Manually created',
      created_at: '2026-01-01T00:00:00.000Z'
    }
  ];
  const employees = [
    { id: 'EMP-1', employer_id: 'ORG-001', state: 'Punjab', district: 'Jalandhar', team_id: null },
    { id: 'EMP-2', employer_id: 'ORG-001', state: 'Punjab', district: 'Ludhiana', team_id: null },
    { id: 'EMP-3', employer_id: 'ORG-001', state: 'Uttar Pradesh', district: 'Ballia', team_id: 'TEAM-CUSTOM-KEEP' },
    { id: 'EMP-4', employer_id: 'ORG-001', state: 'Delhi', district: 'Central Delhi', team_id: null },
    { id: 'EMP-5', employer_id: 'ORG-001', state: 'Odisha', district: 'Kendrapara', team_id: null }
  ];
  const attendance = [
    { id: 'ATT-1', employer_id: 'ORG-001', state: 'Punjab', district: 'Jalandhar', team_id: null }
  ];

  db.setTestQueryProvider(async (sql, params = []) => {
    const s = String(sql).replace(/\s+/g, ' ').trim();

    if (/SELECT DISTINCT state, district FROM/i.test(s)) {
      const pairs = [...employees, ...attendance]
        .filter((r) => r.employer_id === params[0] && r.state && r.district)
        .map((r) => ({ state: r.state, district: r.district }));
      return { rows: pairs, rowCount: pairs.length };
    }
    if (/SELECT \* FROM teams WHERE employer_id = \$1 AND LOWER\(state\)/i.test(s)) {
      const found = teams.filter(
        (tm) => tm.employer_id === params[0] &&
          tm.state.toLowerCase() === String(params[1]).toLowerCase() &&
          tm.district.toLowerCase() === String(params[2]).toLowerCase()
      );
      return { rows: found.slice(0, 1), rowCount: found.length ? 1 : 0 };
    }
    if (/INSERT INTO teams/i.test(s)) {
      const [id, employer_id, name, state, district, description, created_at] = params;
      if (!teams.some((tm) => tm.id === id)) {
        teams.push({ id, employer_id, name, state, district, description, created_at });
        return { rows: [], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    }
    if (/SELECT \* FROM teams WHERE id = \$1/i.test(s)) {
      const found = teams.find((tm) => tm.id === params[0]);
      return { rows: found ? [found] : [], rowCount: found ? 1 : 0 };
    }
    if (/UPDATE employees SET team_id = \$1/i.test(s)) {
      let count = 0;
      for (const e of employees) {
        if (
          e.employer_id === params[1] &&
          !e.team_id &&
          e.state.toLowerCase() === String(params[2]).toLowerCase() &&
          e.district.toLowerCase() === String(params[3]).toLowerCase()
        ) {
          e.team_id = params[0];
          count++;
        }
      }
      return { rows: [], rowCount: count };
    }
    if (/UPDATE attendance SET team_id = \$1/i.test(s)) {
      let count = 0;
      for (const a of attendance) {
        if (
          a.employer_id === params[1] &&
          !a.team_id &&
          a.state.toLowerCase() === String(params[2]).toLowerCase() &&
          a.district.toLowerCase() === String(params[3]).toLowerCase()
        ) {
          a.team_id = params[0];
          count++;
        }
      }
      return { rows: [], rowCount: count };
    }
    return { rows: [], rowCount: 0 };
  });

  t.after(() => db.setTestQueryProvider(null));

  // Run twice to verify idempotency
  const first = await teamService.syncAutoTeamsFromLocations('ORG-001');
  const second = await teamService.syncAutoTeamsFromLocations('ORG-001');

  assert.equal(teams.length, 6); // 1 manual + 1 Central Team + 4 auto-created district teams
  assert.ok(teams.some((tm) => tm.name === 'Central Team' && tm.state === 'Central Team'));
  assert.equal(first.assigned, 4); // EMP-1, EMP-2, EMP-4, EMP-5
  assert.equal(second.assigned, 0);

  // Manual team reused for Ludhiana
  assert.equal(employees.find((e) => e.id === 'EMP-2').team_id, 'TEAM-MANUAL-LDH');
  // Existing custom assignment preserved for EMP-3
  assert.equal(employees.find((e) => e.id === 'EMP-3').team_id, 'TEAM-CUSTOM-KEEP');
  // Auto-created teams named "<District> Team"
  assert.ok(teams.some((tm) => tm.name === 'Jalandhar Team' && tm.state === 'Punjab'));
  assert.ok(teams.some((tm) => tm.name === 'Ballia Team' && tm.state === 'Uttar Pradesh'));
  assert.ok(teams.some((tm) => tm.name === 'Central Delhi Team' && tm.state === 'Delhi'));
  assert.ok(teams.some((tm) => tm.name === 'Kendrapara Team' && tm.state === 'Odisha'));
  // Unassigned attendance record linked too
  assert.equal(attendance[0].team_id, employees.find((e) => e.id === 'EMP-1').team_id);
});
