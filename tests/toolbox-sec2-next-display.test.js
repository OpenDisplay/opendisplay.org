// The warnings before a config write ("Show the key", "No way back") compare it with what this page
// last read from or wrote to the same display. Another display's settings must not switch them off.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const S = require('../httpdocs/js/od-sec2.js');
const P = require('../httpdocs/js/od-sec2-policy.js');
const { RefDevice } = require('./helpers/sec2-refdevice.js');

const JS = path.join(__dirname, '..', 'httpdocs', 'js');
const { SHOW_KEY_ON_SCREEN, NO_RESET_PATTERN, RESET_PIN_ENABLED } = P.SEC_FLAG;
const SHOW = 'Show the key on the display?', NO_WAY_BACK = 'No way back if the key is lost';
const keyOf = name => name.slice(2).padStart(32, '0');

function config(name, flags) {
  const security = new Uint8Array(64);
  security[0] = 1; security.set(S.hexToBytes(keyOf(name)), 1); security[19] = flags;
  return P.buildBlob([{ number: 0, type: 0x01, body: new Uint8Array(22) }, { number: 0, type: 0x27, body: security }]);
}
function display(name, fw, flags) {
  if (fw !== 2) return new RefDevice({ uid: S.hexToBytes(keyOf(name).slice(16)), kDev: S.hexToBytes(keyOf(name)), config: flags === undefined ? null : config(name, flags) });
  const dev = new RefDevice({ fw: [2, 7, 0] });
  dev._plaintext = async cmd => (cmd === 0x0043 ? [Uint8Array.of(0x00, 0x43, 2, 7, 0, 0)] : []);
  dev.handlers[0x0041] = () => Uint8Array.of(0x00, 0x41);
  return dev;
}

/** The security module on a page without other parts. Confirms every dialog and notes its title. */
function page(displays) {
  const asked = [];
  function element() {
    const e = { children: [], dataset: {}, setAttribute() {}, remove() {}, close() {},
      appendChild(c) { e.children.push(c); },
      all: () => [e].concat(...e.children.map(c => c.all())),
      showModal() {
        asked.push(e.all().find(x => x.textContent).textContent);
        setImmediate(e.all().find(x => x.dataset.id === 'ok').onclick);
      } };
    return e;
  }
  const stored = new Map([['opendisplay.deviceKeys', JSON.stringify(Object.fromEntries(Object.keys(displays).map(n => [n, keyOf(n)])))]]);
  const ctx = { console, performance, crypto: globalThis.crypto, URL, URLSearchParams, setTimeout, clearTimeout, setInterval, clearInterval,
    document: { body: element(), createElement: element, getElementById: () => null },
    localStorage: { getItem: k => stored.get(k) ?? null, setItem: (k, v) => stored.set(k, v), removeItem: k => stored.delete(k) },
    navigator: { locks: { request: (_, fn) => fn() }, storage: { persisted: async () => true } } };
  ctx.window = ctx.self = ctx;
  vm.createContext(ctx);
  const run = files => files.forEach(f => vm.runInContext(fs.readFileSync(path.join(JS, f), 'utf8'), ctx, { filename: f }));
  run(['ble-common.js']);
  vm.runInContext(`
    var bleLib = new OpenDisplayBLE({});
    bleLib.log = bleLib.setStatus = () => {}; bleLib.delay = async () => {};
    function addLog() {} function tbFlash() {} function toolboxDeviceName() { return bleLib.device.name; }
    function tbSavedKey(name) { return JSON.parse(localStorage.getItem('opendisplay.deviceKeys'))[name]; }`, ctx);
  run(['od-v3.js', 'od-sec2.js', 'od-sec2-policy.js', 'od-keystore.js', 'od-sec2-session.js', 'ble-sec2.js', 'od-texts.js', 'od-setup-url.js', 'toolbox-sec2.js']);
  const ble = vm.runInContext('bleLib', ctx);
  return {
    asked,
    async connect(name) {
      const dev = displays[name];
      dev.session = null;
      const send = async data => {
        for (const r of await dev.receive(Uint8Array.from(data))) await ble.handleNotification({ target: { value: new DataView(Uint8Array.from(r).buffer) } });
      };
      Object.assign(ble, { isConnected: true, device: { name, gatt: { connected: true } },
        characteristic: { properties: { writeWithoutResponse: true }, writeValueWithResponse: send, writeValueWithoutResponse: send } });
      await vm.runInContext('ensureAuthenticatedOnConnect()', ctx);
    },
    read: () => new Promise((resolve, reject) => ble.readConfig((bytes, error) => (error ? reject(error) : resolve(Uint8Array.from(bytes))))),
    async write(blob) { asked.length = 0; await ble.writeConfig(blob); return [...asked]; }
  };
}

