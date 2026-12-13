// Drives httpdocs/js/toolbox-sec2.js with a stub DOM, the real ble-common.js and the reference
// SEC2 device behind a fake GATT characteristic: the connect hook, the wizard (verify panel,
// typed code), rotation of a migrated key and its opt-out, the client-side secret refusal with
// "write without them now", the SHOW_KEY confirmation, and ?key= removal. No browser, no radio.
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
const NAME = 'OD1A2B3C';

function el(tag) {
  const e = {
    tag, children: [], parentNode: null, dataset: {}, textContent: '', value: '', checked: false, type: '', className: '',
    id: '', style: {}, onclick: null, onchange: null, oncancel: null, open: false,
    appendChild(c) { c.parentNode = e; e.children.push(c); return c; },
    remove() { if (e.parentNode) e.parentNode.children = e.parentNode.children.filter(x => x !== e); },
    setAttribute(k, v) { e[k] = v; }, focus() {}, click() { e.clicked = true; },
    showModal() { e.open = true; if (e._onShow) e._onShow(e); }, close() { e.open = false; },
    all() { return [e].concat(...e.children.map(c => c.all())); },
    text() { return e.all().map(x => x.textContent).filter(Boolean).join(' | '); }
  };
  return e;
}

/**
 * answers: list of functions (dialog, world) -> {button, value?, checked?}; one per dialog in order.
 */
function world({ dev, answers = [], href = 'https://opendisplay.org/firmware/toolbox/', v1Keys = {}, persisted = true, persist = false, beforeLoad = null, bindings = false }) {
  const shown = [];
  const flashes = [];
  const logs = [];
  const byId = new Map();
  const body = el('body');
  const document = {
    body, documentElement: body,
    getElementById(id) { return byId.get(id) || body.all().find(x => x.id === id) || null; },
    createElement(tag) {
      const d = el(tag);
      if (tag === 'dialog') {
        d._onShow = dlg => {
          const n = shown.length;
          shown.push(dlg.text());
          const f = answers[n];
          const a = f ? f(dlg, W) : { button: 'cancel' };
          setImmediate(() => {
            const inp = dlg.all().find(x => x.tag === 'input' && x.type === 'text');
            const cb = dlg.all().find(x => x.tag === 'input' && x.type === 'checkbox');
            if (inp && a.value != null) inp.value = a.value;
            if (cb && a.checked != null) cb.checked = a.checked;
            const btn = dlg.all().find(x => x.tag === 'button' && x.dataset.id === a.button);
            if (!btn) throw new Error('dialog ' + n + ' has no button ' + a.button + ': ' + dlg.text());
            btn.onclick();
          });
        };
      }
      return d;
    }
  };
  const panel = el('div'); panel.id = 'bleConnectionPanel'; byId.set('bleConnectionPanel', panel);
  const np = el('input'); np.id = 'namePrefix'; np.value = 'OD'; const npWrap = el('div'); npWrap.appendChild(np); byId.set('namePrefix', np); body.appendChild(npWrap);
  const storage = new Map();
  const localStorage = { getItem: k => (storage.has(k) ? storage.get(k) : null), setItem: (k, v) => storage.set(k, String(v)), removeItem: k => storage.delete(k) };
  localStorage.setItem('opendisplay.deviceKeys', JSON.stringify(v1Keys));
  if (beforeLoad) beforeLoad(localStorage);
  const history = { state: null, replaced: [], replaceState(s, t, u) { this.replaced.push(u); } };
  const loc = new URL(href);
  const ctx = {
    console, setTimeout, clearTimeout, setImmediate, crypto: globalThis.crypto, URL, URLSearchParams, Blob: class { constructor(p) { this.p = p; } },
    document, localStorage, history, location: { href: loc.href, search: loc.search },
    navigator: { storage: { persisted: async () => persisted, persist: async () => persist } }
  };
  ctx.window = ctx; ctx.self = ctx;
  vm.createContext(ctx);
  const run = f => vm.runInContext(fs.readFileSync(path.join(JS, f), 'utf8'), ctx, { filename: f });
  run('ble-common.js');
  vm.runInContext(`
    var bleLib = null;
    function addLog(m, t) { __logs.push([t, m]); }
    function tbFlash(m, k) { __flashes.push(m); }
    function toolboxDeviceName() { return bleLib && bleLib.device ? bleLib.device.name : ''; }
    function tbSavedKey(name) { try { return JSON.parse(localStorage.getItem('opendisplay.deviceKeys'))[name] || ''; } catch (e) { return ''; } }
    var v1AuthCalls = 0;
    async function ensureAuthenticatedOnConnect() { v1AuthCalls++; }
    async function ensureAuthenticatedOnDemand() { v1AuthCalls++; }
    function getEncryptionKeyFromUrl() { return null; }
  `, Object.assign(ctx, { __logs: logs, __flashes: flashes }));
  for (const f of ['od-v3.js', 'od-sec2.js', 'od-sec2-policy.js', 'od-keystore.js', 'od-sec2-session.js', 'ble-sec2.js',
    'od-texts.js', 'od-wizard.js', 'od-setup-url.js', 'sec2-downgrade.js', 'toolbox-sec2.js']) run(f);

  if (bindings) {
    document.readyState = 'loading';
    document.addEventListener = () => {};
    ctx.schema = { packet_types: {} };
    ctx.tbFirmwareVersion = '3.0.0';
    ctx.instances = { packets: [] };
    ctx.simpleConfigSelections = {};
    vm.runInContext('function isAuthError(error) { return OpenDisplayBLE.isAuthError(error); }', ctx);
    for (const f of ['od-stores.js', 'od-store-bindings.js', 'toolbox-v3.js']) run(f);
  }

  // A connected OpenDisplayBLE whose characteristic is the reference device.
  vm.runInContext('bleLib = new OpenDisplayBLE({}); bleLib.log = () => {}; bleLib.setStatus = () => {};', ctx);
  const ble = vm.runInContext('bleLib', ctx);
  ble.isConnected = true;
  ble.device = { name: NAME, gatt: { connected: true } };
  ble.delay = async () => {};
  ble.characteristic = {
    properties: { writeWithoutResponse: true },
    async writeValueWithoutResponse(data) {
      const f = Uint8Array.from(data);
      const replies = await dev.receive(f);
      if (dev._teardownAfterReply) { dev._teardownAfterReply = false; dev.session = null; }
      for (const r of replies) await ble.handleNotification({ target: { value: new DataView(Uint8Array.from(r).buffer) } });
    }
  };
  const W = { ctx, ble, dev, shown, flashes, logs, history, localStorage, TbSec2: ctx.TbSec2,
    connect: () => vm.runInContext('ensureAuthenticatedOnConnect()', ctx),
    v1Calls: () => vm.runInContext('v1AuthCalls', ctx) };
  return W;
}

