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
