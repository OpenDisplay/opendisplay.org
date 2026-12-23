// The firmware takes 255 as "no pin here". 0 is a pin: it would drive or read it. So a part added in
// the settings editor has 255 in every pin field until a pin is entered, and an emptied field gets it back.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const V3 = require('../httpdocs/js/od-v3.js');
const { decodeBody } = require('../httpdocs/js/od-simple-presets.js');
const { loadPage } = require('./helpers/page-dom.js');

const TOOLBOX = path.join(__dirname, '..', 'httpdocs', 'firmware', 'toolbox');
const fetch = async file => {
  const text = fs.readFileSync(path.join(TOOLBOX, file), 'utf8');
  return { ok: true, text: async () => text, json: async () => JSON.parse(text) };
};
// Every part with pins that can be added, and its pins.
const PARTS = {
  4: ['battery_sense_pin', 'battery_sense_enable_pin', 'charge_enable_pin', 'charge_state_pin'],
  32: ['reset_pin', 'busy_pin', 'dc_pin', 'cs_pin', 'data_pin', 'clk_pin', 'cs_pin_2'],
  33: ['led_1_r', 'led_2_g', 'led_3_b', 'led_4'],
  36: ['pin_1', 'pin_2', 'pin_3', 'pin_4', 'pin_5', 'pin_6', 'pin_7'],
  37: ['inputpin1', 'inputpin2', 'inputpin3', 'inputpin4', 'inputpin5', 'inputpin6', 'inputpin7', 'inputpin8'],
  39: ['reset_pin'],
  40: ['int_pin', 'rst_pin', 'enable_pin'],
  41: ['drive_pin', 'enable_pin'],
  42: ['field_detect_pin', 'power_pin'],
  43: ['mosi_pin', 'sck_pin', 'cs_pin', 'power_pin', 'miso_pin', 'wp_pin', 'hold_pin']
};

/** The editor with the given packets, as after reading a display. */
async function editor(packets = [{ id: '1', fields: { ic_type: '1' } }]) {
  const page = await loadPage('firmware/toolbox/index.html', { globals: { fetch, MutationObserver: class { observe() {} } } });
  for (let i = 0; i < 10; i++) await page.settled();
  page.run(`setMode('edit'); importJsonConfig(${JSON.stringify({ packets })})`);
  const last = pid => page.run(`instances.packets.filter(p => p.pid === '${pid}').at(-1).uid`);
  return {
    page,
    add(part) { const list = page.$('.tb-add'); list.value = part; assert.equal(list.value, part); list.fire('change'); },
    /** Types into a field of the last part of this kind. */
    enter(pid, name, text) { const field = page.$(`#f-${last(pid)}-${name}`); field.value = text; field.fire('input'); },
    shown: (pid, name) => page.$(`#f-${last(pid)}-${name}`).value,
    /** What a write would store for the last part of this kind, without the fields that are 0. */
    stored(pid) {
      const { packets } = V3.walkConfig(page.run('collectPacketBytes()'), page.run('tbLegacySize'));
      const fields = decodeBody(page.run('schema'), Number(pid), packets.filter(p => p.id === Number(pid)).at(-1).body);
      return Object.fromEntries(Object.entries(fields).filter(([, v]) => /[1-9a-f]/i.test(v)).map(([k, v]) => [k, Number(v)]));
    }
  };
}
const unused = pins => Object.fromEntries(pins.map(name => [name, 255]));

test('an added part has only the pin that was entered, the others are not used', async () => {
  for (const [pid, pins] of Object.entries(PARTS)) {
    const e = await editor();
    e.add(pid);
    e.enter(pid, pins[0], '5');
    assert.deepEqual(e.stored(pid), { ...unused(pins), [pins[0]]: 5 }, 'part ' + pid);
  }
});

test('an emptied pin is not used, the others stay', async () => {
  const e = await editor([{ id: '33', fields: { led_1_r: '26', led_2_g: '30', led_3_b: '6', led_4: '255' } },
    { id: '37', fields: { ...unused(PARTS[37]), inputpin1: '3', inputpin2: '28', isused: '3' } }]);
  e.enter('33', 'led_2_g', '');
  assert.deepEqual(e.stored('33'), { led_1_r: 26, led_2_g: 255, led_3_b: 6, led_4: 255 });
  e.enter('37', 'inputpin2', ' ');
  assert.deepEqual(e.stored('37'), { ...unused(PARTS[37]), inputpin1: 3, isused: 3 });
  e.enter('33', 'led_2_g', '0');
  assert.equal(e.stored('33').led_2_g, undefined, 'pin 0 can still be entered');
});

test('typing the pin of an added input replaces the 255 in its field', async () => {
  const e = await editor();
  const El = Object.getPrototypeOf(e.page.$('section'));
  const calls = [];
  El.focus = function () { calls.push(['focus', this.id]); };
  El.select = function () { calls.push(['select', this.id]); };
  e.add('37');
  assert.equal(e.shown('37', 'inputpin1'), '255');
  e.page.$$('button').find(b => b.textContent === '+ Add an input').click();
  const id = e.page.run(`'f-' + instances.packets.at(-1).uid + '-inputpin1'`);
  assert.deepEqual(calls, [['focus', id], ['select', id]]);
});

test('an SD card stays as it was: for its pins 0 means not wired, too', async () => {
  const e = await editor();
  e.add('sd-card');
  e.enter('43', 'cs_pin', '5');
  assert.deepEqual(e.stored('43'), { flash_ic_type: 1, cs_pin: 5 });
});
