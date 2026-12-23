// The browser can get stuck while it opens the link or looks for the services of the display: neither
// promise settles then. The page must not wait for ever, but try again and say what to do.
// Runs the real ble-common.js, and the BLE Tester page on top of it.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { loadPage } = require('./helpers/page-dom.js');

const LIBRARY = fs.readFileSync(path.join(__dirname, '..', 'httpdocs', 'js', 'ble-common.js'), 'utf8') + ';this.OpenDisplayBLE = OpenDisplayBLE;';
const SPEED = 100;   // the library's fixed waits, divided by this
const wait = ms => new Promise(r => setTimeout(r, ms / SPEED));
const HELP = /did not get through to the display.*close other tabs.*restart the browser/;

/**
 * A display as Web Bluetooth shows it. The browser answers gatt.connect() only while `opens`, and
 * getPrimaryService() only while `searches`. A browser that `cancels` takes a pending connect back.
 */
function display({ cancels = false } = {}) {
  const lost = new Set();
  let opening = [], searching = [], onFrame = () => {};
  const error = (name, message) => Object.assign(new Error(message), { name });
  const characteristic = {
    properties: {}, async startNotifications() {},
    addEventListener: (type, fn) => { onFrame = fn; }, removeEventListener() {},
    async writeValueWithResponse(data) {
      if (data[1] !== 0x43) return;
      characteristic.value = new DataView(Uint8Array.of(0x00, 0x43, 2, 7, 0, 0).buffer);
      onFrame({ target: characteristic });
    }
  };
  const d = {
    id: 'a', name: 'OD_A', opens: true, searches: true, links: 0,
    addEventListener: (type, fn) => lost.add(fn),
    removeEventListener: (type, fn) => lost.delete(fn),
    gatt: {
      connected: false,
      async connect() {
        if (!d.opens) await new Promise((resolve, reject) => opening.push({ resolve, reject }));
        if (!this.connected) d.links++;
        this.connected = true;
        return this;
      },
      disconnect() {
        if (this.connected) d.drop();
        else if (cancels) for (const o of opening.splice(0)) o.reject(error('AbortError', 'Connection cancelled.'));
      },
      async getPrimaryService() {
        if (!d.searches) await new Promise((resolve, reject) => searching.push(reject));
        return { getCharacteristic: async () => characteristic };
      }
    },
    drop() {
      d.gatt.connected = false;
      for (const reject of searching.splice(0)) reject(error('NetworkError', 'GATT Server is disconnected. Cannot retrieve services.'));
      for (const fn of [...lost]) fn();
    },
    open() { d.opens = true; for (const o of opening.splice(0)) o.resolve(); }
  };
  return d;
}

/** The library with this display in the browser's list. `seen` holds what the page is told. */
function page(d) {
  let chosen = d;
  const ctx = {
    window: {}, console, document: {}, crypto: globalThis.crypto, URL,
    navigator: { bluetooth: { requestDevice: async () => chosen } },
    setTimeout: (fn, ms) => setTimeout(fn, ms / SPEED), clearTimeout
  };
  vm.createContext(ctx);
  vm.runInContext(LIBRARY, ctx);
  const seen = [];
  const ble = new ctx.OpenDisplayBLE({
    maxReconnectAttempts: 3, reconnectDelay: 2000, onLog() {}, onStatusChange() {},
    onConnect: () => seen.push('connect'), onDisconnect: () => seen.push('disconnect'), onError: () => seen.push('error')
  });
  return { ble, seen, pick: other => { chosen = other; } };
}
/** What `work` ends with, or 'still waiting' after ms. */
const outcome = (work, ms) => Promise.race([work.then(v => v, e => e.message), wait(ms).then(() => 'still waiting')]);

test('a service search that never ends: the link is closed and opened again', async () => {
  const d = display();
  const { ble, seen } = page(d);
  d.searches = false;
  const connecting = ble.connect('OD');
  await wait(5000);
  d.searches = true;   // the next link works
  assert.equal(await outcome(connecting, 60000), true);
  assert.deepEqual([seen.splice(0), d.links, ble.isConnected], [['connect'], 2, true]);
  d.drop();
  assert.deepEqual(seen, ['disconnect'], 'a lost link is still noticed');
});

