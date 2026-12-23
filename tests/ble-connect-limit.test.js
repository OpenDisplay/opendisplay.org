// The browser can get stuck while it opens the link or looks for the services of the display: neither
// promise settles then. The page must not wait for ever, but try again and say what to do.
// Runs the real ble-common.js, and the pages on top of it, in simulated time.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { loadPage } = require('./helpers/page-dom.js');

const LIBRARY = fs.readFileSync(path.join(__dirname, '..', 'httpdocs', 'js', 'ble-common.js'), 'utf8') + ';this.OpenDisplayBLE = OpenDisplayBLE;';

/** Simulated time: each timer runs once all that the ones before it started is done, without waiting. */
const timers = [];
let now = 0, last = 0, running = false;
function startTimer(fn, ms = 0) {
  timers.push({ id: ++last, at: now + ms, fn });
  if (!running) runTimers();
  return last;
}
async function runTimers() {
  for (running = true; timers.length;) {
    await new Promise(done => setImmediate(done));
    timers.sort((a, b) => a.at - b.at || a.id - b.id);
    const due = timers.shift();
    if (due) { now = due.at; due.fn(); }
  }
  running = false;
}
const TIME = { setTimeout: startTimer, clearTimeout: id => { const i = timers.findIndex(t => t.id === id); if (i >= 0) timers.splice(i, 1); } };
const wait = ms => new Promise(r => startTimer(r, ms));
const HELP = /did not get through to the display.*close other tabs.*restart the browser/;

/**
 * A display as Web Bluetooth shows it. The browser answers gatt.connect() only while `opens`, and
 * getPrimaryService() only while `searches`; the first `missing` searches do not find the service.
 * A browser that `cancels` takes a pending connect back.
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
    id: 'a', name: 'OD_A', opens: true, searches: true, missing: 0, links: 0,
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
        if (d.missing-- > 0) throw error('NotFoundError', 'No Services matching UUID found in Device.');
        if (!d.searches) await new Promise((resolve, reject) => searching.push(reject));
        return { getCharacteristic: async () => characteristic };
      }
    },
    drop() {
      d.gatt.connected = false;
      for (const reject of searching.splice(0)) reject(error('NetworkError', 'GATT Server is disconnected. Cannot retrieve services.'));
      for (const fn of [...lost]) fn();
    },
    open() { d.opens = true; for (const o of opening.splice(0)) o.resolve(); },
    /** Ends only the newest connect(), as for a display that the browser no longer lists. */
    refuse() { opening.pop().reject(error('NetworkError', 'Bluetooth Device is no longer in range.')); }
  };
  return d;
}

/** The library with this display in the browser's list. `seen` holds what the page is told. */
function page(d) {
  let chosen = d;
  const ctx = {
    window: {}, console, document: {}, crypto: globalThis.crypto, URL,
    navigator: { bluetooth: { requestDevice: async () => chosen } }, ...TIME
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

test('a search that finds no service first does not use up the second try of one that never ends', async () => {
  for (const missing of [1, 2]) {
    const d = display();
    const { ble } = page(d);
    Object.assign(d, { missing, searches: false });
    const connecting = ble.connect('OD');
    await wait(10000);
    d.searches = true;   // the next link works
    assert.equal(await outcome(connecting, 60000), true, missing + ' without the service');
  }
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
  assert.equal(d.links, cancels ? 0 : 1);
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

test('a link that opens only after a second attempt failed too is closed', async () => {
  const d = display();
  const { ble, seen } = page(d);
  d.opens = false;
  assert.match(String(await outcome(ble.connect('OD'), 90000)), HELP);
  const second = outcome(ble.connect('OD'), 20000);
  await wait(1000);
  d.refuse();
  assert.match(String(await second), /no longer in range/);
  seen.length = 0;
  d.open();
  await wait(20000);
  assert.deepEqual([d.gatt.connected, ble.isConnected, seen], [false, false, []], 'the display stays free');
});

test('a link that opens late leaves a newer connection to the same display alone', async () => {
  const d = display();
  const { ble, seen } = page(d);
  d.opens = false;
  assert.match(String(await outcome(ble.connect('OD'), 90000)), HELP);
  d.opens = true;   // for the next attempt only: the first one is still pending
  assert.equal(await outcome(ble.connect('OD'), 20000), true);
  seen.length = 0;
  d.open();
  await wait(20000);
  assert.deepEqual([d.gatt.connected, ble.isConnected, seen], [true, true, []]);
});

test('a display that was given up and opens its link later does not end the claim of another one', async () => {
  const d = display(), other = Object.assign(display(), { id: 'b' });
  const { ble, seen } = page(d);
  d.opens = false;
  assert.match(String(await outcome(ble.connect('OD'), 90000)), HELP);
  seen.length = 0;
  ble.device = other;   // as claim() in toolbox-sec2.js does
  assert.equal(await outcome(ble.connectToGATT({ check() {}, cancel() {} }), 20000), true);
  d.open();
  await wait(20000);
  assert.deepEqual([d.gatt.connected, other.gatt.connected, ble.isConnected, seen], [false, true, true, []]);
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

for (const [name, file, button, status] of [
  ['BLE Tester', 'firmware/display/index.html', '#connectbutton', '#statusText'],
  ['Designer', 'designer/index.html', '#bleConnectButton', '#bleStatusText'],
  ['battery page', 'firmware/battery/index.html', '#connectbutton', '#statusText']
]) {
  const open = async d => {
    const p = await loadPage(file, { globals: { ...TIME, navigator: { userAgent: 'node', bluetooth: { requestDevice: async () => d } } } });
    p.run('globalThis.OpenDisplayStoreManager = class { connect() {} disconnect() {} onBusyChange() {} }');
    return { connect: () => p.$(button).click(), status: () => p.$(status).textContent, connected: () => p.run('bleLib.isConnected') };
  };

  test(`the ${name} shows the advice after Connect`, async () => {
    const d = display();
    const p = await open(d);
    d.searches = false;
    p.connect();
    await wait(60000);
    assert.match(p.status(), HELP);
  });

  test(`the ${name} shows the advice after its last attempt to take a lost display back`, async () => {
    const d = display();
    const p = await open(d);
    p.connect();
    await wait(10000);
    assert.equal(p.connected(), true);
    d.opens = false;
    d.drop();
    await wait(60000);
    assert.doesNotMatch(p.status(), HELP, 'it goes on trying');
    await wait(600000);
    assert.match(p.status(), HELP);
  });
}
