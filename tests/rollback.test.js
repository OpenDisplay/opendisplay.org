// The 2.x rollback page (httpdocs/firmware/rollback/): a frozen copy of the last 2.x Toolbox that
// installs firmware 2.27.1 on ESP32 boards and can write back the settings file saved before the
// 3.x upgrade. Checks its files and the settings-file checks; the page itself is not loaded.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const vm = require('node:vm');
const V3 = require('../httpdocs/js/od-v3.js');

const DIR = path.join(__dirname, '..', 'httpdocs', 'firmware', 'rollback');
const page = fs.readFileSync(path.join(DIR, 'index.html'), 'utf8');
const presets = JSON.parse(fs.readFileSync(path.join(DIR, 'simple-config-presets.json'), 'utf8'));

test('rollback: ESP32 boards only, each with its own preset index and a bundled 2.27.1 image', () => {
  const boards = presets.driverBoards;
  assert.ok(boards.length > 0);
  const seen = new Set();
  for (const b of boards) {
    assert.equal(b.installConfig.type, 'esp32', b.id + ' is ESP32');
    assert.ok(Number.isInteger(Number(b.index)) && Number(b.index) > 0, b.id + ' keeps its 2.x preset index');
    assert.ok(!seen.has(b.index), 'index ' + b.index + ' once'); seen.add(b.index);
    // tbSameOriginUrl strips this prefix, so the manifest is read from rollback/bin/.
    const rel = b.installConfig.manifest.replace(/^https:\/\/opendisplay\.org\/firmware\/toolbox\//, '');
    assert.match(rel, /^bin\/[\w-]+_full\.json$/, b.id);
    const m = JSON.parse(fs.readFileSync(path.join(DIR, rel), 'utf8'));
    assert.equal(m.version, '2.27.1', rel);
    for (const part of m.builds[0].parts) assert.ok(fs.existsSync(path.join(DIR, 'bin', part.path)), part.path);
  }
  assert.equal(JSON.parse(fs.readFileSync(path.join(DIR, 'bin', 'firmware-version.json'), 'utf8')).tag, '2.27.1');
});

test('rollback: the vendored 2.27.1 images match their release checksums', () => {
  const sums = fs.readFileSync(path.join(DIR, 'bin', 'SHA256SUMS'), 'utf8').trim().split('\n').map(l => l.split(/\s+/));
  const bins = fs.readdirSync(path.join(DIR, 'bin')).filter(f => f.endsWith('.bin')).sort();
  assert.deepEqual(sums.map(s => s[1]).sort(), bins);
  for (const [hash, name] of sums) {
    assert.equal(crypto.createHash('sha256').update(fs.readFileSync(path.join(DIR, 'bin', name))).digest('hex'), hash, name);
  }
});

test('rollback: the warning says testing only, asks for 3.x reports and excludes nRF52840', () => {
  assert.match(page, /<strong>For testing only\.<\/strong>/);
  assert.match(page, /Having a problem with firmware 3\.x\?<\/strong> Please report it/);
  assert.match(page, /href="https:\/\/github\.com\/OpenDisplay\/Firmware_Unified\/issues"/);
  assert.match(page, /<strong>Rollback does not work for nRF52840 boards<\/strong>/);
  assert.match(page, /<meta name="robots" content="noindex">/);
  assert.match(page, /document\.title = 'Roll back to firmware 2\.x · OpenDisplay';/);
  assert.match(page, /#tbSharedEditBtn, #toolboxStart \.tb-other \{ display: none !important; \}/);
});

test('rollback: setup only, the bundled firmware only, its own 2.x BLE library and schema', () => {
  assert.match(page, /function initialToolboxMode\(\) \{\s*return 'setup';/);
  assert.match(page, /function tbProxyAvailable\(\) \{\s*return Promise\.resolve\(false\);/);
  assert.match(page, /function tbReleases\(repo\) \{\s*return Promise\.resolve\(null\);/);
  assert.match(page, /<script src="js\/ble-common\.js"><\/script>/);
  assert.doesNotMatch(page, /src="\/js\/ble-common\.js"/);
  for (const f of ['config.yaml', 'js/ble-common.js', 'js/install-button.js']) assert.ok(fs.existsSync(path.join(DIR, f)), f);
  // The restored file keeps its key; only a shared link gets a new one.
  assert.match(page, /if \(sec && configEncryptionEnabled\(\) && !rbRestored\) sec\.fields\.encryption_key = tbRandomKeyHex\(\);/);
});

// The page's settings-file block, run with stand-ins for the Toolbox functions it calls.
function rollbackWorld() {
  const src = page.match(/<script>\n(\/\/ Rollback: the settings file[\s\S]*?)<\/script>/)[1];
  const els = new Map();
  const el = () => ({ textContent: '', className: '', hidden: false, value: '', onclick: null, onchange: null, files: null, querySelector() { return el(); } });
  // The board list on the parts screen: one option per ESP32 board.
  const boardOptions = [{ value: '', disabled: false }].concat(presets.driverBoards.map(b => ({ value: b.id, disabled: false })));
  els.set('driverBoardSelect', Object.assign(el(), { options: boardOptions }));
  const applied = [];
  const bodyClasses = new Set();
  const SIZES = { 1: 22, 2: 22, 32: 6, 0xae: null };
  const ctx = {
    window: {}, console, Uint8Array,   // one realm: parseBackup checks instanceof Uint8Array
    document: {
      getElementById: id => { if (!els.has(id)) els.set(id, el()); return els.get(id); },
      body: { classList: { toggle: (c, on) => (on ? bodyClasses.add(c) : bodyClasses.delete(c)) } }
    },
    tbSharedConfig: null, rbRestored: false, rbBoardHint: '', instances: { packets: [] }, editorBaseline: null, tbDeviceFromLink: false,
    simpleConfigPresets: presets, schema: {},
    parseValueToNumber: Number,
    parseRawBytes(bytes) {
      const w = V3.walkConfig(bytes, id => (id in SIZES ? SIZES[id] : null));
      if (!w.ok) throw new Error(w.error);
      ctx.instances.packets = w.packets.map(p => {
        const body = V3.hexToBytes(p.body);
        // Stand-in layouts: 0x01 starts with ic_type; 0x20 here carries reset, busy, dc, cs, data, clk pins.
        if (p.id === 1) return { pid: '1', fields: { ic_type: String(body[0] | (body[1] << 8)) } };
        if (p.id === 32) return { pid: '32', fields: { reset_pin: body[0], busy_pin: body[1], dc_pin: body[2], cs_pin: body[3], data_pin: body[4], clk_pin: body[5] } };
        return { pid: String(p.id), fields: {} };
      });
    },
    presetSelectionFromConfig: () => null, applySimpleSelection: t => applied.push(t.driverBoardId),
    renderSharedCard() {}, updateStartScreen() {}, updateSimpleConfigStatus() {}
  };
  ctx.window.OpenDisplayV3 = V3;
  vm.createContext(ctx);
  vm.runInContext(src, ctx);
  const choose = async text => {
    const buf = Buffer.from(text);
    await ctx.rbChooseFile({ arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.length) });
    return els.get('rbRestoreStatus').textContent;
  };
  return { ctx, choose, applied, bodyClasses, boardOptions };
}
const sys = ic => { const b = new Uint8Array(22); b[0] = ic; return { type: 1, body: b }; };
// A config file: [length LE][version 1] then [number][id][body] per packet (0xAE+ length-prefixed), then the CRC.
function config(packets) {
  const out = [0, 0, 1];
  packets.forEach((p, n) => {
    out.push(n, p.type);
    if (p.type >= 0xae) out.push(p.body.length & 0xff, p.body.length >> 8);
    out.push(...p.body);
  });
  const total = out.length + 2;
  out[0] = total & 0xff; out[1] = total >> 8;
  const b = Uint8Array.from([...out, 0, 0]);
  const crc = V3.outerCrc(b);
  b[b.length - 2] = crc & 0xff; b[b.length - 1] = crc >> 8;
  return b;
}
const backup = (packets, firmware) => V3.makeBackup(config(packets), { name: 'OD505CD8', firmware });

test('rollback: the settings file saved on 2.x for an ESP32 is taken, with its key', async () => {
  const w = rollbackWorld();
  const status = await w.choose(backup([sys(2)], '2.27.0'));
  assert.equal(w.ctx.rbRestored, true);
  assert.ok(w.ctx.tbSharedConfig instanceof Uint8Array);
  assert.match(status, /written back after the install/);
});

test('rollback: settings from firmware 3.x, with 3.x data, or for nRF52840 are refused', async () => {
  const v3 = rollbackWorld();
  assert.match(await v3.choose(backup([sys(2)], '3.3.2')), /saved on firmware 3\.3\.2/);
  assert.equal(v3.ctx.tbSharedConfig, null);
  const drive = rollbackWorld();
  assert.match(await drive.choose(backup([sys(2), { type: 0xae, body: new Uint8Array(4) }], '')), /firmware 3\.x data|can’t be read/);
  assert.equal(drive.ctx.rbRestored, false);
  const nrf = rollbackWorld();
  assert.match(await nrf.choose(backup([sys(1)], '2.27.0')), /nRF52840 boards stay on firmware 3\.x/);
  assert.equal(nrf.ctx.tbSharedConfig, null);
  const junk = rollbackWorld();
  assert.match(await junk.choose('{"hello":1}'), /not an OpenDisplay config backup/);
});

// A 2.x config set up without the wizard: no preset numbers, but the chip and display pins.
const pinsOf = id => {
  const b = presets.driverBoards.find(x => x.id === id);
  return Uint8Array.from(['reset', 'busy', 'dc', 'cs', 'data', 'clk'].map(k => Number(b.displayPins[k])));
};
const s3 = () => sys(2);

test('rollback: a file without preset numbers is matched to its board by chip and pins', async () => {
  const e1003 = rollbackWorld();
  assert.match(await e1003.choose(backup([s3(), { type: 32, body: pinsOf('reterminal-e1003') }], '2.27.0')), /written back after the install\.$/);
  assert.equal(e1003.ctx.tbDeviceFromLink, true, 'no hardware to choose');
  assert.deepEqual(e1003.applied, ['reterminal-e1003']);
  assert.match(e1003.ctx.rbBoardHint, /^Seeed reTerminal E1003\b[^,]*$/);
  // E1001 and E1002 share their pins and their firmware image: either is fine, both are named.
  const e1001 = rollbackWorld();
  await e1001.choose(backup([s3(), { type: 32, body: pinsOf('reterminal-e1001') }], '2.27.0'));
  assert.equal(e1001.ctx.tbDeviceFromLink, true);
  assert.match(e1001.ctx.rbBoardHint, /reTerminal E1001.* or .*reTerminal E1002/);
});

test('rollback: when the file fits boards with different firmware, only the board is asked, from those that fit', async () => {
  const w = rollbackWorld();
  assert.match(await w.choose(backup([s3()], '2.27.0')), /Choose the board on the next step/);
  assert.equal(w.ctx.tbDeviceFromLink, false);
  assert.ok(w.bodyClasses.has('rb-restoring'), 'display and power are hidden');
  const open = w.boardOptions.filter(o => o.value && !o.disabled).map(o => o.value);
  assert.ok(open.includes('reterminal-e1003') && open.includes('reterminal-sticky'));
  assert.ok(!open.includes('esp32c3-xiao'), 'another chip is not offered');
  w.ctx.rbClear();
  assert.ok(!w.bodyClasses.has('rb-restoring'));
  assert.ok(w.boardOptions.every(o => !o.disabled));
});

test('rollback: the device cards are ESP32 boards of this page, with their pictures', () => {
  const ble = fs.readFileSync(path.join(DIR, 'js', 'ble-common.js'), 'utf8');
  const cards = [...page.match(/const TOOLBOX_PRESET_CARDS = \[([\s\S]*?)\n\];/)[1].matchAll(/stem: '([^']+)'.*?img: '([^']+)'/g)];
  assert.ok(cards.length >= 5);
  for (const [, stem, img] of cards) {
    const m = ble.match(new RegExp("stem: '" + stem + "'[^\\n]*driverBoardId: '([^']+)'"));
    assert.ok(m, stem + ' has a preset');
    assert.ok(presets.driverBoards.some(b => b.id === m[1]), stem + ' -> ' + m[1] + ' is an ESP32 board here');
    assert.ok(fs.existsSync(path.join(DIR, img)), img);
  }
});

test('rollback: change the settings of a display on 2.x; a display on 3.x is sent to the Toolbox', () => {
  assert.match(page, /<div class="tb-start__option" id="tbStartBleOption">/);
  assert.match(page, /'Change the settings of a display on 2\.x'/);
  assert.match(page, /if \(parseInt\(tbFirmwareVersion, 10\) >= 3\) \{[\s\S]{0,200}bleLib\.disconnect\(\);[\s\S]{0,120}Change its settings in the Toolbox/);
  assert.match(page, /btn\.disabled = !b\.driverBoard \|\| \(tbMode !== 'update' && !rbRestored && \(!b\.display \|\| !b\.power\)\);/);
  assert.match(page, /showScreen\(tbDeviceFromLink \? 'firmware' : rbRestored \? 'parts' : 'device'\);/);
  assert.match(V3.configWriteBlock('v2'), /opendisplay\.org\/firmware\/rollback\//);
});

test('rollback: a board with its own wiring is matched by chip when that chip has one firmware', async () => {
  const own = Uint8Array.from([2, 21, 22, 3, 4, 5]); // no preset has these display pins
  const c6 = rollbackWorld();
  assert.match(await c6.choose(backup([sys(4), { type: 32, body: own }], '2.27.0')), /written back after the install\.$/);
  assert.equal(c6.ctx.tbDeviceFromLink, true, 'every ESP32-C6 board takes the same firmware');
  assert.deepEqual(c6.applied, ['esp32c6-xiao']);
  assert.equal(c6.ctx.rbBoardHint, 'Your ESP32-C6 board');
  // ESP32-C3 boards come with 4 MB and 16 MB flash: ask, from the C3 boards only.
  const c3 = rollbackWorld();
  assert.match(await c3.choose(backup([sys(3), { type: 32, body: own }], '2.27.0')), /Choose the board on the next step/);
  const open = c3.boardOptions.filter(o => o.value && !o.disabled).map(o => o.value).sort();
  assert.deepEqual(open, ['esp32c3-xiao', 'x4', 'xiao-75-c3']);
});

test('rollback: a restored file is written back byte for byte, not rebuilt by the editor', async () => {
  const m = /\nasync function writeConfigToDevice\(\) \{[\s\S]*?\n\}\n/.exec(page);
  assert.ok(m, 'writeConfigToDevice');
  const written = [];
  const file = Uint8Array.from([7, 0, 1, 0, 0x50, 0xaa, 0xbb]);   // what the editor would drop
  const ctx = {
    Uint8Array, Array, Error,
    bleLib: { isConnected: true, writeConfig: async b => written.push(Array.from(b)), delay: async () => {} },
    addLog() {}, isAuthError: () => false,
    collectPacketBytes: () => { throw new Error('rebuilt'); },
    rbRestored: true, tbSharedConfig: file
  };
  vm.createContext(ctx);
  vm.runInContext(m[0], ctx);
  await vm.runInContext('writeConfigToDevice()', ctx);
  assert.deepEqual(written, [Array.from(file)]);
  // Without a file (the Bluetooth editor), the editor's bytes are written.
  ctx.rbRestored = false;
  ctx.collectPacketBytes = () => [1, 2, 3];
  await vm.runInContext('writeConfigToDevice()', ctx);
  assert.deepEqual(written[1], [1, 2, 3]);
});

test('rollback: a file chosen before the page has loaded is not refused as broken', async () => {
  const w = rollbackWorld();
  w.ctx.schema = null;
  assert.match(await w.choose(backup([sys(2)], '2.27.0')), /still loading/);
});

test('rollback: a dump from any ESP32 board ends in its own firmware, chosen or offered', async () => {
  for (const b of presets.driverBoards) {
    const w = rollbackWorld();
    const ic = Number(b.systemConfig.ic_type);
    const body = b.displayPins ? pinsOf(b.id) : null;
    const status = await w.choose(backup(body ? [sys(ic), { type: 32, body }] : [sys(ic)], '2.27.0'));
    assert.match(status, /written back after the install/, b.id);
    if (w.ctx.tbDeviceFromLink) {
      const chosen = presets.driverBoards.find(x => x.id === w.applied[0]);
      assert.equal(chosen.installConfig.manifest, b.installConfig.manifest, b.id + ' gets its own firmware');
    } else {
      assert.ok(w.boardOptions.some(o => o.value === b.id && !o.disabled), b.id + ' can be chosen');
    }
  }
});
