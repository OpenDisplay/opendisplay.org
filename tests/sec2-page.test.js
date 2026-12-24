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
function setup(devOpts, { keys = [], ask = null, recover = null, confirmDowngrade = null } = {}) {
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
    writeValueWithResponse(data) { return this.writeValueWithoutResponse(data); },
    async writeValueWithoutResponse(data) {
      const f = Uint8Array.from(data);
      written.push(f);
      const replies = await dev.receive(f);
      for (const r of replies) await ble.handleNotification({ target: { value: new DataView(Uint8Array.from(r).buffer) } });
    }
  };
  const keyStore = new KS.KeyStore({ storage: KS.memoryStorage() });
  for (const k of keys) keyStore.addCandidate(NAME, k);
  const asked = [], problems = [];
  const opts = { keyStore, recover, ask: async (again, problem) => { asked.push(again); problems.push(problem); return ask ? ask(again, problem) : null; } };
  if (confirmDowngrade) opts.confirmDowngrade = confirmDowngrade;
  ctx.OD.secureOnConnect = b => Page.secure(b, opts);
  const v1Login = () => written.some(f => f[0] === 0x00 && f[1] === 0x50);
  return { dev, ble, keyStore, written, logs, asked, problems, v1Login, secure: () => Page.secure(ble, opts) };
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

test('H4: no stored key: the page asks; a wrong key offers explicit recovery, a cancel fails without falling back to v1', async () => {
  const right = setup({ kDev: KEY }, { ask: () => S.bytesToHex(KEY) });
  assert.equal(await right.secure(), 'sec2');
  assert.deepEqual(right.asked, [false]);
  const wrong = setup({ kDev: KEY }, { ask: again => (again ? null : 'ab'.repeat(16)) });
  assert.equal(await wrong.secure(), 'failed');
  assert.deepEqual(wrong.asked, [false]);
  assert.ok(wrong.logs.some(([, m]) => m === 'Ownership unconfirmed'));
  assert.ok(wrong.ble.sec2Link, 'the link stays attached: nothing speaks v1 to it');
  await assert.rejects(wrong.ble.ensureAuthenticated(() => KEY), /Encryption key required/);
  assert.equal(wrong.v1Login(), false);
});

test('a pasted key backup is taken as the key; a text that is no key is asked for again, with the reason', async () => {
  const key = S.bytesToHex(KEY);
  const backup = setup({ kDev: KEY }, { ask: () => ['OpenDisplay key backup', 'Device: ' + NAME, 'Key: ' + key, 'Anyone with this key can control the display.'].join(' ') });
  assert.equal(await backup.secure(), 'sec2');
  assert.deepEqual(backup.asked, [false]);

  const typo = setup({ kDev: KEY }, { ask: (again, problem) => (problem ? key : key.slice(1)) });
  assert.equal(await typo.secure(), 'sec2');
  assert.deepEqual(typo.problems, [undefined, 'A key has 32 characters (0-9, a-f). This one has 31.']);

  const given = setup({ kDev: KEY }, { ask: (again, problem) => (problem ? null : 'no idea') });
  assert.equal(await given.secure(), 'failed');
  assert.equal(given.asked.length, 2);
  assert.equal(given.keyStore.hasAnyKey(NAME), false);

  const nothing = setup({ kDev: KEY }, { ask: () => '' });
  assert.equal(await nothing.secure(), 'failed');
  assert.equal(nothing.asked.length, 1, 'an empty answer is a no');
});

test('a refused secure session is explained, without asking for another key', async () => {
  const r = setup({ kDev: KEY }, { keys: [KEY, 'ab'.repeat(16)] });
  r.dev._auth = async () => [Uint8Array.of(0xff, 0x56, 1, 0x11)];
  assert.equal(await r.secure(), 'failed');
  assert.equal(r.asked.length, 0);
  assert.equal(r.written.filter(f => f[1] === 0x56).length, 1);
  assert.match(r.logs.at(-1)[1], /connection may be too small/);
  assert.equal(r.keyStore.get(NAME).pass.cursor, 0);
  assert.equal(r.keyStore.get(NAME).candidates.length, 2);
  assert.equal(r.v1Login(), false);
});

