// Drives the Toolbox glue (httpdocs/js/toolbox-v3.js) with a stub DOM and a fake device, so the
// migration and backup flows run end to end without a browser. The real Toolbox page (index.html)
// is NOT loaded here: collectPacketBytes / parseRawBytes are simple stand-ins.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const V3 = require('../httpdocs/js/od-v3.js');

const ROOT = path.join(__dirname, '..', 'httpdocs');
const presets = require('../httpdocs/js/od-simple-presets.js').toToolboxPresets(
  JSON.parse(fs.readFileSync(path.join(ROOT, 'firmware', 'toolbox', 'simple_config_presets.json'), 'utf8')),
  require('./helpers/toolbox-compose.js').schemaOf());
const drive = JSON.parse(fs.readFileSync(path.join(ROOT, 'firmware', 'toolbox', 'drive-presets.json'), 'utf8'));
const SIZES = { 1: 22, 2: 22, 4: 32, 32: 46, 33: 12, 38: 160, 39: 64, 41: 16, 44: 100 };
const schema = { packet_types: Object.fromEntries(Object.entries(SIZES).map(([k, n]) => [k, { fields: [{ name: 'body', size: String(n) }] }])) };

function el() {
  const kids = new Map();
  const e = {
    hidden: false, textContent: '', innerHTML: '', value: '', disabled: false, title: '', dataset: {}, options: [], selectedOptions: [],
    className: '', id: '', onclick: null, onsubmit: null, oncancel: null, open: false,
    setAttribute() {}, appendChild(c) { return c; }, remove() {}, click() {},
    querySelector(sel) { if (!kids.has(sel)) kids.set(sel, el()); return kids.get(sel); },
    showModal() { this.open = true; e._onShow && e._onShow(e); },
    close() { this.open = false; }
  };
  return e;
}

// `answer`: 'ok' | 'cancel', or an array with one answer per dialog in order.
// `identTarget`: READ_IDENT fw_target byte (6 = not a fw_target value, so the chip decides).
function makeWorld({ packets, answer = 'ok', pick = null, firmware = '3.0.0', identFlags = null, identTarget = 6, driveDoc = drive, identTail = [], page = {} }) {
  const byId = new Map();
  const asked = [];
  const document = {
    readyState: 'complete',
    getElementById(id) { if (id === 'tbMigrateDialog') return null; if (!byId.has(id)) byId.set(id, el()); return byId.get(id); },
    createElement() {
      const d = el();
      d._onShow = (dlg) => {
        const n = asked.length;
        asked.push({ title: dlg.querySelector('#tbMigrateTitle').textContent, ok: dlg.querySelector('#tbMigrateOk').textContent, lines: [] });
        const a = Array.isArray(answer) ? answer[n] : answer;
        setImmediate(() => {
          if (a === 'ok') dlg.querySelector('#tbMigrateForm').onsubmit({ preventDefault() {} });
          else if (a === 'alt') dlg.querySelector('#tbMigrateAlt').onclick();
          else dlg.querySelector('#tbMigrateCancel').onclick();
        });
      };
      return d;
    },
    body: { appendChild() {} },
    addEventListener() {}
  };
  // The fake device stores whatever is written.
  let stored = null;
  const writes = [];
  const bleLib = {
    isConnected: true,
    async readIdent() { return identFlags == null && identTarget === 6 ? null : Uint8Array.from([0, 0x46, 4, identTarget, 0, ...(identFlags == null ? [] : [identFlags, ...identTail])]); },
    async writeConfig(b) { stored = Uint8Array.from(b); writes.push(stored); },
    readConfig(cb) { setImmediate(() => cb(stored, null)); },
    delay: () => Promise.resolve()
  };
  const logs = [], flashes = [];
  const ctx = {
    OpenDisplayV3: V3, document, console, setTimeout, setImmediate, clearTimeout, URL, Blob: class {},
    fetch: async () => ({ ok: true, json: async () => driveDoc }),
    bleLib, schema, tbFirmwareVersion: firmware, tbMode: 'setup', tbScreen: 'home',
    instances: { packets },
    simpleConfigPresets: presets, simpleConfigSelections: { driverBoard: null, display: null },
    addLog: (m, k) => logs.push([k, m]), tbFlash: m => flashes.push(m),
    toolboxDeviceName: () => 'OD123456', isAuthError: () => false, ensureAuthenticatedOnDemand: async () => {},
    connectToBleDevice: async () => {}, renderEditor() {}, editorMarkClean() {},
    parseRawBytes() {},
    collectPacketBytes() {
      const out = [0, 0, 1];
      let n = 0;
      const sorted = ctx.instances.packets.slice().sort((a, b) => Number(a.pid) - Number(b.pid));
      for (const p of sorted) {
        out.push(n++ & 0xff, Number(p.pid));
        if (p.raw != null) { const b = V3.hexToBytes(p.raw); out.push(b.length & 0xff, b.length >> 8, ...b); }
        else if (p.rawLegacy != null) out.push(...V3.hexToBytes(p.rawLegacy));
        else out.push(...new Array(SIZES[p.pid]).fill(0));
      }
      const total = out.length + 2;
      out[0] = total & 0xff; out[1] = total >> 8;
      const b = Uint8Array.from([...out, 0, 0]);
      const crc = V3.outerCrc(b);
      b[b.length - 2] = crc & 0xff; b[b.length - 1] = crc >> 8;
      return Array.from(b);
    }
  };
  Object.assign(ctx, typeof page === 'function' ? page(ctx) : page);
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'js', 'toolbox-v3.js'), 'utf8') + '\n;this.__api = { tbConfirmUntested, tbMigrateIfNeeded, tbLoadDriveDb, tbCheckConfigSize, tbTargetGeneration, tbTargetClassInfo, tbAssertConfigFits, tbDropUnsupportedDriveModes, tbSyncDrivePackets, get db() { return tbDriveDb; } };', ctx);
  return { ctx, api: ctx.__api, asked, writes, logs, flashes, get stored() { return stored; } };
}