const sysPkt = () => ({ number: 0, type: 0x01, body: new Uint8Array(22) });
const wifiPkt = () => { const b = new Uint8Array(160); b[0] = 0x41; b.set([0x70, 0x77], 32); return { number: 0, type: 0x26, body: b }; };

test('?key= is taken and removed from the address bar; a setup URL keeps its k', () => {
  const w = world({ dev: new RefDevice({}), href: 'https://opendisplay.org/firmware/toolbox/?key=00112233445566778899aabbccddeeff&x=1' });
  assert.equal(w.history.replaced.length, 1);
  assert.doesNotMatch(w.history.replaced[0], /key=/);
  assert.match(w.history.replaced[0], /x=1/);
  assert.equal(w.ctx.getEncryptionKeyFromUrl(), '00112233445566778899aabbccddeeff');
  const t = w.TbSec2.takeKeyFromUrl('https://opendisplay.org/l/?f=1&k=1&i=1A2B3C');
  assert.equal(t.key, null); assert.equal(t.url, null);
  assert.equal(w.TbSec2.takeKeyFromUrl('https://x.test/?k=00112233445566778899AABBCCDDEEFF').key, '00112233445566778899aabbccddeeff');
  assert.deepEqual({ ...w.TbSec2.setupParams('?setup=OD1A2B3C&kind=reset') }, { name: 'OD1A2B3C', kind: 'reset', newer: false });
  assert.equal(w.TbSec2.setupParams('?setup=<b>'), null);
});

test('a 2.x device keeps the v1 path; the SEC2 module steps aside', async () => {
  const dev = new RefDevice({ fw: [2, 7, 0] });
  dev._plaintext = async cmd => (cmd === 0x0043 ? [Uint8Array.of(0x00, 0x43, 2, 7, 0, 0)] : []);
  const w = world({ dev });
  await w.connect();
  assert.equal(w.v1Calls(), 1);
  assert.equal(w.ble.sec2Link, null);
});

test('FRESH claim mode: "does the display show SETUP MODE and the ID", then the typed code claims it', async () => {
  const dev = new RefDevice({ uid: S.hexToBytes('0102030405060708'), claimMode: 'fresh' });
  dev.ident = () => Uint8Array.of(0x00, 0x46, 0x04, 0x03, 0x01, 0, 0, 0, 0, 0, 0, 0, 0x29);
  const w = world({ dev, answers: [
    dlg => { assert.match(dlg.text(), /SETUP MODE and the ID OD1A2B3C/); return { button: 'yes' }; },
    (dlg, W) => ({ button: 'ok', value: S.formatCode(W.dev.lastCode) })
  ] });
  await w.connect();
  assert.equal(w.v1Calls(), 0, 'no v1 for a SEC2 device');
  assert.equal(dev.claimed, true);
  const rec = w.TbSec2.keyStore().get(NAME);
  assert.equal(rec.confirmed, S.bytesToHex(dev.kDev));
  assert.equal(rec.sec2, true); assert.equal(rec.displaySeen, true);
  assert.ok(w.flashes.some(f => /Claimed/.test(f)));
});

test('a wrong code is refused and nothing is stored', async () => {
  const dev = new RefDevice({ uid: S.hexToBytes('0102030405060708'), claimMode: 'gesture' });
  const w = world({ dev, answers: [(dlg, W) => ({ button: 'ok', value: String((W.dev.lastCode + 1) % 1e6).padStart(6, '0') })] });
  await w.connect();
  assert.equal(dev.claimed, false);
  assert.equal(w.TbSec2.keyStore().hasAnyKey(NAME), false);
  assert.ok(w.flashes.some(f => /does not match/.test(f)));
});