test('a display that the user did not unlock is not connected again by itself', async () => {
  const comesBack = async ble => {
    let connects = 0;
    Object.assign(ble, { reconnectDelay: 0, connectToGATT: async () => { connects++; } });
    ble.handleDisconnect();
    await new Promise(resolve => setTimeout(resolve, 5));
    return connects > 0;
  };
  const noKey = setup({ kDev: KEY });
  assert.equal(await noKey.secure(), 'failed');
  assert.equal(await comesBack(noKey.ble), false);
  const wrongKey = setup({ kDev: KEY }, { keys: ['ab'.repeat(16)], recover: async () => false });
  assert.equal(await wrongKey.secure(), 'failed');
  assert.equal(await comesBack(wrongKey.ble), false);
  // Unlocked later, for example because Send asked once more. The display may have ended that session since.
  for (const ended of [false, true]) {
    let asked = 0;
    const later = setup({ kDev: KEY }, { ask: () => (asked++ ? S.bytesToHex(KEY) : null) });
    assert.equal(await later.secure(), 'failed');
    await later.ble.ensureAuthenticated();
    if (ended) { later.dev.session = null; await later.ble.sendCommand(Uint8Array.of(0x00, 0x30)); }
    assert.equal(later.ble.sec2Link.sealed, !ended);
    assert.equal(await comesBack(later.ble), true, ended ? 'session ended' : 'session open');
  }
  // The display was busy: nobody was asked.
  const busy = setup({ kDev: KEY }, { keys: [KEY] });
  busy.dev._auth = async () => [Uint8Array.of(0xff, 0x56, 1, S.SEC_ERR.BUSY)];
  assert.equal(await busy.secure(), 'failed');
  assert.equal(await comesBack(busy.ble), true);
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

test('a display seen on SEC2 that runs firmware 2.x now: Cancel keeps refusing, Ignore releases it to the 2.x login', async () => {
  const run = async answer => {
    const warned = [];
    const r = setup({ kDev: KEY }, { keys: [KEY], confirmDowngrade: async x => { warned.push(x); return answer; } });
    assert.equal(await r.secure(), 'sec2');
    assert.equal(r.keyStore.isPinned(NAME), true);
    // Reflashed to 2.x: FIRMWARE_VERSION 2.27.0, no READ_IDENT, no SEC_STATUS.
    r.dev.handlers = {};
    r.dev.session = null;
    r.dev._plaintext = async cmd => (cmd === 0x0043 ? [Uint8Array.of(0x00, 0x43, 2, 27, 0, 0)] : []);
    r.ble.sec2Link.onDisconnect();
    const res = await r.secure();
    assert.equal(warned.length, 1);
    assert.equal(warned[0].name, NAME);
    assert.equal(warned[0].fw.text, '2.27.0');
    return { r, res };
  };
  const cancel = await run(false);
  assert.equal(cancel.res, 'failed');
  assert.equal(cancel.r.keyStore.isPinned(NAME), true, 'Cancel keeps the pin');
  assert.equal(cancel.r.ble.sec2Link.mode, 'refused');
  await assert.rejects(cancel.r.ble.ensureAuthenticated(() => KEY), /secure sessions/);
  assert.equal(cancel.r.v1Login(), false);

  const ignore = await run(true);
  assert.equal(ignore.res, 'v1');
  assert.equal(ignore.r.keyStore.isPinned(NAME), false, 'Ignore releases the pin');
  assert.equal(ignore.r.keyStore.hasAnyKey(NAME), true, 'the stored keys stay');
  assert.equal(ignore.r.ble.sec2Link, null, 'the 2.x path runs');
});

test('the downgrade warning: a big Cancel first, a small Ignore; only offered for a 2.x answer', async () => {
  const D = require('../httpdocs/js/sec2-downgrade.js');
  assert.equal(D.applies({ code: 'downgrade_refused', fw: { major: 2, text: '2.27.0' } }), true);
  assert.equal(D.applies({ code: 'downgrade_refused', fw: null }), false, 'no version: no release');
  assert.equal(D.applies({ code: 'downgrade_refused', fw: { major: 3, text: '3.3.2' } }), false, 'a 3.x answer that refuses SEC2: no release');
  assert.equal(D.applies({ code: 'busy', fw: { major: 2 } }), false);
  const made = [];
  const el = tag => { const e = { tag, dataset: {}, style: {}, children: [], appendChild(c) { e.children.push(c); return c; }, setAttribute() {}, remove() {}, close() {}, focus() {}, showModal() { e.shown = true; } }; made.push(e); return e; };
  const doc = { body: el('body'), createElement: el };
  const p = D.ask({ doc, name: 'OD505CD8', fw: { major: 2, text: '2.27.0' } });
  const dlg = made.find(e => e.tag === 'dialog');
  assert.ok(dlg.shown);
  const btns = dlg.children.filter(e => e.tag === 'button');
  assert.deepEqual(btns.map(b => b.dataset.id), ['cancel', 'ignore']);
  assert.match(btns[0].style.cssText, /width:100%/);
  assert.match(btns[1].style.cssText, /font-size:\.8rem/);
  assert.match(dlg.children.map(c => c.textContent).join(' '), /OD505CD8 .*firmware 2\.27\.0/);
  dlg.oncancel({ preventDefault() {} });
  assert.equal(await p, false, 'Escape is Cancel');
  assert.equal(await D.ask({ doc: null, name: 'X', fw: { major: 2, text: '2.0.0' } }), false);
});

test('explicit recovery can supply a replacement, declining preserves the exhausted pass', async () => {
  for (const confirmed of [false, true]) {
    let offers = 0;
    const r = setup({ kDev: KEY }, { keys: ['ab'.repeat(16)],
      recover: () => { offers++; return confirmed; }, ask: () => S.bytesToHex(KEY) });
    assert.equal(await r.secure(), confirmed ? 'sec2' : 'failed');
    assert.equal(offers, 1);
    assert.deepEqual(r.asked, confirmed ? [true] : []);
    if (confirmed) assert.equal(r.keyStore.get(NAME).confirmed, S.bytesToHex(KEY));
    else assert.equal(r.keyStore.get(NAME).pass.cursor, 1);
  }
});

test('recovery pause preserves a frozen cursor without offering a fresh pass', async () => {
  const r = setup({ kDev: KEY }, { keys: [KEY, ...['01', '02', '03'].map(x => x.repeat(16))],
    recover: () => assert.fail('still paused') });
  assert.equal(await r.secure(), 'failed');
  assert.equal(r.keyStore.get(NAME).pass.cursor, 3);
  assert.deepEqual(r.asked, []);
});

test('third refusal exhausts the pass, replacement waits for a new link', async () => {
  let offered = 0;
  const r = setup({ kDev: KEY }, { keys: ['01', '02', '03'].map(x => x.repeat(16)),
    recover: () => { offered++; return true; }, ask: () => S.bytesToHex(KEY) });
  assert.equal(await r.secure(), 'failed');
  assert.equal(offered, 1);
  assert.deepEqual(r.asked, [true]);
  assert.equal(r.written.filter(f => f[1] === 86 && f[2] === 1).length, 3);
  assert.equal(r.keyStore.get(NAME).pass.cursor, 0);
  assert.equal(await r.secure(), 'failed');
  assert.equal(r.written.filter(f => f[1] === 86 && f[2] === 1).length, 3);
  r.ble._storeConnection = {};
  assert.equal(await r.secure(), 'sec2');
  assert.equal(r.keyStore.get(NAME).confirmed, S.bytesToHex(KEY));
});

test('a text that names a factory reset has the address of its steps', async () => {
  const address = /factory[- ]reset.* https:\/\/opendisplay\.org\/firmware\/upgrade-3\.html#factory-reset$/;
  // Its key record is damaged: no key opens it.
  const locked = setup(), status = locked.dev.status();
  status[3] = S.STATE.LOCKED;
  locked.dev.status = () => status;
  assert.equal(await locked.secure(), 'failed');
  assert.match(locked.logs.at(-1)[1], address);
  assert.deepEqual(locked.asked, []);
  // The question after a key that does not fit.
  const wrong = setup({ kDev: KEY }, { keys: ['ab'.repeat(16)] });
  let question = '';
  wrong.ble.requestKey = async why => { question = why; return null; };
  assert.equal(await Page.secure(wrong.ble, { keyStore: wrong.keyStore, recover: async () => true }), 'failed');
  assert.match(question, address);
});
