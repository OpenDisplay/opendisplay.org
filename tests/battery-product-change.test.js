// The battery page: the numbers and the result belong to the products that are chosen now.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { loadPage } = require('./helpers/page-dom.js');

const PRESETS = {
  schema: 'opendisplay.simple_config_presets', schema_version: 1,
  boards: [
    { id: 'kit', name: 'Kit', index: 0, displays_3x: ['measured'], defaults: { display: 'measured', power: 'small' },
      fields: { power_defaults: { deep_sleep_current_ua: 160 } } },
    { id: 'reader', name: 'Reader', index: 1, displays_3x: ['unmeasured'], defaults: { display: 'unmeasured', power: 'large' } },
    { id: 'bare', name: 'Bare board', index: 2, displays_3x: ['measured', 'unmeasured'] }
  ],
  displays: [
    { id: 'measured', name: 'Measured', index: 0, fields: { display: { full_update_mC: 400 } } },
    { id: 'unmeasured', name: 'Not measured', index: 1, fields: { display: { full_update_mC: 0 } } }
  ],
  power: [
    { id: 'small', name: 'Small battery', index: 0, fields: { power_option: { battery_capacity_mah: 2000 } } },
    { id: 'large', name: 'Large battery', index: 1, fields: { power_option: { battery_capacity_mah: 3000 } } },
    { id: 'usb', name: 'USB', index: 2, fields: { power_option: { battery_capacity_mah: 0 } } }
  ]
};
const FIELDS = ['batteryCapacity', 'standbyCurrent', 'chargePerUpdate'];

async function battery() {
  const page = await loadPage('firmware/battery/index.html', { globals: { fetch: async () => ({ ok: true, json: async () => PRESETS }) } });
  page.run('drawCharts = () => {}');   // the charts take their width from the layout
  const set = (id, value, event) => { page.$('#' + id).value = value; page.$('#' + id).fire(event); };
  set('updatesPerDay', 24, 'input');
  return {
    page,
    choose: (id, value) => set(id + 'Select', value, 'change'),
    type: (id, value) => set(id, value, 'input'),
    values: () => FIELDS.map(id => page.$('#' + id).value),
    result: () => (page.$('#resultPanel').style.display === 'block' ? page.$('#resultValue').textContent : null)
  };
}

test('another board takes out the numbers and the result of the one before', async () => {
  const b = await battery();
  b.choose('driverBoard', 'kit');
  assert.deepEqual(b.values(), ['2000', '160', '400']);
  assert.equal(b.result(), '10.25 months');
  b.choose('driverBoard', 'reader');
  assert.deepEqual(b.values(), ['2000', '', ''], 'the battery is still the chosen one');
  assert.equal(b.result(), null);
  b.choose('driverBoard', 'kit');
  assert.deepEqual(b.values(), ['2000', '160', '400']);
  assert.equal(b.result(), '10.25 months');
});

test('the display of the board before no longer counts once its list is rebuilt', async () => {
  for (const board of ['bare', '']) {
    const b = await battery();
    b.choose('driverBoard', 'kit');
    b.choose('driverBoard', board);
    assert.equal(b.page.$('#displaySelect').value, '');
    assert.deepEqual(b.values(), ['2000', '', '']);
    assert.equal(b.result(), null);
  }
});

test('another display or power option takes out only its own number', async () => {
  const b = await battery();
  b.choose('driverBoard', 'kit');
  b.choose('power', 'usb');
  assert.deepEqual(b.values(), ['', '160', '400']);
  b.choose('power', 'large');
  b.choose('display', '');
  assert.deepEqual(b.values(), ['3000', '160', '']);
  assert.equal(b.result(), null);
});

test('typed numbers stay when the chosen product has none', async () => {
  const b = await battery();
  b.choose('driverBoard', 'kit');
  b.type('standbyCurrent', '250');
  b.type('chargePerUpdate', '90');
  b.choose('driverBoard', 'reader');
  assert.deepEqual(b.values(), ['2000', '250', '90']);
  assert.notEqual(b.result(), null);
});

test('numbers loaded from a device or file stay when only the battery is changed', async () => {
  const b = await battery();
  b.page.run(`loadBatteryParamsFromConfig({ packets: [
    { id: '4', fields: { battery_capacity_mah: '1000', deep_sleep_current_ua: '20' } }, { id: '32', fields: { full_update_mC: '50' } }] })`);
  b.choose('power', 'large');
  assert.deepEqual(b.values(), ['3000', '20', '50']);
});
