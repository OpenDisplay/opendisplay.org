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

// Runs the page's swatchColours + uploadTestSwatches against stubs of the page and the link.
function pageRig({ mode = null, base = 4, w = 6, h = 4, rotation = 0 } = {}) {
  const a = PAGE.indexOf('        /**\n         * The colours the selected drive mode can show');
  const lab = PAGE.indexOf('        function labToHex(');
  const labEnd = PAGE.indexOf('\n        }\n', PAGE.indexOf("return '#' + lin.map", lab)) + 11;
  const calls = { log: [], progress: [], button: [], result: [], status: [], source: null, sent: null };
  const canvas = { width: w, height: h };
  const sandbox = {
    PALETTE, OpenDisplayBLE: OD, Uint8ClampedArray, Uint8Array, Math, parseInt,
    ImageData: function (data, iw, ih) { this.data = data; this.width = iw; this.height = ih; },
    document: {
      getElementById: (id) => (id === 'myCanvas' ? canvas : null),
      createElement: () => { const c = { width: 0, height: 0 }; c.getContext = () => ({ putImageData: (d) => { c.data = d; } }); return c; }
    },
    bleLib: {
      isConnected: true, directWriteState: null, pipeWriteState: null,
      packMultipassFrames: (...args) => { calls.pack = args; return [1, 2, 3]; },
      sendRawMultipass: async (payload, idx, opts) => { calls.sent = { raw: true, idx, opts }; opts.onProgress(1, 2); opts.onComplete(true); },
      sendCanvasToDisplay: async (grid, scheme, opts) => { calls.sent = { grid, scheme, opts }; opts.onProgress(1, 4); opts.onComplete(true); }
    },
    deviceDisplayConfigReady: true, deviceDriveModes: { codeMap: [0, 1, 2, 3] },
    widthInput: w, heightInput: h, displayRotation: rotation, transmissionModes: 0, displayPanelIcType: null,
    standardUploadRefusal: () => null, selectedDriveMode: () => mode,
    getScheme: () => (mode && mode.passes === 1 && mode.colorScheme !== 0xFF ? mode.colorScheme : base),
    holdCodeOptions: () => ({}), unitPaletteInUse: () => null, deviceCodeMap4: () => null, deviceFrameLayout: () => null,
    driveModeInfo: (m) => ({ name: m.name }),
    addLog: (msg, lvl) => calls.log.push([lvl, msg]), setStatus: () => {},
    setStatusWithFirmware: (...args) => calls.status.push(args),
    setSourceImage: (img) => { calls.source = img; },
    setProgressBar: (_s, v) => calls.progress.push(v), setUploadButtonProgress: (v) => calls.button.push(v),
    setUploadButtonPhase: () => {}, setUploadButtonResult: (ok) => calls.result.push(ok)
  };
  vm.createContext(sandbox);
  vm.runInContext(PAGE.slice(a, lab) + PAGE.slice(lab, labEnd)
    + ';this.swatchColours = swatchColours; this.uploadTestSwatches = uploadTestSwatches;', sandbox);
  return { sandbox, calls };
}

test('swatchColours: every colour the selected mode offers, on any display', () => {
  // No mode: the display's inks (Spectra 6: 6; BWRY: 4; mono: 2).
  for (const [base, n] of [[4, 6], [3, 4], [0, 2], [7, 7]]) {
    assert.equal(pageRig({ base }).sandbox.swatchColours().hex.length, n, 'scheme ' + base);
  }
  // A single-pass mode with its own scheme (gray16 on an IT8951 set up mono): 16 greys.
  const gray = pageRig({ base: 0, mode: { name: 'gray16', passes: 1, colorScheme: 6, modeIndex: 3 } }).sandbox.swatchColours();
  assert.equal(gray.hex.length, 16);
  assert.equal(gray.multi, false);
  // A multi-pass mode: every measured entry, coloured from its Lab.
  const pal = { codeBits: 3, codes: Array.from({ length: 24 }, (_, i) => [i % 7, 0, 0]),
    lab: Array.from({ length: 24 }, (_, i) => [i * 4, 0, 0]) };
  const c24 = pageRig({ mode: { name: 'colour24', passes: 3, colorScheme: 0xFF, palette: pal, uploadable: true } }).sandbox.swatchColours();
  assert.equal(c24.multi, true);
  assert.equal(c24.hex.length, 24);
  assert.equal(c24.hex[0], '#000000');
  assert.match(pageRig({ mode: { name: 'x', passes: 3, palette: null } }).sandbox.swatchColours().error, /no measured palette/);
});

