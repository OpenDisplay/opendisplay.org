// OpenDisplay standard (protocol 2.9 / structs 2.15, decided 2026-12-01): the website's client
// side. Frame-layout validity (§ 11.5), the firmware that honours a layout (§ 11.3), GRAY4 (§ 11.6),
// third-party firmware (§ 11.7), and the uploader protocol fixes (§ 11.2): READ_IDENT, config read,
// timeouts, END 00 72 00, the uncompressed retry. Host-tested only: no Bluetooth here.
'use strict';
const test = require('node:test');
const { mock } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const FL = require('../httpdocs/js/od-frame-layout.js');
const V3 = require('../httpdocs/js/od-v3.js');

const ROOT = path.join(__dirname, '..', 'httpdocs');
// Timers go through globalThis so node:test's mock.timers reaches the code under test.
const ctx = { window: {}, console, navigator: {}, document: {}, crypto: globalThis.crypto,
  setTimeout: (...a) => globalThis.setTimeout(...a), clearTimeout: (...a) => globalThis.clearTimeout(...a) };
vm.createContext(ctx);
vm.runInContext(fs.readFileSync(path.join(ROOT, 'js', 'pako.js'), 'utf8'), ctx);
vm.runInContext(fs.readFileSync(path.join(ROOT, 'js', 'ble-common.js'), 'utf8') + ';this.OD = OpenDisplayBLE;', ctx);

function ble() {
  const b = new ctx.OD({});
  b.log = () => {};
  b.setStatus = () => {};
  b.isConnected = true;
  return b;
}
const hexBytes = h => Uint8Array.from(h.match(/../g).map(x => parseInt(x, 16)));

// ---- § 11.5 frame layout validity -------------------------------------------------------
test('§ 11.5: the four layout mismatches are refused before anything is sent', () => {
  const size = (l, scheme, w, h) => FL.frameSize(FL.fromFields(l), scheme, w, h);
  // INTERLEAVE: the part width must make whole bytes at 2 bits (multiple of 4).
  assert.throws(() => size({ row_order: 2 }, 3, 10, 4), /INTERLEAVE needs a part width that is a multiple of 4/);
  assert.equal(size({ row_order: 2 }, 3, 12, 4), 12);
  // No NIBBLE + INTERLEAVE.
  assert.throws(() => size({ row_order: 2, pixel_pack: 1 }, 3, 12, 4), /INTERLEAVE cannot be combined with pixel_pack NIBBLE/);
  // COLUMN_MAJOR needs byte-aligned rows.
  assert.throws(() => size({ frame_scan: 1 }, 0, 13, 4), /COLUMN_MAJOR needs rows that end on a byte boundary/);
  assert.throws(() => size({ frame_scan: 1 }, 3, 10, 4), /COLUMN_MAJOR/);
  assert.equal(size({ frame_scan: 1 }, 0, 16, 4), 8);
  // HALVES: stride below the width, and aligned at the cell size.
  assert.throws(() => size({ frame_split: 1, part_width: 8, part_stride: 16 }, 0, 16, 2), /part_stride 16 must be less than the panel width 16/);
  assert.throws(() => size({ frame_split: 1, part_width: 8, part_stride: 24 }, 0, 16, 2), /less than the panel width/);
  assert.equal(size({ frame_split: 1, part_width: 16, part_stride: 8 }, 0, 20, 4), 2 * 2 * 4);
  // NIBBLE cells are 4 bits: a stride of 2 pixels is a byte, a stride of 1 is not.
  assert.throws(() => size({ frame_split: 1, pixel_pack: 1, part_width: 4, part_stride: 1 }, 3, 8, 2), /part_stride 1 at 4 bits/);
  assert.equal(size({ frame_split: 1, pixel_pack: 1, part_width: 4, part_stride: 2 }, 3, 8, 2), 2 * 2 * 2);
});

test('§ 11.5: every Firmware_Unified vector is still a valid layout', () => {
  const vectors = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'frame_layout_vectors.json'), 'utf8'));
  for (const c of vectors.cases) {
    assert.doesNotThrow(() => FL.frameSize(FL.fromFields(c.layout), c.scheme, c.width, c.height), c.label);
  }
});