const carried = (panel = '0x1e', ic = '0x6') => [
  { uid: 'a', pid: '1', fields: { ic_type: ic } },
  { uid: 'b', pid: '2', fields: {} },
  { uid: 'c', pid: '32', fields: { panel_ic_type: panel, pixel_width: '0xa8', pixel_height: '0x180' } },
  { uid: 'd', pid: '38', fields: { ssid: 'home' } },
  { uid: 'e', pid: '39', fields: { encryption_key: 'ab'.repeat(16) } },
  { uid: 'f', pid: '46', rawLegacy: '00'.repeat(157), fields: {} }
];

test('3.x device with a 2.x config: confirmed migration writes, reads back and keeps the rest', async () => {
  const w = makeWorld({ packets: carried() });
  const r = await w.api.tbMigrateIfNeeded();
  assert.equal(r, 'done');
  assert.equal(w.writes.length, 1);
  const walked = V3.walkConfig(w.stored, id => SIZES[id] ?? null);
  const ids = walked.packets.map(p => p.id);
  for (const id of [1, 2, 32, 38, 39, 0xb1, 0xae, 0xaf, 0xb0]) assert.ok(ids.includes(id), 'has ' + id);
  assert.ok(!ids.includes(0x2e), 'burned packet removed');
  assert.equal(w.asked.length, 1);
});

test('untested panel: a second confirmation, declining it writes nothing', async () => {
  // 0x0002 (ep42) is "equivalent": host-proven, never seen on glass.
  const no = makeWorld({ packets: carried('0x2'), answer: ['ok', 'cancel'] });
  assert.equal(await no.api.tbMigrateIfNeeded(), 'declined');
  assert.equal(no.writes.length, 0);
  assert.equal(no.asked.length, 2);
  assert.equal(no.asked[1].title, 'Untested on glass');
  const yes = makeWorld({ packets: carried('0x2'), answer: ['ok', 'ok'] });
  assert.equal(await yes.api.tbMigrateIfNeeded(), 'done');
  assert.equal(yes.writes.length, 1);
  // Glass-verified data (0x001E) asks once.
  const glass = makeWorld({ packets: carried() });
  assert.equal(await glass.api.tbMigrateIfNeeded(), 'done');
  assert.equal(glass.asked.length, 1);
  assert.equal(await glass.api.tbConfirmUntested({ verified: 'glass' }), true);
});

test('declining writes nothing', async () => {
  const w = makeWorld({ packets: carried(), answer: 'cancel' });
  assert.equal(await w.api.tbMigrateIfNeeded(), 'declined');
  assert.equal(w.writes.length, 0);
});

const driveOf = (bytes) => V3.walkConfig(bytes, id => SIZES[id] ?? null).packets
  .filter(p => p.id >= 0xae && p.id <= 0xb1).map(p => p.body).sort();
const bodies = (list) => list.map(p => p.body_hex).sort();

// No shipped panel is blocked on any class since schema_minor 2: a fixture blocks 0x0002 on BG22.
const p2 = drive.panels['0x0002'];
const bg22Blocked = Object.assign({}, drive, { panels: Object.assign({}, drive.panels, { '0x0002': Object.assign({}, p2, {
  targets: { default: p2.targets.default, bg22: { status: 'blocked', verified: 'untested', blocked_on: ['WINDOW'], packets: [] } }
}) }) });

test('blocked panel: informs, writes nothing', async () => {
  const w = makeWorld({ packets: carried('0x2'), driveDoc: bg22Blocked });
  assert.equal(await w.api.tbMigrateIfNeeded(), 'blocked');
  assert.equal(w.writes.length, 0);
  assert.equal(w.asked.length, 1);
  assert.match(w.asked[0].title, /can.t be driven/);
  // The same data on an ESP32 migrates.
  const esp = makeWorld({ packets: carried('0x2', '0x2'), driveDoc: bg22Blocked });
  assert.equal(await esp.api.tbMigrateIfNeeded(), 'done');
  assert.deepEqual(driveOf(esp.stored), bodies(p2.targets.default.packets));
});

test('BG22 + a formerly BG22-blocked panel (ep154): migrates with the bg22-class packets', async () => {
  const w = makeWorld({ packets: carried('14') });
  assert.equal(await w.api.tbMigrateIfNeeded(), 'done');
  assert.equal(w.writes.length, 1);
  assert.deepEqual(driveOf(w.stored), bodies(drive.panels['0x000E'].targets.bg22.packets));
});

test('BG22 + available panel: bg22-class packets; ESP32: default packets; READ_IDENT target wins over an unknown chip', async () => {
  const bg = makeWorld({ packets: carried('0x2') });
  assert.equal(bg.api.tbTargetClassInfo().cls, 'bg22');
  assert.equal(await bg.api.tbMigrateIfNeeded(), 'done');
  assert.deepEqual(driveOf(bg.stored), bodies(drive.panels['0x0002'].targets.bg22.packets));
  const esp = makeWorld({ packets: carried('0x2', '0x2') });
  assert.equal(await esp.api.tbMigrateIfNeeded(), 'done');
  assert.equal(esp.api.tbTargetClassInfo().cls, 'default');
  assert.deepEqual(driveOf(esp.stored), bodies(drive.panels['0x0002'].targets.default.packets));
  // Chip unknown (ic_type 0): unknown -> restrictive; READ_IDENT 0x03 / 0x01 decide when present.
  const unk = makeWorld({ packets: carried('0x2', '0x0') });
  assert.equal(await unk.api.tbMigrateIfNeeded(), 'done');
  assert.deepEqual(unk.api.tbTargetClassInfo(), { cls: 'bg22', how: 'unknown', restrictive: true });
  assert.deepEqual(driveOf(unk.stored), bodies(drive.panels['0x0002'].targets.bg22.packets));
  const id1 = makeWorld({ packets: carried('0x2', '0x0'), identTarget: 0x01 });
  assert.equal(await id1.api.tbMigrateIfNeeded(), 'done');
  assert.deepEqual(driveOf(id1.stored), bodies(drive.panels['0x0002'].targets.default.packets));
});

