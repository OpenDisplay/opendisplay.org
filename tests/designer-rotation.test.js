// A display that is mounted turned (Rotation in its settings): the designer works in the size the
// display has as it hangs there, and the design is turned for the panel when it is sent, as the
// BLE Tester does it.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { loadPage } = require('./helpers/page-dom');

const WIDTH = 168, HEIGHT = 384;   // the panel itself

/** The designer. connect(rotation) reads the settings of a display, send() gives what goes to it. */
async function designer(saved = {}) {
  const page = await loadPage('designer/index.html', { saved });
  let sent = null;
  page.connect = (rotation, readError = null) => {
    page.run(`bleLib = Object.assign(Object.create(OpenDisplayBLE.prototype), {
      isConnected: true, readFirmwareVersion: async done => done('3.4', null),
      parseConfigBytes: () => ({ packets: [{ id: 0x20, data: [], displayConfig: { instanceNumber: 0,
        pixelWidth: ${WIDTH}, pixelHeight: ${HEIGHT}, colorScheme: 0, rotation: ${rotation} } }] })
    })`);
    page.run('bleLib').readConfig = done => done(readError ? null : [0], readError);
    page.run('bleLib').sendCanvasToDisplay = (canvas, scheme, options) => { sent = { canvas, scheme, options }; };
    page.run('loadConfigFromBLE()');
  };
  page.send = async () => { sent = null; await page.run('sendCanvasToDisplay()'); return sent; };
  page.size = () => ['#displayWidth', '#displayHeight'].map(id => Number(page.$(id).value))
    .concat(page.$('#previewCanvas').width, page.$('#previewCanvas').height);
  return page;
}

/** Where on the panel the library puts the pixel at the top left of the design, and the size of the frame. */
function topLeftOnPanel(page, { canvas: { width, height }, scheme, options }) {
  const data = new Uint8ClampedArray(width * height * 4).fill(255);
  data.fill(0, 0, 3);
  const design = { width, height, getContext: () => ({ getImageData: () => ({ width, height, data }) }) };
  const frame = page.run('bleLib').encodeCanvasToByteData(design, scheme, options.rotation,
    options.originalWidth, options.originalHeight);
  const black = [];
  frame.forEach((byte, i) => {
    for (let bit = 0; bit < 8; bit++) {
      if (!(byte & (0x80 >> bit))) black.push([(i % (WIDTH / 8)) * 8 + bit, Math.floor(i / (WIDTH / 8))]);
    }
  });
  return { bytes: frame.length, black };
}

for (const [rotation, size, corner] of [
  [0, [WIDTH, HEIGHT], [0, 0]],
  [1, [HEIGHT, WIDTH], [WIDTH - 1, 0]],
  [2, [WIDTH, HEIGHT], [WIDTH - 1, HEIGHT - 1]],
  [3, [HEIGHT, WIDTH], [0, HEIGHT - 1]]
]) {
  test(`mounted at ${rotation * 90} degrees: the design has the size ${size.join('x')} and arrives the right way up`, async () => {
    const page = await designer();
    page.connect(rotation);
    assert.deepEqual(page.size(), [...size, ...size], 'the size fields and the drawing area');
    assert.match(page.$('#bleLog').textContent, new RegExp(`Loaded: ${size.join('x')},`));
    const sent = await page.send();
    assert.deepEqual([sent.canvas.width, sent.canvas.height], size);
    assert.equal(sent.options.rotation, rotation);
    assert.deepEqual(topLeftOnPanel(page, sent), { bytes: WIDTH * HEIGHT / 8, black: [corner] });
  });
}

test('the next display is not turned like the one before', async () => {
  const page = await designer();
  page.connect(2);
  page.connect(0);
  assert.deepEqual(page.size(), [WIDTH, HEIGHT, WIDTH, HEIGHT]);
  assert.equal((await page.send()).options.rotation, 0);
});

test('size and rotation stay together when the settings cannot be read the next time', async () => {
  const first = await designer();
  first.connect(3);
  for (const page of [first, await designer(Object.fromEntries(first.storage))]) {
    page.connect(3, new Error('no answer'));
    const sent = await page.send();
    assert.deepEqual([sent.canvas.width, sent.canvas.height, sent.options.rotation], [HEIGHT, WIDTH, 3]);
  }
});

test('a design in the size of the panel itself is sent as it is, also to a turned display', async () => {
  const page = await designer();
  page.connect(1);
  page.$('#displayWidth').value = WIDTH;
  page.$('#displayHeight').value = HEIGHT;
  page.$('#displayHeight').fire('change');
  const sent = await page.send();
  assert.deepEqual([sent.canvas.width, sent.canvas.height], [WIDTH, HEIGHT]);
  assert.deepEqual(topLeftOnPanel(page, sent), { bytes: WIDTH * HEIGHT / 8, black: [[0, 0]] });
});
