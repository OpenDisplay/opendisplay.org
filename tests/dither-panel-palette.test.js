// "Auto" dithers to the measured colours of a panel that has them. The panel is known by the panel
// type and colour scheme in its config, and the 13.3" and 7.09" Spectra 6 have scheme 4 on firmware 3
// and scheme 8 on 2.x. Those two have the same panel type and are told apart by their size.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { displays } = require('../httpdocs/firmware/toolbox/simple_config_presets.json');

/** The real dither.js with its WASM core. It fetches the palettes next to itself, node has no fetch for files. */
const dithering = (async () => {
  globalThis.window = { dispatchEvent() {} };
  const { fetch } = globalThis;
  globalThis.fetch = async (url, ...rest) => (String(url).startsWith('file:') ? new Response(fs.readFileSync(new URL(url))) : fetch(url, ...rest));
  await import(path.join(__dirname, '..', 'httpdocs', 'js', 'dither.js'));
  return window.OpenDisplayDither;
})();

// Red to blue from left to right, darker towards the bottom.
const photo = { width: 64, height: 48, data: new Uint8ClampedArray(64 * 48 * 4) };
for (let i = 0; i < 64 * 48; i++) {
  const x = (i % 64) / 63, light = 1 - Math.floor(i / 64) / 96;
  photo.data.set([255 * (1 - x) * light, 120 * light, 255 * x * light, 255], i * 4);
}

for (const [id, palette] of [['ep133a-spectra-1200x1600', 'spectra133'], ['ep709-spectra-1200x1600', 'spectra709']]) {
  test(`${id} is dithered to its own measured colours on firmware 3`, async () => {
    const lib = await dithering;
    const { fields, drive } = displays.find(d => d.id === id);
    const { color_scheme: scheme, active_width_mm: activeWidthMm, active_height_mm: activeHeightMm } = fields.display;
    const panel = { panelIcType: drive.default.panel_ic_type, scheme, activeWidthMm, activeHeightMm };
    const auto = lib.dither(photo, panel);
    assert.equal(auto.measuredId, palette);
    assert.deepEqual(auto.indices, lib.dither(photo, { ...panel, paletteId: palette }).indices);
    assert.notDeepEqual(auto.indices, lib.dither(photo, { ...panel, paletteId: 'ideal' }).indices);
  });
}

test('the other panels with measured colours keep them, the rest stay on the ideal ones', async () => {
  const lib = await dithering;
  const measured = (...panel) => lib.paletteForPanel(...panel)?.id ?? null;
  assert.equal(measured(66, 8, 203, 271), 'spectra133', '13.3" on firmware 2.x');
  assert.equal(measured(66, 8, 144, 108), 'spectra709', '7.09" on firmware 2.x, turned');
  assert.equal(measured(66, 4), 'spectra133', 'no size in the config');
  assert.equal(measured(35, 4, 160, 96), 'spectra73v2', '7.3" with its size');
  assert.equal(measured(35, 4), 'spectra73v2', '7.3"');
  assert.equal(measured(55, 3), 'bwry397', '3.97" BWRY');
  for (const [panel, scheme] of [[66, 3], [35, 3], [55, 4], [1, 4], [null, 4]]) assert.equal(measured(panel, scheme), null, `${panel}:${scheme}`);
});

test('the inks of the 7.09" and 13.3" stay solid, and greys on the 7.09" get less green than with the 7.3" colours', async () => {
  const lib = await dithering;
  const inks = [[0, 0, 0], [255, 255, 255], [255, 255, 0], [255, 0, 0], [0, 0, 255], [0, 255, 0]];
  const flat = rgb => ({ width: 64, height: 64, data: new Uint8ClampedArray(64 * 64 * 4).map((_, i) => (i % 4 < 3 ? rgb[i % 4] : 255)) });
  for (const paletteId of ['spectra709', 'spectra133']) {
    inks.forEach((rgb, ink) => {
      const { indices } = lib.dither(flat(rgb), { scheme: 4, mode: 'burkes', paletteId });
      assert.ok(indices.every(i => i === ink), `${paletteId}: ink ${ink}`);
    });
  }
  const green = paletteId => lib.dither(flat([96, 96, 96]), { scheme: 4, mode: 'burkes', paletteId }).counts[5];
  assert.ok(green('spectra709') < green('spectra73v2'));
});
