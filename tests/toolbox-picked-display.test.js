// "Connect and set up" writes to the display that is picked in the Bluetooth list. With several
// displays nearby that can be a wrong pick, so a display that already has settings, or another chip
// than the settings are for, is only written after a question.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const V3 = require('../httpdocs/js/od-v3.js');
const { schemaOf, cut, storageSource, compositionSource } = require('./helpers/toolbox-compose.js');

const ROOT = path.join(__dirname, '..', 'httpdocs');
const presets = require('../httpdocs/js/od-simple-presets.js').toToolboxPresets(
  JSON.parse(fs.readFileSync(path.join(ROOT, 'firmware', 'toolbox', 'simple_config_presets.json'), 'utf8')), schemaOf());
const of = (list, id) => list.find(x => x.id === id);
const CHIP = { en04: V3.FW_TARGET.NRF52840, ee04: V3.FW_TARGET.ESP32 };
const nothingStored = () => Object.assign(new Error('The device has no stored configuration'), { noConfig: true });

/** The setup page with an EN04 chosen, or a shared link; the display picked in the list is `picked`. */
function world({ picked = 'en04', firmware = '3.4.0', stored = null, error = nothingStored(), connected = false, answer = true, shared = null } = {}) {
  const elements = new Map(), asked = [], writes = [], statuses = [], reads = [];
  const element = () => ({ hidden: false, textContent: '', innerHTML: '', value: '', dataset: {}, options: [], selectedOptions: [], appendChild() {}, setAttribute() {} });
  const none = () => {};
  const link = () => { ctx.bleLib.isConnected = true; ctx.tbFirmwareVersion = firmware; return ctx.tbRefreshIdent(); };
  const ctx = {
    OpenDisplayV3: V3, OpenDisplaySlideshow: require('../httpdocs/js/od-slideshow.js'), TextEncoder, TextDecoder, Uint8Array, URL,
    console: { log() {}, warn() {}, error() {} }, setTimeout, clearTimeout, fetch: async () => ({ ok: false }),
    document: { readyState: 'complete', addEventListener() {}, body: element(), createElement: element,
      getElementById(id) { if (!elements.has(id)) elements.set(id, element()); return elements.get(id); } },
    schema: schemaOf(), instances: { packets: [] }, editorBaseline: null, simpleConfigPresets: presets,
    simpleConfigSelections: { driverBoard: of(presets.driverBoards, 'en04'), display: of(presets.displays, 'ep75-800x480'), power: of(presets.powerOptions, 'battery-2000') },
    EDITOR_GROUPS: [], tbMode: 'setup', tbScreen: 'settings', tbPath: 'usb', tbFirmwareVersion: '', tbSlideshowInfo: undefined,
    tbSharedConfig: shared, tbSharedSlideshow: null, configureRunning: false, toolboxDeviceConfigured: false, tbConnectTarget: null, tbShowLog: false,
    isWifiEnabledInUi: () => false, isLedButtonPressEnabledInUi: () => false, isBuzzerButtonPressEnabledInUi: () => false, getFindMyProvisionFromUi: () => null,
    getEspDeepSleepSeconds: () => 300, validateWifiUi: () => true, validateFindMyUi: () => true, newSetupKey: none, configKeyHex: () => '', configEncryptionEnabled: () => false,
    tbWantsKey: () => false, toolboxDeviceName: () => 'OD333333', isAuthError: () => false, addLog: none, tbFlash: none, renderEditor: none, renderBuilderFromInstances: none, updateEditorChanges: none,
    tbSetBusy: none, tbClearBusy: none, tbRenderSlideshow: none, updateBackButton: none, updateStepStates: none, updateProgressBar: none, updateLeaveWarning: none, updateSimpleConfigStatus: none,
    tbSyncKeyAfterWrite: none, reboot: async () => {}, TOOLBOX_CONFIGURE_BTN_LABEL: 'Connect and set up', tbInstalledNameFilter: () => null,
    setSimpleConfigStatus(text, kind) { if (kind === 'error') statuses.push(text); }, showDone() { ctx.done = true; },
    connectToBleDevice: async () => { if (!ctx.bleLib.isConnected) await link(); },
    bleLib: { isConnected: false, delay: async () => {}, async disconnect() { this.isConnected = false; },
      readIdent: async () => Uint8Array.of(0, 0x46, 9, CHIP[picked], 0, 1),
      readConfig(done) { reads.push(picked); if (stored) done(stored, null); else done(null, error); }, writeConfig: async bytes => { writes.push(bytes); } }
  };
  vm.createContext(ctx);
  vm.runInContext([storageSource(), compositionSource()].concat(['startSimpleAutoInstall', 'writeConfigToDevice', 'tbPrepareSlideshowCommit', 'tbCommitSlideshow',
    'parseRawBytes', 'crc16ccittOpenDisplayOuter', 'bytesToHex', 'hexPad'].map(cut)).join('\n') + '\n' + fs.readFileSync(path.join(ROOT, 'js', 'toolbox-v3.js'), 'utf8'), ctx);
  ctx.tbAskMigration = async question => { asked.push(JSON.parse(JSON.stringify(question))); return { ok: answer }; };
  ctx.tbConfirmUntested = async () => true;
  return { ctx, asked, writes, statuses, reads,
    async press() { if (connected) await link(); await ctx.tbLoadDriveDb(); await ctx.startSimpleAutoInstall(); } };
}
/** The settings of a display that was set up before as `board` and got a name and a place. */
function settingsOf(board) {
  const { ctx } = world();
  ctx.simpleConfigSelections = { driverBoard: of(presets.driverBoards, board), display: of(presets.displays, 'ep75-800x480'), power: of(presets.powerOptions, 'battery-2000') };
  ctx.mergeSimpleConfigToFull();
  Object.assign(ctx.instances.packets.find(p => String(p.pid) === '44').fields, { friendly_name: 'Kitchen', device_location: 'Shelf' });
  return Uint8Array.from(ctx.collectPacketBytes());
}
/** The board and the name in a written config. */
function written(bytes) {
  const { ctx } = world();
  ctx.parseRawBytes(bytes);
  return { board: ctx.presetSelectionFromConfig().driverBoard.id, name: ctx.instances.packets.find(p => String(p.pid) === '44').fields.friendly_name || '' };
}
const NOTHING_WRITTEN = /^Nothing was written\./;