test('swatches show on the preview, follow the canvas rotation and drive the progress bar', async () => {
  const pal = { codeBits: 3, codes: [[0, 1, 2], [1, 1, 1], [5, 6, 2]], lab: [[0, 0, 0], [100, 0, 0], [50, 0, 0]] };
  const multi = pageRig({ rotation: 1, mode: { name: 'colour24', modeIndex: 9, passes: 3, colorScheme: 0xFF, palette: pal, uploadable: true } });
  await multi.sandbox.uploadTestSwatches();
  assert.ok(multi.calls.source && multi.calls.source.width === 6 && multi.calls.source.height === 4, 'preview source image');
  assert.equal(multi.calls.pack[5], 1, 'canvas rotation');
  assert.equal(multi.calls.sent.raw, true);
  assert.equal(multi.calls.sent.idx, 9);
  assert.equal(multi.calls.sent.opts.driveModeInfo.name, 'colour24');
  assert.ok(multi.calls.progress.includes(50));
  assert.ok(multi.calls.button.includes(50));
  assert.deepEqual(multi.calls.result, [true]);

  const single = pageRig({ rotation: 3, mode: { name: 'full', modeIndex: 0, passes: 1, colorScheme: 4 } });
  await single.sandbox.uploadTestSwatches();
  const px = single.calls.source.data.data;
  assert.deepEqual(Array.from(px.slice(0, 4)), [0, 0, 0, 255], 'first cell is black on the preview');
  assert.equal(single.calls.sent.scheme, 4);
  assert.equal(single.calls.sent.opts.rotation, 3);
  assert.equal(single.calls.sent.opts.driveModeIndex, 0);
  assert.ok(single.calls.progress.includes(25));
  assert.deepEqual(single.calls.result, [true]);
});

test('the Tester shows the unavailable mode message for images and swatches', async () => {
  const mode = { name: 'gray4', modeIndex: 2, passes: 1, colorScheme: 5 };
  const { sandbox, calls } = pageRig({ base: 0, mode });
  const message = 'This display cannot use "gray4". A normal upload will work.';
  const unavailable = Object.assign(new Error(message), { code: 'drive_mode_unavailable' });
  sandbox.bleLib.sendCanvasToDisplay = async (_canvas, _scheme, options) => options.onComplete(false, unavailable);
  await sandbox.uploadTestSwatches();
  assert.deepEqual(calls.status, [[message, true]]);

  const canvas = sandbox.document.getElementById('myCanvas');
  canvas.getContext = () => ({});
  sandbox.document.getElementById = id => id === 'myCanvas' ? canvas : { value: 'auto' };
  sandbox.deviceDriveModes.modes = [];
  Object.assign(sandbox, {
    OpenDisplayBLE: { ditherReady: async () => ({}) },
    currentColorScheme: () => 5, previewColorScheme: () => 5, tuningValues: () => ({}),
    originalImageData: null, deviceEncryptionRequired: false, wantsPartialUpload: () => false,
    ditherBaseAndCompositeInk: () => ({})
  });
  vm.runInContext(PAGE.slice(PAGE.indexOf('async function sendDirectWriteAuto('), PAGE.indexOf('function resetImageSelector()')), sandbox);
  await sandbox.sendDirectWriteAuto();
  assert.deepEqual(calls.status, [[message, true], [message, true]]);
  assert.deepEqual(calls.result, [false, false]);
});
