// BLE Tester, Sound card: the display plays the tones that were asked for.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { loadPage } = require('./helpers/page-dom.js');

// How firmware turns a tone index into Hz. Since 2.20 (od_buzzer.c in 3.x): quarter tones from 13.75 Hz,
// moved by octaves into 117..234. Before: 400 to 12000 Hz in even steps.
const quarterTones = i => {
  if (!i) return 0;
  while (i < 117) i += 24;
  while (i > 234) i -= 24;
  return 13.75 * 2 ** (i / 24);
};
const evenSteps = i => (i ? 400 + 11600 * (i - 1) / 254 : 0);

/** The page connected to a display with a buzzer. `heard()` is what the last command plays, in Hz. */
async function connected(version, toHz) {
  const page = await loadPage('firmware/display/index.html');
  let command;
  page.run('bleLib = Object.assign(Object.create(OpenDisplayBLE.prototype), { isConnected: true, encryptionSession: {} })')
    .sendHexCommand = async hex => { command = Buffer.from(hex, 'hex'); };
  page.run(`applyParsedConfig({ packets: [0x20, 0x29].map(id => ({ id, data: [],
    displayConfig: id === 0x20 && { instanceNumber: 0, pixelWidth: 800, pixelHeight: 480, colorScheme: 0 } })) })`);
  assert.equal(page.$('#buzzerControlPanel').style.display, 'block');
  page.run(`deviceVersionInfo = ${JSON.stringify(version)}`);
  return {
    preset(name) { page.run(`playBuzzerPreset('${name}')`); },
    tone(hz) {
      page.$('#buzzerHz1').value = hz;
      page.run('sendBuzzerPattern()');
    },
    // 00 77, instance, repeats, one pattern, step count, then (index, duration) per step
    heard: () => [...command.subarray(6)].filter((_, i) => i % 2 === 0).map(toHz)
  };
}
const octaves = (a, b) => Math.abs(Math.log2(a / b));

for (const [name, version] of [['firmware 3.4', { major: 3, minor: 4, patch: 0 }], ['firmware 2.20', { major: 2, minor: 20 }], ['firmware of unknown version', null]]) {
  test(name + ' plays the nearest quarter tone', async () => {
    const display = await connected(version, quarterTones);
    for (const hz of [440, 1000, 1500, 2000, 3000, 4000, 8000]) {
      display.tone(hz);
      assert.ok(octaves(display.heard()[0], hz) <= 1 / 48, `${hz} Hz plays ${Math.round(display.heard()[0])} Hz`);
    }
    display.preset('alarm');
    assert.deepEqual(display.heard().map(Math.round), [2960, 1480, 2960]);
    display.preset('double');
    assert.deepEqual(display.heard().map(Math.round), [1976, 0, 1976], 'the pause stays silent');
  });
}

for (const [name, version] of [['firmware 2.10', { major: 2, minor: 10 }], ['firmware 1.1', { major: 1, minor: 1, patch: 2 }]]) {
  test(name + ' still plays the nearest of its even steps', async () => {
    const display = await connected(version, evenSteps);
    for (const hz of [440, 1000, 2000, 3000, 8000]) {
      display.tone(hz);
      assert.ok(Math.abs(display.heard()[0] - hz) <= 23, `${hz} Hz plays ${Math.round(display.heard()[0])} Hz`);
    }
  });
}
