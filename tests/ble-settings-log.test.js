// The settings of a display hold its key and the Wi-Fi password, and people copy the log of a page
// when they ask for help. So the log names the length of settings, never a part of them.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const P = require('../httpdocs/js/od-sec2-policy.js');
const { loadPage } = require('./helpers/page-dom.js');

const HTTPDOCS = path.join(__dirname, '..', 'httpdocs');
const settings = length => new Uint8Array(length).fill(0xa7);

/** The library of the website or the one of the rollback page, connected to a display that takes everything. */
function connected(file) {
  const ctx = { window: {}, console, navigator: {}, document: {}, setTimeout, clearTimeout, crypto: globalThis.crypto };
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(path.join(HTTPDOCS, file), 'utf8') + ';this.OpenDisplayBLE = OpenDisplayBLE;', ctx);
  const ble = new ctx.OpenDisplayBLE({}), log = [], written = [];
  // An answer can be a part of a larger buffer.
  const says = async (...bytes) => {
    ble.characteristic.value = new DataView(Uint8Array.of(9, 9, ...bytes, 9).buffer, 2, bytes.length);
    await (ble._onNotification || (event => ble.handleNotification(event)))({ target: ble.characteristic });
    await ble._rxChain;
  };
  const write = async data => { written.push(data.length); await says(0x00, data[1]); };
  Object.assign(ble, { isConnected: true, log: text => log.push(text), setStatus() {}, onNotification: (bytes, hex) => log.push('BLE< ' + hex),
    characteristic: { properties: { writeWithoutResponse: true }, writeValueWithResponse: write, writeValueWithoutResponse: write } });
  return { ble, log, written, says };
}

for (const file of ['js/ble-common.js', 'firmware/rollback/js/ble-common.js']) {
  test(`${file}: written settings are in the log with their length only`, async () => {
    for (const [length, pieces] of [[120, ['0041 120']], [450, ['0041 202', '0042 200', '0042 50']]]) {
      const { ble, log, written } = connected(file);
      await ble.writeConfig(settings(length));
      assert.equal(written.length, pieces.length);
      assert.doesNotMatch(log.join('\n'), /a7/i);
      assert.deepEqual(log.map(line => /^CMD> (\w+) .*\((\d+)B\)$/.exec(line)).filter(Boolean).map(([, command, bytes]) => command + ' ' + bytes), pieces);
    }
    const { ble, log, written } = connected(file);
    await ble.sendHexCommand('00 42 ' + 'a7'.repeat(16));   // spaces are allowed
    assert.equal(written.length, 1);
    assert.doesNotMatch(log.join('\n'), /a7/i);
  });

  test(`${file}: so are settings that come after the page stopped waiting for them`, async () => {
    const { log, says } = connected(file);
    await says(0x00, 0x40, 0x01, 0x00, ...settings(200));
    assert.doesNotMatch(log.join('\n'), /a7/i);
    assert.match(log.join('\n'), /\(204B\)/);
  });

  test(`${file}: so are settings that come without encryption while the page expects them encrypted`, async () => {
    const { ble, log, says } = connected(file);
    Object.assign(ble.encryptionSession, { authenticated: true, sessionKey: {}, sessionId: new Uint8Array(8) });
    await says(0x00, 0x40, 0x01, 0x00, ...settings(200));
    assert.doesNotMatch(log.join('\n'), /a7/i);
    assert.match(log.join('\n'), /Session ID mismatch[^]*\(204B\)/);
  });

  test(`${file}: other commands and answers are in the log as before`, async () => {
    const { ble, log, says } = connected(file);
    await ble.sendHexCommand('0053' + 'a7'.repeat(30));
    await says(0x00, 0x53, 0xa7);
    assert.deepEqual(log.map(line => line.toLowerCase()), ['cmd> 0053 payload: ' + 'a7'.repeat(20) + '... (30b)', 'ble< 00 53', 'ble< 00 53 a7']);
  });
}

for (const folder of ['toolbox', 'rollback']) {
  test(`${folder}: the console of the browser shows nothing of settings that are read or saved to a file`, async () => {
    const said = [], say = (...words) => said.push(...words);
    const fetch = async file => {
      const text = fs.readFileSync(path.join(HTTPDOCS, 'firmware', folder, path.basename(file)), 'utf8');
      return { ok: true, text: async () => text, json: async () => JSON.parse(text) };
    };
    const page = await loadPage(`firmware/${folder}/index.html`, { globals: { fetch, Blob, console: { log: say, info: say, warn: say, error: say } } });
    await page.settled();
    // Every packet, filled with one byte: key, Wi-Fi password and all the rest. Two bytes are only a number, for example of the panel.
    const packets = Object.entries(P.LEGACY_SIZES).map(([type, length], number) => ({ number, type: Number(type), body: new Uint8Array(length).fill(0x61) }));
    page.run('parseRawBytes')(P.buildBlob(packets));
    assert.ok(page.run('instances.packets').length > 5);
    page.$('#exportJsonBtn').click();
    assert.equal(page.downloads.length, 1);
    assert.doesNotMatch(JSON.stringify(said), /aaa|616161|97,97,97/);
  });
}
