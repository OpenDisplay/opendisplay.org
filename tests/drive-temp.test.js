// A drive mode the device does not run at its temperature (0xAE temp window + temp_policy).
// A compressed multi-pass START declares every pass's bytes; under SUBSTITUTE the device switches
// to mode 0 (one frame) and refuses that size with 0x04 BAD_SIZE (Firmware_Unified
// od_epd_cfg_stream_init), which read "Device rejected direct write (0x85, error 0x4)" when
// colour24 (25-30 °C) was sent to a 7.3in Spectra kit below 25 °C. Host-tested, no device.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { loadPage } = require('./helpers/page-dom');

const ROOT = path.join(__dirname, '..', 'httpdocs');
const ctx = { window: {}, console, navigator: {}, document: {}, setTimeout, clearTimeout, crypto: globalThis.crypto };
vm.createContext(ctx);
vm.runInContext(fs.readFileSync(path.join(ROOT, 'js', 'ble-common.js'), 'utf8') + ';this.OD = OpenDisplayBLE;', ctx);
const OD = ctx.OD;

function nack(state, bytes, lastTemp) {
  const b = new OD({});
  b.log = () => {};
  b._clearDirectWriteAckTimer = () => {};
  b.lastPanelTempC = lastTemp;
  let done = null;
  b.directWriteState = Object.assign({ active: true, onComplete: (ok, err) => { done = { ok, err }; } }, state);
  assert.equal(b.handleDirectWriteNotification(Uint8Array.from(bytes), ''), true);
  return done;
}
const colour24 = { name: 'colour24', min: 25, max: 30 };

test('BAD_SIZE on a compressed multi-pass write names the temperature window', () => {
  const d = nack({ compressed: true, passes: 3, driveModeInfo: colour24 }, [0xff, 0x85, 0x04, 0x09], 21);
  assert.equal(d.ok, false);
  assert.equal(d.err.code, 'drive_temp_substituted');
  assert.match(d.err.message, /"colour24" works between 25 and 30 °C/);
  assert.match(d.err.message, /last read 21 °C/);
  assert.match(d.err.message, /standard mode/);
});

test('TEMP_RANGE naming another mode (Firmware_Unified #172) is the substitution', () => {
  const d = nack({ compressed: true, passes: 3, requestedDriveMode: 9, driveModeInfo: colour24 }, [0xff, 0x85, 0x06, 0x00], 21);
  assert.equal(d.err.code, 'drive_temp_substituted');
  assert.match(d.err.message, /"colour24" works between 25 and 30 °C/);
  assert.match(d.err.message, /would run its standard mode instead/);
  // Naming the requested mode: refused outright, no substitution.
  const r = nack({ compressed: true, passes: 3, requestedDriveMode: 9, driveModeInfo: colour24 }, [0xff, 0x85, 0x06, 0x09], 21);
  assert.equal(r.err.code, 'drive_temp_substituted');
  assert.doesNotMatch(r.err.message, /standard mode instead/);
  assert.match(r.err.message, /Nothing was drawn/);
});

test('TEMP_RANGE (0x06) is explained the same way; an unknown window or temperature still reads', () => {
  const d = nack({ compressed: false, passes: 1, driveModeInfo: null }, [0xff, 0x85, 0x06, 0x07]);
  assert.equal(d.err.code, 'drive_temp_substituted');
  assert.match(d.err.message, /This drive mode has a temperature range/);
  assert.doesNotMatch(d.err.message, /last read/);
});

test('BAD_SIZE on a single-pass or uncompressed write stays a plain refusal', () => {
  for (const state of [{ compressed: true, passes: 1 }, { compressed: false, passes: 3 }]) {
    const d = nack(state, [0xff, 0x85, 0x04, 0x09], 21);
    assert.notEqual(d.err.code, 'drive_temp_substituted');
    assert.match(d.err.message, /0x85, error 0x4/);
  }
});

