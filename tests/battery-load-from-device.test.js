// The battery page: "Load from BLE Device" connects and reads the config, also after the panel's own Connect.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { loadPage } = require('./helpers/page-dom.js');

const SPEED = 100;   // the library's fixed waits, divided by this
const READ_CONFIG = '0040';

/** The page with the real library, one display in the browser's Bluetooth list, and what that display is sent. */
async function battery() {
  const sent = [];
  let onLost = [];
  let onFrame = () => {};
  const write = async data => {
    const command = Buffer.from(data).toString('hex');
    sent.push(command);
    if (command !== '0043') return;
    characteristic.value = new DataView(Uint8Array.of(0x00, 0x43, 2, 7, 0, 0).buffer);
    onFrame({ target: characteristic });
  };
  const characteristic = { properties: {}, startNotifications: async () => {},
    addEventListener: (type, fn) => { onFrame = fn; }, removeEventListener() {},
    writeValueWithResponse: write, writeValueWithoutResponse: write };
  const gatt = {
    connected: false,
    async connect() { gatt.connected = true; return gatt; },
    disconnect() { gatt.connected = false; onLost.forEach(fn => fn()); },
    getPrimaryService: async () => ({ getCharacteristic: async () => characteristic })
  };
  const device = { id: 'a', name: 'OD123456', gatt,
    addEventListener: (type, fn) => { onLost = onLost.filter(f => f !== fn).concat(fn); },
    removeEventListener: (type, fn) => { onLost = onLost.filter(f => f !== fn); } };
  const page = await loadPage('firmware/battery/index.html', { globals: {
    setTimeout: (fn, ms) => setTimeout(fn, ms / SPEED), clearTimeout,
    navigator: { userAgent: 'node', bluetooth: { requestDevice: async () => device } }
  } });
  return {
    sent, panel: page.$('#connectbutton'),
    load: () => page.$$('button').find(b => b.textContent === 'Load from BLE Device').click(),
    async until(what, done) {
      for (let i = 0; i < 400 && !done(); i++) await new Promise(r => setTimeout(r, 5));
      assert.ok(done(), 'not ' + what + '; sent: ' + sent);
    }
  };
}

test('"Load from BLE Device" reads the config on a fresh page', async () => {
  const b = await battery();
  b.load();
  await b.until('read', () => b.sent.includes(READ_CONFIG));
});

test('"Load from BLE Device" reads the config after the panel connected and disconnected', async () => {
  const b = await battery();
  b.panel.click();
  await b.until('connected', () => b.panel.textContent === 'Disconnect');
  b.panel.click();
  await b.until('disconnected', () => b.panel.textContent === 'Connect');
  assert.ok(!b.sent.includes(READ_CONFIG), 'the panel only connects');
  b.load();
  await b.until('read', () => b.sent.includes(READ_CONFIG));
});

test('the panel only connects, also after "Load from BLE Device"', async () => {
  const b = await battery();
  b.load();
  await b.until('read', () => b.sent.includes(READ_CONFIG));
  b.panel.click();
  await b.until('disconnected', () => b.panel.textContent === 'Connect');
  b.sent.length = 0;
  b.panel.click();
  await b.until('connected', () => b.panel.textContent === 'Disconnect');
  assert.ok(!b.sent.includes(READ_CONFIG));
});
