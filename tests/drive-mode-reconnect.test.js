// Designer and BLE Tester read the settings on every connect, a reconnect after a lost link included
// (ESP32 displays end an idle link after two minutes). A display that comes back keeps the drive mode
// picked for it; another one starts with its standard mode.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { loadPage } = require('./helpers/page-dom');

// A 0xAE packet: one pass in the display's own colour scheme.
function mode(index, name, { experimental = false } = {}) {
  const d = new Array(37).fill(0);
  d[1] = index;
  for (let i = 0; i < name.length; i++) d[2 + i] = name.charCodeAt(i);
  d[14] = 0xff;
  d[15] = 1;
  d.fill(0xff, 19, 27);   // no waveforms
  return { id: 0xae, data: [...d, 1, experimental ? 1 : 0] };
}
const MODES = [mode(0, 'full'), mode(2, 'fast', { experimental: true }), mode(3, 'gray4')];

const PAGES = {
  'designer/index.html': { read: 'loadConfigFromBLE()', log: '#bleLog' },
  'firmware/display/index.html': { read: 'applyParsedConfig(settings)', log: '#logDisplay' }
};

async function connected(file) {
  const asked = [];
  const page = await loadPage(file, { globals: { confirm: text => { asked.push(text); return true; } } });
  page.run(`bleLib = Object.assign(Object.create(OpenDisplayBLE.prototype), { isConnected: true,
    readConfig: done => done(new Uint8Array(1)), parseConfigBytes: () => settings, readFirmwareVersion: async () => {} });
    var settings;`);
  page.asked = asked;
  page.log = PAGES[file].log;
  page.connect = (id, modes = MODES) => {
    page.run(`bleLib.device = { id: '${id}', name: '${id}' }; settings = { packets: [{ id: 0x20, data: [],
      displayConfig: { instanceNumber: 0, pixelWidth: 400, pixelHeight: 300, colorScheme: 0, rotation: 0 } },
      ...${JSON.stringify(modes)}] }; ${PAGES[file].read}`);
  };
  page.mode = () => page.run('selectedDriveMode()?.name');
  page.pick = name => {
    page.$('#driveModeSelect').value = page.run(`deviceDriveModes.modes.find(m => m.name === '${name}').modeIndex`);
    page.$('#driveModeSelect').fire('change');
  };
  return page;
}

for (const file of Object.keys(PAGES)) {
  test(`${file}: the mode picked stays after a reconnect`, async () => {
    const page = await connected(file);
    page.connect('A');
    assert.equal(page.mode(), 'full', 'the standard mode, until another one is picked');
    page.pick('gray4');
    page.connect('A');
    assert.equal(page.mode(), 'gray4');
    page.pick('full');
    page.connect('A');
    assert.equal(page.mode(), 'full');
  });

  test(`${file}: an experimental mode stays without asking again`, async () => {
    const page = await connected(file);
    page.connect('A');
    page.pick('fast');
    assert.equal(page.asked.length, 1);
    page.connect('A');
    assert.equal(page.mode(), 'fast');
    page.$('#driveModeSelect').fire('change');
    assert.equal(page.asked.length, 1);
    page.pick('gray4');
    page.pick('fast');
    assert.equal(page.asked.length, 2, 'picking it anew asks as before');
  });

  test(`${file}: each display has its own mode, first its standard one`, async () => {
    const page = await connected(file);
    page.connect('A');
    page.pick('fast');
    page.connect('B');
    assert.equal(page.mode(), 'full');
    page.pick('gray4');
    page.connect('A');
    assert.equal(page.mode(), 'fast');
    page.connect('B');
    assert.equal(page.mode(), 'gray4');
    assert.equal(page.asked.length, 1);
  });

  test(`${file}: says so when the display no longer has the mode`, async () => {
    const page = await connected(file);
    page.connect('A');
    page.pick('gray4');
    // The same number, but another mode.
    page.connect('A', [mode(0, 'full'), mode(3, 'partial')]);
    assert.equal(page.mode(), 'full');
    for (const at of [page.log, '#driveModeNote']) assert.match(page.$(at).textContent, /no longer offers the drive mode 'gray4'/, at);
    page.connect('A');
    assert.equal(page.mode(), 'full', 'said once, then forgotten');
    assert.doesNotMatch(page.$('#driveModeNote').textContent, /no longer/);
  });
}
