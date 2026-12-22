// BLE Tester: an image that cannot be rendered ends the upload with "Send failed", it does not leave
// the page on "Sending…". A QR text without a code is refused when it is added.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { loadPage } = require('./helpers/page-dom');

/** The page with a connected 800x480 display; `sent` counts the uploads that reach the library. */
async function connected() {
  const lib = {
    MODES: [{ value: 'auto', label: 'Auto' }], MEASURED: [], paletteForPanel: () => null, canonicalScheme: s => s, idealPalette() { throw new Error('no ink readout'); }, paint() {},
    dither: ({ width, height }) => ({ indices: new Uint8Array(width * height), preview: [{ r: 0, g: 0, b: 0 }], wireMap: [0], modeValue: 'auto', ms: 0 })
  };
  const page = await loadPage('firmware/display/index.html', { globals: { OpenDisplayDither: lib } });
  page.lib = lib;
  page.sent = 0;
  page.run('bleLib = Object.assign(Object.create(OpenDisplayBLE.prototype), { isConnected: true, encryptionSession: {} })')
    .sendCanvasToDisplay = async (canvas, scheme, { onComplete }) => { page.sent++; onComplete(true); };
  page.run(`applyParsedConfig({ packets: [1, 2, 4, 0x20].map(id => ({ id, data: [],
    displayConfig: id === 0x20 && { instanceNumber: 0, pixelWidth: 800, pixelHeight: 480, colorScheme: 0 } })) })`);
  await page.settled();
  return page;
}
const log = page => page.$('#logDisplay').textContent;

test('an upload whose image cannot be rendered fails and frees the page', async () => {
  const page = await connected();
  page.lib.dither = () => { throw new Error('no picture'); };
  await page.run('sendDirectWriteAuto()').catch(() => {});
  assert.equal(page.$('#uploadButton').textContent, 'Send failed');
  assert.equal(page.run('deviceBusyReason'), '');
  assert.match(log(page), /Error: no picture/);
  assert.equal(page.sent, 0);
});

test('a demo upload hears about it as well', async () => {
  const page = await connected();
  page.lib.dither = () => { throw new Error('no picture'); };
  page.results = [];
  const options = { onComplete: (ok, error) => page.results.push([ok, error.message]) };
  await page.run('(options => sendDirectWriteAuto(options))')(options).catch(() => {});
  assert.deepEqual(page.results, [[false, 'no picture']]);
});

test('a text too long for a QR code is refused, and the next upload goes out', async () => {
  const page = await connected();
  const text = 'x'.repeat(1300);
  page.$('#qrDataInput').value = text;
  page.run('addUserQR()');
  await page.settled();
  assert.equal(page.run('qrObjects.length'), 0);
  assert.match(log(page), /Cannot add this QR code: Too long data/);
  assert.equal(page.$('#qrDataInput').value, text, 'the text is still there to shorten');
  await page.run('sendDirectWriteAuto()');
  assert.equal(page.sent, 1);
  assert.equal(page.$('#uploadButton').textContent, 'Sent to device');
});

test('a QR code that fits is added and sent', async () => {
  const page = await connected();
  page.$('#qrDataInput').value = 'https://opendisplay.org';
  page.run('addUserQR()');
  await page.settled();
  await page.run('sendDirectWriteAuto()');
  assert.equal(page.run('qrObjects.length'), 1);
  assert.equal(page.sent, 1);
});