for (const fw of [3, 2]) test(`the next display gets its own warning about showing the key (previous one on firmware ${fw})`, async () => {
  const p = page({ OD00000A: display('OD00000A', fw), OD00000B: display('OD00000B') });
  await p.connect('OD00000A');
  assert.deepEqual(await p.write(config('OD00000A', SHOW_KEY_ON_SCREEN)), fw === 3 ? [SHOW] : []);
  await p.connect('OD00000B');
  assert.deepEqual(await p.write(config('OD00000B', SHOW_KEY_ON_SCREEN)), [SHOW]);
});

test('a reset pin of the previous display does not count as a way back for the next one', async () => {
  const p = page({ OD00000A: display('OD00000A'), OD00000B: display('OD00000B') });
  await p.connect('OD00000A');
  assert.deepEqual(await p.write(config('OD00000A', NO_RESET_PATTERN | RESET_PIN_ENABLED)), []);
  await p.connect('OD00000B');
  assert.deepEqual(await p.write(config('OD00000B', NO_RESET_PATTERN)), [NO_WAY_BACK]);
});

test('the same display is not asked again after a reconnect', async () => {
  const p = page({ OD00000A: display('OD00000A') });
  await p.connect('OD00000A');
  assert.deepEqual(await p.write(config('OD00000A', SHOW_KEY_ON_SCREEN)), [SHOW]);
  await p.connect('OD00000A');
  assert.deepEqual(await p.write(config('OD00000A', SHOW_KEY_ON_SCREEN)), []);
});

test('settings read from the display and written back ask nothing: only what is newly switched on does', async () => {
  for (const [flag, question] of [[SHOW_KEY_ON_SCREEN, SHOW], [NO_RESET_PATTERN, NO_WAY_BACK]]) {
    const p = page({ OD00000A: display('OD00000A', 3, flag) });
    await p.connect('OD00000A');
    assert.deepEqual(await p.write(await p.read()), []);
    assert.deepEqual(await p.write(config('OD00000A', 0)), []);
    await p.read();
    assert.deepEqual(await p.write(config('OD00000A', flag)), [question]);
    assert.deepEqual(await p.write(config('OD00000A', flag)), [], 'once is enough');
  }
});

test('a reset pin that is left out stays a way back only on a claimed display', async () => {
  const unclaimed = new RefDevice({ uid: S.hexToBytes(keyOf('OD00000A').slice(16)) });
  for (const [device, asked] of [[unclaimed, [NO_WAY_BACK]], [display('OD00000A'), []]]) {
    const p = page({ OD00000A: device });
    await p.connect('OD00000A');
    assert.deepEqual(await p.write(config('OD00000A', NO_RESET_PATTERN | RESET_PIN_ENABLED)), []);
    assert.deepEqual(await p.write(config('OD00000A', NO_RESET_PATTERN)), asked);
  }
});

test('an unclaimed display stores all but the request to show the key: only that is asked again', async () => {
  const p = page({ OD00000A: new RefDevice({ uid: S.hexToBytes(keyOf('OD00000A').slice(16)) }) });
  await p.connect('OD00000A');
  for (const asked of [[SHOW, NO_WAY_BACK], [SHOW]]) {
    assert.deepEqual(await p.write(config('OD00000A', SHOW_KEY_ON_SCREEN | NO_RESET_PATTERN)), asked);
  }
  assert.deepEqual(await p.write(config('OD00000A', NO_RESET_PATTERN)), []);
});

test('a display that has lost its settings asks again', async () => {
  const dev = display('OD00000A', 3, SHOW_KEY_ON_SCREEN), p = page({ OD00000A: dev });
  await p.connect('OD00000A');
  await p.read();
  dev.handlers[0x0040] = () => Uint8Array.of(0xff, 0x40, 0, 0);   // nothing stored
  await assert.rejects(p.read(), { noConfig: true });
  assert.deepEqual(await p.write(config('OD00000A', SHOW_KEY_ON_SCREEN)), [SHOW]);
});

test('the way back is switched off before the display is claimed: the question comes then', async () => {
  const p = page({ OD00000A: new RefDevice({ uid: S.hexToBytes(keyOf('OD00000A').slice(16)) }) });
  await p.connect('OD00000A');
  assert.deepEqual(await p.write(config('OD00000A', 0)), []);
  assert.deepEqual(await p.write(config('OD00000A', NO_RESET_PATTERN)), [NO_WAY_BACK]);
  assert.deepEqual(await p.write(config('OD00000A', NO_RESET_PATTERN)), []);
});
