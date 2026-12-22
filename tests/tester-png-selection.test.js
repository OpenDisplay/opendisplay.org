// BLE Tester: "Download PNG" saves the dithered picture, without the frame around the selected text
// or QR code, which is drawn on the same canvas.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { loadPage } = require('./helpers/page-dom');

const PREVIEW = [{ r: 0, g: 0, b: 0 }, { r: 255, g: 255, b: 255 }];
const dithering = {
  MODES: [{ value: 'auto', label: 'Auto' }], MEASURED: [], paletteForPanel: () => null, canonicalScheme: s => s,
  idealPalette() { throw new Error('no ink readout'); },
  dither: ({ width, height }) => ({ indices: new Uint8Array(width * height), preview: PREVIEW, wireMap: [0, 1], modeValue: 'auto', ms: 0 }),
  paint: (ctx, width, height, indices, preview) => ctx.putImageData({ width, height, indices, preview }, 0, 0)
};
const frames = canvas => canvas.ops.filter(o => o.op === 'strokeRect' && o.strokeStyle === '#0ea5e9').length;

async function download(page) {
  page.$$('button').find(b => b.textContent === 'Download PNG').click();
  await page.settled();
  return page.downloads.pop();
}

for (const [what, input, add] of [['text', '#drawTextInput', 'addUserText()'], ['QR code', '#qrDataInput', 'addUserQR()']]) {
  test(`the PNG has no frame around the selected ${what}, the screen keeps it`, async () => {
    const page = await loadPage('firmware/display/index.html', { globals: { OpenDisplayDither: dithering } });
    page.$(input).value = 'Hello';
    page.run(add);
    await page.settled();
    const screen = page.$('#myCanvas');
    assert.equal(frames(screen), 1, 'what was just added is selected');

    const png = await download(page);
    assert.equal(frames(png), 0);
    const { indices, preview } = page.run('lastDither');
    assert.deepEqual(png.ops.at(-1).args, [{ width: screen.width, height: screen.height, indices, preview }, 0, 0]);
    assert.equal(frames(screen), 1);
  });
}

test('while the dithering still loads, the PNG is what the screen shows', async () => {
  const page = await loadPage('firmware/display/index.html');
  assert.deepEqual((await download(page)).ops, page.$('#myCanvas').ops);
});
