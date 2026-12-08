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
  assert.match(page, /#tbSharedEditBtn, #toolboxStart \.tb-other, #tbStartBleOption \{ display: none !important; \}/);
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
  const SIZES = { 1: 22, 2: 22, 0xae: null };
  const ctx = {
    window: {}, console, Uint8Array,   // one realm: parseBackup checks instanceof Uint8Array
    document: { getElementById: id => { if (!els.has(id)) els.set(id, el()); return els.get(id); } },
    tbSharedConfig: null, rbRestored: false, instances: { packets: [] }, editorBaseline: null, tbDeviceFromLink: false,
    parseValueToNumber: Number,
    parseRawBytes(bytes) {
      const w = V3.walkConfig(bytes, id => (id in SIZES ? SIZES[id] : null));
      if (!w.ok) throw new Error(w.error);
      ctx.instances.packets = w.packets.map(p => {
        const body = V3.hexToBytes(p.body);
        return { pid: String(p.id), fields: p.id === 1 ? { ic_type: String(body[0] | (body[1] << 8)) } : {} };
      });
    },
    presetSelectionFromConfig: () => null, applySimpleSelection() {}, renderSharedCard() {}, updateStartScreen() {}, updateSimpleConfigStatus() {}
  };
  ctx.window.OpenDisplayV3 = V3;
  vm.createContext(ctx);
  vm.runInContext(src, ctx);
  const choose = async text => {
    const buf = Buffer.from(text);
    await ctx.rbChooseFile({ arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.length) });
    return els.get('rbRestoreStatus').textContent;
  };
  return { ctx, choose };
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
