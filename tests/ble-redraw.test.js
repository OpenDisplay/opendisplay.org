// Connecting while the display redraws its panel (about 30 s on a colour panel). Measured on an
// EN04 with a 7.3" Spectra 6 panel: it takes commands meanwhile, answers none, and answers them all
// in order once it is done. The page must not take that silence for old firmware, and must not ask
// anything before the late answers are in. After a claim, BG22 and Telink firmware puts its picture
// back without holding the commands of a new connection: it drops them, and answers only the security
// status (shared/core/od_ble_claim_service.c, od_bc_route). Runs the real ble-common.js and
// sec2-page.js against the reference device. Host-tested only: no Bluetooth here.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const S = require('../httpdocs/js/od-sec2.js');
const { RefDevice } = require('./helpers/sec2-refdevice.js');
const { cut } = require('./helpers/toolbox-compose.js');

// What the BLE Tester loads for its connection, in this order.
const SCRIPTS = ['ble-common', 'od-v3', 'od-sec2', 'od-sec2-policy', 'od-keystore', 'od-sec2-session', 'ble-sec2', 'od-texts',
  'sec2-downgrade', 'sec2-page'].map(f => fs.readFileSync(path.join(__dirname, '..', 'httpdocs', 'js', f + '.js'), 'utf8'));
const SPEED = 100;   // the pages' fixed waits, divided by this
const wait = ms => new Promise(r => setTimeout(r, ms / SPEED));
const UID = S.hexToBytes('0102030405060708');
const KEY = new Uint8Array(16).fill(0x42);
const VERSION = '0043', CONFIG = '0040', STATUS = '0054';
const WAITING = /probably redrawing/;

/** A display as Web Bluetooth shows it; `firmware.receive(frame)` gives its answers. */
function display(name, firmware) {
  const lost = new Set(), listeners = new Set(), held = [];
  const d = { id: name, name, sent: [], redrawing: false, restoring: false,
    addEventListener: (type, fn) => lost.add(fn), removeEventListener: (type, fn) => lost.delete(fn) };
  const answer = async frame => {
    for (const reply of await firmware.receive(frame)) {
      characteristic.value = new DataView(Uint8Array.from(reply).buffer);
      for (const fn of [...listeners]) fn({ target: characteristic });
    }
  };
  const characteristic = {
    properties: { writeWithoutResponse: true }, async startNotifications() {},
    addEventListener: (type, fn) => listeners.add(fn), removeEventListener: (type, fn) => listeners.delete(fn),
    writeValueWithResponse(data) { return this.writeValueWithoutResponse(data); },
    async writeValueWithoutResponse(data) {
      const frame = Uint8Array.from(data);
      d.sent.push(Buffer.from(frame).toString('hex'));
      if (d.restoring && frame[1] !== 0x54) return;
      if (d.redrawing) held.push(frame); else await answer(frame);
    }
  };
  d.gatt = {
    connected: false,
    async connect() { this.connected = true; return this; },
    disconnect() { if (this.connected) d.drop(); },
    async getPrimaryService() { return { getCharacteristic: async () => characteristic }; }
  };
  d.drop = () => { d.gatt.connected = false; held.length = 0; for (const fn of [...lost]) fn(); };
  d.done = async () => { d.redrawing = false; for (const frame of held.splice(0)) await answer(frame); };
  return d;
}

/** Firmware before SEC2: a config in chunks, and the version only where the firmware knows it. */
const oldFirmware = ({ version = null, bytes = 250 } = {}) => ({
  async receive(f) {
    if (f[1] === 0x43 && version) return [[0x00, 0x43, ...version, 0]];
    if (f[1] === 0x46) return [[0xff, 0x46]];
    if (f[1] !== 0x40) return [];
    const chunks = [[0x00, 0x40, 0, 0, bytes & 0xff, bytes >> 8, ...new Array(Math.min(94, bytes)).fill(1)]];
    for (let at = 94, n = 1; at < bytes; at += 96, n++) chunks.push([0x00, 0x40, n, 0, ...new Array(Math.min(96, bytes - at)).fill(1)]);
    return chunks;
  }
});

