// Single-pass uploads use the unit's own measured palette (config packet 0xB0): parse
// (ble-common extractDriveModes) -> od-calibration unitPalette -> the real dither core
// (dither.js + vendored epaper-dithering WASM) -> ble-common buildWireCodes.
// Host-tested only: no Bluetooth, no browser.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const C = require('../httpdocs/js/od-calibration.js');

const ROOT = path.join(__dirname, '..', 'httpdocs');
const ctx = { window: {}, console, navigator: {}, document: {}, setTimeout, clearTimeout };
vm.createContext(ctx);
vm.runInContext(fs.readFileSync(path.join(ROOT, 'js', 'ble-common.js'), 'utf8') + ';this.OD = OpenDisplayBLE;', ctx);
ctx.OpenDisplayFrameLayout = require('../httpdocs/js/od-frame-layout.js');
const ble = Object.create(ctx.OD.prototype);
ble.log = () => {};

let D = null;
async function dither() {
  if (D) return D;
  globalThis.window = globalThis.window || {};
  globalThis.window.dispatchEvent = () => {};
  globalThis.Event = globalThis.Event || class { constructor(t) { this.type = t; } };
  // dither.js fetches its vendored palettes next to itself; node's fetch has no file: URLs.
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, ...rest) => {
    const u = new URL(String(url));
    if (u.protocol !== 'file:') return realFetch(url, ...rest);
    const text = fs.readFileSync(u, 'utf8');
    return { ok: true, status: 200, text: async () => text, json: async () => JSON.parse(text) };
  };
  await import(path.join(ROOT, 'js', 'dither.js'));
  D = globalThis.window.OpenDisplayDither;
  return D;
}

// --- config packet bodies, as Firmware_Unified opendisplay_structs.h lays them out ---
function modeBody(modeIndex, name, passes, scheme = 0xff) {
  const d = new Array(37).fill(0);
  d[0] = 0; d[1] = modeIndex;
  for (let i = 0; i < name.length; i++) d[2 + i] = name.charCodeAt(i);
  d[14] = scheme; d[15] = passes;
  for (let i = 0; i < 8; i++) d[19 + i] = 0xff;     // lut_slot: none
  return d;
}
function calBody(modeIndex, measured, entries) {
  const d = [0, modeIndex, measured ? 1 : 0, entries.length];
  const s16 = v => { const u = Math.round(v * 100) & 0xffff; return [u & 0xff, u >> 8]; };
  for (const { code, lab } of entries) d.push(code & 0xff, (code >> 8) & 0xff, ...s16(lab[0]), ...s16(lab[1]), ...s16(lab[2]));
  return d;
}
function panelBody(codeMap) {
  return [0, 0, 1, 0x10, 0x27, 0, 0, ...codeMap, 1, 0];
}
function modesOf(entries, { measured = true, passes = 1, codeMap = [0, 1, 2, 3] } = {}) {
  const parsed = { packets: [
    { id: 0xB1, data: panelBody(codeMap) },
    { id: 0xAE, data: modeBody(0, 'full', passes) },
    { id: 0xB0, data: calBody(0, measured, entries) },
  ] };
  return ble.extractDriveModes(parsed);
}

// i1Pro values of ODF4DA34 (panel 0x1E, BWRY), 2026-11-17, D50 absolute, as stored
// (extractDriveModes adapts them to D65 on read).
const BWRY = [
  { name: 'black', code: 0, lab: [8.0, 4.0, -1.0] },
  { name: 'white', code: 1, lab: [56.0, -1.0, 0.0] },
  { name: 'yellow', code: 2, lab: [52.0, 16.0, 62.0] },
  { name: 'red', code: 3, lab: [21.0, 35.0, 25.0] },
];
// OD5BCEB3 (7.5" BWR). Red goes on the wire as both planes set: 2-bit value 3.
const BWR = [
  { name: 'black', code: 0, lab: [8.34, 4.59, -0.88] },
  { name: 'white', code: 1, lab: [55.78, -0.21, -0.28] },
  { name: 'red', code: 3, lab: [23.79, 36.72, 21.35] },
];
// One pixel per scheme colour, in the order given.
function swatches(rgbs) {
  const data = new Uint8ClampedArray(rgbs.length * 4);
  rgbs.forEach(([r, g, b], i) => data.set([r, g, b, 255], i * 4));
  return { width: rgbs.length, height: 1, data };
}
const RGB = { black: [0, 0, 0], white: [255, 255, 255], yellow: [255, 255, 0], red: [255, 0, 0] };

