'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const {
  formatPersonName,
  formatGreetingName,
  normalizeNameFields
} = require('../src/utils/name_format');

function loadBrowserFormatters() {
  const code = fs.readFileSync(path.join(__dirname, '..', 'public', 'base_path.js'), 'utf8');
  const windowObj = {
    location: { pathname: '/', origin: 'http://localhost:3000', hostname: 'localhost', href: 'http://localhost:3000/' },
    document: { querySelector: () => null, cookie: '' },
    fetch: () => Promise.resolve({ ok: true })
  };
  const sandbox = {
    window: windowObj,
    document: windowObj.document,
    location: windowObj.location,
    URL,
    String,
    Map,
    Array,
    RegExp,
    Object,
    fetch: windowObj.fetch
  };
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox);
  return {
    formatPersonName: windowObj.formatPersonName,
    formatGreetingName: windowObj.formatGreetingName
  };
}

test('formatPersonName normalizes inconsistent casing to Title Case and salutations', () => {
  const cases = [
    ['ansh handa', 'Ansh Handa'],
    ['Bipin kumar', 'Bipin Kumar'],
    ['Birendra nath sahoo', 'Birendra Nath Sahoo'],
    ['Dr Akshat Thakur', 'Dr. Akshat Thakur'],
    ['dr geetanjali', 'Dr. Geetanjali'],
    ['DR. ANUJ SHARMA', 'Dr. Anuj Sharma'],
    ['Dr.   dechen   angmo', 'Dr. Dechen Angmo'],
    ['mrs. sunita-devi verma', 'Mrs. Sunita-Devi Verma'],
    ['prof rajesh kumar', 'Prof. Rajesh Kumar'],
    ['shri ramesh chandra', 'Shri Ramesh Chandra'],
    ['', ''],
    [null, '']
  ];

  for (const [input, expected] of cases) {
    assert.equal(formatPersonName(input), expected, `Failed for input: ${String(input)}`);
  }
});

test('formatGreetingName keeps salutation and first name together', () => {
  assert.equal(formatGreetingName('Dr. Anuj Sharma'), 'Dr. Anuj');
  assert.equal(formatGreetingName('dr geetanjali'), 'Dr. Geetanjali');
  assert.equal(formatGreetingName('DR akshat thakur'), 'Dr. Akshat');
  assert.equal(formatGreetingName('ansh handa'), 'Ansh');
  assert.equal(formatGreetingName('Birendra nath sahoo'), 'Birendra');
  assert.equal(formatGreetingName('Prof. Rajesh Kumar'), 'Prof. Rajesh');
  assert.equal(formatGreetingName('Dr.'), 'Dr.');
  assert.equal(formatGreetingName(''), '');
});

test('normalizeNameFields formats name and employee_name without mutating original row', () => {
  const row = { id: 'EMP-1', name: 'ansh handa', employee_name: 'dr geetanjali', dept: 'CDER' };
  const normalized = normalizeNameFields(row);
  assert.equal(normalized.name, 'Ansh Handa');
  assert.equal(normalized.employee_name, 'Dr. Geetanjali');
  assert.equal(normalized.dept, 'CDER');
  assert.equal(row.name, 'ansh handa');
  assert.equal(row.employee_name, 'dr geetanjali');
});

test('public/base_path.js browser helpers match server name formatter', () => {
  const browser = loadBrowserFormatters();
  assert.equal(typeof browser.formatPersonName, 'function');
  assert.equal(typeof browser.formatGreetingName, 'function');

  for (const sample of ['ansh handa', 'Bipin kumar', 'Dr Akshat Thakur', 'dr geetanjali', 'DR. ANUJ SHARMA', 'mrs. a-b c']) {
    assert.equal(browser.formatPersonName(sample), formatPersonName(sample));
    assert.equal(browser.formatGreetingName(sample), formatGreetingName(sample));
  }
});
