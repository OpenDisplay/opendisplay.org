// DisplayConfig frame layout (structs 2.5, firmware 3.2): the website packer against the
// vectors firmware and py-opendisplay already agree on, byte for byte, and the encoder wiring.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const FL = require('../httpdocs/js/od-frame-layout.js');

const vectors = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'frame_layout_vectors.json'), 'utf8'));
const code = (x, y, plane, bits) => ((x * 7 + y * 13 + plane * 5) ^ (x >> 2)) & ((1 << bits) - 1);
function raster(w, h, plane, bits) {
  const c = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) c[y * w + x] = code(x, y, plane, bits);
  return c;
}
const hex = u => Buffer.from(u).toString('hex');

test('every Firmware_Unified 3.2.0 frame_layout.inc vector, byte for byte', () => {
  assert.equal(vectors.cases.length, 16);
  for (const c of vectors.cases) {
    const planes = FL.SCHEME_PLANES[c.scheme] || 1;
    const got = FL.layOutPlane(raster(c.width, c.height, c.plane, c.bits), c.width, c.height, c.bits,
      FL.fromFields(c.layout), { white: c.white, plane: c.plane, planes });
    assert.equal(hex(got), c.hex, c.label);
  }
});

test('all-zero layout = the linear frame; sizes', () => {
  const c = raster(13, 5, 0, 2);
  // 13 columns at 2 bpp: 4 bytes per row, the last one padded.
  assert.equal(FL.layOutPlane(c, 13, 5, 2).length, 20);
  assert.equal(FL.frameSize(FL.IDENTITY, 3, 13, 5), 20);
  assert.equal(FL.frameSize(FL.IDENTITY, 1, 122, 250), 2 * 16 * 250);
  // GDEY0579F52 (0x004E): 2 x 26,928; CrowPanel 0x0033: 2 x 13,600 (FRAME_LAYOUT_PROPOSAL.md).
  assert.equal(FL.frameSize(FL.fromFields({ frame_split: 1, row_order: 1 }), 3, 792, 272), 2 * 26928);
  assert.equal(FL.frameSize(FL.fromFields({ frame_split: 1, frame_scan: 1, part_width: 400, part_stride: 392 }), 0, 792, 272), 2 * 13600);
  // Former scheme 8: BWGBRY + HALVES is the old left-half-plane-then-right packing.
  assert.equal(FL.frameSize(FL.fromFields({ frame_split: 1 }), 4, 1200, 1600), 1200 * 1600 / 2);
});

test('undefined values, reserved bits and impossible geometries are refused, naming the field', () => {
  const bad = [
    [{ frame_split: 2 }, 3, /frame_split 2 is not defined/],
    [{ row_order: 3 }, 3, /row_order 3/],
    [{ pixel_pack: 2 }, 3, /pixel_pack 2/],
    [{ frame_scan: 0x10 }, 3, /reserved bits 4-7/],
    [{ plane_invert: 4 }, 3, /reserved bits 2-7/],
    [{ part_width: 8 }, 3, /must be 0 when frame_split is NONE/],
    [{ plane_invert: 2 }, 0, /one-plane scheme/],
    [{ frame_split: 1 }, 1, /one-plane schemes/],
    [{ pixel_pack: 1 }, 0, /NIBBLE is for 2-bit/],
    [{ frame_split: 1, part_width: 396 }, 0, /byte boundary/],
    // OpenDisplay § 1.4 (protocol 2.9): the four former py/web/firmware mismatches.
    [{ row_order: 2 }, 3, /INTERLEAVE needs a part width that is a multiple of 4/, 790],
    [{ row_order: 2, pixel_pack: 1 }, 3, /INTERLEAVE cannot be combined with pixel_pack NIBBLE/],
    [{ frame_scan: 1 }, 0, /COLUMN_MAJOR needs rows that end on a byte boundary/, 791],
    [{ frame_split: 1, part_width: 400, part_stride: 792 }, 0, /must be less than the panel width/],
  ];
  for (const [l, scheme, re, w = 792] of bad) assert.throws(() => FL.frameSize(FL.fromFields(l), scheme, w, 272), re, JSON.stringify(l));
  assert.throws(() => FL.frameSize(Object.assign(FL.fromFields({}), { reserved: [0, 1, 0, 0] }), 3, 8, 8), /reserved bytes/);
  assert.throws(() => FL.frameSize(FL.IDENTITY, 8, 16, 4), /retired/);
});

