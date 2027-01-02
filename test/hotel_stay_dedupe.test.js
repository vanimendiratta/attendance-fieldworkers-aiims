'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const apiRouter = require('../src/routes/api');

test('dedupeHotelStays collapses repeated stays and prefers ACTIVE status', () => {
  const rows = [
    { id: 'STAY-1', employee_id: 'FW-MYNFKT', hotel_name: 'Hotel Westend', room_number: '403', checkin_date: '2026-12-27', checkout_date: '2027-01-04', stay_status: 'ACTIVE' },
    { id: 'STAY-2', employee_id: 'FW-MYNFKT', hotel_name: 'hotel westend ', room_number: '403', checkin_date: '2026-12-27T00:00:00Z', checkout_date: '2027-01-04', stay_status: 'COMPLETED' },
    { id: 'STAY-3', employee_id: 'FW-MYNFKT', hotel_name: 'Hotel Westend', room_number: '403', checkin_date: '2026-12-27', checkout_date: '2027-01-04', stay_status: 'COMPLETED' },
    { id: 'STAY-4', employee_id: 'FW-MYNFKT', hotel_name: 'Hotel Westend', room_number: '502', checkin_date: '2026-12-27', checkout_date: '2027-01-04', stay_status: 'ACTIVE' },
    { id: 'STAY-5', employee_id: 'FW-OTHER', hotel_name: 'Hotel Westend', room_number: '403', checkin_date: '2026-12-27', checkout_date: '2027-01-04', stay_status: 'COMPLETED' },
    { id: 'STAY-6', employee_id: 'FW-OTHER', hotel_name: 'Hotel Westend', room_number: '403', checkin_date: '2026-12-27', checkout_date: '2027-01-04', stay_status: 'ACTIVE' }
  ];

  const deduped = apiRouter.dedupeHotelStays(rows);
  assert.equal(deduped.length, 3);
  assert.deepEqual(
    deduped.map((r) => `${r.id}:${r.stay_status}`),
    ['STAY-1:ACTIVE', 'STAY-4:ACTIVE', 'STAY-6:ACTIVE']
  );
});
