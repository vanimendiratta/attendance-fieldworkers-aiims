'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { buildTablePdf, sanitizePdfText } = require('../src/services/pdf_service');
const { isReadOnlyAdminRequestAllowed } = require('../src/middleware/auth_middleware');

test('sanitizePdfText replaces unsupported Unicode symbols cleanly', () => {
  assert.equal(sanitizePdfText('AIIMS · Delhi → 28.5° ±10m ₹500'), 'AIIMS | Delhi -> 28.5 deg +/-10m Rs.500');
});

test('buildTablePdf generates valid multi-page PDF 1.4 buffer with metadata and escaping', () => {
  const rows = Array.from({ length: 45 }, (_, i) => ({
    id: `EMP-${1000 + i}`,
    name: `Dr. Test (User) \\ #${i + 1}`,
    designation: 'PRS-1 (Medical)',
    state: 'Delhi',
    district: 'New Delhi'
  }));

  const buf = buildTablePdf({
    title: 'Organization Employees Directory',
    subtitle: 'AIIMS CDER | Active Workforce',
    metadata: [
      { label: 'Designation', value: 'PRS-1 (Medical)' },
      { label: 'State', value: 'Delhi' }
    ],
    columns: [
      { key: 'id', label: 'Emp ID', width: 1.0 },
      { key: 'name', label: 'Employee Name', width: 2.0 },
      { key: 'designation', label: 'Designation', width: 1.5 },
      { key: 'state', label: 'State', width: 1.2 },
      { key: 'district', label: 'District', width: 1.2 }
    ],
    rows
  });

  assert.ok(Buffer.isBuffer(buf));
  const text = buf.toString('latin1');
  assert.ok(text.startsWith('%PDF-1.4\n'));
  assert.ok(text.includes('%%EOF'));
  assert.ok(text.includes('Organization Employees Directory'));
  assert.ok(text.includes('Total Records: 45'));
  assert.ok(text.includes('Page 1 of 2'));
  assert.ok(text.includes('Page 2 of 2'));
  assert.ok(text.includes('Dr. Test \\(User\\) \\\\ #1'));
});

test('buildTablePdf handles empty dataset cleanly', () => {
  const buf = buildTablePdf({
    title: 'Empty Report',
    columns: [{ key: 'id', label: 'ID', width: 1 }],
    rows: []
  });
  const text = buf.toString('latin1');
  assert.ok(text.startsWith('%PDF-1.4\n'));
  assert.ok(text.includes('No records found matching the selected filters.'));
  assert.ok(text.includes('Page 1 of 1'));
});

test('read-only verifier admins can export PDF only for allowed modules', () => {
  assert.equal(isReadOnlyAdminRequestAllowed({ method: 'GET', originalUrl: '/api/admin/attendance/export.pdf' }), true);
  assert.equal(isReadOnlyAdminRequestAllowed({ method: 'GET', originalUrl: '/attdnohs/api/admin/hotel-stays/export.pdf' }), true);
  assert.equal(isReadOnlyAdminRequestAllowed({ method: 'GET', originalUrl: '/api/admin/employees/EMP-1001/timesheet/export.pdf' }), true);

  assert.equal(isReadOnlyAdminRequestAllowed({ method: 'GET', originalUrl: '/api/admin/employees/export.pdf' }), false);
  assert.equal(isReadOnlyAdminRequestAllowed({ method: 'GET', originalUrl: '/api/admin/leaves/export.pdf' }), false);
  assert.equal(isReadOnlyAdminRequestAllowed({ method: 'GET', originalUrl: '/api/admin/audit-logs/export.pdf' }), false);
  assert.equal(isReadOnlyAdminRequestAllowed({ method: 'GET', originalUrl: '/api/teams/export.pdf' }), false);
  assert.equal(isReadOnlyAdminRequestAllowed({ method: 'GET', originalUrl: '/api/admin/geofences/export.pdf' }), false);
});