test('an open device offers claim (gesture text) or use without a key', async () => {
  const dev = new RefDevice({ uid: S.hexToBytes('0102030405060708') });
  const w = world({ dev, answers: [dlg => { assert.match(dlg.text(), /Use without a key/); return { button: 'no_key' }; }] });
  await w.connect();
  assert.ok(w.flashes.some(f => /without a key/.test(f)));
  const g = world({ dev: new RefDevice({ uid: S.hexToBytes('0102030405060708') }), answers: [
    () => ({ button: 'claim' }),
    dlg => { assert.match(dlg.text(), /twice in total, not more/); return { button: 'ok' }; }
  ] });
  await g.connect();
  assert.ok(g.flashes.some(f => /not in claim mode/.test(f)), 'the device was not put into claim mode');
});

test('an open device: "Use without a key" is the primary button unless the page asked for a key', async () => {
  const primaryOf = dlg => dlg.all().find(x => x.tag === 'button' && /bt-btn--primary/.test(x.className)).dataset.id;
  const seen = [];
  const off = world({ dev: new RefDevice({ uid: S.hexToBytes('0102030405060708') }),
    answers: [dlg => { seen.push(primaryOf(dlg)); assert.match(dlg.text(), /claim it later/); return { button: 'no_key' }; }] });
  off.ctx.tbWantsKey = () => false;
  await off.connect();
  assert.ok(off.flashes.some(f => /To claim it later, put it into claim mode/.test(f)));
  const on = world({ dev: new RefDevice({ uid: S.hexToBytes('0102030405060708') }),
    answers: [dlg => { seen.push(primaryOf(dlg)); return { button: 'no_key' }; }] });
  on.ctx.tbWantsKey = () => true;
  await on.connect();
  assert.deepEqual(seen, ['no_key', 'claim']);
});

test('no key wanted: a new display (FRESH claim mode) leaves setup mode with EXIT; gesture and key cases do not', async () => {
  const fresh = () => {
    const dev = new RefDevice({ uid: S.hexToBytes('0102030405060708'), claimMode: 'fresh' });
    dev.ident = () => Uint8Array.of(0x00, 0x46, 0x04, 0x03, 0x01, 0, 0, 0, 0, 0, 0, 0, 0x29);
    return dev;
  };
  const off = world({ dev: fresh() });
  off.ctx.tbWantsKey = () => false;
  await off.connect();
  assert.equal(await off.TbSec2.leaveSetupModeWithoutKey(), true);
  assert.equal(off.dev.exited, true);
  assert.equal(off.dev.claimed, false);

  const on = world({ dev: fresh(), answers: [() => ({ button: 'no' })] });
  on.ctx.tbWantsKey = () => true;
  await on.connect();
  assert.equal(await on.TbSec2.leaveSetupModeWithoutKey(), false, 'a key is wanted: stay in setup mode for the claim');
  assert.notEqual(on.dev.exited, true);

  const gesture = world({ dev: new RefDevice({ uid: S.hexToBytes('0102030405060708'), claimMode: 'gesture' }) });
  gesture.ctx.tbWantsKey = () => false;
  await gesture.connect();
  assert.equal(await gesture.TbSec2.leaveSetupModeWithoutKey(), false, 'the user asked for this claim mode');
  assert.notEqual(gesture.dev.exited, true);

  const open = world({ dev: new RefDevice({ uid: S.hexToBytes('0102030405060708') }), answers: [() => ({ button: 'no_key' })] });
  open.ctx.tbWantsKey = () => false;
  await open.connect();
  assert.equal(await open.TbSec2.leaveSetupModeWithoutKey(), false, 'not in claim mode: nothing to leave');
});

const notices = w => w.ctx.document.body.children.filter(c => c.className === 'tb-notice');

test('a migrated 2.x key rotates AUTOMATICALLY: no prompt, then one notice with a key backup', async () => {
  const kDev = new Uint8Array(16).fill(0x42);
  const dev = new RefDevice({ uid: S.hexToBytes('0102030405060708'), kDev, origin: 'LEGACY' });
  let shownKey = null, downloaded = null;
  const w = world({ dev, v1Keys: { [NAME]: S.bytesToHex(kDev) }, answers: [
    // "Back up this key" opens the key as text (with Copy and Download).
    dlg => {
      shownKey = (dlg.all().find(x => x.tag === 'pre') || {}).textContent;
      dlg.all().find(x => x.tag === 'button' && x.dataset.id === 'download').onclick();
      return { button: 'ok' };
    }
  ] });
  await w.connect();
  assert.equal(w.shown.length, 0, 'no dialog');
  assert.notEqual(S.bytesToHex(dev.kDev), S.bytesToHex(kDev), 'rotated');
  assert.equal(w.TbSec2.keyStore().get(NAME).confirmed, S.bytesToHex(dev.kDev));
  assert.equal(w.TbSec2.keyStore().get(NAME).candidates.length, 0, 'old key dropped only after the new one authenticated');
  assert.equal(w.ble.sec2Link.session.hasSession, true, 're-authenticated with the new key');
  const n = notices(w);
  assert.equal(n.length, 1, 'told once');
  assert.match(n[0].text(), /replaced by a new key, automatically/);
  assert.match(n[0].text(), /factory reset/);
  const backup = n[0].all().find(x => x.tag === 'button' && x.textContent === 'Back up this key');
  assert.ok(backup);
  w.ctx.URL.createObjectURL = b => { downloaded = b.p.join(''); return 'blob:x'; };
  w.ctx.URL.revokeObjectURL = () => {};
  backup.onclick();
  await new Promise(r => setImmediate(r));
  assert.ok(shownKey && shownKey.includes(S.bytesToHex(dev.kDev)), 'the dialog shows the new key as text');
  assert.ok(downloaded && downloaded.includes(S.bytesToHex(dev.kDev)), 'the download holds the new key');
  // Next connect: the key is not legacy any more; nothing more is said.
  dev.disconnect(); w.ble.sec2Link.onDisconnect();
  await w.connect();
  assert.equal(notices(w).length, 1);
});