/** The library with the pages' login (sec2-page.js). `seen` holds what the page is told. */
function page({ keys = [] } = {}) {
  const bluetooth = { async requestDevice() { return this.next; } };
  const ctx = { console, document: {}, navigator: { bluetooth, locks: { request: (_, fn) => fn() } },
    crypto: globalThis.crypto, performance, URL, URLSearchParams,
    setTimeout: (fn, ms) => setTimeout(fn, ms / SPEED), clearTimeout };
  ctx.window = ctx.self = ctx;
  vm.createContext(ctx);
  for (const script of SCRIPTS) vm.runInContext(script, ctx);
  const OpenDisplayBLE = vm.runInContext('OpenDisplayBLE', ctx);
  const seen = [], stray = [], status = [], logs = [];
  const ble = new OpenDisplayBLE({ maxReconnectAttempts: 3, reconnectDelay: 2000,
    onLog: m => logs.push(m), onStatusChange: m => status.push(m),
    onConnect: () => seen.push('connect ' + ble.sec2Result), onDisconnect: () => seen.push('disconnect'),
    onError: e => seen.push('error ' + e.message), onNotification: b => stray.push(Buffer.from(b).toString('hex')) });
  const keyStore = new ctx.OpenDisplayKeyStore.KeyStore({ storage: ctx.OpenDisplayKeyStore.memoryStorage() });
  OpenDisplayBLE.secureOnConnect = b => ctx.OpenDisplaySec2Page.secure(b, { keyStore, ask: async () => null, recover: async () => false });
  return { ble, seen, stray, status, logs, keyStore, connect(d) {
    for (const k of keys) keyStore.addCandidate(d.name, S.bytesToHex(k));
    bluetooth.next = d;
    return ble.connect('OD');
  } };
}
const claimed = () => new RefDevice({ uid: UID, kDev: KEY });

test('a display that answers is asked one question before the page starts', async () => {
  const p = page(), d = display('OD1', new RefDevice({ uid: UID }));
  assert.equal(await p.connect(d), true);
  assert.deepEqual(d.sent.slice(0, 2), [VERSION, '0046'], 'then the login starts as before');
  assert.equal(d.sent.includes(CONFIG), false);
  assert.deepEqual(p.seen, ['connect open']);
  assert.equal(p.status.some(m => WAITING.test(m)), false);
});

test('a claimed display known to this browser: the page waits for the redraw, then logs in', async () => {
  const p = page({ keys: [KEY] }), d = display('OD1', claimed());
  await p.connect(d);
  await p.ble.disconnect();
  assert.deepEqual(p.seen.splice(0), ['connect sec2', 'disconnect']);
  d.sent.length = 0;
  d.redrawing = true;
  const connecting = p.connect(d);
  await wait(30000);
  assert.deepEqual(d.sent, [VERSION, CONFIG, STATUS], 'nothing else is asked meanwhile');
  assert.deepEqual(p.seen, []);
  assert.match(p.status.at(-1), WAITING);
  await d.done();
  assert.equal(await connecting, true);
  assert.deepEqual(p.seen, ['connect sec2']);
  assert.equal(p.status.at(-1), 'Connected');
  assert.equal(p.logs.some(m => /secure sessions; this browser/.test(m)), false, 'no false security warning');
  assert.deepEqual(p.stray, []);
});

test('an unclaimed display never seen before is not taken for old firmware', async () => {
  const p = page(), d = display('OD1', new RefDevice({ uid: UID }));
  d.redrawing = true;
  const connecting = p.connect(d);
  await wait(30000);
  await d.done();
  await connecting;
  assert.deepEqual(p.seen, ['connect open']);
});

test('the page starts only after the last chunk of the late config', async () => {
  const p = page(), d = display('OD1', oldFirmware({ version: [2, 7, 0], bytes: 1000 }));
  d.redrawing = true;
  const connecting = p.connect(d);
  await wait(30000);
  await d.done();
  await connecting;
  assert.deepEqual(p.seen, ['connect v1']);
  assert.deepEqual(p.stray, []);
});

test('a display that drops the questions while it puts its picture back after a claim is asked again', async () => {
  for (const [firmware, keys, login] of [[new RefDevice({ uid: UID }), [], 'open'], [claimed(), [KEY], 'sec2']]) {
    const p = page({ keys }), d = display('OD1', firmware);
    d.restoring = true;
    const connecting = p.connect(d);
    await wait(25000);
    assert.match(p.status.at(-1), WAITING);
    assert.deepEqual(p.seen, []);
    d.restoring = false;
    const asked = d.sent.length;
    assert.equal(await connecting, true);
    assert.equal(d.sent[asked], VERSION, 'asked again soon, not given up minutes later');
    assert.deepEqual(p.seen, ['connect ' + login]);
    assert.equal(p.status.at(-1), 'Connected');
    assert.deepEqual(p.stray, []);
  }
});