test('§ 11.3: which firmware honours the layout (IDENT proto_minor >= 9, or fw_target 0x01-0x06 with 3.2+)', () => {
  const id = (protoMinor, target) => ({ protoMinor, target });
  assert.equal(V3.honoursFrameLayout(id(9, 0x80), null), true, 'a conforming third-party display');
  assert.equal(V3.honoursFrameLayout(id(8, 0x01), { major: 3, minor: 2 }), true);
  assert.equal(V3.honoursFrameLayout(id(8, 0x05), '3.3.1'), true);
  assert.equal(V3.honoursFrameLayout(id(8, 0x01), { major: 3, minor: 1 }), false, '3.0/3.1: not "any 3.x"');
  assert.equal(V3.honoursFrameLayout(id(8, 0x06), { major: 4, minor: 0 }), true, 'Telink');
  assert.equal(V3.honoursFrameLayout(id(8, 0x80), { major: 3, minor: 5 }), false, 'fw_target 0x80: 0x0043 decides nothing');
  assert.equal(V3.honoursFrameLayout(null, { major: 3, minor: 3 }), false, 'no IDENT');
  assert.equal(V3.honoursFrameLayout(id(4, 0x04), null), false, 'no version');
});

// ---- § 7 third-party firmware ------------------------------------------------------------
test('§ 11.7: fw_target decides; byte 16 counts only without IDENT', () => {
  const ident = t => V3.parseReadIdent(Uint8Array.of(0x00, 0x46, 0x09, t, 0x00, 0x00, 0, 0, 0, 0, 0));
  assert.equal(ident(0x80).thirdParty, true);
  assert.equal(ident(0x06).targetName, 'Telink TLSR825x');
  assert.equal(ident(0x06).openDisplayFirmware, true);
  // 0x80 is third-party whatever byte 16 says.
  assert.deepEqual(pick(V3.firmwareKind({ ident: ident(0x80), firmwareFlags: 0 })), [true, false, false]);
  // OpenDisplay firmware: THIRD_PARTY ignored and reported as stale (a copied config).
  const od = V3.firmwareKind({ ident: ident(0x01), firmwareFlags: 0x01 });
  assert.deepEqual(pick(od), [false, false, true]);
  assert.equal(od.staleThirdPartyFlag, true);
  // No IDENT: the flags as read.
  assert.deepEqual(pick(V3.firmwareKind({ ident: null, firmwareFlags: 0x03 })), [true, true, false]);
  assert.deepEqual(pick(V3.firmwareKind({ ident: null, firmwareFlags: 0 })), [false, false, null]);
  function pick(k) { return [k.thirdParty, k.configReadOnly, k.openDisplayFirmware]; }
});

test('§ 11.7: the permission matrix', () => {
  const P = (thirdParty, configReadOnly) => V3.standardPermissions({ thirdParty, configReadOnly });
  const row = p => [p.configWrite, p.presets, p.firmwareUpdate, p.factoryReset];
  assert.deepEqual(row(P(true, true)), [false, false, false, false]);
  assert.deepEqual(row(P(true, false)), [true, false, false, false]);
  assert.equal(P(true, false).warnConfigWrite, true);
  assert.deepEqual(row(P(false, true)), [false, false, true, true]);
  assert.deepEqual(row(P(false, false)), [true, true, true, true]);
});