test('pre-write gate: a BG22 on 3.2.0 (READ_IDENT: no WINDOW) gets every mode but the windowed partial', async () => {
  // Firmware_Unified #127: BG22 draws a window, so the bg22 drive data now carries 0x0002's
  // windowed partial. A device whose READ_IDENT escapes byte has no WINDOW/FILL leaves it out.
  const pk = carried('0x2').filter(p => p.pid !== '46')
    .concat(drive.panels['0x0002'].targets.bg22.packets.map((p, i) => ({ uid: 'x' + i, pid: String(p.id), raw: p.body_hex, fields: {} })));
  const old = makeWorld({ packets: pk, identTarget: 3, identFlags: 0x01, identTail: [0x00, 0x10, 128, 0, 0x00] });
  await old.api.tbMigrateIfNeeded();
  const dropped = old.api.tbDropUnsupportedDriveModes();
  assert.deepEqual(Array.from(dropped, m => m.name), ['partial']);
  assert.ok(old.logs.some(([k, m]) => k === 'warning' && /Left out mode 2 "partial".*cannot draw a window/.test(m)));
  assert.doesNotThrow(() => old.api.tbAssertConfigFits(new Uint8Array(100)));
  const left = old.ctx.instances.packets.filter(p => p.pid === '174').map(p => V3.decodeDrivePacket(p.pid, p.raw).modeName);
  assert.deepEqual(left, ['full', 'fast', 'gray4']);
  // A BG22 that reports WINDOW (firmware after #127) keeps it; so does one without a tail.
  const cur = makeWorld({ packets: pk.map(p => Object.assign({}, p)), identTarget: 3, identFlags: 0x01, identTail: [0x00, 0x10, 128, 0, 0x03] });
  await cur.api.tbMigrateIfNeeded();
  assert.equal(cur.api.tbDropUnsupportedDriveModes().length, 0);
  const plain = makeWorld({ packets: pk.map(p => Object.assign({}, p)) });
  assert.equal(plain.api.tbDropUnsupportedDriveModes().length, 0);
  assert.doesNotThrow(() => plain.api.tbAssertConfigFits(new Uint8Array(100)));
});

test('2.x device: no dialog, no write', async () => {
  const w = makeWorld({ packets: carried(), firmware: '2.27.1' });
  assert.equal(await w.api.tbMigrateIfNeeded(), 'none');
  assert.equal(w.asked.length, 0);
});

test('3.x device that already has drive data: nothing to do unless READ_IDENT says so', async () => {
  const w = makeWorld({ packets: carried() });
  await w.api.tbMigrateIfNeeded();
  const migrated = w.ctx.instances.packets;
  const w2 = makeWorld({ packets: migrated });
  assert.equal(await w2.api.tbMigrateIfNeeded(), 'none');
  const w3 = makeWorld({ packets: migrated, identFlags: 0x03 });
  assert.equal(await w3.api.tbMigrateIfNeeded(), 'done');
});

test('size gate follows the connected device', async () => {
  const w = makeWorld({ packets: carried() });
  assert.equal(w.api.tbTargetGeneration(), 'v3');
  w.ctx.bleLib.isConnected = false;
  assert.equal(w.api.tbTargetGeneration(), 'v3');  // nothing connected: 3.x
  w.ctx.bleLib.isConnected = true;
  assert.equal(w.api.tbCheckConfigSize(3121).ok, false);
  assert.equal(w.api.tbCheckConfigSize(3120).ok, true);
  const w2 = makeWorld({ packets: carried(), firmware: '2.3.0' });
  assert.equal(w2.api.tbCheckConfigSize(2049).ok, false);
});

test('M4: a read-back that fails after an acknowledged write is "unverified", not a failure that reverts the editor', async () => {
  // The link drops after the write: no read-back, the migrated packets stay in the editor.
  const gone = makeWorld({ packets: carried() });
  const origWrite = gone.ctx.bleLib.writeConfig;
  gone.ctx.bleLib.writeConfig = async b => { await origWrite(b); gone.ctx.bleLib.isConnected = false; };
  assert.equal(await gone.api.tbMigrateIfNeeded(), 'unverified');
  assert.equal(gone.writes.length, 1);
  assert.ok(gone.ctx.instances.packets.some(p => p.pid === '177'), 'migrated packets kept (0xB1 present)');
  assert.ok(!gone.flashes.some(m => /failed/i.test(m)));
  // The first read fails (busy loop), the second succeeds: verified as usual.
  const busy = makeWorld({ packets: carried() });
  const origRead = busy.ctx.bleLib.readConfig;
  let reads = 0;
  busy.ctx.bleLib.readConfig = cb => (++reads === 1 ? setImmediate(() => cb(null, new Error('timeout'))) : origRead(cb));
  assert.equal(await busy.api.tbMigrateIfNeeded(), 'done');
  assert.equal(reads, 2);
  // A read-back that differs is still a failure and reverts.
  const wrong = makeWorld({ packets: carried() });
  const before = wrong.ctx.instances.packets;
  wrong.ctx.bleLib.readConfig = cb => setImmediate(() => cb(Uint8Array.from([5, 0, 1, 0, 0]), null));
  assert.equal(await wrong.api.tbMigrateIfNeeded(), 'failed');
  assert.equal(wrong.ctx.instances.packets, before);
});