test('the late security status may come between two chunks of the late config', async () => {
  const old = oldFirmware({ version: [3, 5, 0], bytes: 250 }), chunks = await old.receive([0x00, 0x40]);
  const p = page(), d = display('OD1', { async receive(f) {
    if (f[1] === 0x54) return [[0x00, 0x54, ...new Array(17).fill(0)], ...chunks.slice(1)];
    return f[1] === 0x40 ? chunks.slice(0, 1) : old.receive(f);
  } });
  p.ble.constructor.secureOnConnect = null;   // no login here
  d.redrawing = true;
  const connecting = p.connect(d);
  await wait(30000);
  await d.done();
  assert.equal(await connecting, true);
  assert.deepEqual(p.stray, []);
});

test('firmware without the version command answers the config read, and no redraw is reported', async () => {
  for (const bytes of [250, 40, 0]) {
    const p = page(), d = display('OD1', oldFirmware({ bytes }));
    await p.connect(d);
    assert.deepEqual(d.sent.slice(0, 2), [VERSION, CONFIG]);
    assert.deepEqual(p.seen, ['connect v1'], bytes + ' bytes');
    assert.equal(p.status.some(m => WAITING.test(m)), false);
    assert.deepEqual(p.stray, []);
  }
});

test('a display that never answers leaves the page to its own limits', async () => {
  const p = page(), d = display('OD1', { receive: async () => [] });
  assert.equal(await p.connect(d), true);
  assert.deepEqual(p.seen, ['connect v1']);
});

test('the link drops during the redraw: the page is told once and connects again', async () => {
  const p = page({ keys: [KEY] }), d = display('OD1', claimed());
  d.redrawing = true;
  const connecting = p.connect(d);
  await wait(10000);
  d.drop();
  assert.equal(await connecting, false);
  assert.deepEqual(p.seen, ['disconnect']);
  d.redrawing = false;
  await wait(12000);
  assert.deepEqual(p.seen, ['disconnect', 'connect sec2']);
});

test('disconnecting during the redraw ends the wait, and another display can be chosen', async () => {
  const p = page(), a = display('OD1', oldFirmware({ version: [2, 7, 0] })), b = display('OD2', oldFirmware({ version: [2, 7, 0] }));
  a.redrawing = true;
  const connecting = p.connect(a);
  await wait(10000);
  a.gatt.disconnect = () => { a.gatt.connected = false; setTimeout(a.drop, 30); };   // the browser reports it later
  await p.ble.disconnect();
  assert.equal(await connecting, false);
  assert.equal(p.ble.isConnected, false);
  await p.connect(b);
  await a.done();
  await wait(5000);
  assert.deepEqual(p.seen, ['disconnect', 'connect v1']);
  assert.equal(p.ble.device, b);
  assert.deepEqual(a.sent, [VERSION, CONFIG, STATUS]);
});

test('inside a secure session only the version is asked: an unsealed config read would be refused', async () => {
  const p = page({ keys: [KEY] }), d = display('OD1', claimed());
  await p.connect(d);
  d.sent.length = 0;
  d.redrawing = true;
  const waiting = p.ble.untilAnswering();
  assert.equal(p.ble.untilAnswering(), waiting, 'two callers share one question');
  await wait(30000);
  assert.deepEqual(d.sent, [VERSION]);
  await d.done();
  await waiting;
  assert.equal(p.ble.sec2Link.sealed, true);
  assert.deepEqual(p.stray, []);
});

test('Toolbox: a click on Connect while the link is still open waits as well', async () => {
  const steps = [];
  let answered;
  const ctx = { tbBluetoothProblem: '', ensureWebBluetoothAvailable: async () => true, addLog() {}, setStatus: m => steps.push(m),
    bleLib: { isConnected: true, untilAnswering: () => new Promise(resolve => { answered = resolve; }) } };
  vm.runInNewContext(cut('connectToBleDevice'), ctx);
  const connecting = ctx.connectToBleDevice().then(() => steps.push('go on'));
  await wait(1000);
  assert.deepEqual(steps, ['Connected']);
  answered();
  await connecting;
  assert.deepEqual(steps, ['Connected', 'go on']);
});

test('Toolbox: the button and the line below it say what the page waits for, and the line goes away again', () => {
  const button = { id: 'tbStartBleBtn', label: {}, classList: { contains: () => true } }, line = {};
  const ctx = { tbConnectTarget: button, toolboxDeviceName: () => 'OD123456', tbButtonLabel: b => b.label,
    document: { getElementById: id => (id === 'tbStartStatus' ? line : null) } };
  vm.runInNewContext(cut('tbFollowConnection'), ctx);
  ctx.tbFollowConnection('The display does not answer yet. It is probably redrawing, which can take a minute.');
  assert.equal(button.label.textContent, 'OD123456 is redrawing\u2026');
  assert.match(line.textContent, WAITING);
  ctx.tbFollowConnection('Connected');
  assert.equal(button.label.textContent, 'Connected to OD123456\u2026');
  assert.equal(line.textContent, '');
});