test('Lab D65 -> sRGB, absolute (a dark white stays dark)', () => {
  assert.deepEqual(C.labToSrgb([100, 0, 0]), { r: 255, g: 255, b: 255 });
  assert.deepEqual(C.labToSrgb([53.24, 80.09, 67.2]), { r: 255, g: 0, b: 0 });
  const w = C.labToSrgb([56, 0, 0]);
  assert.ok(Math.abs(w.r - w.g) <= 1 && Math.abs(w.g - w.b) <= 1, 'a neutral grey is neutral in sRGB');
  assert.ok(w.r > 125 && w.r < 145, `L* 56 is mid grey, got ${w.r}`);
});

test('the stored D50 Lab is adapted to D65 once: a neutral D50 white stays neutral', () => {
  const u = C.unitPalette(modesOf([{ code: 0, lab: [8, 0, 0] }, { code: 1, lab: [56, 0, 0] }]).modes[0], 0);
  const [L, a, b] = u.lab[1];
  assert.ok(Math.abs(L - 56) < 0.01 && Math.abs(a) < 0.01 && Math.abs(b) < 0.01, `D65 Lab ${u.lab[1]}`);
  const w = u.absolute[1];
  assert.ok(Math.abs(w.r - w.g) <= 1 && Math.abs(w.g - w.b) <= 1, 'neutral in sRGB');
});

test('BWRY 4 entries: parsed, ordered black/white/yellow/red, stored codes kept', () => {
  const shuffled = [BWRY[3], BWRY[1], BWRY[0], BWRY[2]];
  const u = C.unitPalette(modesOf(shuffled).modes[0], 3);
  assert.equal(u.ok, true);
  assert.equal(u.label, 'measured on this unit');
  assert.deepEqual(u.codes, [0, 1, 2, 3]);
  assert.deepEqual(u.colors[1], { r: 255, g: 255, b: 255 }, 'dithering: normalised to the unit white');
  assert.ok(u.absolute[1].r < 160, 'preview: the absolute (dark) white');
  assert.ok(u.colors[0].r > 40, 'the unit black keeps its contrast to white (not stretched to 0)');
});

