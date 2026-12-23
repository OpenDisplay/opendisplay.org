// "Start from a known board" in the settings editor replaces what belongs to the hardware. What the
// user chose stays: name and place, Wi-Fi, deep sleep, the rotation, light and beep on a button press.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { loadPage } = require('./helpers/page-dom.js');

const TOOLBOX = path.join(__dirname, '..', 'httpdocs', 'firmware', 'toolbox');
const fetch = async file => {
  const text = fs.readFileSync(path.join(TOOLBOX, file), 'utf8');
  return { ok: true, text: async () => text, json: async () => JSON.parse(text) };
};
// The boards of the list, by the name of their entry. The E1001 and the E1002 have a buzzer.
const EE04 = 'xiao-75-s3-og', E1001 = 'reterminal-e1001', E1002 = 'reterminal-e1002', PHOTOPAINTER = 'esp32-s3-wspp', EN04 = '73kit';
const WIFI = { pid: '38', fields: { ssid: 'HomeNet', password: 'secret', encryption_type: '0x3' } };

/** The editor with the settings of a display: `board` as in the list, then changed by the user. */
async function editor(board, change = {}, power = 'battery-2000') {
  const page = await loadPage('firmware/toolbox/index.html', { globals: { fetch, MutationObserver: class { observe() {} } } });
  for (let i = 0; i < 10; i++) await page.settled();
  const choice = JSON.stringify({ ...page.run(`presetTriple('${board}')`), powerId: power });
  page.run(`applySimpleSelection(${choice}); instances = { packets: [] }; mergeSimpleConfigToFull();
    for (const [pid, fields] of Object.entries(${JSON.stringify(change)})) {
      if (pid === '38') instances.packets.push({ uid: 'wifi', pid, fields });
      else Object.assign(instances.packets.find(p => p.pid === pid).fields, fields);
    }
    parseRawBytes(Uint8Array.from(collectPacketBytes())); simpleConfigSelections = {}; setMode('edit');`);
  return {
    page,
    start(from) { const list = page.$('#editorPresetSelect'); list.value = from; assert.equal(list.value, from); list.fire('change'); },
    /** What a write would store now. */
    stored() {
      const packets = page.run('parseRawBytes(Uint8Array.from(collectPacketBytes())); instances.packets');
      const f = pid => packets.find(p => p.pid === pid)?.fields || {};
      return { name: f('44').friendly_name, place: f('44').device_location, id: f('44').device_id, note: f('44').custom_string_1, model: f('44').model_name,
        wifi: !!(f('1').communication_modes & 4), network: f('38').ssid, sleep: Number(f('4').deep_sleep_time_seconds), rotation: Number(f('32').rotation),
        light: !!(f('33').led_flags & 16), beep: !!(f('41').flags & 2) };
    }
  };
}
const USER = { 1: { communication_modes: '0x5' }, 4: { deep_sleep_time_seconds: '3600' }, 32: { rotation: '0x1' }, 33: { led_flags: '0x10' }, 38: WIFI.fields, 41: { flags: '0x3' },
  44: { friendly_name: 'Kitchen', device_location: 'Ground floor', device_id: 'k-1', custom_string_1: 'left of the door' } };
const KEPT = { name: 'Kitchen', place: 'Ground floor', id: 'k-1', note: 'left of the door', network: 'HomeNet' };

test('its own board again: everything the user chose stays', async () => {
  const e = await editor(E1001, USER);
  const before = e.stored();
  assert.deepEqual({ ...before }, { ...KEPT, model: before.model, wifi: true, sleep: 3600, rotation: 1, light: true, beep: true });
  e.start(E1001);
  assert.deepEqual({ ...e.stored() }, { ...before });
});

test('another board: name, place, Wi-Fi and deep sleep stay, the rotation is that of the new board', async () => {
  const e = await editor(E1001, USER);
  e.start(E1002);
  const now = e.stored();
  assert.deepEqual({ ...now }, { ...KEPT, model: now.model, wifi: true, sleep: 3600, rotation: 0, light: true, beep: true });
  assert.match(now.model, /E1002/);
  e.start(PHOTOPAINTER);
  assert.equal(e.stored().rotation, 2, 'its panel sits upside down in the case');
});

test('a board without Wi-Fi does not get it switched on', async () => {
  const e = await editor(E1001, USER);
  e.start(EN04);
  const now = e.stored();
  assert.deepEqual([now.name, now.wifi], ['Kitchen', false]);
});

test('a deep sleep time that had no effect on USB power does not put the display to sleep on battery', async () => {
  const e = await editor(EE04, { 4: { deep_sleep_time_seconds: '3600' } }, 'usb');
  assert.equal(e.stored().sleep, 3600);
  e.start(EE04);
  assert.equal(e.stored().sleep, 0);
});

test('what was chosen on the setup page for another display does not count, also not in the update to firmware 3', async () => {
  for (const rebuild of [e => e.start(E1002), e => e.page.run('tbApplyCurrentPreset(OpenDisplayV3.identifyPreset(instances.packets, simpleConfigPresets))')]) {
    const e = await editor(E1001, { 44: { friendly_name: 'Kitchen' } });
    for (const id of ['wifiEnableSlider', 'ledButtonPressCheckbox', 'buzzerButtonPressCheckbox']) e.page.$('#' + id).checked = true;
    e.page.$('#espDeepSleepSlider').value = '7200';
    rebuild(e);
    const now = e.stored();
    assert.deepEqual([now.name, now.wifi, now.sleep, now.light, now.beep], ['Kitchen', false, 0, false, false]);
  }
});

test('an editor without settings does not take them from the setup page either', async () => {
  const e = await editor(E1001);
  e.page.run('clearBuilder()');
  for (const id of ['wifiEnableSlider', 'ledButtonPressCheckbox', 'buzzerButtonPressCheckbox']) e.page.$('#' + id).checked = true;
  e.page.$('#espDeepSleepSlider').value = '7200';
  e.start(E1001);
  const now = e.stored();
  assert.deepEqual([now.wifi, now.sleep, now.light, now.beep], [false, 0, false, false]);
});
