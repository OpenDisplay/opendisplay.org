// 4-colour wire codes: 2.x keeps the per-panel-id mapping, 3.x applies 0xB1 code_map once.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ctx = { window: {}, console, navigator: {}, document: {}, setTimeout, clearTimeout };
vm.createContext(ctx);
vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'httpdocs', 'js', 'ble-common.js'), 'utf8') + ';this.OD = OpenDisplayBLE; this.compress = transmissionModesSupportCompression;', ctx);
const enc = Object.create(ctx.OD.prototype);
enc.log = () => {};

const idx = Uint8Array.from([0, 1, 2, 3]); // black, white, yellow, red
const px = new Uint8Array(16);
const run = (panel, wireMap, codeMap4) => Array.from(enc.buildWireCodes(px, 4, 3, panel, idx, wireMap, codeMap4));

test('2.x: dither wireMap is used as before (code_map ignored when not passed)', () => {
  assert.deepEqual(run(0x1e, [0, 1, 3, 2], null), [0, 1, 3, 2]);
  assert.deepEqual(run(0x40, [0, 1, 2, 3], null), [0, 1, 2, 3]);
});

test('3.x: code_map replaces the per-panel-id swap, never stacks on it', () => {
  assert.deepEqual(run(0x1e, [0, 1, 3, 2], [0, 1, 3, 2]), [0, 1, 3, 2]);
  assert.deepEqual(run(0x40, [0, 1, 2, 3], [0, 1, 3, 2]), [0, 1, 3, 2]);
  assert.deepEqual(run(0x37, [0, 1, 2, 3], [0, 1, 2, 3]), [0, 1, 2, 3]);
});

test('3.x: the RGB fallback path (no dither indices) maps through code_map too', () => {
  const rgba = Uint8Array.from([0, 0, 0, 255, 255, 255, 255, 255, 255, 255, 0, 255, 255, 0, 0, 255]);
  const out = Array.from(enc.buildWireCodes(rgba, 4, 3, 0x40, null, null, [0, 1, 3, 2]));
  const logical = Array.from(enc.buildWireCodes(rgba, 4, 3, 0x40, null, null, null));
  assert.deepEqual(out, logical.map(c => [0, 1, 3, 2][c]));
});

test('GRAY4: the fallback tables without a GRAY4 map; the map (0xB1 panel_flags bit 2) when the caller passes it', () => {
  // No map: OpenDisplay § 1.5 fallback, (3,2,1,0) for 0x0028/0x0048 and (3,1,2,0) otherwise.
  assert.deepEqual(Array.from(enc.buildWireCodes(px, 4, 5, 0x28, idx, [3, 2, 1, 0], null)), [3, 2, 1, 0]);
  const levels = Uint8Array.from([0, 0, 0, 255, 80, 80, 80, 255, 150, 150, 150, 255, 255, 255, 255, 255]);
  assert.deepEqual(Array.from(enc.buildWireCodes(levels, 4, 5, 0x48, null, null, null)), [3, 2, 1, 0]);
  assert.deepEqual(Array.from(enc.buildWireCodes(levels, 4, 5, 0x40, null, null, null)), [3, 1, 2, 0]);
  // With the map: code = code_map[level], on the dither and the RGB path alike.
  assert.deepEqual(Array.from(enc.buildWireCodes(px, 4, 5, 0x28, idx, [3, 2, 1, 0], [0, 2, 1, 3])), [0, 2, 1, 3]);
  assert.deepEqual(Array.from(enc.buildWireCodes(levels, 4, 5, 0x40, null, null, [0, 2, 1, 3])), [0, 2, 1, 3]);
});

test('GRAY4: extractDriveModes reports the map only with panel_flags bit 2', () => {
  const b1 = flags => ({ id: 0xB1, data: Uint8Array.from([0, flags, 0, 0, 0, 0, 0, 0, 1, 2, 3, 0]) });
  assert.equal(enc.extractDriveModes({ packets: [b1(0x00)] }).gray4Map, null);
  assert.deepEqual(Array.from(enc.extractDriveModes({ packets: [b1(0x04)] }).gray4Map), [0, 1, 2, 3]);
});

test('other schemes are untouched by codeMap4', () => {
  const mono = Array.from(enc.buildWireCodes(px, 2, 0, 0x28, Uint8Array.from([0, 1]), [0, 1], [0, 1, 3, 2]));
  assert.deepEqual(mono, [0, 1]);
});

test('compression rule: supported if EITHER transmission_modes bit 0x01 or 0x02 is set', () => {
  for (const [modes, want] of [[0x01, true], [0x02, true], [0x03, true], [0x13, true], [0x00, false], [0x10, false], [0x08, false], [null, false], [undefined, false]]) {
    assert.equal(ctx.compress(modes), want, String(modes));
  }
});