test('§ 11.7: config.yaml carries firmware_flags at 0x02 byte 16 and a url per manufacturer', () => {
  const jsyaml = require('../httpdocs/js/js-yaml.min.js');
  const doc = jsyaml.load(fs.readFileSync(path.join(ROOT, 'firmware', 'toolbox', 'config.yaml'), 'utf8'));
  const md = doc.ble_proto.packet_types[2];
  let off = 0, at = null, total = 0;
  for (const f of md.fields) { if (f.name === 'firmware_flags') at = off; off += Number(f.size); }
  total = off;
  assert.equal(at, V3.MANUFACTURER_FIRMWARE_FLAGS_OFFSET);
  assert.equal(total, 22, 'ManufacturerData stays 22 bytes');
  const ff = md.fields.find(f => f.name === 'firmware_flags');
  assert.equal(ff.read_only, true);
  assert.equal(ff.bits[0].name, 'third_party');
  assert.equal(ff.bits[1].name, 'config_read_only');
  const ids = md.fields.find(f => f.name === 'manufacturer_id').enum;
  for (const [id, e] of Object.entries(ids)) assert.equal(typeof e.url, 'string', 'manufacturer ' + id + ' has a url field');
  const m = V3.manufacturerInfo(doc.ble_proto, 8);
  assert.equal(m.name, 'paperlesspaper');
  assert.match(m.url, /^https:\/\//);
  assert.equal(V3.manufacturerInfo(doc.ble_proto, 0).url, '');
  assert.equal(V3.manufacturerInfo(doc.ble_proto, 99).label, 'manufacturer 99');
});

test('§ 11.2 MUST 13: byte 16 is written back as read', () => {
  const read = new Uint8Array(22); read[0] = 8; read[16] = 0x03;
  const edited = new Uint8Array(22); edited[0] = 8; edited[3] = 2;
  const out = V3.preserveFirmwareFlags(edited, read);
  assert.equal(out[16], 0x03);
  assert.equal(out[3], 2);
  assert.equal(V3.firmwareFlagsOf([{ id: 2, data: read }]), 0x03);
  assert.equal(V3.firmwareFlagsOf([{ id: 2, data: new Uint8Array(16) }]), 0, 'a short (old) 0x02');
  assert.equal(V3.manufacturerIdOf([{ id: 2, data: read }]), 8);
});

test('§ 11.2 MUST 12: FF 41 02 00 is "read-only", for the Toolbox and for explainNack', async () => {
  const b = ble();
  const r = await new Promise(resolve => {
    b.configWriteState.ackResolve = () => resolve(null);
    b.configWriteState.ackReject = e => resolve(e);
    b.handleConfigWriteNotification(Uint8Array.of(0xff, 0x41, 0x02, 0x00));
  });
  assert.match(r.message, /read-only/);
  assert.equal(r.configReadOnly, true);
  assert.equal(V3.explainNack(Uint8Array.of(0xff, 0x42, 0x02, 0x00)).kind, 'config_read_only');
});

// ---- § 11.6 GRAY4 ----------------------------------------------------------------------------
test('§ 11.6: GRAY4 uses the 0xB1 code_map only with panel_flags bit 2', () => {
  const b = ble();
  const b1 = (flags, map) => ({ packets: [{ id: 0xB1, data: Uint8Array.from([0, flags, 0, 0, 0, 0, 0, ...map, 0]) }] });
  assert.equal(b.extractDriveModes(b1(0x00, [0, 1, 2, 3])).gray4Map, null, 'the BWRY default 00 01 02 03 is not a GRAY4 map');
  assert.deepEqual(Array.from(b.extractDriveModes(b1(0x04, [3, 2, 1, 0])).gray4Map), [3, 2, 1, 0]);
});

// ---- § 11.2 the uploader's protocol -------------------------------------------------------
test('READ_IDENT: FF 46 resolves "no IDENT" at once; silence after 2 s', async () => {
  const b = ble();
  b.sendHexCommand = async hex => { if (hex === '0046') await b.handleNotification({ target: { value: new DataView(Uint8Array.of(0xff, 0x46).buffer) } }); };
  const t0 = Date.now();
  assert.equal(await b.readIdent(), null);
  assert.ok(Date.now() - t0 < 500);
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const s = ble();
    s.sendHexCommand = async () => {};
    let got = 'pending';
    s.readIdent().then(v => { got = v; });
    mock.timers.tick(1999);
    await Promise.resolve();
    assert.equal(got, 'pending');
    mock.timers.tick(1);
    await new Promise(r => setImmediate(r));
    assert.equal(got, null);
  } finally { mock.timers.reset(); }
});

