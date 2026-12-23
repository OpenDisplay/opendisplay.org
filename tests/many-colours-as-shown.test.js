// The modes with many colours (several frames per picture, such as colour16 and colour24): what the
// BLE Tester shows is what the display gets, and a design from the designer gets the nearest colour
// for every pixel, without dots on the paper and without shadows beside dark areas.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { loadPage } = require('./helpers/page-dom');

const W = 48, H = 40;
// Like the measured colours of real panels: the paper is a little brighter than the white of the
// screen, the black ink much lighter than its black.
const BLACK = 0, WHITE = 1, RED = 2;
const LAB = [[22, 5, -3], [102, -2, 4], [44, 55, 31], [83, 7, 71], [93, 17, 8], [61, 2, 16]];

/** 0xAE: the mode colour16, three frames. 0xB0: its colours, entry i with the panel codes i & 3, i >> 2, 0. */
const MODE = [0, 3, ...Buffer.from('colour16'.padEnd(12, '\0')), 0xff, 3, 0, 0, 0, ...Array(8).fill(0xff), ...Array(10).fill(0)];
const COLOURS = [0, 3, 1, LAB.length];
LAB.forEach((lab, i) => COLOURS.push(i, 0, ...lab.flatMap(v => [(v * 100) & 0xff, ((v * 100) >> 8) & 0xff])));

/** A page that read the settings of such a display. sent() is the colour number of every pixel it was sent. */
async function connected(file, globals = {}) {
  const page = await loadPage(file, { globals });
  let frames = null;
  page.run('bleLib = new OpenDisplayBLE({}); bleLib.isConnected = true; bleLib')._startFullUpload = upload => {
    frames = upload.chunks.flatMap(chunk => Array.from(chunk));
    upload.onComplete(true, null);
  };
  page.settings = { packets: [1, 2, 4, 0x20, 0xAE, 0xB0].map(id => ({ id, number: 0, data: { 0xAE: MODE, 0xB0: COLOURS }[id] || [],
    displayConfig: id === 0x20 && { instanceNumber: 0, pixelWidth: W, pixelHeight: H, colorScheme: 3, transmissionModes: 0 } })) };
  page.sent = () => {
    assert.equal(frames.length, 3 * W / 4 * H, 'three frames');
    return Array.from({ length: W * H }, (_, i) => [0, 1, 2].reduce((entry, pass) =>
      entry | (frames[pass * W / 4 * H + (i >> 2)] >> (6 - 2 * (i & 3)) & 3) << (2 * pass), 0));
  };
  return page;
}
/** How many pixels got another colour than they should. */
const wrong = (sent, wanted) => sent.filter((colour, i) => colour !== wanted[i]).length;

/** The BLE Tester with a stand-in for dither.js that chooses the colour choose(i) for pixel i. `late`: it has loaded only when the upload waits for it. */
async function tester(choose, dither = { BWRY16: 10, devicePaletteToPalette() {} }, late = false) {
  const page = await connected('firmware/display/index.html', { OpenDisplayDither: { MODES: [], MEASURED: [],
    paletteForPanel: () => null, canonicalScheme: s => s, idealPalette() { throw new Error('no ink readout'); }, paint() {},
    dither: ({ width, height }) => ({ indices: Uint8Array.from({ length: width * height }, (_, i) => choose(i)),
      preview: [{ r: 0, g: 0, b: 0 }], wireMap: [0, 1, 2, 3], modeValue: 'auto', ms: 0 }), ...dither } });
  page.run('applyParsedConfig')(page.settings);
  await page.settled();
  assert.equal(page.run('selectedDriveMode().name'), 'colour16');
  if (late) page.run('(lib => { delete globalThis.OpenDisplayDither; OpenDisplayBLE.ditherReady = async () => (globalThis.OpenDisplayDither = lib); })(OpenDisplayDither)');
  await page.run('sendDirectWriteAuto()');
  return page;
}

test('the BLE Tester sends the colours it has chosen for its preview', async () => {
  const chosen = Array.from({ length: W * H }, (_, i) => i % LAB.length);
  assert.equal(wrong((await tester(i => chosen[i])).sent(), chosen), 0);
});

test('the same when the picture is sent before dither.js has loaded', async () => {
  const chosen = Array.from({ length: W * H }, (_, i) => i % LAB.length);
  const page = await tester(i => chosen[i], undefined, true);
  assert.equal(wrong(page.sent(), chosen), 0);
  assert.doesNotMatch(page.$('#logDisplay').textContent, /dither\.js predates/);
});

test('colours chosen by an outdated dither.js, which knows only the four inks, are not taken as numbers of the mode\'s colours', async () => {
  const page = await tester(() => RED, {});
  assert.match(page.$('#logDisplay').textContent, /dither\.js predates/);
  assert.deepEqual([...new Set(page.sent())], [BLACK], 'the canvas of this test is black');
});

test('a design from the designer keeps its paper white and its edges clean', async () => {
  const page = await connected('designer/index.html');
  const wanted = Array.from({ length: W * H }, (_, i) => {
    const x = i % W, y = Math.floor(i / W);
    return y < 8 || y >= 24 ? WHITE : x >= 6 && x < 20 ? BLACK : x >= 26 && x < 40 ? RED : WHITE;
  });
  const screen = { [BLACK]: [0, 0, 0, 255], [WHITE]: [255, 255, 255, 255], [RED]: [255, 0, 0, 255] };
  const data = Uint8ClampedArray.from(wanted.flatMap(c => screen[c]));
  const design = { width: W, height: H, getContext: () => ({ getImageData: () => ({ width: W, height: H, data }) }) };
  page.run('(design => { designImage = () => design; })')(design);
  page.run('(settings => { bleLib.parseConfigBytes = () => settings; })')(page.settings);
  page.run('bleLib.readFirmwareVersion = async done => done("3.4", null); bleLib.readConfig = done => done([0], null); loadConfigFromBLE()');
  assert.equal(page.run('selectedDriveMode().name'), 'colour16');
  await page.run('sendCanvasToDisplay()');
  assert.equal(wrong(page.sent(), wanted), 0);
});
