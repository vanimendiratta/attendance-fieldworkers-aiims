'use strict';

const SALUTATIONS = new Map([
  ['dr', 'Dr.'],
  ['dr.', 'Dr.'],
  ['mr', 'Mr.'],
  ['mr.', 'Mr.'],
  ['mrs', 'Mrs.'],
  ['mrs.', 'Mrs.'],
  ['ms', 'Ms.'],
  ['ms.', 'Ms.'],
  ['prof', 'Prof.'],
  ['prof.', 'Prof.'],
  ['shri', 'Shri'],
  ['shri.', 'Shri'],
  ['smt', 'Smt.'],
  ['smt.', 'Smt.']
]);

function capitalizeSegment(seg) {
  if (!seg) return '';
  return seg.charAt(0).toUpperCase() + seg.slice(1).toLowerCase();
}

function formatPersonName(rawName) {
  if (rawName == null) return '';
  const cleaned = String(rawName).trim().replace(/\s+/g, ' ');
  if (!cleaned) return '';

  return cleaned
    .split(' ')
    .map((word) => {
      const lower = word.toLowerCase();
      if (SALUTATIONS.has(lower)) {
        return SALUTATIONS.get(lower);
      }
      if (word.includes('-')) {
        return word.split('-').map(capitalizeSegment).join('-');
      }
      return capitalizeSegment(word);
    })
    .join(' ');
}

function formatGreetingName(rawName) {
  const formatted = formatPersonName(rawName);
  if (!formatted) return '';
  const parts = formatted.split(' ').filter(Boolean);
  if (parts.length === 0) return '';
  const firstLower = parts[0].toLowerCase();
  if (SALUTATIONS.has(firstLower) && parts.length > 1) {
    return `${parts[0]} ${parts[1]}`;
  }
  return parts[0];
}

function normalizeNameFields(row) {
  if (!row || typeof row !== 'object') return row;
  const copy = { ...row };
  if (typeof copy.name === 'string' && copy.name.trim()) {
    copy.name = formatPersonName(copy.name);
  }
  if (typeof copy.employee_name === 'string' && copy.employee_name.trim()) {
    copy.employee_name = formatPersonName(copy.employee_name);
  }
  return copy;
}

module.exports = {
  formatPersonName,
  formatGreetingName,
  normalizeNameFields
};
