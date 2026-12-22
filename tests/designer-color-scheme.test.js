// The designer sends in the colour scheme of the connected display. One it cannot draw is refused
// with the reason; it never falls back to black/white data.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { loadPage } = require('./helpers/page-dom');

/** The designer after it read the config of a display with this scheme, and what it then sends. */
async function connected(colorScheme) {
  const page = await loadPage('designer/index.html');
  const sent = [];
  page.connect = scheme => {
    page.run(`bleLib = Object.assign(Object.create(OpenDisplayBLE.prototype), {
      isConnected: true, readFirmwareVersion: async done => done('3.4', null), readConfig: done => done([0], null),
      parseConfigBytes: () => ({ packets: [{ id: 0x20, data: [], displayConfig: { instanceNumber: 0, pixelWidth: 800, pixelHeight: 480, colorScheme: ${scheme} } }] })
    }); loadConfigFromBLE()`);
    page.run('bleLib').sendCanvasToDisplay = (canvas, sentScheme) => { sent.push(sentScheme); };
  };
  page.connect(colorScheme);
  return { page, sent, send: () => page.run('sendCanvasToDisplay()'), log: () => page.$('#bleLog').textContent };
}

for (const scheme of [0, 1, 2, 3, 4, 5, 6, 7]) {
  test(`colour scheme ${scheme} is sent as ${scheme}`, async () => {
    const { page, sent, send } = await connected(scheme);
    await send();
    assert.deepEqual(sent, [scheme]);
    assert.equal(page.$('#colorSchemeSelect').value, String(scheme));
  });
}

test('bwry16 (10) is still drawn and sent as BWRY', async () => {
  const { sent, send } = await connected(10);
  await send();
  assert.deepEqual(sent, [3]);
});

for (const [scheme, reason] of [[8, /Colour scheme 8 \(BWGBRY_SPLIT\) is retired/], [100, /colour scheme 100, which this page cannot send/]]) {
  test(`colour scheme ${scheme} is refused, also when another one is picked by hand`, async () => {
    const { page, sent, send, log } = await connected(scheme);
    assert.match(log(), reason);
    await send();
    page.$('#colorSchemeSelect').value = '4';
    page.$('#colorSchemeSelect').fire('change');
    await send();
    assert.deepEqual(sent, []);
    page.connect(4);
    await send();
    assert.deepEqual(sent, [4], 'the next display is not refused');
  });
}