test('the opt-out setting, set BEFORE connecting, keeps the 2.x key; the per-device box does too', async () => {
  const kDev = new Uint8Array(16).fill(0x42);
  const dev = new RefDevice({ uid: S.hexToBytes('0102030405060708'), kDev, origin: 'LEGACY' });
  const w = world({ dev, v1Keys: { [NAME]: S.bytesToHex(kDev) } });
  const cb = w.ctx.document.getElementById('tbNoRotateAll');
  assert.ok(cb, 'the setting is on the page before any connect');
  assert.match(cb.parentNode.text(), /Do not replace keys carried over from firmware 2.x/);
  cb.checked = true; cb.onchange();
  assert.equal(w.TbSec2.keyStore().noRotateAll(), true);
  await w.connect();
  assert.equal(w.shown.length, 0);
  assert.equal(S.bytesToHex(dev.kDev), S.bytesToHex(kDev), 'kept');
  assert.ok(w.logs.some(([, m]) => /keeps the key from its 2.x firmware/.test(m)));
  assert.equal(notices(w).length, 0);
  // Per device (the Security dialog's box): also kept.
  const dev2 = new RefDevice({ uid: S.hexToBytes('0102030405060708'), kDev, origin: 'LEGACY' });
  const w2 = world({ dev: dev2, v1Keys: { [NAME]: S.bytesToHex(kDev) } });
  w2.TbSec2.keyStore().setNoRotate(NAME, true);
  await w2.connect();
  assert.equal(S.bytesToHex(dev2.kDev), S.bytesToHex(kDev));
  // The setting is honoured by the migration assistant's plan too.
  const W = require('../httpdocs/js/od-wizard.js');
  const st = { claimed: true, keyLegacy: true, rotationSuggested: true };
  assert.deepEqual(W.planMigrationAssistant({ status: st, noRotate: w.TbSec2.keyStore().noRotateFor(NAME) }).steps, []);
});

test('a browser that may lose the key (not persisted, persistence refused): rotation skipped and reported', async () => {
  const kDev = new Uint8Array(16).fill(0x42);
  const dev = new RefDevice({ uid: S.hexToBytes('0102030405060708'), kDev, origin: 'LEGACY' });
  const w = world({ dev, v1Keys: { [NAME]: S.bytesToHex(kDev) }, persisted: false, persist: false });
  await w.connect();
  assert.equal(w.shown.length, 0);
  assert.equal(S.bytesToHex(dev.kDev), S.bytesToHex(kDev), 'never attempted');
  assert.ok(!w.ble.sec2Link.session.rotated);
  const n = notices(w);
  assert.equal(n.length, 1);
  assert.match(n[0].text(), /still uses the key from its 2.x firmware/);
  assert.match(n[0].text(), /private window/);
  // Persistence granted on request: it rotates.
  const dev2 = new RefDevice({ uid: S.hexToBytes('0102030405060708'), kDev, origin: 'LEGACY' });
  const w2 = world({ dev: dev2, v1Keys: { [NAME]: S.bytesToHex(kDev) }, persisted: false, persist: true });
  await w2.connect();
  assert.notEqual(S.bytesToHex(dev2.kDev), S.bytesToHex(kDev));
});

test('secrets on an unclaimed device: refused, or written without them; then after the claim', async () => {
  const dev = new RefDevice({ uid: S.hexToBytes('0102030405060708'), claimMode: 'fresh' });
  dev.ident = () => Uint8Array.of(0x00, 0x46, 0x04, 0x03, 0x00, 0x29, 0, 0, 0, 0, 0);
  const w = world({ dev, answers: [
    dlg => { assert.match(dlg.text(), /need a key/); return { button: 'strip' }; }
  ] });
  await w.connect();  // virgin: entry Configure, no dialog
  const blob = P.buildBlob([sysPkt(), wifiPkt()]);
  await w.ble.writeConfig(blob);
  assert.ok(dev.config, 'written');
  assert.equal(P.scanSecrets(dev.config).hasSecret, false, 'without the secrets');
  assert.equal(S.bytesToHex(w.TbSec2._state().pendingSecrets), S.bytesToHex(blob));
  // Cancel: nothing written.
  const w2 = world({ dev: new RefDevice({ uid: S.hexToBytes('0102030405060708'), claimMode: 'fresh' }), answers: [() => ({ button: 'cancel' })] });
  w2.dev.ident = dev.ident;
  await w2.connect();
  await assert.rejects(w2.ble.writeConfig(blob), /Claim this device first/);
  assert.equal(w2.dev.config, null);
});

