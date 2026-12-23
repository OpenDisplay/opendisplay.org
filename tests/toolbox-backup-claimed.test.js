// Settings files of claimed firmware 3 displays. A claimed display answers a config read with its
// own key in 0x27 under the CRC of the form it stores, and adds a missing 0x27 without correcting
// the length (Firmware_Unified docs/SECURITY_V3.md § 10.2, § 10.3; the model is od-sec2-policy.js).
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const V3 = require('../httpdocs/js/od-v3.js');
const P = require('../httpdocs/js/od-sec2-policy.js');
const { makeToolbox, schemaOf, cut, storageSource } = require('./helpers/toolbox-compose.js');

const ROOT = path.join(__dirname, '..', 'httpdocs');
const vectors = require('./fixtures/sec2_vectors.json').V11_config_at_rest;
const presets = require('../httpdocs/js/od-simple-presets.js').toToolboxPresets(
  JSON.parse(fs.readFileSync(path.join(ROOT, 'firmware', 'toolbox', 'simple_config_presets.json'), 'utf8')), schemaOf());
const legacySize = id => {
  const def = schemaOf().packet_types[id];
  return def ? def.fields.reduce((n, f) => n + Number(f.size), 0) : null;
};
const of = (list, id) => list.find(x => x.id === id);
const plain = makeToolbox({ presets, driveDb: V3.buildDriveDb({ presets }) })
  .compose(of(presets.driverBoards, 'reterminal-e1001'), of(presets.displays, 'ep75-800x480'), of(presets.powerOptions, 'battery-2000')).bytes;

const kDev = new Uint8Array(16).fill(0xc3), kV1 = new Uint8Array(16).fill(0x5a);
const blob = (packets, length) => P.buildBlob(packets, { header: Uint8Array.of(length & 0xff, length >> 8) });
/** `config` with a 0x27 that has encryption off, or on with `key`. */
function with27(key, config = plain) {
  const body = new Uint8Array(64);
  if (key) { body[0] = 1; body.set(key, 1); }
  return blob([...P.walk(config).packets, { number: 0, type: 0x27, body }], config.length + 66);
}
/** What a claimed display sends once `config` was written to it. */
function claimedRead(config) {
  const storedConfig = P.buildBlob([{ number: 0, type: 0x27, body: P.sec27AtRest(new Uint8Array(64), { kV1 }) }]);
  return P.deviceReadView(P.deviceStoreAfterWrite(config, { kV1, storedConfig }), { kDev });
}
const save = (config, firmware = '3.4.0') => V3.makeBackup(config, { name: 'OD123456', firmware, target: 'esp32' });
const flip = (config, at) => { const b = Uint8Array.from(config); b[at] ^= 0x10; return b; };

const READS = {
  'claimed, the setup wrote 0x27': claimedRead(with27()),
  'claimed, the display added 0x27': claimedRead(plain),
  'claimed, written without a length': claimedRead(blob(P.walk(plain).packets, 0)),
  'not claimed, written without a length': blob(P.walk(plain).packets, 0)
};
for (const [name, config] of Object.entries(READS)) {
  test('a settings file can be read again: ' + name, () => {
    const parsed = V3.parseBackup(save(config), legacySize);
    assert.equal(parsed.error, undefined);
    assert.deepEqual(parsed.bytes, config);
  });
}

test('a settings file can be read again: every read image of the shared SEC2 vectors', () => {
  for (const c of vectors.filter(v => v.read_image_frame)) {
    const config = V3.hexToBytes(c.read_image_frame).subarray(6);
    assert.equal(V3.parseBackup(save(config), legacySize).error, undefined, c.case);
  }
});

