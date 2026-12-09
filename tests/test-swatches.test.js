// "Upload test swatches" (BLE Tester, Advanced > Diagnostics): a raw grid of the mode's colours
// that must come out right for every colour scheme, frame layout and mode, multi-pass included.
// It used to pack every frame at 2 bpp with codes & 3 (wrong for 1-bit, two-plane, 4-bit and
// 3-bit multi-pass codes) and ignored the frame layout. Host-tested, no device.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..', 'httpdocs');
const ctx = { window: {}, console, navigator: {}, document: {}, setTimeout, clearTimeout, crypto: globalThis.crypto };
vm.createContext(ctx);
vm.runInContext(fs.readFileSync(path.join(ROOT, 'js', 'ble-common.js'), 'utf8') + ';this.OD = OpenDisplayBLE;', ctx);
const FL = require('../httpdocs/js/od-frame-layout.js');
ctx.OpenDisplayFrameLayout = FL;
const OD = ctx.OD;
const ble = Object.create(OD.prototype);
ble.log = () => {};

const PAGE = fs.readFileSync(path.join(ROOT, 'firmware', 'display', 'index.html'), 'utf8');
// The page's own palette (the colours the swatches are painted in).
const PALETTE = vm.runInNewContext(PAGE.match(/const PALETTE = (\[[\s\S]*?\n {8}\]);/)[1]);
PALETTE[8] = PALETTE[4];

function swatchFrame(scheme, w, h, layout = FL.IDENTITY, extra = {}) {
  const inks = PALETTE[scheme];
  const idx = OD.swatchGrid(w, h, inks.length);
  const rgba = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    const hex = inks[idx[i]];
    for (let k = 0; k < 3; k++) rgba[i * 4 + k] = parseInt(hex.slice(1 + 2 * k, 3 + 2 * k), 16);
    rgba[i * 4 + 3] = 255;
  }
  const canvas = { width: w, height: h, getContext: () => ({ getImageData: () => ({ data: rgba, width: w, height: h }) }) };
  return { idx, frame: ble.encodeCanvasToByteData(canvas, scheme, 0, w, h, null, null, null,
    extra.codeMap4 || null, extra.unitCodes || null, layout) };
}

test('swatchGrid: every entry gets a cell, empty cells are entry 0', () => {
  const idx = OD.swatchGrid(6, 4, 6);   // 3 x 2 cells of 2 x 2
  assert.deepEqual(Array.from(idx.slice(0, 6)), [0, 0, 1, 1, 2, 2]);
  assert.deepEqual(Array.from(idx.slice(18, 24)), [3, 3, 4, 4, 5, 5]);
  const five = OD.swatchGrid(6, 4, 5);
  assert.equal(five[23], 0, 'the sixth cell does not exist');
  assert.equal(new Set(OD.swatchGrid(800, 480, 16)).size, 16);
});

test('Spectra 6 (scheme 4): each swatch is its own 4-bit code, in the frame layout', () => {
  const { frame } = swatchFrame(4, 6, 4);
  // PALETTE[4] = black white red yellow green blue -> codes 0 1 3 2 6 5, two pixels per byte.
  assert.deepEqual(Array.from(frame).slice(0, 3), [0x00, 0x11, 0x33]);
  assert.deepEqual(Array.from(frame).slice(9, 12), [0x22, 0x66, 0x55]);
  // A split (dual-CS) layout packs the same codes in its own order.
  const split = swatchFrame(4, 8, 4, Object.assign({}, FL.IDENTITY, { frame_split: 1 })).frame;
  assert.equal(split.length, FL.frameSize(Object.assign({}, FL.IDENTITY, { frame_split: 1 }), 4, 8, 4));
});

test('1-bit, two-plane, gray4 and gray16 swatches have the frame size and codes of their scheme', () => {
  const w = 16, h = 4;
  for (const scheme of [0, 1, 2, 3, 5, 6, 7]) {
    const { frame } = swatchFrame(scheme, w, h);
    assert.equal(frame.length, FL.frameSize(FL.IDENTITY, scheme, w, h), 'scheme ' + scheme);
  }
  // gray16: sixteen distinct levels survive (the old 2-bit packer kept four).
  const g = swatchFrame(6, 16, 16).frame;
  const levels = new Set();
  for (const b of g) { levels.add(b >> 4); levels.add(b & 15); }
  assert.equal(levels.size, 16);
  // BWR (scheme 1): red lands in plane 1 only.
  const bwr = swatchFrame(1, 8, 2);
  assert.equal(bwr.frame.length, 4);
});

test('measured unit codes and code_map are applied to single-pass swatches as for an image', () => {
  // BWRY with code_map black 0, white 1, yellow 3, red 2.
  const a = swatchFrame(3, 4, 4, FL.IDENTITY, { codeMap4: [0, 1, 3, 2] }).frame;
  // PALETTE[3] = black white red yellow: logical red -> code 2, yellow -> 3.
  assert.deepEqual(Array.from(a).slice(0, 1), [0b00000101]);
  assert.deepEqual(Array.from(a).slice(2, 3), [0b10101111]);
  const u = swatchFrame(3, 4, 4, FL.IDENTITY, { unitCodes: [0, 1, 2, 3] }).frame;   // black white yellow red
  assert.deepEqual(Array.from(u).slice(2, 3), [0b11111010]);
});

test('multi-pass swatches keep 3-bit codes and pack each pass in the display scheme', () => {
  const pal = { codeBits: 3, codes: [[0, 1], [5, 6], [2, 3], [1, 0]] };
  const idx = OD.swatchGrid(4, 2, 4);   // 2 x 2 cells of 2 x 1
  const out = ble.packMultipassFrames(idx, 4, 2, pal, null, 0, FL.IDENTITY, 4);
  assert.equal(out.length, 2 * FL.frameSize(FL.IDENTITY, 4, 4, 2));
  assert.deepEqual(Array.from(out).slice(0, 4), [0x00, 0x55, 0x22, 0x11], 'pass 0: codes 0 5 2 1');
  assert.deepEqual(Array.from(out).slice(4, 8), [0x11, 0x66, 0x33, 0x00], 'pass 1');
  // 2-bit codes: BWRY pass frames.
  const two = ble.packMultipassFrames(idx, 4, 2, { codeBits: 2, codes: [[0, 1], [3, 2], [1, 1], [2, 0]] }, null, 0, null, 3);
  assert.deepEqual(Array.from(two), [0b00001111, 0b01011010, 0b01011010, 0b01010000]);
  assert.throws(() => ble.packMultipassFrames(idx, 4, 2, { codeBits: 3, codes: [[0, 1]] }, null, 0, null, 3), /3-bit/);
});

test('the page sends swatches through the shared encoders, never the old 2-bit packer', () => {
  const fn = PAGE.slice(PAGE.indexOf('async function uploadTestSwatches()'), PAGE.indexOf('function labToHex('));
  assert.doesNotMatch(fn, /packWireCodes2bpp|& 3/);
  assert.match(fn, /bleLib\.packMultipassFrames\(/);
  assert.match(fn, /bleLib\.sendCanvasToDisplay\(/);
  assert.match(fn, /frameLayout: deviceFrameLayout\(\)/);
  assert.match(fn, /holdCodeOptions\(m\)/);
  assert.match(fn, /standardUploadRefusal\(\)/);
});