test('H2: after the claim, the stripped secrets are written in full and the session status says claimed', async () => {
  const dev = new RefDevice({ uid: S.hexToBytes('0102030405060708'), claimMode: 'fresh' });
  dev.ident = () => Uint8Array.of(0x00, 0x46, 0x04, 0x03, 0x00, 0x29, 0, 0, 0, 0, 0);
  const w = world({ dev, answers: [
    () => ({ button: 'strip' }),
    (dlg, W) => ({ button: 'ok', value: S.formatCode(W.dev.lastCode) }),
    dlg => { assert.match(dlg.text(), /WiFi password and FindMy keys now/); return { button: 'ok' }; }
  ] });
  w.ctx.tbWantsKey = () => true;
  await w.connect();
  const blob = P.buildBlob([sysPkt(), wifiPkt()]);
  await w.ble.writeConfig(blob);
  assert.equal(P.scanSecrets(dev.config).hasSecret, false, 'stripped before the claim');
  const ok = await w.TbSec2.claim();
  assert.equal(ok, true);
  assert.equal(dev.claimed, true);
  assert.equal(w.ble.sec2Link.session.status.claimed, true, 'status refreshed after the claim');
  assert.equal(P.scanSecrets(dev.config).hasSecret, true, 'the secrets reached the device');
  assert.equal(w.TbSec2._state().pendingSecrets, null);
  assert.ok(w.logs.some(([, m]) => /Secrets written/.test(m)));
});

test('SHOW_KEY_ON_SCREEN asks for confirmation with the required warning', async () => {
  const kDev = new Uint8Array(16).fill(0x42);
  const dev = new RefDevice({ uid: S.hexToBytes('0102030405060708'), kDev });
  const w = world({ dev, v1Keys: { [NAME]: S.bytesToHex(kDev) }, answers: [
    dlg => { assert.match(dlg.text(), /Anyone who can see the display, or a photo of it, has the key/); return { button: 'cancel' }; }
  ] });
  await w.connect();
  const s27 = new Uint8Array(64); s27[0] = 1; s27.set(kDev, 1); s27[19] = P.SEC_FLAG.SHOW_KEY_ON_SCREEN;
  const blob = P.buildBlob([sysPkt(), { number: 0, type: 0x27, body: s27 }]);
  await assert.rejects(w.ble.writeConfig(blob), /Not written/);
  assert.equal(dev.writes || 0, 0);
});

test('a claimed device with the pattern off and no reset pin asks before writing', async () => {
  const kDev = new Uint8Array(16).fill(0x42);
  const dev = new RefDevice({ uid: S.hexToBytes('0102030405060708'), kDev });
  const w = world({ dev, v1Keys: { [NAME]: S.bytesToHex(kDev) }, answers: [
    dlg => { assert.match(dlg.text(), /wired reflash/); return { button: 'ok' }; }
  ] });
  await w.connect();
  const s27 = new Uint8Array(64); s27[0] = 1; s27.set(kDev, 1); s27[19] = P.SEC_FLAG.NO_RESET_PATTERN;
  await w.ble.writeConfig(P.buildBlob([sysPkt(), { number: 0, type: 0x27, body: s27 }]));
  assert.ok(w.shown.some(t => /wired reflash/.test(t)), 'H2: the no-recovery warning was shown');
  assert.equal(dev.writes, 1);
  assert.ok(w.logs.some(([, m]) => /30 seconds/.test(m)), 'the 30 s reconnect note');
  assert.ok(w.ble.maxReconnectAttempts >= 5);
});

test('the claim-mode scan option adds a masked manufacturer filter first and keeps the fallbacks', () => {
  const w = world({ dev: new RefDevice({}) });
  w.ble.claimModeScan = true;
  const a = w.ble.buildRequestDeviceOptionAttempts('OD');
  assert.equal(a[0].filters[0].manufacturerData[0].mask[13], 0x0c);
  assert.ok(a.length >= 2, 'fallbacks kept');
  w.ble.claimModeScan = false;
  assert.equal(w.ble.buildRequestDeviceOptionAttempts('OD')[0].filters[0].manufacturerData[0].mask, undefined);
});

test('SHOW_KEY on an unclaimed display: the device stores 0; that is explained, not reported as a failure', async () => {
  const dev = new RefDevice({ uid: S.hexToBytes('0102030405060708') });
  const answer = dlg => {
    const t = dlg.text();
    if (/Show the key on the display/.test(t)) {
      assert.match(t, /only while it is claimed/);
      return { button: 'ok' };
    }
    return { button: /Use without a key/.test(t) ? 'no_key' : 'cancel' };
  };
  const w = world({ dev, answers: Array.from({ length: 5 }, () => answer) });
  await w.connect();
  const s27 = new Uint8Array(64); s27[0] = 0; s27[19] = P.SEC_FLAG.SHOW_KEY_ON_SCREEN;
  const blob = P.buildBlob([sysPkt(), { number: 0, type: 0x27, body: s27 }]);
  await w.ble.writeConfig(blob);   // resolves: not a failed write
  assert.ok(dev.config, 'written');
  const stored = P.sec27Of(dev.config);
  assert.ok(stored && !stored.showKeyOnScreen, 'the device stored the bit as 0');
  assert.ok(w.flashes.some(m => /only while it is claimed/.test(m) && /Nothing failed/.test(m)));
  assert.equal(w.TbSec2._state().lastStored, null, 'a later write asks again');
});