test('M7: the editor\'s Write (toolbox index.html writeConfig) refuses secrets on an nRF52811 before writing', async () => {
  const html = fs.readFileSync(path.join(ROOT, 'firmware', 'toolbox', 'index.html'), 'utf8');
  const src = html.slice(html.indexOf('async function writeConfig() {'), html.indexOf('async function reboot() {'));
  assert.ok(src.length > 100, 'writeConfig found in the page');
  const run = async (target, packets) => {
    const w = makeWorld({ packets, identTarget: target });
    await w.api.tbLoadDriveDb();
    vm.runInContext(src + '\n;this.__write = writeConfig;', w.ctx);
    w.ctx.tbConfigTarget = () => target === 4 ? 'nrf52811' : 'esp32';
    return { ok: await w.ctx.__write(), w };
  };
  const withWifi = [{ uid: 'a', pid: '1', fields: {} }, { uid: 'd', pid: '38', fields: { ssid: 'home', password: 'pw' } }];
  const bad = await run(4, withWifi);
  assert.equal(bad.ok, false);
  assert.equal(bad.w.writes.length, 0, 'nothing written');
  assert.ok(bad.w.flashes.some(m => /does not support encryption/.test(m)));
});

test('a display on firmware 2.x (or an unread version) is not written: update to 3.x first', async () => {
  const html = fs.readFileSync(path.join(ROOT, 'firmware', 'toolbox', 'index.html'), 'utf8');
  const src = html.slice(html.indexOf('async function writeConfig() {'), html.indexOf('async function reboot() {'));
  for (const [firmware, re] of [['2.27.1', /runs firmware 2\.x.*update the firmware to 3\.x first/], [null, /could not be read, so nothing was written/]]) {
    const w = makeWorld({ packets: [{ uid: 'a', pid: '1', fields: {} }], firmware });
    vm.runInContext(src + '\n;this.__write = writeConfig;', w.ctx);
    w.ctx.tbConfigTarget = () => 'esp32';
    assert.equal(await w.ctx.__write(), false, String(firmware));
    assert.equal(w.writes.length, 0, 'nothing written');
    assert.ok(w.flashes.some(m => re.test(m)), w.flashes.join(' | '));
    assert.throws(() => w.api.tbAssertConfigFits(new Uint8Array(100)), re);
  }
  const ok = makeWorld({ packets: [{ uid: 'a', pid: '1', fields: {} }] });
  assert.doesNotThrow(() => ok.api.tbAssertConfigFits(new Uint8Array(100)));
});