test('a damaged settings file is still refused', () => {
  assert.equal(V3.parseBackup(save(with27()), legacySize).ok, true);
  assert.match(V3.parseBackup(save(flip(with27(), 9)), legacySize).error, /CRC/);
  assert.equal(V3.parseBackup(save(with27(kDev), '2.27.1'), legacySize).ok, true);
  assert.match(V3.parseBackup(save(flip(with27(kDev), 9), '2.27.1'), legacySize).error, /CRC/, '2.x sends what it stores');

  const claimed = READS['claimed, the setup wrote 0x27'];
  assert.match(V3.parseBackup(save(flip(claimed, 4)), legacySize).error, /CRC/, 'an unknown packet type');
  for (const n of [1, 30, 66, 200]) {
    const file = JSON.parse(save(claimed));
    file.config = file.config.slice(0, -2 * n);
    assert.equal(V3.parseBackup(file, legacySize).ok, false, n + ' bytes missing');
    assert.equal(V3.parseBackup(claimed.subarray(0, -n), legacySize).ok, false, n + ' bytes missing from a .bin');
  }
});

/** The page with a connected display, claimed with kDev or not claimed. */
function world({ claimed = true } = {}) {
  const writes = [], flashes = [], questions = [], session = { status: { claimed }, key: claimed ? V3.bytesToHex(kDev) : null };
  const element = () => ({ hidden: false, textContent: '', innerHTML: '', value: '', dataset: {}, options: [], selectedOptions: [], appendChild() {}, setAttribute() {} });
  const elements = new Map();
  const ctx = {
    OpenDisplayV3: V3, OpenDisplaySlideshow: require('../httpdocs/js/od-slideshow.js'), TextEncoder, TextDecoder, Uint8Array, URL,
    console: { log() {}, warn() {}, error() {} }, setTimeout, clearTimeout, fetch: async () => ({ ok: false }),
    document: { readyState: 'complete', addEventListener() {}, body: element(), createElement: element,
      getElementById(id) { if (!elements.has(id)) elements.set(id, element()); return elements.get(id); } },
    schema: schemaOf(), instances: { packets: [] }, simpleConfigPresets: presets, simpleConfigSelections: { driverBoard: null, display: null, power: null },
    OpenDisplaySec2Policy: P, TbSec2: { _state: () => ({ link: { mode: 'sec2', session } }) }, ensureAuthenticatedOnDemand: async () => {},
    tbMode: 'setup', tbScreen: 'home', tbFirmwareVersion: '3.4.0', tbSharedSlideshow: null, tbSlideshowInfo: undefined,
    toolboxDeviceName: () => 'OD123456', isAuthError: () => false, addLog() {}, tbFlash: m => flashes.push(m),
    renderBuilderFromInstances() {}, renderEditor() {}, editorMarkClean() {}, renderDeviceHome() {},
    bleLib: {
      isConnected: true, delay: async () => {}, untilAnswering: async () => {}, readIdent: async () => null,
      writeConfig: async b => { writes.push(Uint8Array.from(b)); },
      readConfig: cb => cb(claimedRead(writes.at(-1)), null)
    }
  };
  vm.createContext(ctx);
  vm.runInContext(storageSource() + '\n' + ['parseRawBytes', 'collectPacketBytes', 'tbSlideshowPackets', 'comparePacketInstancesById', 'parseSizeToken',
    'parseValueToNumber', 'parseValueToBytes', 'numToBytesLE', 'crc16ccitt', 'crc16ccittOpenDisplayOuter', 'bytesToHex', 'hexPad'].map(cut).join('\n')
    + '\n' + fs.readFileSync(path.join(ROOT, 'js', 'toolbox-v3.js'), 'utf8'), ctx);
  ctx.tbAskMigration = async question => { questions.push(question); return { ok: true }; };
  const { writeConfig } = ctx.bleLib;
  if (claimed) ctx.bleLib.writeConfig = async b => {
    const answer = P.deviceWriteVerdict(b, { claimed, kDev });
    if (!answer.accept) throw new Error(answer.reason);
    await writeConfig(b);
  };
  return { ctx, writes, flashes, questions, session };
}

