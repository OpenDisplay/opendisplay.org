// "Restore settings from a file" that ends without a write: the page must go on with the settings
// of the connected display, not with those of the file.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const V3 = require('../httpdocs/js/od-v3.js');
const { makeToolbox, schemaOf, cut, storageSource } = require('./helpers/toolbox-compose.js');

const ROOT = path.join(__dirname, '..', 'httpdocs');
const presets = require('../httpdocs/js/od-simple-presets.js').toToolboxPresets(
  JSON.parse(fs.readFileSync(path.join(ROOT, 'firmware', 'toolbox', 'simple_config_presets.json'), 'utf8')), schemaOf());
const of = (list, id) => list.find(x => x.id === id);
function config(board, display, power, driveDb) {
  return makeToolbox({ presets, driveDb }).compose(of(presets.driverBoards, board), of(presets.displays, display), of(presets.powerOptions, power)).bytes;
}
const driveDb = V3.buildDriveDb({ presets });
const DISPLAY = config('reterminal-e1001', 'ep75-800x480', 'battery-2000', driveDb);
const FILE = config('opendisplay-73-color-kit', 'ep73-spectra-800x480', 'battery-4000', driveDb);
const FILE_2X = config('opendisplay-73-color-kit', 'ep73-spectra-800x480', 'battery-4000', null);

/** A connected firmware 3 display that has been read, and `file` picked for the restore. */
function world(file, answers, writeConfig = async () => {}) {
  const asked = [], flashes = [], elements = new Map();
  const element = () => ({ hidden: false, textContent: '', innerHTML: '', value: '', dataset: {}, options: [], selectedOptions: [], appendChild() {}, setAttribute() {} });
  const ctx = {
    OpenDisplayV3: V3, OpenDisplaySlideshow: require('../httpdocs/js/od-slideshow.js'), TextEncoder, TextDecoder, Uint8Array, URL,
    console: { log() {}, warn() {}, error() {} }, setTimeout, clearTimeout, fetch: async () => ({ ok: false }),
    document: { readyState: 'complete', addEventListener() {}, body: element(), createElement: element,
      getElementById(id) { if (!elements.has(id)) elements.set(id, element()); return elements.get(id); } },
    schema: schemaOf(), instances: { packets: [] }, editorBaseline: null, simpleConfigPresets: presets,
    simpleConfigSelections: { driverBoard: null, display: null, power: null },
    EDITOR_GROUPS: [], tbMode: 'setup', tbScreen: 'home', tbFirmwareVersion: '3.4.0', tbSharedSlideshow: null, tbSlideshowInfo: undefined,
    toolboxDeviceName: () => 'OD123456', isAuthError: () => false, addLog() {}, tbFlash: m => flashes.push(m),
    renderBuilderFromInstances() {}, renderEditor() {}, updateEditorChanges() {},
    renderDeviceHome: () => { ctx.shownBoard = ctx.presetSelectionFromConfig().driverBoard.id; },
    bleLib: { isConnected: true, delay: async () => {}, readIdent: async () => null, writeConfig }
  };
  vm.createContext(ctx);
  vm.runInContext(storageSource() + '\n' + ['parseRawBytes', 'collectPacketBytes', 'tbSlideshowPackets', 'comparePacketInstancesById', 'parseSizeToken',
    'parseValueToNumber', 'parseValueToBytes', 'numToBytesLE', 'crc16ccitt', 'crc16ccittOpenDisplayOuter', 'bytesToHex', 'hexPad',
    'editorMarkClean', 'editorSnapshot', 'editorNormalize', 'editorFieldChanged', 'editorChangeSummary',
    'presetSelectionFromConfig', 'simpleConfigPresetIndex'].map(cut).join('\n')
    + '\n' + fs.readFileSync(path.join(ROOT, 'js', 'toolbox-v3.js'), 'utf8'), ctx);
  ctx.tbPickFile = async () => ({ arrayBuffer: async () => new TextEncoder().encode(V3.makeBackup(file, { name: 'OD654321', firmware: '3.4.0' })) });
  ctx.tbAskMigration = async opts => { asked.push(opts.title); return answers.shift(); };
  ctx.parseRawBytes(DISPLAY);
  ctx.editorMarkClean();
  return { ctx, asked, flashes };
}
function assertShowsTheDisplay({ ctx }) {
  assert.equal(ctx.presetSelectionFromConfig().driverBoard.id, 'reterminal-e1001', 'the board a firmware update is for');
  assert.equal(ctx.shownBoard, 'reterminal-e1001', 'the page of the display is drawn again');
  assert.equal(ctx.editorChangeSummary().count, 0, 'the editor offers no changes to write');
  assert.deepEqual(Uint8Array.from(ctx.collectPacketBytes()), DISPLAY);
}

test('cancelling a restore keeps the settings of the display', async () => {
  const w = world(FILE, [{ ok: false }]);
  assert.equal(await w.ctx.tbRestoreConfig(null), 'declined');
  assert.deepEqual(w.asked, ['Restore the saved settings?']);
  assertShowsTheDisplay(w);
});

test('cancelling the restore of firmware 2.x settings keeps the settings of the display', async () => {
  const w = world(FILE_2X, [{ ok: false }]);
  assert.equal(await w.ctx.tbRestoreConfig(null), 'declined');
  assert.deepEqual(w.asked, ['Restore and update the settings']);
  assertShowsTheDisplay(w);
});

test('a restore that could not be written keeps the settings of the display', async () => {
  const w = world(FILE, [{ ok: true }], async () => { throw new Error('refused'); });
  assert.equal(await w.ctx.tbRestoreConfig(null), 'failed');
  assert.match(w.flashes.at(-1), /Restoring failed: refused/);
  assertShowsTheDisplay(w);
});

test('while the settings are restored after an update, the last page offers nothing else', async () => {
  const html = fs.readFileSync(path.join(ROOT, 'firmware', 'toolbox', 'index.html'), 'utf8');
  const row = html.slice(html.lastIndexOf('<div class="tb-actions">', html.indexOf('id="tbDoneTesterLink"')));
  const buttons = [...row.slice(0, row.indexOf('</div>')).matchAll(/id="(\w+)"/g)].map(m => m[1]);
  assert.ok(buttons.includes('tbDoneClaim'));
  const { ctx } = world(FILE, []);
  const hidden = () => buttons.filter(id => ctx.document.getElementById(id).hidden);
  let during = null;
  ctx.tbRestoreConfig = async () => { during = hidden(); return 'failed'; };
  await ctx.tbRestoreAfterUpdate('not restored');
  assert.deepEqual(during, buttons);
  assert.deepEqual(hidden(), [], 'all of them are back');
});