function configReader() {
  const b = ble();
  let done = null;
  b.sendHexCommand = async () => {};
  b.readConfig((bytes, err) => { done = { bytes, err }; });
  return { b, feed: bytes => b.handleConfigReadNotification(Uint8Array.from(bytes)), get done() { return done; } };
}

test('config read: an exact repeat of a chunk is dropped, not counted twice', () => {
  const r = configReader();
  const c0 = [0x00, 0x40, 0x00, 0x00, 200, 0x00, ...new Array(94).fill(1)];
  r.feed(c0);
  r.feed(c0);  // a retransmitted chunk 0 used to add 94 bytes again and finish early
  assert.equal(r.done, null);
  r.feed([0x00, 0x40, 0x01, 0x00, ...new Array(96).fill(2)]);
  assert.equal(r.done, null, '190 of 200 bytes');
  r.feed([0x00, 0x40, 0x02, 0x00, ...new Array(10).fill(3)]);
  assert.equal(r.done.err, null);
  assert.equal(r.done.bytes.length, 200);
  clearTimeout(r.b.configReadState.timer);
});

test('config read: FF 40 00 00 and total 0 are "no config"; other FF 40 a failure', () => {
  for (const frame of [[0xff, 0x40, 0x00, 0x00], [0x00, 0x40, 0x00, 0x00, 0x00, 0x00]]) {
    const r = configReader();
    r.feed(frame);
    assert.equal(r.done.err.noConfig, true, frame.join(','));
    assert.match(r.done.err.message, /no stored configuration/);
  }
  const r = configReader();
  r.feed([0xff, 0x40, 0x01]);
  assert.equal(r.done.err.noConfig, undefined);
  assert.match(r.done.err.message, /Config read failed/);
});

test('config read: a silent device ends the read (per-chunk timeout)', () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const r = configReader();
    r.feed([0x00, 0x40, 0x00, 0x00, 200, 0x00, ...new Array(94).fill(1)]);
    mock.timers.tick(4999);
    assert.equal(r.done, null);
    mock.timers.tick(1);
    assert.match(r.done.err.message, /timed out/);
    assert.equal(r.b.configReadState.active, false);
  } finally { mock.timers.reset(); }
});

/** A fake display: answers each command the way `reply` says; records what was sent. */
function uploader(reply) {
  const b = ble();
  const sent = [];
  b.sendHexCommand = async hex => {
    sent.push(hex.toLowerCase());
    // A real link answers after the write returns, never inside it.
    await Promise.resolve();
    const r = reply(hex.toLowerCase(), sent);
    for (const f of r || []) await b.handleNotification({ target: { value: new DataView(hexBytes(f).buffer) } });
  };
  return { b, sent };
}
const W = 16, H = 8;
const canvas = (() => {
  const data = new Uint8ClampedArray(W * H * 4).fill(255);
  return { width: W, height: H, getContext: () => ({ getImageData: () => ({ data, width: W, height: H }) }) };
})();
function upload(b, opts = {}) {
  return new Promise(resolve => {
    b.sendCanvasToDisplay(canvas, 0, Object.assign({ onComplete: (ok, err) => resolve({ ok, err }) }, opts)).catch(err => resolve({ ok: false, err }));
  });
}

test('§ 11.2 MUST 10: END is 00 72 00; 00 73 completes', async () => {
  const { b, sent } = uploader(hex => {
    if (hex === '0070') return ['0070'];
    if (hex.startsWith('0071')) return ['0071'];
    if (hex.startsWith('0072')) return ['0072', '0073'];
    return [];
  });
  const r = await upload(b);
  assert.equal(r.ok, true);
  assert.equal(sent[sent.length - 1], '007200');
});