test('a display that already has settings is only written when the user wants to replace them', async () => {
  for (const board of ['en04', 'ee04']) for (const answer of [false, true]) {
    const w = world({ picked: board, stored: settingsOf(board), answer });
    await w.press();
    assert.equal(w.asked.length, 1, board);
    const [question] = w.asked;
    assert.equal(question.title, 'Replace the settings of OD333333?');
    for (const known of ['Kitchen, Shelf', of(presets.driverBoards, board).name, of(presets.displays, 'ep75-800x480').name]) assert.ok(question.lines.includes(known), known);
    assert.equal(question.lines.some(l => /another chip/.test(l)), board === 'ee04');
    assert.equal(w.writes.length, answer ? 1 : 0);
    if (answer) {
      assert.deepEqual(written(w.writes[0]), { board: 'en04', name: '' });
      assert.equal(w.ctx.done, true);
    } else {
      assert.match(w.statuses.at(-1), NOTHING_WRITTEN);
      assert.equal(w.ctx.bleLib.isConnected, false, 'the next press opens the list again');
    }
  }
});

test('a display with another chip is only written when the user wants it', async () => {
  for (const answer of [false, true]) {
    const w = world({ picked: 'ee04', answer });
    await w.press();
    assert.deepEqual(w.asked.map(q => q.title), ['Is OD333333 the right display?']);
    assert.match(w.asked[0].text, /The new settings are for Seeed EN04 \(NRF52840\).*another chip \(ESP32\)/);
    assert.equal(w.writes.length, answer ? 1 : 0);
    if (!answer) assert.match(w.statuses.at(-1), NOTHING_WRITTEN);
  }
});

test('a new display is set up without a question', async () => {
  const w = world();
  await w.press();
  assert.deepEqual([w.asked.length, w.writes.length, w.ctx.done], [0, 1, true]);
});

test('a display that was connected before, with its name on the button, is set up without a question', async () => {
  const w = world({ stored: settingsOf('en04'), connected: true });
  await w.press();
  assert.deepEqual([w.asked.length, w.writes.length, w.ctx.done], [0, 1, true]);
});

test('a shared link asks as well', async () => {
  const shared = settingsOf('en04');
  for (const answer of [false, true]) {
    const w = world({ stored: settingsOf('ee04'), picked: 'ee04', shared, answer });
    await w.press();
    assert.deepEqual(w.asked.map(q => q.title), ['Replace the settings of OD333333?']);
    assert.equal(w.writes.length, answer ? 1 : 0);
  }
});

test('nothing is written when the settings of the picked display cannot be read', async () => {
  for (const message of ['Config read timed out', 'Config read failed']) {
    const w = world({ error: new Error(message) });
    await w.press();
    assert.deepEqual([w.asked.length, w.writes.length], [0, 0], message);
    assert.ok(w.statuses.at(-1).includes(message));
    assert.equal(w.ctx.bleLib.isConnected, false, 'the next press opens the list again');
  }
});

test('a display on firmware 2.x, or of unknown version, is refused as before, without a question', async () => {
  for (const [firmware, why] of [['2.7.0', /^This display runs firmware 2\.x/], ['', /^The firmware version of this display could not be read/]]) {
    const w = world({ firmware, stored: settingsOf('en04') });
    await w.press();
    assert.deepEqual([w.asked.length, w.writes.length, w.reads.length], [0, 0, 0], firmware);
    assert.match(w.statuses.at(-1), why);
  }
});