test('H2: the no-recovery warning reads the 0x27 packet, not a byte of the whole config', async () => {
  const kDev = new Uint8Array(16).fill(0x42);
  const dev = new RefDevice({ uid: S.hexToBytes('0102030405060708'), kDev });
  const w = world({ dev, v1Keys: { [NAME]: S.bytesToHex(kDev) }, answers: [] });
  await w.connect();
  // Pattern on (flag clear), but the config's byte 19 (inside 0x01) carries 0x40: no warning.
  const sys = sysPkt(); sys.body[14] = 0x40;
  const s27 = new Uint8Array(64); s27[0] = 1; s27.set(kDev, 1);
  await w.ble.writeConfig(P.buildBlob([sys, { number: 0, type: 0x27, body: s27 }]));
  assert.equal(w.shown.filter(t => /wired reflash/.test(t)).length, 0, 'no spurious warning');
  // Pattern off with a reset pin in the same write: no warning either.
  const pin = new Uint8Array(64); pin[0] = 1; pin.set(kDev, 1); pin[19] = P.SEC_FLAG.NO_RESET_PATTERN | P.SEC_FLAG.RESET_PIN_ENABLED; pin[20] = 5;
  await w.ble.writeConfig(P.buildBlob([sysPkt(), { number: 0, type: 0x27, body: pin }]));
  assert.equal(w.shown.filter(t => /wired reflash/.test(t)).length, 0, 'a reset pin is a way back');
});

test('M1: unreadable saved keys are never overwritten; the owner may set them aside with a copy', async () => {
  const kDev = new Uint8Array(16).fill(0x42);
  const dev = new RefDevice({ uid: S.hexToBytes('0102030405060708'), kDev });
  const bad = JSON.stringify({ format: 99, devices: { OD777777: { confirmed: 'ab'.repeat(16) } } });
  // Declined: the store is left exactly as it was, even after a v1-key session attempt.
  const w = world({ dev, v1Keys: { [NAME]: S.bytesToHex(kDev) }, beforeLoad: ls => ls.setItem('opendisplay.sec2.devices', bad),
    answers: [dlg => { assert.match(dlg.text(), /can’t read/); return { button: 'cancel' }; }] });
  await w.connect();
  assert.equal(w.localStorage.getItem('opendisplay.sec2.devices'), bad);
  // Accepted: a copy is kept, then the session stores its key in a new list.
  const dev2 = new RefDevice({ uid: S.hexToBytes('0102030405060708'), kDev });
  const w2 = world({ dev: dev2, v1Keys: { [NAME]: S.bytesToHex(kDev) }, beforeLoad: ls => ls.setItem('opendisplay.sec2.devices', bad),
    answers: [() => ({ button: 'reset' })] });
  w2.ctx.URL.createObjectURL = () => 'blob:x'; w2.ctx.URL.revokeObjectURL = () => {};
  await w2.connect();
  const keys = [];
  for (const k of ['opendisplay.sec2.devices']) keys.push(w2.localStorage.getItem(k));
  assert.notEqual(keys[0], bad, 'a new list');
  assert.ok(JSON.parse(keys[0]).devices[NAME], 'holds this display');
});

// Issue #216: a tag set up with the encryption switch off stays unclaimed; the done screen gets
// the key the claim made (not a 0x27 key); a 0x27 key never reaches an unclaimed device; the key
// can be read as text (iOS browsers ignore downloads).
test('#216: claim mode with the encryption switch off: no claim, no dialog', async () => {
  const dev = new RefDevice({ uid: S.hexToBytes('0102030405060708'), claimMode: 'fresh' });
  dev.ident = () => Uint8Array.of(0x00, 0x46, 0x04, 0x03, 0x01, 0, 0, 0, 0, 0, 0, 0, 0x29);
  const w = world({ dev });
  w.ctx.tbWantsKey = () => false;
  await w.connect();
  assert.equal(w.shown.length, 0, 'no verify or code dialog');
  assert.equal(dev.claimed, false);
  assert.equal(w.TbSec2.keyStore().hasAnyKey(NAME), false);
  assert.ok(w.logs.some(([, m]) => /Use without a key/.test(m)));
});

test('#216: the switch on: claimed, and the page is handed the claimed key', async () => {
  const dev = new RefDevice({ uid: S.hexToBytes('0102030405060708'), claimMode: 'fresh' });
  dev.ident = () => Uint8Array.of(0x00, 0x46, 0x04, 0x03, 0x01, 0, 0, 0, 0, 0, 0, 0, 0x29);
  const w = world({ dev, answers: [() => ({ button: 'yes' }), (dlg, W) => ({ button: 'ok', value: S.formatCode(W.dev.lastCode) })] });
  const got = [];
  w.ctx.tbWantsKey = () => true;
  w.ctx.tbOnClaimed = (name, key) => got.push([name, key]);
  await w.connect();
  assert.equal(dev.claimed, true);
  assert.deepEqual(got, [[NAME, S.bytesToHex(dev.kDev)]], 'the key the device holds');
});

