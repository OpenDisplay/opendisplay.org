// The numbers on the protocol pages are the ones the site's own client uses: frame sizes, the 4x4
// example, the chunked config write and the limits of a LAN frame.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..', 'httpdocs');
const read = file => fs.readFileSync(path.join(ROOT, file), 'utf8');
const dataFormat = read('protocol/display-data-format.html');
const bleFlow = read('protocol/ble-flow.html');
const standard = read('protocol/standard.html');
const S = require('../httpdocs/js/od-sec2.js');

const ctx = { window: {}, console, navigator: {}, document: {}, setTimeout, clearTimeout };
vm.createContext(ctx);
vm.runInContext(read('js/ble-common.js') + ';this.OD = OpenDisplayBLE;', ctx);
const client = new ctx.OD({});
client.log = () => {};

/** The bytes the client sends for a white image. */
function frame(scheme, width, height) {
  const data = new Uint8ClampedArray(width * height * 4).fill(255);
  return client.encodeCanvasToByteData({ width, height, getContext: () => ({ getImageData: () => ({ width, height, data }) }) }, scheme);
}

test('the data size of every color scheme is what the client sends, whether or not a row fills its last byte', () => {
  const sizes = [...dataFormat.matchAll(/<h2>Color Scheme (\d)[\s\S]*?Data Size:<\/strong> (.*?) bytes/g)];
  assert.equal(sizes.map(([, scheme]) => scheme).join(), '0,1,2,3,4,5,6');
  for (const [, scheme, formula] of sizes) {
    for (const [width, height] of [[800, 480], [122, 250], [125, 3]]) {
      const size = vm.runInNewContext(formula.replace(/÷/g, '/').replace(/×/g, '*'), { width, height, ceil: Math.ceil });
      assert.equal(size, frame(Number(scheme), width, height).length, `scheme ${scheme}, ${width}x${height}`);
    }
  }
});

test('the 4x4 example has the bytes the client sends for it', () => {
  assert.equal(dataFormat.match(/^Byte \d: /gm).length, frame(0, 4, 4).length);
});

test('the chunked config write example has the chunks the client sends', async () => {
  const [, example] = bleFlow.split('Example 3: Configuration Writing (Chunked)');
  const total = Number(/Total: (\d+)/.exec(example)[1]);
  const chunks = [...example.matchAll(/Chunk \d: (\d+) bytes/g)].map(m => Number(m[1]));
  const sent = [];
  client.isConnected = true;
  client._awaitConfigWriteAck = async () => {};
  client.sendHexCommand = async hex => { sent.push(hex.length / 2 - (sent.length ? 2 : 4)); };
  await client.writeConfig(new Uint8Array(total));
  assert.deepEqual(chunks, sent);
});

test('all pages give the same limit for LAN: a frame of 4096 bytes with its length, 4092 of them data', () => {
  assert.equal(/payload_length must be from 1 to (\d+)/.exec(bleFlow)[1], '4094');
  for (const page of [bleFlow, dataFormat]) assert.equal(/LAN: up to (\S+) bytes per chunk/.exec(page)[1], '4092');
});

test('the standard page tells claim mode of firmware 3.0 to 3.4 from claiming since 3.5', () => {
  const items = [...standard.matchAll(/<(li|tr)>([\s\S]*?)<\/\1>/g)].map(([, , html]) =>
    html.replace(/<[^>]+>/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/\s+/g, ' ').trim());
  const item = start => items.find(text => text.startsWith(start)) || '';
  const hex = (value, digits = 2) => value.toString(16).toUpperCase().padStart(digits, '0');
  for (const start of ['Be open without a key', 'Detect security']) {
    assert.match(item(start), /3\.0 to 3\.4/, start);
    assert.match(item(start), /3\.5/, start);
  }
  assert.match(item('Explain refusals'), new RegExp(`FF <cmd> ${hex(S.SEC_ERR.BUSY)} busy`));
  assert.match(item('Claiming'), new RegExp(`0x${hex(S.OP.CLAIM, 4)}.* 0x${hex(S.STATUS_FLAG.CLAIM_V2)} .*0x${hex(S.OP.STATUS, 4)}`));
  assert.match(item('Firmware update'), /3\.5.*unclaimed.*FF 51 FC over the LAN, and over Bluetooth until it has restarted/);
});