test('parse: the layout fields of a 0x20 body; editor field strings', () => {
  const body = new Uint8Array(46);
  body.set([1, 1, 0x90, 0x01, 0x88, 0x01, 0, 0, 1], 33);
  const l = FL.fromDisplayBody(body);
  assert.deepEqual([l.frame_split, l.frame_scan, l.part_width, l.part_stride, l.row_order], [1, 1, 400, 392, 1]);
  assert.equal(FL.reorders(l), true);
  assert.equal(FL.reorders(FL.fromFields({ plane_invert: 1 })), false);
  assert.deepEqual(FL.fromFields({ frame_split: '0x1', row_order: '1', part_width: '0x0' }).row_order, 1);
  assert.deepEqual(FL.toEditorFields(FL.fromFields({ frame_split: 1, part_width: 400 })).part_width, '0x190');
});

// ---- the encoder: ble-common encodeCanvasToByteData through the layout ----
const ROOT = path.join(__dirname, '..', 'httpdocs');
const ctx = { window: {}, console, navigator: {}, document: {}, setTimeout, clearTimeout, OpenDisplayFrameLayout: FL };
vm.createContext(ctx);
vm.runInContext(fs.readFileSync(path.join(ROOT, 'js', 'ble-common.js'), 'utf8') + ';this.OD = OpenDisplayBLE;', ctx);
const ble = Object.create(ctx.OD.prototype);
ble.log = () => {};
function canvasOf(w, h, rgbAt) {
  const data = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) data.set([...rgbAt(x, y), 255], (y * w + x) * 4);
  return { width: w, height: h, getContext: () => ({ getImageData: () => ({ width: w, height: h, data }) }) };
}

test('encoder: BWRY + HALVES + FOLD (0x004E shape) equals the packer on the same codes', () => {
  const w = 32, h = 6;
  const inks = [[0, 0, 0], [255, 255, 255], [255, 255, 0], [255, 0, 0]];
  const cv = canvasOf(w, h, (x, y) => inks[code(x, y, 0, 2)]);
  const layout = FL.fromFields({ frame_split: 1, row_order: 1 });
  const got = ble.encodeCanvasToByteData(cv, 3, 0, null, null, null, null, null, null, null, layout);
  const want = vectors.cases.find(c => c.label.startsWith('GDEY0579F52 shape'));
  assert.equal(hex(Uint8Array.from(got)), want.hex);
  // No layout (or the identity) = the linear frame, unchanged from before 3.2.
  const linear = ble.encodeCanvasToByteData(cv, 3);
  assert.equal(hex(Uint8Array.from(linear)), hex(FL.layOutPlane(raster(w, h, 0, 2), w, h, 2)));
  assert.deepEqual(ble.encodeCanvasToByteData(cv, 3, 0, null, null, null, null, null, null, null, FL.IDENTITY), linear);
});

test('encoder: scheme 4 + HALVES is the bytes scheme 8 sent on 2.x', () => {
  const w = 16, h = 4;
  const inks = [[0, 0, 0], [255, 255, 255], [255, 255, 0], [255, 0, 0], [0, 0, 255], [0, 255, 0]];
  const cv = canvasOf(w, h, (x, y) => inks[(x + y) % 6]);
  const split = ble.encodeCanvasToByteData(cv, 4, 0, null, null, null, null, null, null, null, FL.fromFields({ frame_split: 1 }));
  assert.deepEqual(split, ble.encodeCanvasToByteData(cv, 8));
});