test('#216: a 0x27 key on an unclaimed device is left out of the write, nothing asked', async () => {
  const dev = new RefDevice({ uid: S.hexToBytes('0102030405060708'), claimMode: 'fresh' });
  dev.ident = () => Uint8Array.of(0x00, 0x46, 0x04, 0x03, 0x00, 0x29, 0, 0, 0, 0, 0);
  const w = world({ dev });
  await w.connect();
  const s27 = new Uint8Array(64); s27[0] = 1; s27.fill(0x4e, 1, 17);
  await w.ble.writeConfig(P.buildBlob([sysPkt(), { number: 0, type: 0x27, body: s27 }]));
  assert.equal(w.shown.length, 0);
  assert.ok(dev.config, 'written');
  const stored = P.sec27Of(dev.config);
  assert.ok(stored && stored.key.every(b => b === 0), 'no key stored');
});

test('#216: Security > Show the key: the key as text, with Copy and Download', async () => {
  const kDev = new Uint8Array(16).fill(0x42);
  const dev = new RefDevice({ uid: S.hexToBytes('0102030405060708'), kDev });
  const copied = [];
  const w = world({ dev, v1Keys: { [NAME]: S.bytesToHex(kDev) }, answers: [
    () => ({ button: 'show' }),
    dlg => {
      const pre = dlg.all().find(x => x.tag === 'pre');
      assert.ok(pre && /4242424242424242/i.test(pre.textContent), 'the key is shown as text');
      const btn = id => dlg.all().find(x => x.tag === 'button' && x.dataset.id === id);
      assert.ok(btn('download'), 'Download is still offered');
      btn('copy').onclick();
      assert.equal(dlg.open, true, 'Copy keeps the dialog open');
      return { button: 'ok' };
    }
  ] });
  w.ctx.navigator.clipboard = { writeText: async t => { copied.push(t); } };
  await w.connect();
  await w.TbSec2.securityMenu();
  assert.equal(copied.length, 1);
  assert.match(copied[0], /4242424242424242/i);
});

test('M12: with stripped secrets waiting for the claim, setup mode is not ended with EXIT', async () => {
  const dev = new RefDevice({ uid: S.hexToBytes('0102030405060708'), claimMode: 'fresh' });
  dev.ident = () => Uint8Array.of(0x00, 0x46, 0x04, 0x03, 0x01, 0, 0, 0, 0, 0, 0, 0, 0x29);
  const w = world({ dev, answers: [() => ({ button: 'strip' })] });
  w.ctx.tbWantsKey = () => false;
  await w.connect();
  await w.ble.writeConfig(P.buildBlob([sysPkt(), wifiPkt()]));
  assert.ok(w.TbSec2._state().pendingSecrets, 'secrets wait for the claim');
  assert.equal(await w.TbSec2.leaveSetupModeWithoutKey(), false);
  assert.notEqual(dev.exited, true, 'still in claim mode');
});

test('M10: Security > Forget the key asks first; Cancel keeps it, Forget deletes it', async () => {
  const kDev = new Uint8Array(16).fill(0x42);
  const run = async second => {
    const dev = new RefDevice({ uid: S.hexToBytes('0102030405060708'), kDev });
    const w = world({ dev, v1Keys: { [NAME]: S.bytesToHex(kDev) }, answers: [
      () => ({ button: 'forget' }),
      dlg => { assert.match(dlg.text(), /cannot be brought back/); return { button: second }; }
    ] });
    await w.connect();
    await w.TbSec2.securityMenu();
    return w.TbSec2.keyStore().hasAnyKey(NAME);
  };
  assert.equal(await run('cancel'), true, 'Cancel keeps the key');
  assert.equal(await run('forget'), false, 'confirmed: forgotten');
});

test('M11: a display seen on SEC2 that answers like 2.x now is never sent the v1 login, on demand either', async () => {
  const dev = new RefDevice({ uid: S.hexToBytes('0102030405060708') });
  const w = world({ dev, answers: [() => ({ button: 'no_key' })] });
  await w.connect();
  assert.equal(w.ble.sec2Link.mode, 'sec2');
  // The same name now answers as firmware 2.x and not SEC_STATUS (an impostor or a 2.x reflash).
  dev.handlers = {};
  dev._plaintext = async cmd => (cmd === 0x0043 ? [Uint8Array.of(0x00, 0x43, 2, 7, 0, 0)] : []);
  dev.session = null;
  await w.connect();
  assert.equal(w.ble.sec2Link.mode, 'refused');
  await assert.rejects(vm.runInContext('ensureAuthenticatedOnDemand()', w.ctx), /secure sessions/);
  await assert.rejects(w.ble.ensureAuthenticated(), /secure sessions/);
  assert.equal(w.v1Calls(), 0, 'no v1 login');
});

