// A configuration link (?config=<code>) is about 3000 characters long, and mail and chat programs
// cut such links. A part of the configuration must not be taken for the whole.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const V3 = require('../httpdocs/js/od-v3.js');
const { makeToolbox, schemaOf, cut, storageSource } = require('./helpers/toolbox-compose.js');

const presets = require('../httpdocs/js/od-simple-presets.js').toToolboxPresets(JSON.parse(fs.readFileSync(
  path.join(__dirname, '..', 'httpdocs', 'firmware', 'toolbox', 'simple_config_presets.json'), 'utf8')), schemaOf());
const of = (list, id) => list.find(x => x.id === id);
const CONFIG = makeToolbox({ presets, driveDb: V3.buildDriveDb({ presets }) })
  .compose(of(presets.driverBoards, 'ee04'), of(presets.displays, 'ep75-800x480'), of(presets.powerOptions, 'usb')).bytes;

function page() {
  const flashes = [], element = { textContent: '' };
  const ctx = {
    OpenDisplayV3: V3, OpenDisplaySlideshow: require('../httpdocs/js/od-slideshow.js'), TextEncoder, TextDecoder, URL, atob, btoa,
    console: { log() {}, warn() {}, error() {} }, setTimeout() {}, bleLib: null, schema: schemaOf(), instances: { packets: [] },
    editorBaseline: null, tbSharedConfig: null, addLog() {}, tbFlash: m => flashes.push(m),
    document: { getElementById: () => element }, navigator: { clipboard: { writeText: async () => {} } },
    window: { location: 'https://opendisplay.org/firmware/toolbox/?mode=edit', history: { replaceState(_, __, url) { ctx.link = url; } } },
    renderBuilderFromInstances() {}, updateEditorChanges() {}, renderSharedCard() {}, presetSelectionFromConfig: () => null
  };
  vm.createContext(ctx);
  vm.runInContext(storageSource() + '\n' + ['base64urlEncode', 'base64urlDecode', 'isToolboxEncodedConfigParam', 'loadConfigFromUrl',
    'tbLoadSharedConfig', 'shareEditorConfig', 'tbRemoveDisplayParams', 'parseRawBytes', 'collectPacketBytes', 'tbSlideshowPackets', 'comparePacketInstancesById',
    'parseSizeToken', 'parseValueToNumber', 'parseValueToBytes', 'numToBytesLE', 'crc16ccitt', 'crc16ccittOpenDisplayOuter',
    'bytesToHex', 'hexPad'].map(cut).join('\n'), ctx);
  return { ctx, flashes, pids: () => ctx.instances.packets.map(p => p.pid).sort().join() };
}
/** Open a link with this code: as a shared configuration, or in the editor. */
async function open(code, editor) {
  const p = page();
  p.ctx.getUrlParameter = name => name === 'config' ? code : null;
  await (editor ? p.ctx.loadConfigFromUrl() : p.ctx.tbLoadSharedConfig());
  return p;
}

const made = page();
made.ctx.parseRawBytes(CONFIG);
made.ctx.instances.packets.push({ pid: '39', fields: { encryption_enabled: '1', encryption_key: '01'.repeat(16) } });
made.ctx.shareEditorConfig();
const code = made.ctx.link.searchParams.get('config');

for (const editor of [false, true]) {
  const where = editor ? 'in the editor' : 'in the setup';
  test('a link the Toolbox made opens ' + where, async () => {
    const p = await open(code, editor);
    assert.deepEqual(p.flashes, []);
    assert.equal(p.pids(), made.pids());
  });
  test('a link that was cut off is refused ' + where, async () => {
    for (const length of [code.length - 1, code.length - 2, code.length - 300, 2000, 400, 60]) {
      const p = await open(code.slice(0, length), editor);
      assert.equal(p.pids(), '', length + ' characters');
      assert.equal(p.ctx.tbSharedConfig, null);
      assert.match(p.flashes.join(), /^This link\u2019s configuration couldn\u2019t be read/);
    }
  });
}