test('restoring the file after a page reload writes the saved settings and keeps the key', async () => {
  const { ctx, writes, flashes } = world();
  for (const name of ['claimed, the setup wrote 0x27', 'claimed, the display added 0x27', 'claimed, written without a length']) {
    writes.length = 0;
    ctx.tbPickFile = async () => ({ arrayBuffer: async () => new TextEncoder().encode(save(READS[name])) });
    assert.equal(await ctx.tbRestoreConfig(null), 'done', flashes.at(-1));
    assert.equal(writes.length, 1);
    assert.equal(writes[0][0] | (writes[0][1] << 8), writes[0].length);
    assert.equal(P.crcOk(writes[0]), true);
    assert.equal(V3.compareConfigs(READS[name], writes[0], legacySize).equal, true);
    assert.deepEqual(P.sec27Of(writes[0]).key, kDev);
  }
});

const KEEPS = 'The display keeps its present key, not the one from the file.';

test('a file with another key is restored too: the display keeps its own key, and the question says so', async () => {
  const other = new Uint8Array(16).fill(0xa1);
  const noDriveData = blob(P.walk(plain).packets.filter(x => !V3.isDrivePid(x.type)), 0);
  for (const [name, config, firmware, title] of [
    ['saved before the key was replaced, or from another display', P.deviceReadView(READS['claimed, the setup wrote 0x27'], { kDev: other }), '3.4.0', 'Restore the saved settings?'],
    ['saved with firmware 2.x', with27(other, noDriveData), '2.27.1', 'Restore and update the settings']
  ]) {
    const { ctx, writes, flashes, questions } = world();
    ctx.tbPickFile = async () => ({ arrayBuffer: async () => new TextEncoder().encode(save(config, firmware)) });
    assert.equal(await ctx.tbRestoreConfig(null), 'done', name + ': ' + flashes.at(-1));
    assert.deepEqual(questions.map(q => q.title), [title], name);
    assert.ok(questions[0].lines.includes(KEEPS), name);
    assert.equal(writes.length, 1);
    assert.deepEqual(P.sec27Of(writes[0]).key, new Uint8Array(16), name);
    const rest = c => P.walk(c).packets.filter(x => ![0x20, 0x27].includes(x.type)).map(x => x.type + ':' + V3.bytesToHex(x.body));   // 0x20: the update may change it
    for (const packet of rest(config)) assert.ok(rest(writes[0]).includes(packet), name + ': ' + packet);
  }

  for (const [claimed, key] of [[true, kDev], [false, other]]) {   // its own key; not claimed: toolbox-sec2.js empties the key before the write
    const { ctx, writes, flashes, questions } = world({ claimed });
    ctx.tbPickFile = async () => ({ arrayBuffer: async () => new TextEncoder().encode(save(with27(key))) });
    assert.equal(await ctx.tbRestoreConfig(null), 'done', flashes.at(-1));
    assert.equal(questions[0].lines.includes(KEEPS), false);
    assert.deepEqual(P.sec27Of(writes[0]).key, key);
  }
});

test('a display that was connected without its key is unlocked before the page compares the keys', async () => {
  for (const [key, keeps] of [[kDev, false], [new Uint8Array(16).fill(0xa1), true]]) {
    const { ctx, writes, flashes, questions, session } = world();
    ctx.tbPickFile = async () => ({ arrayBuffer: async () => new TextEncoder().encode(save(with27(key))) });
    session.key = null;
    ctx.ensureAuthenticatedOnDemand = async () => { session.key = V3.bytesToHex(kDev); };
    assert.equal(await ctx.tbRestoreConfig(null), 'done', flashes.at(-1));
    assert.equal(questions[0].lines.includes(KEEPS), keeps);

    questions.length = writes.length = 0;
    ctx.ensureAuthenticatedOnDemand = async () => { throw new Error('No key was entered.'); };
    await assert.rejects(ctx.tbRestoreConfig(null), { message: 'No key was entered.' });
    assert.deepEqual([questions.length, writes.length], [0, 0]);
  }
});
