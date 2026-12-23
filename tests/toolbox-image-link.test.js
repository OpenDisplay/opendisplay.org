// "Send an image" on the page of a display: what is in the link. A display with a key sends that key
// along with its settings, so the page knows it (Firmware_Unified docs/SECURITY_V3.md § 10.2, § 10.8).
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const P = require('../httpdocs/js/od-sec2-policy.js');
const { schemaOf, cut, storageSource } = require('./helpers/toolbox-compose.js');

const ROOT = path.join(__dirname, '..', 'httpdocs');
const KEY = 'c3'.repeat(16);
const settings = P.deviceReadView(P.buildBlob([{ number: 0, type: 0x01, body: new Uint8Array(22) }, { number: 0, type: 0x27, body: new Uint8Array(64) }]),
  { kDev: Uint8Array.from(Buffer.from(KEY, 'hex')) });

/** Draws the page of the connected display OD123456, whose settings were read, and returns what its image link says. */
function imageLink(firmware, sec2Link) {
  const elements = new Map();
  const element = () => ({ textContent: '', innerHTML: '', className: '', dataset: {}, options: [], classList: { toggle() {}, remove() {}, contains: () => false },
    appendChild() {}, setAttribute() {}, querySelector: () => ({}) });
  const get = id => { if (!elements.has(id)) elements.set(id, element()); return elements.get(id); };
  const ctx = {
    OpenDisplayV3: require('../httpdocs/js/od-v3.js'), OpenDisplaySlideshow: require('../httpdocs/js/od-slideshow.js'), TextEncoder, TextDecoder, URL, URLSearchParams,
    console: { log() {}, warn() {}, error() {} }, setTimeout, clearTimeout, fetch: () => new Promise(() => {}),
    document: { readyState: 'complete', addEventListener() {}, body: element(), createElement: element, getElementById: get },
    schema: schemaOf(), instances: { packets: [] }, simpleConfigPresets: null, simpleConfigSelections: {}, tbMode: 'setup', tbScreen: 'start', tbSharedConfig: null,
    tbFirmwareVersion: firmware, bleLib: { isConnected: true, device: { name: 'OD123456' }, sec2Link },
    addLog() {}, renderBuilderFromInstances() {}, renderEditor() {}, renderFirmwareCard() {}, renderFacts() {}, tbConfigFacts: () => []
  };
  vm.createContext(ctx);
  vm.runInContext(storageSource() + '\n' + ['parseRawBytes', 'comparePacketInstancesById', 'parseSizeToken', 'parseValueToNumber', 'parseValueToBytes', 'numToBytesLE',
    'crc16ccitt', 'crc16ccittOpenDisplayOuter', 'bytesToHex', 'hexPad', 'toolboxDeviceName', 'presetSelectionFromConfig', 'tbDeviceSec2', 'configKeyHex', 'renderDeviceHome'].map(cut).join('\n')
    + '\n' + fs.readFileSync(path.join(ROOT, 'js', 'toolbox-v3.js'), 'utf8'), ctx);
  ctx.parseRawBytes(settings);
  assert.equal(ctx.configKeyHex().toLowerCase(), KEY, 'the settings hold the key');
  ctx.renderDeviceHome();
  assert.equal(get('tbHomeMeta').textContent, 'Encrypted');
  const link = new URL(get('tbHomeSendLink').href, 'https://example.test/firmware/toolbox/');
  assert.equal(link.pathname, '/firmware/display/index.html');
  return link.searchParams;
}

test('Send an image: the link of a firmware 3 display names the display, not its key', () => {
  for (const firmware of ['3.0.0', '3.4.0', '3.5.0'])
    assert.equal(imageLink(firmware, { mode: 'sec2' }).toString(), 'device=OD123456', firmware);
});

test('Send an image: no key either while nothing says which firmware the display runs', () => {
  assert.equal(imageLink('', { mode: 'sec2' }).toString(), 'device=OD123456', 'no answer to the version question');
  assert.equal(imageLink('', { mode: null }).toString(), 'device=OD123456', 'connecting again');
});

test('Send an image: a firmware 2.x display gets its key with the link, the page behind it knows no other way', () => {
  const link = imageLink('2.27.1', null);
  assert.equal(link.get('device'), 'OD123456');
  assert.equal(link.get('key').toLowerCase(), KEY);
});