test('white handling: normalised to the unit white, pure inks map to their own entry at any tone setting', async () => {
  const lib = await dither();
  const img = swatches([RGB.black, RGB.white, RGB.yellow, RGB.red]);
  const unit = C.unitPalette(modesOf(BWRY).modes[0], 3);
  for (const tone of [0, 0.5, 1]) {
    for (const mode of ['none', 'burkes']) {
      const r = lib.dither(img, { scheme: 3, mode, tone, gamut: tone, unitPalette: unit });
      assert.deepEqual(Array.from(r.indices), [0, 1, 2, 3], `${mode}, tone ${tone}`);
    }
  }
  // Why it must be normalised: absolute, red (L* 53) sits next to the unit's yellow (L* 52).
  // epaper-dithering 7 refuses such a palette outright rather than dither it wrongly.
  const E = await import(path.join(ROOT, 'js', 'vendor', 'epaper-dithering.js'));
  const nominal = ['#000000', '#ffffff', '#ffff00', '#ff0000'];
  assert.throws(() => new E.Palette(unit.lab.map((l, i) => ({ appearance: l, name: unit.names[i], nominal: nominal[i] })), true),
    /normalised to the panel's white/);
});

test('0x1E (yellow/red-swapped panel): yellow and red go out as their STORED codes, no code_map, no swap', async () => {
  const lib = await dither();
  for (const [yellowCode, redCode] of [[2, 3], [3, 2]]) {
    const entries = BWRY.map(e => ({ ...e, code: e.name === 'yellow' ? yellowCode : (e.name === 'red' ? redCode : e.code) }));
    const dm = modesOf(entries, { codeMap: [0, 1, 3, 2] });
    const unit = C.unitPalette(dm.modes[0], 3);
    const img = swatches([RGB.black, RGB.white, RGB.yellow, RGB.red]);
    const r = lib.dither(img, { scheme: 3, mode: 'none', panelIcType: 0x1e, unitPalette: unit });
    assert.equal(r.unitCodesUsed, true);
    assert.deepEqual(Array.from(r.indices), [0, 1, 2, 3], 'each swatch matched its own colour');
    const wire = Array.from(ble.buildWireCodes(img.data, 4, 3, 0x1e, r.indices, r.wireMap,
      [0, 1, 3, 2], r.wireMap));
    assert.deepEqual(wire, [0, 1, yellowCode, redCode]);
    // Without the unit codes the same indices would go through the 0xB1 code_map.
    const viaCodeMap = Array.from(ble.buildWireCodes(img.data, 4, 3, 0x1e, r.indices, r.wireMap, [0, 1, 3, 2]));
    assert.deepEqual(viaCodeMap, [0, 1, 3, 2]);
  }
});

test('BWR 3 entries: parse -> dither -> wire codes', async () => {
  const lib = await dither();
  const unit = C.unitPalette(modesOf(BWR).modes[0], 1);
  assert.equal(unit.ok, true);
  assert.deepEqual(unit.codes, [0, 1, 3]);
  const img = swatches([RGB.red, RGB.white, RGB.black]);
  const r = lib.dither(img, { scheme: 1, mode: 'none', unitPalette: unit });
  assert.equal(r.measuredLabel, 'measured on this unit');
  assert.deepEqual(Array.from(r.indices), [2, 1, 0]);
  assert.deepEqual(Array.from(ble.buildWireCodes(img.data, 3, 1, null, r.indices, r.wireMap, null, r.wireMap)), [3, 1, 0]);
  // The designer path (no dither indices): nearest scheme colour -> stored code.
  assert.deepEqual(Array.from(ble.buildWireCodes(img.data, 3, 1, null, null, null, null, unit.codes)), [3, 1, 0]);
});

test("Auto prefers: this unit's 0xB0 > library palette for the panel > ideal", async () => {
  const lib = await dither();
  const img = swatches([RGB.black, RGB.white, RGB.yellow, RGB.red]);
  const unit = C.unitPalette(modesOf(BWRY).modes[0], 3);
  assert.equal(lib.dither(img, { scheme: 3, panelIcType: 55, unitPalette: unit }).measuredId, 'unit');
  assert.equal(lib.dither(img, { scheme: 3, panelIcType: 55 }).measuredId, 'bwry397');
  assert.equal(lib.dither(img, { scheme: 3, panelIcType: 0x1e }).measuredId, null);
  // The manual picker still works: a chosen library palette or 'ideal' is honoured.
  assert.equal(lib.dither(img, { scheme: 3, paletteId: 'bwry397', unitPalette: unit }).measuredId, 'bwry397');
  assert.equal(lib.dither(img, { scheme: 3, paletteId: 'ideal', unitPalette: unit }).measuredId, null);
});

test('realistic preview shows the absolute measured colours; otherwise the ideal ones', async () => {
  const lib = await dither();
  const img = swatches([RGB.white]);
  const unit = C.unitPalette(modesOf(BWRY).modes[0], 3);
  const real = lib.dither(img, { scheme: 3, mode: 'none', unitPalette: unit, realistic: true });
  assert.deepEqual(real.preview.map(c => ({ ...c })), unit.absolute);
  const ideal = lib.dither(img, { scheme: 3, mode: 'none', unitPalette: unit });
  assert.deepEqual(ideal.preview[1], { r: 255, g: 255, b: 255 });
});

test('not used silently: measured flag clear, or fewer entries than the scheme has colours', async () => {
  const lib = await dither();
  const unmeasured = C.unitPalette(modesOf(BWRY, { measured: false }).modes[0], 3);
  assert.equal(unmeasured.ok, false);
  assert.match(unmeasured.reason, /not marked as measured/);
  const short = C.unitPalette(modesOf(BWRY.slice(0, 3)).modes[0], 3);
  assert.equal(short.ok, false);
  assert.match(short.reason, /has 3 entries; this colour scheme has 4 colours/);
  // dither.js ignores a refused palette and falls back (here: library palette for panel 55).
  const r = lib.dither(swatches([RGB.white]), { scheme: 3, panelIcType: 55, unitPalette: short });
  assert.equal(r.measuredId, 'bwry397');
  assert.equal(r.unitCodesUsed, false);
  // A mode without 0xB0 or a multi-pass mode: nothing to report (multi-pass has its own path).
  assert.equal(C.unitPalette({ name: 'full', passes: 1, palette: null }, 3), null);
  assert.equal(C.unitPalette(modesOf(BWRY, { passes: 3 }).modes[0], 3), null);
});

test('the display page and the designer load od-calibration.js', () => {
  for (const p of ['firmware/display/index.html', 'designer/index.html']) {
    const html = fs.readFileSync(path.join(ROOT, p), 'utf8');
    assert.ok(html.includes('<script src="/js/od-calibration.js"></script>'), p);
    assert.ok(html.includes('unitCodes'), p + ' passes the stored codes to the encoder');
  }
});

test('0xB0 cal_flags bit 1 (structs 2.4): 3-bit codes are decoded, and never used by the 2-bit paths', () => {
  // A 2-pass BWGBRY palette: entry k has pass-0 code k and pass-1 code 5 (blue), 3 bits each.
  const entries = [0, 1, 2, 3, 5, 6].map(k => ({ code: k | (5 << 3), lab: [50, 0, 0] }));
  const body = calBody(0, true, entries);
  body[2] |= 0x02;
  const parsed = { packets: [
    { id: 0xB1, data: panelBody([0, 1, 2, 3]) },
    { id: 0xAE, data: modeBody(0, 'colour20', 2) },
    { id: 0xB0, data: body },
  ] };
  const m = ble.extractDriveModes(parsed).modes[0];
  assert.equal(m.palette.codeBits, 3);
  assert.equal(JSON.stringify(m.palette.codes), JSON.stringify([0, 1, 2, 3, 5, 6].map(k => [k, 5])));
  // Multi-pass with 3-bit codes is uploadable; its pass frames need the display's 4 bpp scheme.
  assert.equal(m.uploadable, true);
  assert.equal(m.needs, null);
  assert.throws(() => ble.encodeCanvasMultipass({}, m.palette), /3-bit panel codes/);
  assert.throws(() => ble.encodeCanvasMultipass({}, m.palette, null, 0, null, 0), /3-bit panel codes/);
  // A 2-bit palette still decodes as before.
  const two = modesOf(BWRY).modes[0];
  assert.equal(two.palette.codeBits, 2);
  // Single-pass: a 3-bit palette is refused with a reason.
  const one = { name: 'full', passes: 1, palette: Object.assign({}, m.palette, { codes: m.palette.codes.map(c => [c[0]]) }) };
  assert.match(C.unitPalette(one, 3).reason, /3-bit panel codes/);
});

test('3-bit multi-pass (Spectra 6 colour20): each pass is a 4 bpp frame of the display scheme', () => {
  // Entry 0: black then white (codes 0, 1); entry 1: white then hold (1, 4); Lab far apart.
  const entries = [
    { code: 0 | (1 << 3), lab: [5, 0, 0] },
    { code: 1 | (4 << 3), lab: [95, 0, 0] },
  ];
  const body = calBody(0, true, entries);
  body[2] |= 0x02;
  const m = ble.extractDriveModes({ packets: [
    { id: 0xAE, data: modeBody(0, 'colour20', 2) },
    { id: 0xB0, data: body },
  ] }).modes[0];
  // 4x2 canvas: left half black, right half white.
  const W = 4, H = 2, px = new Uint8ClampedArray(W * H * 4);
  for (let i = 0; i < W * H; i++) { const v = (i % W) < 2 ? 0 : 255; px.set([v, v, v, 255], i * 4); }
  const canvas = { width: W, height: H, getContext: () => ({ getImageData: () => ({ width: W, height: H, data: px }) }) };
  const out = Array.from(ble.encodeCanvasMultipass(canvas, m.palette, null, 0, null, 4));
  // Two passes of 4x2 at 4 bpp = 4 bytes each, high nibble first.
  assert.deepEqual(out, [0x00, 0x11, 0x00, 0x11, 0x11, 0x44, 0x11, 0x44]);
});

test('the 0xAE tail EXPERIMENTAL flag is read; the pages warn before such a mode', () => {
  const ae = modeBody(3, 'colour16', 3, 10);
  ae.push(1, 0x01, 0, 0);   // v1 tail: ext_version 1, mode_flags EXPERIMENTAL
  const plain = modeBody(0, 'full', 1);
  plain.push(1, 0x00, 0, 0);
  const { modes } = ble.extractDriveModes({ packets: [{ id: 0xAE, data: plain }, { id: 0xAE, data: ae }] });
  assert.equal(modes.find(x => x.modeIndex === 3).experimental, true);
  assert.equal(modes.find(x => x.modeIndex === 0).experimental, false);
  const warn = ctx.OD.experimentalModeWarning({ name: 'partial_bw' });
  assert.match(warn, /experimental/);
  assert.match(warn, /held/);
  for (const p of ['firmware/display/index.html', 'designer/index.html']) {
    const html = fs.readFileSync(path.join(ROOT, p), 'utf8');
    assert.ok(html.includes('OpenDisplayBLE.experimentalModeWarning(m)'), p + ' asks before an experimental mode');
    assert.ok(html.includes("' (experimental)'"), p + ' labels experimental modes');
    assert.ok(html.includes('multipassFrameScheme'), p + ' passes the display scheme for 3-bit passes');
  }
});