test('encoder: BWR two planes go through the layout per plane; refused layouts throw before upload', () => {
  const w = 16, h = 3;
  const cv = canvasOf(w, h, (x, y) => [[0, 0, 0], [255, 255, 255], [255, 0, 0]][(x + y) % 3]);
  const plain = ble.encodeCanvasToByteData(cv, 1);
  const inv = ble.encodeCanvasToByteData(cv, 1, 0, null, null, null, null, null, null, null, FL.fromFields({ plane_invert: 2 }));
  const half = plain.length / 2;
  assert.deepEqual(inv.slice(0, half), plain.slice(0, half));
  assert.deepEqual(inv.slice(half), plain.slice(half).map(b => b ^ 0xff));
  assert.throws(() => ble.encodeCanvasToByteData(cv, 1, 0, null, null, null, null, null, null, null, FL.fromFields({ frame_split: 1 })), /one-plane/);
  assert.throws(() => ble.encodeCanvasToByteData(cv, 1, 0, null, null, null, null, null, null, null, FL.fromFields({ row_order: 7 })), /row_order 7/);
});

// ---- od-v3.js: the 0x20 the migration and the preset builder write on 3.x ----
const V3 = require('../httpdocs/js/od-v3.js');
const TOOLBOX = path.join(ROOT, 'firmware', 'toolbox');
const generated = JSON.parse(fs.readFileSync(path.join(TOOLBOX, 'drive-presets.json'), 'utf8'));
// The presets the 3.x setup tool composes from (Firmware_Unified simple_config_presets.json).
const presets = require('../httpdocs/js/od-simple-presets.js').toToolboxPresets(
  JSON.parse(fs.readFileSync(path.join(TOOLBOX, 'simple_config_presets.json'), 'utf8')),
  require('./helpers/toolbox-compose.js').schemaOf());
const db = V3.buildDriveDb({ generated, presets });

test('drive db carries frame_layout and colour scheme (3.2.0: 0x004E, 0x002B, 0x0042, 0x0033)', () => {
  assert.deepEqual(db.get(78).frameLayout, { frame_split: 1, frame_scan: 0, part_width: 0, part_stride: 0, plane_invert: 0, pixel_pack: 0, row_order: 1 });
  assert.equal(db.get(66).frameLayout.frame_split, 1);
  assert.equal(db.get(66).colorScheme, 4);
  assert.equal(db.get(66).legacy.color_scheme, 8);
  assert.equal(db.get(43).frameLayout.frame_split, 1);
  assert.deepEqual([db.get(51).frameLayout.frame_scan, db.get(51).frameLayout.part_width, db.get(51).frameLayout.part_stride], [1, 400, 392]);
  assert.equal(db.get(2).frameLayout, null);
});

const ee02Config = (scheme, extra = {}) => [
  { pid: '1', fields: { ic_type: '0x9' } },
  { pid: '32', fields: Object.assign({ panel_ic_type: '66', pixel_width: '1200', pixel_height: '1600', color_scheme: String(scheme) }, extra) },
  ...generated.panels['0x0042'].packets.map(p => ({ pid: String(p.id), raw: p.body_hex, fields: {} })),
];

test('3.x config with scheme 8 (EE02 0x0042): migration offers scheme 4 + HALVES, keeps the drive data', () => {
  const pk = ee02Config(8);
  const plan = V3.planMigration({ packets: pk, gen: 'v3', db, targetClass: 'default' });
  assert.equal(plan.needed, true);
  assert.equal(plan.blocked, false);
  assert.deepEqual(plan.add, []);
  assert.match(plan.reason, /colour scheme 8 is retired/);
  assert.ok(V3.describePlan(plan).some(l => /colour scheme 8 .* colour scheme 4 with frame split "halves"/.test(l)));
  const out = V3.applyMigration(pk, plan);
  const d = out.find(p => p.pid === '32').fields;
  assert.equal(V3.num(d.color_scheme), 4);
  assert.equal(V3.num(d.frame_split), 1);
  // Written once, the config is current: nothing more to do.
  assert.equal(V3.planMigration({ packets: out, gen: 'v3', db, targetClass: 'default' }).needed, false);
  // 2.x: untouched (2.x firmware still needs scheme 8 and ignores the layout bytes).
  assert.equal(V3.planMigration({ packets: pk, gen: 'v2', db }).needed, false);
  assert.equal(V3.v3DisplayFields(pk[1].fields, db.get(66), 'v2'), null);
});