test('the START ACK records the panel temperature; both pages pass the mode window', () => {
  const b = new OD({});
  b.log = () => {};
  b.sendNextDirectWriteChunk = () => {};
  b.directWriteState = { active: true, passes: 1, requestedDriveMode: 0 };
  b.handleDirectWriteNotification(Uint8Array.of(0x00, 0x85, 0x00, 0x01, 0xfe), '');
  assert.equal(b.lastPanelTempC, -2);
  for (const p of ['firmware/display/index.html', 'designer/index.html']) {
    const html = fs.readFileSync(path.join(ROOT, p), 'utf8');
    assert.match(html, /driveModeInfo/, p);
    assert.match(html, /min: (m|driveMode)\.tempMinC, max: (m|driveMode)\.tempMaxC/, p);
  }
});

// A single-pass mode can draw in a colour scheme of its own: "gray4" on a black and white display.
// An uncompressed START (the Designer sends no other) is not refused then: the device answers with
// mode 0, and the first grey plane would come out as a black and white negative.
function mode(index, name, scheme, min = 0, max = 0) {
  const d = new Array(37).fill(0);
  d[1] = index;
  for (let i = 0; i < name.length; i++) d[2 + i] = name.charCodeAt(i);
  [d[14], d[15], d[16], d[17], d[18]] = [scheme, 1, min, max, 1];
  d.fill(0xff, 19, 27);   // no waveforms
  return { id: 0xae, data: d };
}
const settings = colorScheme => ({ packets: [
  ...[1, 2, 4].map(id => ({ id, data: [] })),
  { id: 0x20, data: [], displayConfig: { instanceNumber: 0, pixelWidth: 32, pixelHeight: 8, colorScheme, rotation: 0 } },
  mode(0, 'full', colorScheme), mode(1, 'fast', 0xff, 15, 30), mode(3, 'gray4', 5, 15, 30)
] });
const dither = {
  MODES: [], MEASURED: [], paletteForPanel: () => null, canonicalScheme: s => s, idealPalette() { throw new Error('no ink readout'); }, paint() {},
  dither: ({ width, height }) => ({ indices: new Uint8Array(width * height), preview: [{ r: 0, g: 0, b: 0 }], wireMap: [0], modeValue: 'auto', ms: 0 })
};

/** Sends in the mode `name` from a page to a display that then switches to mode 0: what follows the START. */
async function switched(file, name, colorScheme = 0) {
  const designer = file.startsWith('designer');
  const page = await loadPage(file, { globals: { OpenDisplayDither: dither } });
  const sent = [];
  const ble = page.run('bleLib = new OpenDisplayBLE({})');
  Object.assign(ble, { isConnected: true, log() {}, sendHexCommand: async hex => { sent.push(hex); }, readConfig: done => done([0]),
    parseConfigBytes: () => settings(colorScheme), readFirmwareVersion: async done => done('3.4.0', null) });
  if (designer) page.run('loadConfigFromBLE()');
  else page.run('settings => applyParsedConfig(settings)')(settings(colorScheme));
  const index = settings(0).packets.find(p => p.id === 0xae && String.fromCharCode(...p.data.slice(2)).startsWith(name)).data[1];
  page.$('#driveModeSelect').value = index;
  page.$('#driveModeSelect').fire('change');
  await page.settled();
  page.run(designer ? 'sendCanvasToDisplay()' : 'sendDirectWriteAuto()');
  await page.settled();
  assert.match(sent.at(-1), new RegExp(`^00850${index}`), 'the START names the mode');
  sent.length = 0;
  ble.handleDirectWriteNotification(Uint8Array.of(0x00, 0x85, 0x00, 0x01, 0x08), '');
  await page.settled();
  return { sent: sent.map(hex => hex.slice(0, 4)), busy: !!ble.directWriteState, log: page.$(designer ? '#bleLog' : '#logDisplay').textContent };
}

for (const file of ['designer/index.html', 'firmware/display/index.html']) {
  test(`${file}: a gray4 picture stops when the display switches to its black and white mode`, async () => {
    const { sent, busy, log } = await switched(file, 'gray4');
    assert.deepEqual(sent, [], 'no grey data for the standard mode');
    assert.equal(busy, false);
    assert.match(log, /Error sending to display: The display is outside this drive mode's temperature range/);
  });

  test(`${file}: a picture that the standard mode can draw goes on after a switch`, async () => {
    assert.deepEqual((await switched(file, 'fast')).sent, ['0071']);
    assert.deepEqual((await switched(file, 'gray4', 5)).sent, ['0071'], 'a display set up for four greys itself');
  });
}