test('compression extension: FF 70 to a compressed START is retried once uncompressed', async () => {
  const { b, sent } = uploader(hex => {
    if (hex.startsWith('0070') && hex.length > 4) return ['ff70'];   // refuses compression
    if (hex === '0070') return ['0070'];
    if (hex.startsWith('0071')) return ['0071'];
    if (hex.startsWith('0072')) return ['0072', '0073'];
    return [];
  });
  const r = await upload(b, { transmissionModes: 0x01 });
  assert.equal(r.ok, true);
  assert.ok(sent[0].length > 4, 'the first START was compressed');
  assert.equal(sent[1], '0070', 'then a plain START');
  const data = sent.filter(h => h.startsWith('0071')).reduce((n, h) => n + (h.length - 4) / 2, 0);
  assert.equal(data, W * H / 8, 'the whole uncompressed frame');
  // Only once: a second refusal ends the upload.
  const twice = uploader(hex => (hex.startsWith('0070') ? ['ff70'] : []));
  const r2 = await upload(twice.b, { transmissionModes: 0x01 });
  assert.equal(r2.ok, false);
  assert.equal(twice.sent.filter(h => h.startsWith('0070')).length, 2);
  // The claim-mode refusal is not retried.
  const claim = uploader(hex => (hex.startsWith('0070') ? ['ff70fd'] : []));
  assert.equal((await upload(claim.b, { transmissionModes: 0x01 })).ok, false);
  assert.equal(claim.sent.length, 1);
});

test('§ 11.2 MUST 3: DATA waits 30 s, END 90 s, the refresh result 130 s', async () => {
  const armed = [];
  const { b } = uploader(hex => {
    if (hex === '0070') return ['0070'];
    if (hex.startsWith('0071')) return [];          // never acks the chunk
    return [];
  });
  b._armDirectWriteAckTimer = (label, ms) => { armed.push([label, ms]); };
  void upload(b);
  await new Promise(r => setImmediate(r));
  assert.deepEqual(armed.find(a => a[0] === 'chunk'), ['chunk', 30000]);
  // END and refresh result.
  const st = { active: true, chunks: [], chunkIndex: 0, pendingAcks: 0, passes: 1, onComplete: () => {} };
  const e = ble();
  const ea = [];
  e._armDirectWriteAckTimer = (label, ms) => { ea.push([label, ms]); };
  e.sendHexCommand = async () => {};
  e.directWriteState = st;
  e.sendNextDirectWriteChunk();
  assert.deepEqual(ea.pop(), ['end', 90000]);
  e.handleDirectWriteNotification(Uint8Array.of(0x00, 0x72), '0072');
  assert.deepEqual(ea.pop(), ['refresh result', 130000]);
  // An auto-END (00 72 in place of the last 00 71) gets the same bound, once.
  e.handleDirectWriteNotification(Uint8Array.of(0x00, 0x72), '0072');
  assert.equal(ea.length, 0);
});

test('a refresh result that never comes ends the upload after 130 s', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const { b } = uploader(hex => {
      if (hex === '0070') return ['0070'];
      if (hex.startsWith('0071')) return ['0071'];
      if (hex.startsWith('0072')) return ['0072'];  // acked, then nothing
      return [];
    });
    let res = null;
    upload(b).then(r => { res = r; });
    for (let i = 0; i < 5; i++) await new Promise(r => setImmediate(r));
    mock.timers.tick(129999);
    await Promise.resolve();
    assert.equal(res, null);
    mock.timers.tick(1);
    for (let i = 0; i < 5; i++) await new Promise(r => setImmediate(r));
    assert.equal(res.ok, false);
    assert.match(res.err.message, /refresh result/);
  } finally { mock.timers.reset(); }
});

// ---- sec2-page: the security decision comes from READ_IDENT --------------------------------
test('§ 11.2 MUST 4/5: IDENT without SEC_V2 skips SEC_STATUS; FF 46 = old firmware, no security', async () => {
  const KS = require('../httpdocs/js/od-keystore.js');
  const Page = require('../httpdocs/js/sec2-page.js');
  const run = async identReply => {
    const b = ble();
    b.device = { name: 'OD010203' };
    const written = [];
    b.characteristic = {
      properties: { writeWithoutResponse: true },
      async writeValueWithoutResponse(data) {
        const f = Uint8Array.from(data);
        written.push((f[0] << 8) | f[1]);
        if (f[1] === 0x46) await b.handleNotification({ target: { value: new DataView(Uint8Array.from(identReply).buffer) } });
      }
    };
    const keyStore = new KS.KeyStore({ storage: KS.memoryStorage() });
    const r = await Page.secure(b, { keyStore, ask: async () => null });
    return { r, written, b };
  };
  const plain = await run([0x00, 0x46, 0x09, 0x80, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]);
  assert.equal(plain.r, 'v1');
  assert.deepEqual(plain.written, [0x0046], 'no 0x0043 / 0x0054 probe');
  assert.equal(plain.b.ident.thirdParty, true);
  const old = await run([0xff, 0x46]);
  assert.equal(old.r, 'v1');
  assert.equal(old.b.ident, null);
  assert.equal(old.b.identAnswered, false);
});

