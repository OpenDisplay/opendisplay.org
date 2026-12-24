// The drive mode lists of the Designer and the BLE Tester: only modes that draw the picture they are
// sent, each with the number of colours its frames have.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { loadPage } = require('./helpers/page-dom');

// A 0xAE packet with one pass. Without a sequence it is a mode of a built-in controller (0xB3).
function mode(index, name, { scheme = 0xff, slot = 0xff, sequence = [0x00] } = {}) {
  const d = new Array(37).fill(0);
  d[1] = index;
  for (let i = 0; i < name.length; i++) d[2 + i] = name.charCodeAt(i);
  d[14] = scheme;
  d[15] = 1;
  d.fill(0xff, 19, 27);
  d[19] = slot;
  d[35] = sequence.length;
  return { id: 0xae, data: [...d, ...sequence] };
}
const native = (index, name, slot, scheme) => mode(index, name, { scheme, slot, sequence: [] });
// A 0xB0 packet: the measured colours of a mode.
const palette = (index, count) => ({ id: 0xb0, data: [0, index, 1, count, ...new Array(8 * count).fill(0)] });

const PAGES = {
  'designer/index.html': 'loadConfigFromBLE()',
  'firmware/display/index.html': 'applyParsedConfig(settings)'
};

async function list(file, colorScheme, modes) {
  const page = await loadPage(file, { globals: { confirm: () => true } });
  page.run(`bleLib = Object.assign(Object.create(OpenDisplayBLE.prototype), { isConnected: true, device: { id: 'A', name: 'A' },
    readConfig: done => done(new Uint8Array(1)), parseConfigBytes: () => settings, readFirmwareVersion: async () => {} });
    var settings = { packets: [{ id: 0x20, data: [], displayConfig: { instanceNumber: 0, pixelWidth: 400, pixelHeight: 300,
      colorScheme: ${colorScheme}, rotation: 0 } }, ...${JSON.stringify(modes)}] }; ${PAGES[file]}`);
  return { page, texts: page.$('#driveModeSelect').children.map(o => o.textContent) };
}

for (const file of Object.keys(PAGES)) {
  test(`${file}: 'partial' takes two pictures and is not offered`, async () => {
    const { page, texts } = await list(file, 0,
      [mode(0, 'full'), mode(1, 'partial'), mode(2, 'Partial'), mode(3, 'partial_bw'), mode(4, 'gray4', { scheme: 5 })]);
    assert.deepEqual(texts, ['full — 2 colours, 1 pass', 'partial_bw — 2 colours, 1 pass', 'gray4 — 4 colours, 1 pass']);
    assert.equal(page.run('selectedDriveMode().name'), 'full');
  });

  test(`${file}: modes that clear the panel or load the state show no picture and are not offered`, async () => {
    const { texts } = await list(file, 6, [native(0, 'full', 2), native(4, 'du', 1, 0), native(6, 'du4', 7, 6),
      native(10, 'init', 0), native(11, 'load', 0xfe, 6), native(12, 'loadbw', 0xfe, 0), mode(13, 'own', { slot: 0 })]);
    assert.deepEqual(texts, ['full — 16 colours, 1 pass', 'du — 2 colours, 1 pass', 'du4 — 4 colours, 1 pass',
      'own — 16 colours, 1 pass']);
  });

  test(`${file}: the colours are those that were measured, else those of the display`, async () => {
    for (const [scheme, colours] of [[1, 3], [2, 3], [3, 4], [4, 6], [7, 7], [99, '?']]) {
      const { texts } = await list(file, scheme, [mode(0, 'full'), mode(1, 'more'), palette(1, 5)]);
      assert.deepEqual(texts, [`full — ${colours} colours, 1 pass`, 'more — 5 colours, 1 pass'], `display ${scheme}`);
    }
  });
}
