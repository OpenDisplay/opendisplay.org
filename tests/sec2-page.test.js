// H4: the designer, BLE Tester and battery page open a SEC2 session through sec2-page.js, so a
// claimed 3.x device is never sent the v1 login (0x0050). ble-common.js over a fake GATT
// characteristic wired to the reference device. Host-tested only: no Bluetooth here.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const S = require('../httpdocs/js/od-sec2.js');
const KS = require('../httpdocs/js/od-keystore.js');
const Page = require('../httpdocs/js/sec2-page.js');
const { RefDevice } = require('./helpers/sec2-refdevice.js');

const ROOT = path.join(__dirname, '..', 'httpdocs');
const ctx = { window: {}, console, navigator: {}, document: {}, setTimeout, clearTimeout, crypto: globalThis.crypto };
vm.createContext(ctx);
vm.runInContext(fs.readFileSync(path.join(ROOT, 'js', 'ble-common.js'), 'utf8') + ';this.OD = OpenDisplayBLE;', ctx);

const NAME = 'OD1A2B3C';
const KEY = new Uint8Array(16).fill(0x42);
function setup(devOpts, { keys = [], ask = null } = {}) {
  const dev = new RefDevice(Object.assign({ uid: S.hexToBytes('0102030405060708') }, devOpts));
  const ble = new ctx.OD({});
  const logs = [];
  ble.log = (m, k) => logs.push([k, m]);
  ble.setStatus = () => {};
  ble.isConnected = true;
  ble.device = { name: NAME };
  const written = [];
  ble.characteristic = {
    properties: { writeWithoutResponse: true },
    async writeValueWithoutResponse(data) {
      const f = Uint8Array.from(data);
      written.push(f);
      const replies = await dev.receive(f);
      for (const r of replies) await ble.handleNotification({ target: { value: new DataView(Uint8Array.from(r).buffer) } });
    }
  };
  const keyStore = new KS.KeyStore({ storage: KS.memoryStorage() });
  for (const k of keys) keyStore.addCandidate(NAME, k);
  const asked = [];
  const opts = { keyStore, ask: async again => { asked.push(again); return ask ? ask(again) : null; } };
  ctx.OD.secureOnConnect = b => Page.secure(b, opts);
  const v1Login = () => written.some(f => f[0] === 0x00 && f[1] === 0x50);
  return { dev, ble, keyStore, written, logs, asked, v1Login, secure: () => Page.secure(ble, opts) };
}

test('H4: a claimed 3.x device gets a sealed session with the stored key; no v1 login', async () => {
  const r = setup({ kDev: KEY }, { keys: [KEY] });
  assert.equal(await r.secure(), 'sec2');
  assert.equal(r.ble.sec2Link.sealed, true);
  assert.equal(r.asked.length, 0);
  // A later command is sealed on the wire, and ensureAuthenticated() is a no-op.
  r.dev.handlers[0x0030] = () => Uint8Array.of(0x00, 0x30, 0x01);
  await r.ble.sendCommand(Uint8Array.of(0x00, 0x30, 0xaa));
  assert.equal(r.written[r.written.length - 1].length, 2 + 4 + 1 + 12);
  await r.ble.ensureAuthenticated(() => KEY);
  assert.equal(r.v1Login(), false, 'never 0x0050');
});

test('H4: no stored key: the page asks; a wrong key asks again, a cancel fails without falling back to v1', async () => {
  const right = setup({ kDev: KEY }, { ask: () => S.bytesToHex(KEY) });
  assert.equal(await right.secure(), 'sec2');
  assert.deepEqual(right.asked, [false]);
  const wrong = setup({ kDev: KEY }, { ask: again => (again ? null : 'ab'.repeat(16)) });
  assert.equal(await wrong.secure(), 'failed');
  assert.deepEqual(wrong.asked, [false, true]);
  assert.ok(wrong.ble.sec2Link, 'the link stays attached: nothing speaks v1 to it');
  await assert.rejects(wrong.ble.ensureAuthenticated(() => KEY), /Encryption key required/);
  assert.equal(wrong.v1Login(), false);
});

test('H4: the session is re-opened through ensureAuthenticated after the device dropped it', async () => {
  const r = setup({ kDev: KEY }, { keys: [KEY] });
  assert.equal(await r.secure(), 'sec2');
  r.ble.sec2Link.onDisconnect();
  assert.equal(r.ble.sec2Link.sealed, false);
  await r.ble.ensureAuthenticated(() => KEY);
  assert.equal(r.ble.sec2Link.sealed, true);
  assert.equal(r.v1Login(), false);
});

test('H4: 2.x devices keep the v1 path; unclaimed 3.x devices need no session', async () => {
  const old = setup({ fw: [2, 7, 0] });
  assert.equal(await old.secure(), 'v1');
  assert.equal(old.ble.sec2Link, null);
  const open = setup({});
  assert.equal(await open.secure(), 'open');
  assert.equal(open.asked.length, 0);
  assert.ok(open.logs.some(([, m]) => m === Page.OPEN_IN_TOOLBOX));
});

test('a claimed 3.x device in claim mode still gets a sealed session with the stored key', async () => {
  const r = setup({ kDev: KEY, claimMode: 'gesture' }, { keys: [KEY] });
  assert.equal(await r.secure(), 'sec2');
  assert.equal(r.asked.length, 0);
  assert.equal(r.v1Login(), false);
});

test('H4: the designer, BLE Tester and battery page load sec2-page.js and its dependencies after ble-common.js', () => {
  const need = ['od-sec2.js', 'od-sec2-policy.js', 'od-keystore.js', 'od-sec2-session.js', 'ble-sec2.js', 'od-texts.js', 'sec2-page.js'];
  for (const p of ['designer/index.html', 'firmware/display/index.html', 'firmware/battery/index.html']) {
    const html = fs.readFileSync(path.join(ROOT, p), 'utf8');
    const at = f => html.indexOf('<script src="/js/' + f + '"></script>');
    let prev = at('ble-common.js');
    assert.ok(prev >= 0, p);
    for (const f of need) { const i = at(f); assert.ok(i > prev, p + ': ' + f + ' in order'); prev = i; }
  }
});