test('a display seen on SEC2 that runs firmware 2.x now: the warning; Cancel refuses, Ignore runs the 2.x login', async () => {
  const run = async button => {
    const dev = new RefDevice({ uid: S.hexToBytes('0102030405060708') });
    const w = world({ dev, answers: [() => ({ button: 'no_key' }), dlg => {
      assert.match(dlg.text(), /no longer uses secure sessions/);
      assert.match(dlg.text(), /firmware 2\.27\.0/);
      return { button };
    }] });
    await w.connect();
    dev.handlers = {};
    dev._plaintext = async cmd => (cmd === 0x0043 ? [Uint8Array.of(0x00, 0x43, 2, 27, 0, 0)] : []);
    dev.session = null;
    await w.connect();
    return w;
  };
  const c = await run('cancel');
  assert.equal(c.ble.sec2Link.mode, 'refused');
  assert.equal(c.TbSec2.keyStore().isPinned(NAME), true);
  assert.equal(c.v1Calls(), 0, 'no v1 login');
  const i = await run('ignore');
  assert.equal(i.ble.sec2Link, null);
  assert.equal(i.TbSec2.keyStore().isPinned(NAME), false);
  assert.equal(i.v1Calls(), 1, 'the 2.x login runs');
});

test('Low: the Security button reports a failure instead of an unhandled rejection', async () => {
  const dev = new RefDevice({ uid: S.hexToBytes('0102030405060708') });
  const w = world({ dev, answers: [() => ({ button: 'no_key' })] });
  await w.connect();
  w.TbSec2.addSecurityButton && w.TbSec2.addSecurityButton();
  const btn = w.ctx.document.getElementById('bleConnectionPanel').children.find(c => c.id === 'tbSecurityBtn');
  assert.ok(btn, 'the button is there');
  w.ble.sec2Link.own = async () => { throw new Error('link lost'); };
  await btn.onclick();
  assert.ok(w.flashes.some(m => /link lost/.test(m)));
});

test('a binding save goes through the sealed config writer with the live security read view', async () => {
  const kDev = new Uint8Array(16).fill(0x42);
  const sec = { number: 12, type: 0x27, body: new Uint8Array(64) };
  sec.body[19] = 4; // A reset pin remains active.
  sec.body[20] = 3;
  const endpoint = { number: 13, type: 0xB6, body: Uint8Array.of(0, 1, 17) };
  const dev = new RefDevice({ kDev, config: P.buildBlob([sysPkt(), sec, endpoint]) });
  const ident = dev.ident.bind(dev);
  dev.ident = () => { const bytes = ident(); bytes[2] = 15; return bytes; };
  dev.handlers[0x0058] = () => Uint8Array.of(0x00, 0x58, 1, 0x10, 0, 0xff, 2, 0, 17);
  const w = world({ dev, bindings: true, v1Keys: { [NAME]: S.bytesToHex(kDev) } });

  await w.connect();
  await w.ctx.tbRefreshIdent();
  const discovery = await w.ble.stores.discover();
  assert.ok(w.ble.stores.owner);
  assert.equal(discovery.capabilities, 0x10);
  const before = await w.ctx.tbReadRawConfig();
  const B = w.ctx.OpenDisplayStoreBindings;
  const next = B.replace(before, [], discovery, w.ble.stores.ident);
  await w.ble.writeConfig(next, undefined, { bytes: before, ids: [], generation: 0 });

  const kept = P.walk(dev.config).packets;
  assert.deepEqual(kept.map(packet => packet.type), [0x01, 0x27]);
  assert.deepEqual(kept[1].body, P.walk(before).packets[1].body);
  assert.deepEqual(w.ble.lastWrittenConfig, next);
});

test('a source save excludes config preflight and a later config write clears the source view', async () => {
  const config = P.buildBlob([sysPkt()]);
  const w = world({ dev: new RefDevice({ config }), bindings: true, answers: [() => ({ button: 'no_key' })] });
  await w.connect();
  const client = w.ble.stores;
  const discovery = { ids: [7] };
  const info = { mode: 0, ids: [] };
  Object.defineProperties(client, {
    discovery: { value: discovery },
    owner: { value: true },
  });
  let complete;
  client.configureSlideshow = () => new Promise(resolve => { complete = resolve; });
  client.slideshowInfo = async () => ({ mode: 1, ids: [7] });
  let checked = 0, finishPreflight;
  w.ctx.tbGuardStorageBindings = async blob => {
    if (++checked === 1) await new Promise(resolve => { finishPreflight = resolve; });
    return blob;
  };
  const preparing = w.ble.writeConfig(config);
  assert.equal(typeof finishPreflight, 'function');
  w.ctx.configureRunning = false;
  w.ctx.sourceView = { client, discovery, info, ids: [7] };
  const save = vm.runInContext('tbSourcesView = sourceView; tbSaveSlideshowSources()', w.ctx);
  assert.equal(typeof complete, 'function');
  finishPreflight();
  await assert.rejects(preparing, /Wait for the slideshow source request/);
  await assert.rejects(w.ble.writeConfig(config), /Wait for the slideshow source request/);
  assert.equal(checked, 1, 'a new config write must stop before preflight touches the connection');
  complete({ mode: 1, ids: [7] });
  await save;
  assert.equal(vm.runInContext('tbSourcesView.info.mode', w.ctx), 1);
  await w.ble.writeConfig(config);
  assert.equal(checked, 2);
  assert.equal(vm.runInContext('tbSourcesView', w.ctx), null);
});
