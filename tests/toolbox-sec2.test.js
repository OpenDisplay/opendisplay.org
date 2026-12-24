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
          if (a.manual) return;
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
  const html = fs.readFileSync(path.join(JS, '../firmware/toolbox/index.html'), 'utf8');
  for (const section of ['Start', 'Home', 'Done']) {
    const content = html.split('id="toolbox' + section + '"')[1].split('</section>')[0];
    for (const [, id] of content.matchAll(/<button [^>]*id="(tb\w+(?:Claim|Security))"/g)) {
      const button = el('button'); button.id = id; byId.set(id, button);
    }
  }
  for (const id of ['tbStartStatus', 'tbStartBleBtn', 'tbStartBleLabel']) byId.set(id, el('div'));
  const panel = el('div'); panel.id = 'bleConnectionPanel'; byId.set('bleConnectionPanel', panel);
  const np = el('input'); np.id = 'namePrefix'; np.value = 'OD'; const npWrap = el('div'); npWrap.appendChild(np); byId.set('namePrefix', np); body.appendChild(npWrap);
  const storage = new Map();
  const localStorage = { getItem: k => (storage.has(k) ? storage.get(k) : null), setItem: (k, v) => storage.set(k, String(v)), removeItem: k => storage.delete(k) };
  localStorage.setItem('opendisplay.deviceKeys', JSON.stringify(v1Keys));
  if (beforeLoad) beforeLoad(localStorage);
  const history = { state: null, replaced: [], replaceState(s, t, u) { this.replaced.push(u); } };
  const loc = new URL(href);
  const ctx = {
    console, performance, setInterval, clearInterval, setTimeout, clearTimeout, setImmediate, crypto: globalThis.crypto, URL, URLSearchParams, Blob: class { constructor(p) { this.p = p; } },
    document, localStorage, history, location: { href: loc.href, search: loc.search },
    navigator: { locks: { request: (_, fn) => fn() }, storage: { persisted: async () => persisted, persist: async () => persist } }
  };
  ctx.window = ctx; ctx.self = ctx;
  vm.createContext(ctx);
  const run = f => vm.runInContext(fs.readFileSync(path.join(JS, f), 'utf8'), ctx, { filename: f });
  run('ble-common.js');
  run('noble-p256.min.js');
  vm.runInContext(`
    var bleLib = null;
    function ensureToolboxBleLib() { return bleLib; }
    function addLog(m, t) { __logs.push([t, m]); }
    function tbFlash(m, k) { __flashes.push(m); }
    function tbShowText(el, text) { el.textContent = text; }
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
    writeValueWithResponse(data) { return this.writeValueWithoutResponse(data); },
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
  assert.equal(w.TbSec2.keyStore().get(NAME).candidates.length, 1, 'unrelated credentials retained');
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

test('firmware 3.4 first setup mode ends with EXIT; nothing else gets it', async () => {
  const make = (opts, capable = false) => {
    const dev = new RefDevice(Object.assign({ uid: S.hexToBytes('0102030405060708') }, opts));
    if (capable) {
      const status = dev.status.bind(dev);
      dev.status = () => { const b = status(); b[4] |= S.STATUS_FLAG.CLAIM_V2; b[5] = 0; b[6] = 0; b[18] = 0; return b; };
    }
    return world({ dev });
  };
  // The page and toolbox-v3.js call it through the page-wide name after their config writes.
  const fresh = make({ claimMode: 'fresh' });
  await fresh.connect();
  await fresh.ble.writeConfig(P.buildBlob([sysPkt()]));
  assert.equal(fresh.dev.log.includes(0x0055), false, 'the write itself sends no EXIT');
  assert.equal(await fresh.ctx.tbLeaveSetupModeWithoutKey(), true);
  assert.deepEqual([fresh.dev.exited, fresh.dev.claimMode, fresh.dev.claimed], [true, null, false]);
  assert.equal(fresh.dev.log.filter(c => c === 0x0055).length, 1);
  assert.ok(fresh.logs.some(([, m]) => /Setup mode ended without a key/.test(m)));
  assert.equal(await fresh.TbSec2.leaveSetupModeWithoutKey(), false, 'out of setup mode: nothing to leave');
  assert.equal(fresh.dev.log.filter(c => c === 0x0055).length, 1);

  // Not for claim mode the user asked for, a display out of setup mode, or firmware that can be claimed here.
  for (const [label, w] of [['gesture', make({ claimMode: 'gesture' })], ['open', make({})], ['capable', make({ claimMode: 'fresh' }, true)]]) {
    await w.connect();
    assert.equal(await w.TbSec2.leaveSetupModeWithoutKey(), false, label);
    assert.equal(w.dev.log.includes(0x0055), false, label);
  }

  // A refused EXIT is false, so the caller restarts the display the plain way.
  const refused = make({ claimMode: 'fresh' });
  await refused.connect();
  const plaintext = refused.dev._plaintext.bind(refused.dev);
  refused.dev._plaintext = async (cmd, f) => (cmd === 0x0055 ? [Uint8Array.of(0xff, 0x55, 0x05, 0x04)] : plaintext(cmd, f));
  assert.equal(await refused.TbSec2.leaveSetupModeWithoutKey(), false);
  assert.ok(refused.logs.some(([t, m]) => t === 'warning' && /Could not end setup mode: EXIT refused/.test(m)));
});

test('the page sends EXIT at both config writes, before any plain restart', () => {
  const html = fs.readFileSync(path.join(JS, '../firmware/toolbox/index.html'), 'utf8');
  assert.match(html, /if \(!\(typeof tbLeaveSetupModeWithoutKey === 'function' && await tbLeaveSetupModeWithoutKey\(\)\)\) await reboot\(\);/);
  const editor = html.split('const ok = await writeConfig();')[1].split('updateEditorChanges();')[0];
  assert.match(editor, /await tbLeaveSetupModeWithoutKey\(\)\) \{\s+document\.getElementById\('editorRestart'\)\.hidden = true;/);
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
  assert.ok(P.showKeyRequested(blob, w.TbSec2._state().lastStored), 'a later write asks again');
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

test('M10: Security > Forget the key asks first; Cancel keeps it, Forget deletes it', async () => {
  const kDev = new Uint8Array(16).fill(0x42);
  const run = async second => {
    const dev = new RefDevice({ uid: S.hexToBytes('0102030405060708'), kDev });
    let onCancel = 0;
    const w = world({ dev, v1Keys: { [NAME]: S.bytesToHex(kDev) }, answers: [
      () => ({ button: 'forget' }),
      dlg => {
        assert.match(dlg.text(), /cannot be brought back/);
        dlg.all().find(x => x.dataset.id === 'cancel').focus = () => { onCancel++; };
        return { button: second };
      }
    ] });
    await w.connect();
    await w.TbSec2.securityMenu();
    assert.equal(onCancel, 1, 'the keyboard starts there, not at the link in the text');
    return w.TbSec2.keyStore().hasAnyKey(NAME);
  };
  assert.equal(await run('cancel'), true, 'Cancel keeps the key');
  assert.equal(await run('forget'), false, 'confirmed: forgotten');
});

test('M11: a display seen on SEC2 that answers like 2.x now is never sent the v1 login, on demand either', async () => {
  const dev = new RefDevice({ uid: S.hexToBytes('0102030405060708') });
  const w = world({ dev });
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
    const w = world({ dev, answers: [dlg => {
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

test('a session whose time is up: the next action logs in again, and nobody reads about a lost key', async () => {
  const kDev = new Uint8Array(16).fill(0x42);
  const dev = new RefDevice({ uid: S.hexToBytes('0102030405060708'), kDev });
  const w = world({ dev, v1Keys: { [NAME]: S.bytesToHex(kDev) }, answers: [
    dlg => { assert.match(dlg.text(), /secure session open/); return { button: 'rotate' }; }
  ] });
  await w.connect();
  const blob = P.buildBlob([sysPkt()]);
  const timeIsUp = () => { w.ble.sec2Link.session.rl.openedAt -= 3700e3; dev.session = null; };
  timeIsUp();
  await w.ble.writeConfig(blob);
  assert.equal(dev.writes, 1);
  timeIsUp();
  await w.ble.reboot();
  assert.equal(dev.log.at(-1), 0x000f);
  // The display ended the session by itself: the page logs in and writes once more (isAuthError).
  dev.session = null;
  await assert.rejects(w.ble.writeConfig(blob), e => w.ble.constructor.isAuthError(e));
  await w.ctx.ensureAuthenticatedOnDemand();
  await w.ble.writeConfig(blob);
  assert.equal(dev.writes, 2);
  assert.deepEqual(w.flashes, []);
  timeIsUp();
  await w.TbSec2.securityMenu();
  assert.deepEqual(w.flashes, ['Key replaced.']);
});

test('a binding save goes through the sealed config writer with the live security read view', async () => {
  const kDev = new Uint8Array(16).fill(0x42);
  const sec = { number: 12, type: 0x27, body: new Uint8Array(64) };
  sec.body[19] = 4; // A reset pin remains active.
  sec.body[20] = 3;
  const endpoint = { number: 13, type: 0xB6, body: Uint8Array.of(0, 1, 17) };
  const dev = new RefDevice({ kDev, config: P.buildBlob([sysPkt(), sec, endpoint]) });
  const ident = dev.ident.bind(dev);
  dev.ident = () => { const bytes = ident(); bytes[2] = 10; return bytes; };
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
    canChange: { value: true },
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

for (const persisted of [true, false]) test('direct selection uses one chooser offline, one dialog, local validation and explicit corrections' +
  (persisted ? '' : '; a browser that may delete the store still claims and offers the key backup'), async () => {
  const { input, expected } = require('./fixtures/ble_claim_vectors.json');
  const win = expected.success[2];
  const dev = new RefDevice({ uid: S.u8(input.uid), kDev: S.u8(win.owner) });
  const w = world({ dev, persisted, answers: [dlg => {
    const input = dlg.all().find(x => x.tag === 'input');
    const send = dlg.all().find(x => x.textContent === 'Claim');
    assert.ok(input.disabled && send.disabled);
    assert.match(dlg.text(), /newly refreshed/);
    return { manual: true };
  }, () => ({ button: 'ok' })] });
  const { ble, ctx } = w;
  const writes = [];
  let picks = 0, scalar = 0;
  ctx.navigator.onLine = false;
  ctx.navigator.bluetooth = { requestDevice: async () => {
    picks++;
    return gattDevice(ble);
  } };
  ctx.crypto = { subtle: crypto.subtle, getRandomValues(bytes) {
    if (bytes.length === 12 || bytes.length === 32) {
      bytes.set(S.u8(bytes.length === 12 ? input.H : input.x[scalar++]));
      return bytes;
    }
    return crypto.getRandomValues(bytes);
  } };
  ble.isConnected = false;
  ble.connectToGATT = async selection => { selection.check(); await ble.device.gatt.connect(); ble.isConnected = true; };
  const auth = dev.receive.bind(dev);
  dev.authDflags = () => 19;
  dev.receive = async f => {
    writes.push(f);
    if (f[1] === 86) return auth(f);
    if (f[2] === 16) return [S.u8(expected.ready)];
    const v = f[2] === 19 ? win : expected.wrong[f[2] - 17];
    assert.equal(S.bytesToHex(f), v.submit);
    return [S.u8(v.proof || v.mismatch)];
  };
  const result = ctx.document.getElementById('tbStartClaim').onclick();
  for (let i = 0; i < 3; i++) {
    await new Promise(resolve => setImmediate(resolve));
    const dlg = ctx.document.body.children.find(x => x.tag === 'dialog');
    const field = dlg.all().find(x => x.tag === 'input');
    const send = dlg.all().find(x => x.textContent === 'Claim');
    assert.equal(field.disabled, false);
    assert.equal(field.value, '');
    if (i) assert.match(dlg.text(), new RegExp('Attempts left ' + (3 - i)));
    field.value = '004-729';
    send.onclick();
    field.value = i === 2 ? '004 729' : input.wrong_digits;
    assert.equal(writes.length, 1 + i);
    field.onkeydown({ key: 'Enter', preventDefault() {} });
    send.onclick();
  }
  assert.equal(await result, true, w.flashes.join(' '));
  assert.equal(picks, 1);
  assert.equal(w.shown.length, 1);
  assert.deepEqual(writes.map(f => f.length), [16, 101, 101, 101, 86, 20]);
  assert.equal(ble.sec2Link.sealed, true);
  assert.equal(w.TbSec2.keyStore().get(NAME).confirmed, win.owner);
  const told = notices(w);
  assert.equal(told.length, persisted ? 0 : 1);
  if (persisted) return;
  assert.match(told[0].text(), /may delete stored keys/);
  assert.match(told[0].text(), /private window the key is lost/);
  told[0].all().find(x => x.textContent === 'Back up this key').onclick();
  assert.match(w.shown.at(-1), new RegExp('Key: ' + win.owner));
});

test('missing Web Locks and a store that takes no key block before the chooser', async () => {
  for (const stores of [true, false]) {
    const w = world({ dev: new RefDevice({}) });
    let calls = 0;
    w.ctx.navigator.bluetooth = { requestDevice() { calls++; } };
    if (stores) delete w.ctx.navigator.locks;
    else w.ctx.localStorage.setItem = () => { throw new Error('denied'); };
    assert.equal(await w.TbSec2.claim(), false);
    assert.equal(calls, 0);
    assert.match(w.flashes.at(-1), stores ? /needs Web Bluetooth/ : /cannot keep the key/);
  }
});

test('Security offers Claim for an eligible display, and its refused START explains the link', async () => {
  const dev = new RefDevice({});
  const w = world({ dev, answers: [() => ({ button: 'claim' }), () => ({ manual: true })] });
  const { ctx, ble } = w;
  const device = gattDevice(ble);
  device.gatt.connected = true;
  ble.device = device;
  ctx.navigator.bluetooth = {};
  dev.status = () => S.concat(0, 0x54, 2, 0, 0x80, 0, 0, dev.uid, 0, 0, 1, 0);
  const receive = dev.receive.bind(dev);
  let starts = 0;
  dev.receive = async f => {
    if (f[1] !== 0x5a) return receive(f);
    starts++;
    return [S.u8('005a9180090000')];
  };
  await w.connect();
  const before = JSON.stringify(w.TbSec2.keyStore().get(NAME));
  assert.equal(await ctx.document.getElementById('tbHomeSecurity').onclick(), false);
  assert.equal(starts, 1);
  assert.match(w.flashes.at(-1), /connection may be too small.*Reconnect.*update the firmware/);
  assert.equal(JSON.stringify(w.TbSec2.keyStore().get(NAME)), before);
  assert.equal(ble.isConnected, false);
});

test('the copied key backup opens a claimed display in another browser', async () => {
  const kDev = new Uint8Array(16).fill(0x42);
  let copied = '';
  const first = world({ dev: new RefDevice({ kDev }), answers: [() => ({ button: 'show' }), dlg => { copied = dlg.all().find(x => x.tag === 'pre').textContent; return { button: 'ok' }; }] });
  first.TbSec2.keyStore().promote(NAME, S.bytesToHex(kDev));
  await first.connect();
  await first.ctx.document.getElementById('tbHomeSecurity').onclick();
  assert.match(copied, /^OpenDisplay key backup\n/);

  const other = world({ dev: new RefDevice({ kDev }), answers: [() => ({ button: 'ok', value: copied.replace(/\n/g, ' ') })] });   // a text field has one line
  await other.connect();
  assert.equal(other.shown.length, 1);
  assert.equal(other.ble.sec2Link.sealed, true);
  assert.equal(other.TbSec2.keyStore().get(NAME).confirmed, S.bytesToHex(kDev));
});

for (const saved of [false, true]) test('a key with a typing mistake leaves the dialog open and says so' + (saved ? ', also for a replacement key' : ''), async () => {
  const key = '42'.repeat(16);
  const mistakes = [];
  const w = world({ dev: new RefDevice({ kDev: S.u8(key) }), answers: [dlg => {
    const find = f => dlg.all().find(f);
    const field = find(x => x.tag === 'input'), press = () => find(x => x.dataset.id === 'ok').onclick();
    setImmediate(() => {
      for (const typed of [key.slice(1), 'O' + key.slice(1)]) {
        field.value = typed;
        press();
        mistakes.push([dlg.open, find(x => x.role === 'alert')?.textContent]);
      }
      field.value = key;
      press();
    });
    return { manual: true };
  }] });
  if (saved) w.TbSec2.keyStore().addCandidate(NAME, 'ab'.repeat(16));
  await w.connect();
  assert.deepEqual(mistakes, [[true, 'A key has 32 characters (0-9, a-f). This one has 31.'], [true, 'A key has 32 characters (0-9, a-f). “O” is not one of them.']]);
  assert.equal(w.shown.length, 1);
  assert.equal(w.ble.sec2Link.sealed, true);
});

test('Toolbox Security recovers an exhausted pass with a replacement key', async () => {
  const key = '42'.repeat(16);
  const w = world({ dev: new RefDevice({ kDev: S.u8(key) }), answers: [
    () => ({ button: 'cancel' }),
    () => ({ button: 'recover' }),
    dlg => { assert.match(dlg.text(), /Ownership unconfirmed/); return { button: 'ok', value: key }; }
  ] });
  const store = w.TbSec2.keyStore();
  store.addCandidate(NAME, 'ab'.repeat(16));
  await w.connect();
  assert.equal(store.get(NAME).pass.cursor, 1);
  assert.match(w.shown[0], /Ownership unconfirmed/);
  await w.ctx.document.getElementById('tbHomeSecurity').onclick();
  assert.equal(store.get(NAME).confirmed, key);
  assert.equal(w.ble.sec2Link.sealed, true);
});

/** Enter in the text field of a dialog, as the browser handles it: it sends the form, which closes the dialog. */
function pressEnter(dlg, value) {
  setImmediate(() => {
    const all = dlg.all(), form = all.find(x => x.tag === 'form');
    all.find(x => x.tag === 'input' && x.type === 'text').value = value;
    let closes = form.method === 'dialog';
    form.onsubmit?.({ preventDefault() { closes = false; } });
    if (closes) dlg.close();
  });
  return { manual: true };
}
for (const [what, saved, typed, logins] of [
  ['the key of a claimed display', [], '42'.repeat(16), 1],
  ['a replacement for a saved key', ['ab'.repeat(16)], '42'.repeat(16), 2],
  ['nothing, to try the saved key again', ['ab'.repeat(16)], '', 2]
]) test('Enter in a key dialog is the same as its main button: ' + what, async () => {
  const dev = new RefDevice({ kDev: S.u8('42'.repeat(16)) });
  const w = world({ dev, answers: [dlg => pressEnter(dlg, typed)] });
  for (const k of saved) w.TbSec2.keyStore().addCandidate(NAME, k);
  let tried = 0;
  const receive = dev.receive.bind(dev);
  dev.receive = f => { if (f[1] === S.OP.AUTH && f[2] === S.AUTH_SUB.HELLO) tried++; return receive(f); };
  const connected = await Promise.race([w.connect().then(() => true), new Promise(r => setTimeout(r, 500, false))]);
  assert.equal(connected, true, 'the page still waits for an answer');
  assert.equal(w.shown.length, 1);
  assert.equal(tried, logins);
  assert.equal(w.ble.sec2Link.sealed, !!typed);
});

test('Toolbox pause cannot bypass the per-link limit or replace the frozen pass', async () => {
  const key = '42'.repeat(16);
  const w = world({ dev: new RefDevice({ kDev: S.u8(key) }), answers: [() => ({ button: 'recover' })] });
  const store = w.TbSec2.keyStore();
  for (const k of [key, '01'.repeat(16), '02'.repeat(16), '03'.repeat(16)]) store.addCandidate(NAME, k);
  await w.connect();
  const pass = store.get(NAME).pass;
  assert.equal(pass.cursor, 3);
  await w.ctx.document.getElementById('tbDoneSecurity').onclick();
  assert.deepEqual(store.get(NAME).pass, pass);
  assert.equal(w.shown.length, 1);
});

function gattDevice(ble) {
  const characteristic = ble.characteristic;
  Object.assign(characteristic, { async startNotifications() {}, removeEventListener() {}, addEventListener() {} });
  const listeners = new Set();
  const gatt = {
    connected: false,
    async connect() { this.connected = true; return this; },
    disconnect() {
      this.connected = false;
      for (const listener of listeners) listener();
    },
    async getPrimaryService() { return { getCharacteristic: async () => characteristic }; }
  };
  return {
    id: 'synthetic', name: NAME, gatt,
    addEventListener(type, fn) { if (type === 'gattserverdisconnected') listeners.add(fn); },
    removeEventListener(type, fn) { if (type === 'gattserverdisconnected') listeners.delete(fn); }
  };
}

test('done and home actions keep ordinary recovery distinct from installation', async () => {
  for (const id of ['tbDoneClaim', 'tbHomeClaim']) {
    const key = '42'.repeat(16);
    const w = world({ dev: new RefDevice({ kDev: S.u8(key) }), answers: [() => ({ manual: true })] });
    const { ctx, ble } = w;
    const device = gattDevice(ble);
    ble.isConnected = false;
    ctx.navigator.bluetooth = { requestDevice: async () => device };
    w.TbSec2.keyStore().addCandidate(NAME, key);
    let installed = 0;
    ctx.tbOnClaimed = () => { installed++; };
    assert.equal(await ctx.document.getElementById(id).onclick(), true, w.flashes.join(' '));
    assert.equal(installed, 0);
    assert.equal(ble.sec2Link.mode, 'sec2');
    assert.equal(ble.sec2Link.sealed, true);
    assert.deepEqual(w.flashes, ['Secure session open']);
  }
});

test('a display that the user did not unlock is not connected again by itself, but asks after Connect', async () => {
  const key = '42'.repeat(16);
  for (const stored of [null, 'ab'.repeat(16)]) {
    const w = world({ dev: new RefDevice({ kDev: S.u8(key) }), answers: [
      () => ({ button: 'cancel' }), () => ({ button: 'ok', value: key })
    ] });
    const { ctx, ble } = w;
    const device = gattDevice(ble);
    ctx.navigator.bluetooth = { requestDevice: async () => device };
    ctx.setTimeout = (fn, ms) => setTimeout(fn, ms === 800 ? 0 : ms);   // a real link needs time to settle
    let connects = 0, connected;
    Object.assign(ble, { isConnected: false, device: null, reconnectDelay: 1,
      onConnect: async () => { connects++; await w.connect(); connected(); } });
    const link = async how => { const done = new Promise(resolve => { connected = resolve; }); await how(); await done; };
    if (stored) w.TbSec2.keyStore().addCandidate(NAME, stored);
    await link(() => ble.connect('OD'));
    assert.equal(w.shown.length, 1);
    device.gatt.disconnect();
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(connects, 1, 'left alone');
    assert.equal(w.shown.length, 1, 'not asked again');
    await link(() => ble.connect('OD'));
    assert.equal(w.shown.length, 2, 'asked after a press on Connect');
    assert.equal(ble.sec2Link.sealed, true);
    await link(() => device.gatt.disconnect());
    assert.equal(connects, 3, 'unlocked: the link comes back');
    assert.equal(w.shown.length, 2);
  }
});

test('a display unlocked at the second question is connected again, also when its session has ended', async () => {
  const key = '42'.repeat(16);
  const w = world({ dev: new RefDevice({ kDev: S.u8(key) }), answers: [
    () => ({ button: 'cancel' }), () => ({ button: 'ok', value: key })
  ] });
  const { ctx, ble, dev } = w;
  await w.connect();
  assert.equal(ble.sec2Link.sealed, false);
  await ctx.ensureAuthenticatedOnDemand();   // as before sending a picture
  assert.equal(ble.sec2Link.sealed, true);
  dev.session = null;
  await ble.sendCommand(Uint8Array.of(0x00, 0x30));
  assert.equal(ble.sec2Link.sealed, false);
  await new Promise(connected => {
    Object.assign(ble, { reconnectDelay: 0, connectToGATT: async () => connected() });
    ble.handleDisconnect();
  });
});

test('a click on Claim does not take the previous display back while the list is open', async () => {
  for (const choice of ['another', 'the same', 'none']) {
    const key = '42'.repeat(16);
    const w = world({ dev: new RefDevice({ kDev: S.u8(key) }), answers: [() => ({ manual: true })] });
    const { ctx, ble } = w;
    w.TbSec2.keyStore().addCandidate(NAME, key);
    const previous = gattDevice(ble), other = Object.assign(gattDevice(ble), { id: 'other' });
    let connects = 0;
    const back = new Promise(resolve => { previous.gatt.connect = async function () { connects++; resolve(); this.connected = true; return this; }; });
    let timer = null;
    ctx.setTimeout = (fn, ms) => (ms === ble.reconnectDelay ? (timer = fn) : setTimeout(fn, ms === 800 ? 0 : ms));   // a real link needs time to settle
    let answer;
    ctx.navigator.bluetooth = { requestDevice: () => new Promise((resolve, reject) => { answer = { resolve, reject }; }) };
    // The page was not in use when the previous display ended the link.
    ble.device = previous;
    vm.runInContext('pageUse.at = 0', ctx);
    ble.handleDisconnect();
    assert.equal(timer, null);
    vm.runInContext('pageUse.again()', ctx);   // the click
    const claim = ctx.document.getElementById('tbDoneClaim').onclick();
    while (!answer) await new Promise(resolve => setImmediate(resolve));
    timer();
    for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve));
    assert.equal(connects, 0, 'left alone while the list is open');
    const device = { another: other, 'the same': previous }[choice];
    if (device) answer.resolve(device); else answer.reject(new Error('User cancelled'));
    assert.equal(await claim, !!device, w.flashes.join(' '));
    if (device) assert.deepEqual([connects, ble.device, ble.sec2Link.sealed], [device === previous ? 1 : 0, device, true]);
    else await back;   // the page takes it back, as it said
  }
});

test('a claim from the device page hands the page its screen once the session is open', async () => {
  for (const fails of [false, true]) {
    const key = '42'.repeat(16);
    const w = world({ dev: new RefDevice({ kDev: S.u8(key) }), answers: [() => ({ manual: true })] });
    const { ctx, ble } = w;
    const device = gattDevice(ble);
    device.gatt.connected = true;
    ble.device = device;
    // The claim needs Web Bluetooth even when it reuses the connected device.
    ctx.navigator.bluetooth = { requestDevice: async () => device };
    ctx.tbScreen = 'home';
    ble.onDisconnect = () => { ctx.tbScreen = 'start'; };
    w.TbSec2.keyStore().addCandidate(NAME, key);
    const calls = [];
    ctx.tbAfterClaim = async screen => {
      calls.push([screen, ctx.tbScreen, ble.isConnected, ble.sec2Link.sealed]);
      if (fails) throw new Error('no firmware version');
    };
    assert.equal(await ctx.document.getElementById('tbHomeClaim').onclick(), true, w.flashes.join(' '));
    assert.deepEqual(calls, [['home', 'start', true, true]]);
    assert.equal(w.flashes.at(-1), 'Secure session open');
    assert.equal(w.logs.some(([, m]) => /After the claim: no firmware version/.test(m)), fails);
  }
});

test('a failed claim leaves the page alone', async () => {
  const w = world({ dev: new RefDevice({ kDev: S.u8('42'.repeat(16)) }), answers: [() => ({ manual: true })] });
  const { ctx, ble } = w;
  const device = gattDevice(ble);
  ble.isConnected = false;
  ctx.navigator.bluetooth = { requestDevice: async () => device };
  let calls = 0;
  ctx.tbAfterClaim = async () => { calls++; };
  w.TbSec2.keyStore().addCandidate(NAME, 'ab'.repeat(16));
  assert.equal(await ctx.document.getElementById('tbStartClaim').onclick(), false);
  assert.equal(calls, 0);
});

test('the page finishes a claim like a connection, without a second login, and returns to the device page', async () => {
  const { cut } = require('./helpers/toolbox-compose.js');
  const run = async ({ screen, mode = 'setup', drop = false, claim = true }) => {
    const seen = [];
    const ctx = {
      bleLib: null, tbScreen: 'start', tbMode: mode, tbFirmwareVersion: '', bleConnectResolve: null, bleConnectReject: null,
      OpenDisplayBLE: function (handlers) {
        Object.assign(this, handlers, { isConnected: true, untilAnswering: async () => seen.push('answers') });
      },
      OpenDisplayV3: { firmwareGeneration: () => 'v3' },
      document: { querySelector: () => null, getElementById: id => ({ id }) },
      tbConnectTarget: null, toolboxDeviceName: () => 'OD123456', updateStartScreen: () => seen.push('start screen'),
      tbSetBusy: (row, label) => seen.push('busy ' + row.id + ' ' + label), tbClearBusy: row => seen.push('idle ' + row.id),
      addLog() {}, setStatus() {}, handleNotification() {}, tbAskForKey() {},
      editorChangeSummary: () => ({ count: 1 }), editorReadConfig() {},
      ensureAuthenticatedOnConnect: async () => seen.push('login'),
      tbReadFirmwareVersion: async () => { if (drop) ctx.bleLib.isConnected = false; return '3.5.0'; },
      tbRefreshInstallFlow: () => seen.push('install'), tbRefreshIdent: async () => seen.push('ident'),
      tbReadSlideshowInfo: async () => seen.push('slideshow'), tbAnnotateDisplayOptions: () => seen.push('options'),
      updateEditorDeviceBar: () => seen.push('bar'),
      showScreen: (name, opts) => { seen.push('screen ' + name + ' ' + JSON.stringify(opts)); ctx.tbScreen = name; }
    };
    vm.runInNewContext(cut('ensureToolboxBleLib') + '\n' + cut('tbAfterClaim'), ctx);
    const ble = ctx.ensureToolboxBleLib('OD');
    if (claim) await ctx.tbAfterClaim(screen); else await ble.onConnect();
    return { seen, version: ctx.tbFirmwareVersion };
  };
  const steps = ['install', 'ident', 'slideshow', 'options', 'bar'];
  // The display draws its start screen after a claim: nothing is asked, and Connect is busy, until it answers.
  const claimSteps = ['busy tbStartBleBtn Connected to OD123456\u2026', 'answers', ...steps, 'idle tbStartBleBtn', 'start screen'];
  assert.deepEqual(await run({ screen: 'home' }), { seen: [...claimSteps, 'screen home {"replace":true}'], version: '3.5.0' });
  // An ordinary connection still logs in first.
  assert.deepEqual((await run({ claim: false })).seen, ['login', ...steps]);
  // Claims from the start and done screens stay where they are; so does the editor.
  assert.deepEqual((await run({ screen: 'start' })).seen, claimSteps);
  assert.deepEqual((await run({ screen: 'done' })).seen, claimSteps);
  assert.deepEqual((await run({ screen: 'home', mode: 'edit' })).seen, claimSteps);
  // A display that dropped meanwhile is not sent back to its page.
  assert.equal((await run({ screen: 'home', drop: true })).seen.some(x => x.startsWith('screen')), false);
});

test('cancel during connect or service lookup drains only the late selected GATT link', async () => {
  for (const phase of ['connect', 'service', 'reject']) {
    const w = world({ dev: new RefDevice({}), answers: [() => ({ manual: true })] });
    const { ctx, ble } = w;
    const device = gattDevice(ble);
    const pending = Promise.withResolvers();
    let connects = 0, lookups = 0;
    device.gatt.connect = async function () {
      connects++;
      if (phase === 'connect') await pending.promise;
      this.connected = true;
      return this;
    };
    device.gatt.getPrimaryService = async () => {
      lookups++;
      await pending.promise;
      throw Object.assign(new Error('stale'), { name: phase === 'reject' ? 'NetworkError' : 'NotFoundError' });
    };
    ble.isConnected = false;
    ctx.navigator.bluetooth = { requestDevice: async () => device };
    const result = ctx.document.getElementById('tbDoneClaim').onclick();
    await new Promise(resolve => setImmediate(resolve));
    const attempt = ble._gattConnecting;
    ctx.document.body.children.find(x => x.tag === 'dialog').oncancel();
    assert.equal(await result, false);
    pending.resolve();
    await assert.rejects(attempt, { code: 'cancelled' });
    assert.equal(device.gatt.connected, false);
    assert.equal(ble.isConnected, false);
    assert.equal(lookups, phase === 'connect' ? 0 : 1);
    assert.equal(connects, 1);
  }
});

test('a browser that is stuck while connecting ends the claim with its advice; other failures are tried again', async () => {
  for (const [code, attempts] of [['browser_stuck', 1], [undefined, 3]]) {
    const w = world({ dev: new RefDevice({}), answers: [() => ({ manual: true })] });
    const { ctx, ble } = w;
    let connects = 0;
    Object.assign(ble, { isConnected: false, maxReconnectAttempts: 2, reconnectDelay: 1 });
    ble.connectToGATT = async () => { connects++; throw Object.assign(new Error('Restart the browser.'), { code }); };
    ctx.navigator.bluetooth = { requestDevice: async () => gattDevice(ble) };
    assert.equal(await ctx.document.getElementById('tbDoneClaim').onclick(), false);
    assert.equal(connects, attempts);
    assert.equal(w.flashes.at(-1), 'Restart the browser.');
  }
});

test('Start Bluetooth recovers before a gated read, including the third refusal and explicit cancellation', async () => {
  const html = fs.readFileSync(path.join(JS, '../firmware/toolbox/index.html'), 'utf8');
  for (const count of [1, 3, 4]) {
    const key = '42'.repeat(16);
    const config = P.buildBlob([sysPkt()]);
    const w = world({ dev: new RefDevice({ kDev: S.u8(key), config }), answers: [
      dlg => {
        assert.match(dlg.text(), /Ownership unconfirmed/);
        return count === 4 ? { button: 'cancel' } : { button: 'ok', value: key };
      }
    ] });
    const { ctx, ble } = w;
    const store = w.TbSec2.keyStore();
    const characteristic = ble.characteristic;
    let reads = 0;
    for (let i = 1; i <= count; i++) store.addCandidate(NAME, ('0' + i).repeat(16));
    Object.assign(ctx, {
      tbSharedConfig: null, tbScreen: 'start', tbSetBusy() {}, tbClearBusy() {}, updateStartScreen() {},
      connectToBleDevice: async () => {
        ble.characteristic = characteristic;
        ble.isConnected = true;
        await w.connect();
      },
      tbMigrateIfNeeded() {}, renderDeviceHome() {}, showScreen(screen) { ctx.tbScreen = screen; },
      parseRawBytes() {}, editorMarkClean() {}, renderEditor() {}, isAuthError: () => true
    });
    ble.readConfig = done => {
      reads++;
      ble.sec2Link.own(ss => ss.readConfig()).then(bytes => done(bytes), error => done(null, error));
    };
    vm.runInContext(html.slice(html.indexOf('async function readDeviceConfig('), html.indexOf('async function editorReadConfig(')) +
      html.slice(html.indexOf('async function tbConnectBluetooth('), html.indexOf('function tbReadFirmwareVersion()')) +
      html.match(/document.getElementById\('tbStartBleBtn'\).onclick = tbConnectBluetooth;/)[0], ctx);
    const connect = ctx.document.getElementById('tbStartBleBtn').onclick;
    await connect();
    if (count > 1) {
      assert.equal(reads, 0);
      assert.equal(ble.isConnected, false);
      assert.equal(ctx.tbScreen, 'start');
      assert.match(ctx.document.getElementById('tbStartStatus').textContent, /Ownership unconfirmed/);
      assert.equal(store.get(NAME).pass.cursor, count === 3 ? 0 : 3);
      await connect();
    }
    assert.equal(w.shown.length, 1);
    if (count === 4) {
      assert.equal(reads, 0);
      assert.equal(store.get(NAME).pass.cursor, 4);
    } else {
      assert.equal(reads, 1);
      assert.equal(store.get(NAME).confirmed, key);
      assert.equal(ctx.tbScreen, 'home');
    }
  }
});

test('Start Bluetooth explains a refused login and keeps every key for the next connection', async () => {
  const html = fs.readFileSync(path.join(JS, '../firmware/toolbox/index.html'), 'utf8');
  const key = '42'.repeat(16);
  const dev = new RefDevice({ kDev: S.u8(key) });
  const w = world({ dev });
  const { ctx, ble } = w;
  const store = w.TbSec2.keyStore();
  store.addCandidate(NAME, key);
  store.addCandidate(NAME, '01'.repeat(16));
  const characteristic = ble.characteristic;
  Object.assign(ctx, { tbSharedConfig: {}, tbSetBusy() {}, tbClearBusy() {}, updateStartScreen() {},
    showScreen(screen) { ctx.tbScreen = screen; },
    connectToBleDevice: async () => { ble.characteristic = characteristic; ble.isConnected = true; await w.connect(); } });
  vm.runInContext(html.slice(html.indexOf('async function tbConnectBluetooth('), html.indexOf('function tbReadFirmwareVersion()')), ctx);
  const auth = dev._auth.bind(dev);
  let hellos = 0;
  dev._auth = async () => { hellos++; return [S.u8('ff560111')]; };
  await ctx.tbConnectBluetooth();
  assert.equal(hellos, 1);
  assert.equal(w.shown.length, 0, 'no key is asked for');
  assert.match(ctx.document.getElementById('tbStartStatus').textContent, /connection may be too small/);
  assert.equal(store.get(NAME).pass.cursor, 0);
  assert.equal(store.get(NAME).candidates.length, 2);
  dev._auth = auth;
  await ctx.tbConnectBluetooth();
  assert.equal(ble.sec2Link.sealed, true);
  assert.equal(ctx.tbScreen, 'settings');
  assert.equal(store.get(NAME).confirmed, key);
});

test('setup disconnect event preserves the selected device for one pre-START retry', async () => {
  for (const phase of ['service', 'characteristic', 'notify']) {
    const w = world({ dev: new RefDevice({}), answers: [() => ({ manual: true })] });
    const { ctx, ble } = w;
    const device = gattDevice(ble);
    let connects = 0, drops = 0, picks = 0, starts = 0;
    const characteristic = ble.characteristic;
    const check = at => { if (at === phase && connects === 1) throw new Error('setup failed'); };
    device.gatt.connect = async function () { connects++; this.connected = true; return this; };
    device.gatt.getPrimaryService = async () => {
      check('service');
      return { async getCharacteristic() { check('characteristic'); return characteristic; } };
    };
    characteristic.startNotifications = async () => check('notify');
    device.addEventListener('gattserverdisconnected', () => { drops++; });
    device.addEventListener('gattserverdisconnected', ble._onDisconnect);
    ble.isConnected = false;
    ctx.navigator.bluetooth = { requestDevice: async () => { picks++; return device; } };
    w.dev.receive = async f => {
      assert.equal(S.bytesToHex(f.slice(0, 4)), '005a1080');
      starts++;
      return [S.u8('ff5a')];
    };
    assert.equal(await ctx.document.getElementById('tbStartClaim').onclick(), false);
    assert.equal(picks, 1);
    assert.equal(connects, 2);
    assert.ok(drops >= 1);
    assert.equal(starts, 1);
    assert.equal(w.shown.length, 1);
    assert.match(w.flashes.at(-1), /too old to be claimed here\. Update its firmware/);
  }
});

test('Start Claim puts no time limit on the browser chooser', async () => {
  const w = world({ dev: new RefDevice({ kDev: S.u8('42'.repeat(16)) }), answers: [() => ({ manual: true })] });
  const { ctx, ble } = w;
  const device = gattDevice(ble);
  ble.isConnected = false;
  const armed = [];
  ctx.navigator.bluetooth = { requestDevice: async () => {
    // Any timer armed while the chooser is open fires at once, as if the user took minutes to pick.
    const real = ctx.setTimeout;
    ctx.setTimeout = (fn, ms) => { armed.push(ms); fn(); return 0; };
    await new Promise(setImmediate);
    ctx.setTimeout = real;
    return device;
  } };
  w.TbSec2.keyStore().addCandidate(NAME, 'ab'.repeat(16));
  assert.equal(await ctx.document.getElementById('tbStartClaim').onclick(), false);
  assert.deepEqual(armed, []);
  assert.doesNotMatch(w.flashes.join(' '), /Discovery timed out/);
  assert.match(w.flashes.at(-1), /Ownership unconfirmed/);
});

test('Start Claim sends an exhausted owner to the accessible Bluetooth recovery path', async () => {
  const w = world({ dev: new RefDevice({ kDev: S.u8('42'.repeat(16)) }), answers: [() => ({ manual: true })] });
  const { ctx, ble } = w;
  const device = gattDevice(ble);
  ble.isConnected = false;
  ctx.navigator.bluetooth = { requestDevice: async () => device };
  w.TbSec2.keyStore().addCandidate(NAME, 'ab'.repeat(16));
  assert.equal(await ctx.document.getElementById('tbStartClaim').onclick(), false);
  assert.match(w.flashes.at(-1), /Ownership unconfirmed.*Connect over Bluetooth/);
  assert.equal(w.TbSec2.keyStore().get(NAME).pass.cursor, 1);
});