// ---- constants match opendisplay-protocol 3b11880 (protocol 2.9 / structs 2.15) -----------
test('constants match the merged protocol (OD_STANDARD_PROTO_MINOR, fw_target, firmware_flags, errors)', () => {

  assert.equal(V3.STANDARD_PROTO_MINOR, 9);                // OD_STANDARD_PROTO_MINOR
  assert.equal(V3.FW_TARGET.TELINK, 0x06);                  // OD_IDENT_TARGET_TELINK
  assert.equal(V3.FW_TARGET.THIRD_PARTY, 0x80);             // OD_IDENT_TARGET_THIRD_PARTY
  assert.equal(V3.FW_FLAG.THIRD_PARTY, 1 << 0);             // OD_FW_FLAG_THIRD_PARTY
  assert.equal(V3.FW_FLAG.CONFIG_READ_ONLY, 1 << 1);        // OD_FW_FLAG_CONFIG_READ_ONLY
  assert.equal(V3.ERR_CONFIG_READ_ONLY, 0x02);              // OD_ERR_CONFIG_READ_ONLY
  assert.equal(V3.MANUFACTURER_FIRMWARE_FLAGS_OFFSET, 16);  // ManufacturerData.firmware_flags offset
  assert.equal(V3.honoursFrameLayout({ protoMinor: 9, target: 0x80 }, null), true);
  assert.equal(V3.honoursFrameLayout({ protoMinor: 8, target: 0x80 }, '3.9.0'), false);
});

// ---- 2.x displays without quirks (§ 11.2 MUST 14, decision 29) ------------------------------
test('§ 11.2 MUST 13/14: a 2.x display ignores 0x02 byte 16 and keeps an all-zero layout', () => {
  for (const version of [{ major: 2, minor: 27 }, '2.5.0', 'v1.9']) {
    const k = V3.firmwareKind({ ident: null, firmwareFlags: 0x03, version });
    assert.equal(k.thirdParty, false, JSON.stringify(version));
    assert.equal(k.configReadOnly, false);
    assert.equal(k.openDisplayFirmware, true);
    assert.equal(k.staleThirdPartyFlag, false);
    assert.deepEqual(V3.standardPermissions(k), { configWrite: true, warnConfigWrite: false, presets: true, firmwareUpdate: true, factoryReset: true });
  }
  // 3.x without IDENT: byte 16 counts; fw_target 0x80 wins over any version.
  assert.equal(V3.firmwareKind({ ident: null, firmwareFlags: 0x03, version: '3.1.0' }).thirdParty, true);
  assert.equal(V3.firmwareKind({ ident: { target: 0x80 }, firmwareFlags: 0, version: '2.0.0' }).thirdParty, true);
  // The uploader refuses a layout only when it is not the default and the firmware does not
  // honour it: a 2.x display (no IDENT) with zero bytes 33-45 passes, a non-zero one does not.
  assert.equal(V3.honoursFrameLayout(null, { major: 2, minor: 9 }), false);
  const zero = FL.fromDisplayBody(new Uint8Array(46));
  assert.equal(FL.isDefault(FL.fromDisplayBody(Uint8Array.from({ length: 46 }, (_, i) => (i === 42 ? 1 : 0)))), false);
  assert.equal(FL.isDefault(zero), true);
  for (const scheme of [0, 1, 2, 3, 4, 6]) assert.doesNotThrow(() => FL.frameSize(zero, scheme, 296, 128));
});