test('3.x: a stored layout that differs from the preset entry is rewritten; scheme 8 without an entry still becomes 4 + HALVES', () => {
  const pk = ee02Config(4, { frame_split: '0x0' });
  const plan = V3.planMigration({ packets: pk, gen: 'v3', db, targetClass: 'default' });
  assert.equal(plan.needed, true);
  assert.match(plan.reason, /frame layout/);
  assert.deepEqual(plan.display.fields, { frame_split: '0x1' });
  const orphan = V3.v3DisplayFields({ color_scheme: '8' }, null, 'v3');
  assert.deepEqual(orphan.fields, { color_scheme: '4', frame_split: '0x1' });
  // A linear panel whose entry has no layout: nothing to change.
  assert.equal(V3.v3DisplayFields({ color_scheme: '3', frame_split: '0x0' }, db.get(30), 'v3'), null);
});

test('0x004E preset: 3.x only, glass, its layout in its config, drive bytes equal to the 3.2.0 file', () => {
  const d = presets.displays.find(x => x.id === 'ep579yr-792x272');
  assert.ok(d);
  assert.equal(d.v3Only, true);
  assert.equal(Number(d.panelIcType), 78);
  assert.deepEqual([d.config.color_scheme, d.config.frame_split, d.config.row_order], ['3', '1', '1']);
  assert.equal(d.drive.default.verified, 'glass');
  assert.deepEqual(d.drive.default.packets.map(p => p.pid + ':' + p.raw), generated.panels['0x004E'].packets.map(p => p.id + ':' + p.body_hex));
  assert.equal(V3.v3DisplayFields(d.config, db.get(78), 'v3'), null, 'the preset already writes the entry layout');
  assert.equal(V3.driveEntryFor(db, 78, 'default').usable, true);
});

test('0x0042 presets (13.3in, 7.09in): scheme 4 + HALVES on 3.x, glass drive bytes inline; scheme 8 on 2.x', () => {
  for (const id of ['ep133a-spectra-1200x1600', 'ep709-spectra-1200x1600']) {
    const d = presets.displays.find(x => x.id === id);
    assert.ok(d, id);
    assert.notEqual(d.v3Only, true, id + ' still offered to 2.x devices');
    assert.deepEqual([d.config.color_scheme, d.config.frame_split], ['4', '1'], id);
    assert.deepEqual(d.drive.default.packets.map(p => p.pid + ':' + p.raw), generated.panels['0x0042'].packets.map(p => p.id + ':' + p.body_hex), id);
    assert.equal(V3.v3DisplayFields(d.config, db.get(66), 'v3'), null, id + ': already the 3.2 form');
    const v2 = V3.v2DisplayFields(d.config, 'v2');
    assert.equal(v2.color_scheme, '8', id);
    for (const k of V3.FRAME_LAYOUT_FIELDS) assert.equal(v2[k], '0x0', id + ' ' + k);
    assert.equal(V3.v2DisplayFields(d.config, 'unknown').color_scheme, '8', 'an unknown version is written like 2.x');
    assert.equal(V3.v2DisplayFields(d.config, 'v3'), null);
  }
  assert.equal(generated.panels['0x0042'].verified, 'glass');
  assert.equal(V3.driveEntryFor(db, 66, 'default').usable, true);
  // Other presets are never touched for 2.x.
  assert.equal(V3.v2DisplayFields({ color_scheme: '4', frame_split: '0x0' }, 'v2'), null);
  assert.equal(V3.v2DisplayFields({ color_scheme: '3', frame_split: '1' }, 'v2'), null);
});

test('reTerminal E1004: no LED packet (its old led_1_r was the panel reset pin, GPIO 38)', () => {
  const b = presets.driverBoards.find(x => x.id === 'reterminal-e1004');
  assert.equal(b.led, undefined);
  assert.equal(b.displayPins.reset, '38');
});