test('install screen: firmware 3 only; a board without a firmware 3 web install gets no installer', async () => {
  const H = require('./helpers/toolbox-compose.js');
  const fns = ['tbV3BoardKeys', 'tbV3Firmware', 'tbFirmwareOptions', 'tbV3Installable', 'tbV3Source', 'tbFirmwareSource'];
  const flows = (extra) => Object.assign({ 'usb-install': { hosted: true, webManifest: 'esp-install.json', files: ['app.hex'], types: ['merged-hex'], erasesConfig: true } }, extra);
  const index = { version: '3.3.0', boards: {
    'ee04': { flows: flows() }, nrf54l15: { flows: flows() }, nrf52840: { flows: flows() } } };
  const ctx = {
    OpenDisplayV3: V3, bleLib: null, TOOLBOX_USB_INSTALL_TYPES: ['esp32', 'nrf52840', 'nrf54l15', 'nrf54lm20'],
    tbV3Index: async () => index, tbKeepsSettings: () => false, tbDeviceGeneration: () => 'unknown', toolboxDeviceName: () => null
  };
  vm.createContext(ctx);
  vm.runInContext(fns.map(H.cut).join('\n') + '\nthis.__f = { tbFirmwareOptions, tbFirmwareSource };', ctx);
  const board = cfg => ({ id: 'b', installConfig: cfg });
  const esp = await ctx.__f.tbFirmwareOptions(board({ type: 'esp32', manifest: 'bin/ee04_full.json' }));
  assert.deepEqual(Array.from(esp.versions, v => v.generation), ['v3']);
  assert.equal(esp.latest, '3.3.0');
  const src = ctx.__f.tbFirmwareSource(esp, null);
  assert.equal(src.generation, 'v3');
  assert.match(src.url, /^v3\//);
  // nRF52840: its two-package flow is not built here, so nothing (no 2.x fallback).
  const nrf = await ctx.__f.tbFirmwareOptions(board({ type: 'nrf52840' }));
  assert.equal(nrf.versions.length, 0);
  assert.equal(ctx.__f.tbFirmwareSource(nrf, null), null);
  assert.equal(ctx.__f.tbFirmwareSource(nrf, '2.27.1'), null, 'a 2.x tag never resolves');
  // A board missing from the firmware 3 release: nothing either.
  const none = await ctx.__f.tbFirmwareOptions(board({ type: 'esp32', manifest: 'bin/other_full.json' }));
  assert.equal(none.versions.length, 0);
  // Firmware_Unified PR #130 presets: install.board is the release board tag, no manifest.
  index.boards['s3-n16r8'] = { flows: flows() };
  const tagged = await ctx.__f.tbFirmwareOptions(board({ type: 'esp32', board: 's3-n16r8' }));
  assert.equal(tagged.versions.length, 1);
  assert.equal(ctx.__f.tbFirmwareSource(tagged, null).generation, 'v3');
  assert.equal((await ctx.__f.tbFirmwareOptions(board({ type: 'esp32', board: 'c6-n4' }))).versions.length, 0, 'no such board in the release');
  const html = fs.readFileSync(path.join(ROOT, 'firmware', 'toolbox', 'index.html'), 'utf8');
  for (const gone of ['fwproxy.php', 'api.github.com/repos/OpenDisplay/', "'firmware/NRF52840.zip'", "'firmware/nrf54l15.hex'"]) {
    assert.ok(!html.includes(gone), 'the Toolbox no longer installs 2.x: ' + gone);
  }
});

test('encryption switch: off by default; WiFi forces it on and gives the user\'s choice back', () => {
  const H = require('./helpers/toolbox-compose.js');
  const page = fs.readFileSync(path.join(__dirname, '..', 'httpdocs', 'firmware', 'toolbox', 'index.html'), 'utf8');
  assert.match(page, /<input type="checkbox" role="switch" id="initRandomEncryptionSlider" \/>/, 'no `checked`: no key is the default');
  const slider = { checked: false, disabled: false, dataset: {} };
  const group = { classList: { toggle() {} } };
  const ctx = { document: { getElementById: id => (id === 'initRandomEncryptionSlider' ? slider : id === 'encryptionOptionGroup' ? group : null) }, syncEncryptionOptionUi() {} };
  require('node:vm').runInNewContext(H.cut('forceEncryptionForWifi') + ';this.f = forceEncryptionForWifi;', ctx);
  ctx.f(true);
  assert.deepEqual([slider.checked, slider.disabled], [true, true]);
  ctx.f(false);
  assert.deepEqual([slider.checked, slider.disabled], [false, false], 'back to off');
  slider.checked = true; ctx.f(true); ctx.f(false);
  assert.equal(slider.checked, true, 'a user who chose a key keeps it');
});

test('firmware card: a 2.x display is told firmware 3 is available, and whether its settings survive', () => {
  const H = require('./helpers/toolbox-compose.js');
  const run = ({ current, latest, target }) => {
    const els = {};
    const el = id => (els[id] = els[id] || { textContent: '', classList: { toggle() {} } });
    const ctx = { OpenDisplayV3: V3, tbFirmwareVersion: current, tbConfigTarget: () => target, configKeyHex: () => '',
      document: { getElementById: el } };
    vm.runInNewContext(H.cut('tbCompareVersions') + H.cut('renderFirmwareCard') + ';renderFirmwareCard({ id: "b" }, latest);', Object.assign(ctx, { latest }));
    return { text: els.tbHomeFwText.textContent, meta: els.tbHomeMeta.textContent, btn: els.tbHomeUpdateBtn.textContent };
  };
  const esp = run({ current: '2.7.0', latest: '3.2.0', target: 'esp32' });
  assert.match(esp.text, /Firmware 3\.2\.0 is available\. Installing it erases the settings/);
  assert.equal(esp.meta, 'Update available'); assert.equal(esp.btn, 'Update to 3.2.0');
  const nrf = run({ current: '2.7.0', latest: null, target: 'nrf52840' });
  assert.match(nrf.text, /not installed from this page/); assert.equal(nrf.meta, 'Update available');
  const m3 = run({ current: '2.1.0', latest: null, target: 'nrf52811' });
  assert.equal(m3.meta, '', 'nRF52811 has no firmware 3');
  const cur = run({ current: '3.2.0', latest: '3.2.0', target: 'esp32' });
  assert.match(cur.text, /the latest/); assert.equal(cur.meta, '');
});

// A 2.x config whose board and display the presets know: the current preset is offered first.
test('migration: the current preset is offered first and recommended; name and Wi-Fi are carried over', async () => {
  const board = presets.driverBoards.find(b => b.id === 'ee04');
  const display = presets.displays.find(d => d.id === 'ep29yr-168x384');
  const old = () => [
    { uid: 'a', pid: '1', fields: { ic_type: '0x2', communication_modes: '0x5' } },
    { uid: 'b', pid: '2', fields: { simple_config_driver_index: String(board.index), simple_config_display_index: String(display.index) } },
    { uid: 'c', pid: '32', fields: { panel_ic_type: '0x1e', pixel_width: '0xa8', pixel_height: '0x180' } },
    { uid: 'd', pid: '38', fields: { ssid: 'home' } },
    { uid: 'e', pid: '39', fields: { encryption_key: 'ab'.repeat(16) } },
    { uid: 'g', pid: '44', fields: { friendly_name: 'Kitchen', model_name: 'old' } }
  ];
  // The page's preset builder: board, display and 0x2C from the preset, drive data for 3.x.
  const page = ctx => ({
    OD_COMM_MODE_WIFI: 0x4,
    parseValueToNumber: v => Number(v),
    applySimpleSelection(t) { ctx.selected = t; },
    mergeSimpleConfigToFull(o) {
      assert.equal(o.hardwareOnly, true);
      ctx.instances.packets.push(
        { uid: 'n1', pid: '1', fields: { ic_type: '0x2', communication_modes: '0x1' } },
        { uid: 'n2', pid: '2', fields: { simple_config_driver_index: String(board.index) } },
        { uid: 'n3', pid: '32', fields: { panel_ic_type: '0x1e', pixel_width: '0xa8', pixel_height: '0x180' } },
        { uid: 'n4', pid: '44', fields: { friendly_name: '', model_name: 'EE04' } });
      const plan = V3.planMigration({ packets: ctx.instances.packets, gen: 'v3', db: ctx.__api.db, targetClass: 'default' });
      ctx.instances.packets = V3.applyMigration(ctx.instances.packets, plan, () => 'u' + Math.random());
    }
  });
  const w = makeWorld({ packets: old(), page });
  assert.equal(await w.api.tbMigrateIfNeeded(), 'done');
  assert.equal(w.asked.length, 1);
  assert.equal(w.asked[0].ok, 'Use the current preset (recommended)');
  assert.deepEqual({ ...w.ctx.selected }, { driverBoardId: 'ee04', displayId: 'ep29yr-168x384', powerId: null });
  assert.equal(w.writes.length, 1);
  const pk = w.ctx.instances.packets;
  const ext = pk.find(p => p.pid === '44');
  assert.equal(ext.fields.friendly_name, 'Kitchen', 'the name is kept');
  assert.equal(ext.fields.model_name, 'EE04', 'the model comes from the preset');
  assert.equal(pk.find(p => p.pid === '1').fields.communication_modes, '0x5', 'the Wi-Fi bit is kept');
  for (const pid of ['38', '39']) assert.ok(pk.some(p => p.pid === pid), 'kept ' + pid);
  assert.equal(pk.filter(p => p.pid === '1').length, 1, 'preset packets replaced, not doubled');
  assert.ok(pk.some(p => p.pid === '174'), 'drive data');

  const keep = makeWorld({ packets: old(), page, answer: ['alt', 'ok'] });
  assert.equal(await keep.api.tbMigrateIfNeeded(), 'done');
  assert.equal(keep.asked.length, 2, 'Keep my settings goes on to the drive-data-only dialog');
  assert.equal(keep.ctx.selected, undefined);
  assert.equal(keep.ctx.instances.packets.find(p => p.pid === '44').fields.model_name, 'old');

  const later = makeWorld({ packets: old(), page, answer: 'cancel' });
  assert.equal(await later.api.tbMigrateIfNeeded(), 'declined');
  assert.equal(later.writes.length, 0);
});

test('tbUpdateLosesConfig: nRF54 installs from this page always erase (merged hex), 3.x to 3.x included', () => {
  const sys = ic => [{ uid: 's', pid: '1', fields: { ic_type: ic } }];
  const nrf54 = makeWorld({ packets: sys('0x7'), firmware: '3.2.0' });
  vm.runInContext("tbInstallGeneration = 'v3'", nrf54.ctx);
  assert.equal(nrf54.ctx.tbUpdateLosesConfig(), true);
  const esp = makeWorld({ packets: sys('0x2'), firmware: '3.2.0' });
  vm.runInContext("tbInstallGeneration = 'v3'", esp.ctx);
  assert.equal(esp.ctx.tbUpdateLosesConfig(), false, 'ESP32 3.x to 3.x keeps the settings');
  const esp2 = makeWorld({ packets: sys('0x2'), firmware: '2.7.0' });
  vm.runInContext("tbInstallGeneration = 'v3'", esp2.ctx);
  assert.equal(esp2.ctx.tbUpdateLosesConfig(), true);
});

test('H1: an ESP32 update is served with new_install_prompt_erase true, so the installer asks instead of erasing', () => {
  const upd = JSON.parse(fs.readFileSync(path.join(ROOT, 'firmware', 'toolbox', 'v3', 'opendisplay-s3-n16r8-manifest.json'), 'utf8'));
  const base = 'https://opendisplay.org/firmware/toolbox/v3/opendisplay-s3-n16r8-manifest.json';
  const m = V3.keepSettingsManifest(upd, base);
  assert.equal(m.new_install_prompt_erase, true);
  assert.equal(upd.new_install_prompt_erase === true, false, 'the original is not changed (the release publishes false)');
  for (const p of m.builds[0].parts) assert.match(p.path, /^https:\/\/opendisplay\.org\/firmware\/toolbox\/v3\/opendisplay-s3-n16r8-/);
  assert.deepEqual(m.builds[0].parts.map(p => p.offset), upd.builds[0].parts.map(p => p.offset));
  // The vendored installer: false -> _startInstall(true) = erase; true -> ASK_ERASE, answered by the page.
  const dlg = fs.readdirSync(path.join(ROOT, 'firmware', 'toolbox', 'js')).find(f => /^install-dialog-.*\.js$/.test(f));
  const src = fs.readFileSync(path.join(ROOT, 'firmware', 'toolbox', 'js', dlg), 'utf8');
  assert.match(src, /new_install_prompt_erase\?this\._state="ASK_ERASE":this\._startInstall\(!0\)/);
  const page = fs.readFileSync(path.join(ROOT, 'firmware', 'toolbox', 'index.html'), 'utf8');
  assert.match(page, /if \(src\.keepsFor\) \{\s*try \{ url = await tbKeepSettingsManifestUrl\(src\.url\)/);
  assert.match(page, /tbFwKeepSettingsManifest && tbKeepsSettings\(\) && dialog\._state === 'ASK_ERASE'/);
});

test('M1/M2: the update waits for a backup of the connected display, or for "Install without saving"', () => {
  const ids = {};
  const el = id => (ids[id] = ids[id] || { checked: false, disabled: false, title: '', hidden: false, textContent: '' });
  const w = makeWorld({ packets: [{ uid: 's', pid: '1', fields: { ic_type: '0x2' } }], firmware: '3.2.0' });
  w.ctx.document.getElementById = el;
  vm.runInContext("tbMode = 'update'; tbInstallGeneration = 'v3';", w.ctx);
  w.ctx.tbRenderUpdateBackupStep();
  assert.equal(ids.installFirmwareBtn.disabled, true, 'no backup yet');
  assert.match(ids.tbUpdateBackupText.textContent, /not been tried on a device yet\. Save them first/);
  ids.tbUpdateSkipBackup.checked = true; w.ctx.tbGateInstallOnBackup();
  assert.equal(ids.installFirmwareBtn.disabled, false, 'explicitly skipped');
  ids.tbUpdateSkipBackup.checked = false;
  vm.runInContext("tbLastBackup = { bytes: new Uint8Array(4), meta: { name: 'OD999999' } }", w.ctx);
  w.ctx.tbGateInstallOnBackup();
  assert.equal(ids.installFirmwareBtn.disabled, true, 'a backup of another display does not count');
  vm.runInContext("tbLastBackup = { bytes: new Uint8Array(4), meta: { name: 'OD123456' } }", w.ctx);
  w.ctx.tbGateInstallOnBackup();
  assert.equal(ids.installFirmwareBtn.disabled, false);
});

// H3: IT8951 / parallel panels (E1003, EE03, Inkplate, M5Paper) are driven from one 0xB3.
test('H3: the setup wizard writes a built-in controller panel\'s 0xB3 set, and removes it for another panel', async () => {
  const sys = { uid: 'a', pid: '1', fields: { ic_type: '0x2' } };
  const w = makeWorld({ packets: [sys] });
  await w.api.tbLoadDriveDb();
  const m5 = presets.displays.find(d => d.id === 'm5-paper-960x540');
  w.ctx.simpleConfigSelections.display = m5;
  w.ctx.instances.packets = [sys, { uid: 'c', pid: '32', fields: { panel_ic_type: '3005' } }];
  w.api.tbSyncDrivePackets();
  const want = drive.native_controllers['0x0BBD'].packets;
  const pk = () => w.ctx.instances.packets;
  assert.equal(pk().filter(p => p.pid === '179').length, 1, 'one 0xB3');
  assert.deepEqual(pk().filter(p => p.raw != null).map(p => [Number(p.pid), p.raw]), want.map(p => [p.id, p.body_hex]),
    'the drive file\'s set, with the 0xB0 palettes');
  w.api.tbSyncDrivePackets();
  assert.equal(pk().filter(p => p.pid === '179').length, 1, 'chosen again: replaced, not doubled');
  // Another display: the 0xB3 and the native modes of the M5Paper go.
  w.ctx.simpleConfigSelections.display = presets.displays.find(d => d.id === 'ep29yr-168x384');
  w.api.tbSyncDrivePackets();
  assert.ok(!pk().some(p => p.pid === '179'));
  assert.ok(pk().some(p => p.pid === '177'), 'the new panel\'s 0xB1');
  // Not an ESP32: no 0xB3 is written.
  const nrf = { uid: 'a', pid: '1', fields: { ic_type: '0x1' } };
  w.ctx.instances.packets = [nrf, { uid: 'c', pid: '32', fields: { panel_ic_type: '3005' } }];
  w.ctx.simpleConfigSelections.display = m5;
  w.api.tbSyncDrivePackets();
  assert.ok(!pk().some(p => p.pid === '179'));
});

test('H3: migrating a built-in controller panel passes the read-back check (0xB3, no 0xB1)', async () => {
  const w = makeWorld({ packets: [
    { uid: 'a', pid: '1', fields: { ic_type: '0x2' } },
    { uid: 'b', pid: '2', fields: {} },
    { uid: 'c', pid: '32', fields: { panel_ic_type: '3000' } }
  ] });
  assert.equal(await w.api.tbMigrateIfNeeded(), 'done');
  const ids = V3.walkConfig(w.stored, id => SIZES[id] ?? null).packets.map(p => p.id);
  assert.ok(ids.includes(0xB3)); assert.ok(!ids.includes(0xB1));
  assert.ok(!w.logs.some(([k]) => k === 'error'), JSON.stringify(w.logs));
});

test('M3: the current preset keeps deep sleep, rotation, the button-press flags and an unidentified power packet; another chip is not rebuilt', async () => {
  const board = presets.driverBoards.find(b => b.id === 'ee04');
  const display = presets.displays.find(d => d.id === 'ep29yr-168x384');
  const old = (ic = '0x2') => [
    { uid: 'a', pid: '1', fields: { ic_type: ic, communication_modes: '0x1' } },
    { uid: 'b', pid: '2', fields: { simple_config_driver_index: String(board.index), simple_config_display_index: String(display.index) } },
    { uid: 'p', pid: '4', fields: { battery_capacity_mah: '0x7d0', deep_sleep_time_seconds: '0x708' } },
    { uid: 'c', pid: '32', fields: { instance_number: '0x0', panel_ic_type: '0x1e', rotation: '0x2' } },
    { uid: 'l', pid: '33', fields: { instance_number: '0x0', led_flags: '0x10' } },
    { uid: 'z', pid: '41', fields: { instance_number: '0x0', flags: '0x0' } }
  ];
  const page = ctx => ({
    OD_COMM_MODE_WIFI: 0x4, OD_LED_FLAG_BUTTON_PRESS: 0x10, OD_BUZZER_FLAG_BUTTON_PRESS: 0x2,
    parseValueToNumber: v => Number(v),
    applySimpleSelection(t) { ctx.selected = t; },
    mergeSimpleConfigToFull() {
      // As the page does: the kept 0x04 is overwritten from the board's defaults and the slider (0).
      const kept = ctx.instances.packets.find(p => p.pid === '4');
      const pw = { battery_capacity_mah: '0x3e8', deep_sleep_time_seconds: '0' };
      if (kept) kept.fields = pw; else ctx.instances.packets.push({ uid: 'n0', pid: '4', fields: pw });
      ctx.instances.packets.push(
        { uid: 'n1', pid: '1', fields: { ic_type: '0x2', communication_modes: '0x1' } },
        { uid: 'n2', pid: '2', fields: { simple_config_driver_index: String(board.index) } },
        { uid: 'n3', pid: '32', fields: { instance_number: '0x0', panel_ic_type: '0x1e', rotation: '0x0' } },
        { uid: 'n4', pid: '33', fields: { instance_number: '0x0', led_flags: '0x1' } },
        { uid: 'n5', pid: '41', fields: { instance_number: '0x0', flags: '0x3' } });
      const plan = V3.planMigration({ packets: ctx.instances.packets, gen: 'v3', db: ctx.__api.db, targetClass: 'default' });
      ctx.instances.packets = V3.applyMigration(ctx.instances.packets, plan, () => 'u' + Math.random());
    }
  });
  const w = makeWorld({ packets: old(), page });
  assert.equal(await w.api.tbMigrateIfNeeded(), 'done');
  assert.equal(w.asked[0].ok, 'Use the current preset (recommended)');
  const pk = w.ctx.instances.packets;
  const f = pid => pk.find(p => p.pid === pid).fields;
  assert.deepEqual({ ...f('4') }, { battery_capacity_mah: '0x7d0', deep_sleep_time_seconds: '0x708' }, 'no power preset identified: the stored power packet stays');
  assert.equal(f('32').rotation, '0x2', 'rotation kept');
  assert.equal(Number(f('33').led_flags), 0x11, 'LED button-press bit kept, the rest from the preset');
  assert.equal(Number(f('41').flags), 0x1, 'buzzer button-press bit kept off');
  // Stored indexes that name a board with another chip: no rebuild offered.
  const other = makeWorld({ packets: old('0x1'), page });
  await other.api.tbMigrateIfNeeded();
  assert.notEqual(other.asked[0] && other.asked[0].ok, 'Use the current preset (recommended)');
  assert.equal(other.ctx.selected, undefined);
});

test('Low: a previous device\'s NEEDS_MIGRATION does not carry over to a device without READ_IDENT', async () => {
  const w = makeWorld({ packets: carried() });
  w.ctx.bleLib.deviceNeedsMigration = true;
  await vm.runInContext('tbRefreshIdent()', w.ctx);
  assert.equal(w.ctx.bleLib.deviceNeedsMigration, false);
});

test('an update that erased the settings sets the display up again on the installer\'s close click', async () => {
  const sys = [{ uid: 's', pid: '1', fields: { ic_type: '0x2' } }];
  const world = (firmware, backupName) => {
    const ids = {};
    const calls = [];
    const w = makeWorld({ packets: sys, firmware, page: {
      setMode: m => calls.push('mode:' + m), showScreen: s => calls.push('screen:' + s),
      startSimpleAutoInstall: async () => { calls.push('setup'); }
    } });
    w.ctx.document.getElementById = id => (ids[id] = ids[id] || { hidden: false, textContent: '' });
    vm.runInContext("tbMode = 'update'; tbInstallGeneration = 'v3';", w.ctx);
    if (backupName) vm.runInContext(`tbLastBackup = { bytes: new Uint8Array(4), meta: { name: '${backupName}' } }`, w.ctx);
    vm.runInContext("tbRestoreConfig = async b => { __restored.push(b.meta.name, ids.tbDoneTitle.textContent, ids.tbDoneAgainBtn.hidden); return __restoreResult; }", Object.assign(w.ctx, { __restored: calls, __restoreResult: 'done', ids }));
    return { w, ids, calls, plan: () => vm.runInContext('tbPlanReconfigAfterUpdate()', w.ctx), run: () => vm.runInContext('tbReconfigureAfterUpdate()', w.ctx) };
  };

  // 2.x to 3.x on an ESP32 with no backup: the setup flow, as after a first install.
  const fresh = world('2.27.0');
  assert.equal(fresh.plan(), 'setup');
  vm.runInContext('tbRenderUpdateRestoreStep()', fresh.w.ctx);
  assert.match(fresh.ids.tbDoneText.textContent, /Press Continue in the installer and choose the display to set it up again/);
  assert.equal(await fresh.run(), true);
  assert.deepEqual(fresh.calls, ['mode:setup', 'screen:settings', 'setup']);
  assert.equal(await fresh.run(), false, 'once');

  // With this display's backup: connect and restore it.
  const saved = world('2.27.0', 'OD123456');
  assert.equal(saved.plan(), 'restore');
  vm.runInContext('tbRenderUpdateRestoreStep()', saved.w.ctx);
  assert.match(saved.ids.tbDoneText.textContent, /the saved settings are restored/);
  assert.equal(await saved.run(), true);
  assert.equal(vm.runInContext('tbUpdatedName', saved.w.ctx), 'OD123456', 'the reconnect is filtered to the updated display');
  assert.deepEqual(saved.calls, ['OD123456', 'Restoring the settings', true], 'while restoring: its own title, no buttons');
  assert.equal(saved.ids.tbDoneTitle.textContent, 'Firmware updated');
  assert.equal(saved.ids.tbDoneAgainBtn.hidden, false);
  assert.equal(saved.ids.tbDoneRestoreBtn.hidden, true);
  assert.match(saved.ids.tbDoneText.textContent, /installed and the saved settings are restored/);

  // The device list cancelled: the done screen keeps its Restore button.
  const cancelled = world('2.27.0', 'OD123456');
  cancelled.w.ctx.__restoreResult = 'cancelled';
  cancelled.plan();
  vm.runInContext('tbRenderUpdateRestoreStep()', cancelled.w.ctx);
  await cancelled.run();
  assert.equal(cancelled.ids.tbDoneRestoreBtn.hidden, false);
  assert.match(cancelled.ids.tbDoneText.textContent, /Connect to restore the saved ones/);

  // Another display's backup does not count; 3.x to 3.x on an ESP32 keeps the settings: nothing to do.
  assert.equal(world('2.27.0', 'OD999999').plan(), 'setup');
  const keep = world('3.2.0');
  assert.equal(keep.plan(), null);
  assert.equal(await keep.run(), false);
  assert.deepEqual(keep.calls, []);
});

test('the Toolbox page hands the installer\'s close click to the reconfigure after an erasing update', () => {
  const page = fs.readFileSync(path.join(ROOT, 'firmware', 'toolbox', 'index.html'), 'utf8');
  assert.match(page, /if \(!installSkipped && typeof tbPlanReconfigAfterUpdate === 'function'\) tbPlanReconfigAfterUpdate\(\);\s*showDone\('update'\);/);
  assert.match(page, /if \(tbMode === 'setup'\) return tbInstalledName \|\| updated \|\| null;\s*return tbMode === 'update' \? updated \|\| null : null;/, 'the reconnect after an update is filtered');
  assert.match(page, /tester\.textContent = 'Test it in the BLE Tester';[\s\S]{0,120}tester\.href = displayTesterUrlForDevice\(\);/, 'the BLE Tester link names the display');
  assert.match(page, /toolboxDeviceName\(\)\.trim\(\) \|\| \(typeof tbUpdatedName !== 'undefined' && tbUpdatedName\)/);
  assert.match(page, /function tbContinueSetup\(\) \{\s*if \(typeof tbReconfigAfterUpdate !== 'undefined' && tbReconfigAfterUpdate && toolboxCanUseBluetooth\(\)\) \{\s*tbReconfigureAfterUpdate\(\);/);
});