test('a service search that never ends, every time: the page says what to do and leaves no link behind', async () => {
  const d = display();
  const { ble, seen } = page(d);
  d.searches = false;
  assert.match(String(await outcome(ble.connect('OD'), 90000)), HELP);
  assert.ok(!seen.includes('disconnect') && seen.includes('error'), String(seen));
  const links = d.links;
  await wait(20000);
  assert.deepEqual([d.gatt.connected, d.links, ble.isConnected], [false, links, false]);
  d.searches = true;
  assert.equal(await outcome(ble.connect('OD'), 20000), true, 'Connect works again');
});

for (const cancels of [true, false]) test(`a link that never opens ends with the same advice (the browser ${cancels ? 'can' : 'cannot'} cancel it)`, async () => {
  const d = display({ cancels });
  const { ble, seen } = page(d);
  d.opens = false;
  assert.match(String(await outcome(ble.connect('OD'), 90000)), HELP);
  seen.length = 0;
  d.open();   // the display wakes up when nobody waits for it any more
  await wait(20000);
  assert.deepEqual([d.gatt.connected, ble.isConnected, seen], [false, false, []], 'the display stays free');
  assert.equal(await outcome(ble.connect('OD'), 20000), true, 'Connect works again');
  seen.length = 0;
  d.drop();
  assert.deepEqual(seen, ['disconnect'], 'a lost link is still noticed');
});

for (const cancels of [true, false]) test(`a lost display that stays away longer is still connected again (the browser ${cancels ? 'can' : 'cannot'} cancel)`, async () => {
  for (const away of [60000, 48500]) {   // back during the second attempt, or in the pause before it
    const d = display({ cancels });
    const { ble, seen } = page(d);
    await ble.connect('OD');
    seen.length = 0;
    d.opens = false;
    d.drop();
    await wait(away);
    d.open();
    await wait(20000);
    assert.deepEqual([ble.isConnected, d.gatt.connected, seen.filter(s => s === 'connect').length], [true, true, 1], away + ' ms away');
    seen.length = 0;
    d.drop();
    assert.deepEqual(seen, ['disconnect'], 'a lost link is still noticed');
    ble.disconnect();
  }
});

test('the limit of an attempt that was left does not end a newer one with the same display', async () => {
  const d = display({ cancels: true }), other = Object.assign(display(), { id: 'b' });
  const { ble, seen, pick } = page(d);
  d.opens = false;
  ble.connect('OD');
  await wait(10000);
  pick(other);
  await ble.connect('OD');
  await ble.disconnect();
  seen.length = 0;
  pick(d);
  const again = outcome(ble.connect('OD'), 90000);
  await wait(40000);   // the first attempt's 45 seconds are over
  d.open();
  assert.equal(await again, true);
  assert.deepEqual([seen, ble.isConnected, d.gatt.connected], [['connect'], true, true]);
});

test('a claim is not blocked by a service search that never ended', async () => {
  const d = display();
  const { ble } = page(d);
  ble.device = d;
  d.searches = false;
  const selection = { check() {}, cancel() {} };
  assert.match(String(await outcome(ble.connectToGATT(selection), 90000)), HELP);
  assert.equal(d.gatt.connected, false);
  d.searches = true;
  assert.equal(await outcome(ble.connectToGATT(selection), 20000), true);
});

test('the BLE Tester shows the advice under its Connect button', async () => {
  const d = display();
  const p = await loadPage('firmware/display/index.html', { globals: {
    setTimeout: (fn, ms) => setTimeout(fn, ms / SPEED), clearTimeout, setInterval: () => 0, clearInterval() {},
    navigator: { userAgent: 'node', bluetooth: { requestDevice: async () => d } }
  } });
  p.run('OpenDisplayStoreManager = class { disconnect() {} onBusyChange() {} }');
  d.searches = false;
  p.$('#connectbutton').click();
  for (let i = 0; i < 90 && !p.$('#statusText').textContent; i++) await wait(1000);
  assert.match(p.$('#statusText').textContent, HELP);
});
