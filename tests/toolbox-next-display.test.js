// The Toolbox has one packet model for the whole page. What one display left in it must not end up
// in the settings of the next one.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { cut, schemaOf, storageSource, compositionSource } = require('./helpers/toolbox-compose.js');
const S = require('../httpdocs/js/od-simple-presets.js');

const HTTPDOCS = path.join(__dirname, '..', 'httpdocs');
const presets = S.toToolboxPresets(JSON.parse(fs.readFileSync(path.join(HTTPDOCS, 'firmware', 'toolbox', 'simple_config_presets.json'), 'utf8')), schemaOf());
const usbButton = cut('initToolboxUi').match(/document\.getElementById\('tbStartUsbBtn'\)\.onclick = [\s\S]*?\n  };/)[0];

const SECRETS = [
  { pid: '38', fields: { ssid: 'HomeNet', password: 'secret-of-A', encryption_type: '0x3' } },
  { pid: '39', fields: { encryption_enabled: '0x1', encryption_key: 'aa'.repeat(16) } },
  { pid: '45', fields: { flags: 1, fmdn_k: '10', fmdn_curve: '1', eik: 'bb'.repeat(32) } }
];

function world() {
  const elements = {};
  const el = id => elements[id] ||= {};
  const ctx = {
    console: { log() {}, warn() {} }, TextEncoder, TextDecoder, Uint8Array,
    Date: class extends Date { static now() { return 1764000000000; } },   // the settings carry the time they were made
    OpenDisplayV3: require('../httpdocs/js/od-v3.js'), OpenDisplaySlideshow: require('../httpdocs/js/od-slideshow.js'),
    schema: schemaOf(), simpleConfigPresets: presets, simpleConfigSelections: {}, instances: { packets: [] }, editorBaseline: null,
    document: { getElementById: el }, screen: null, showScreen(name) { ctx.screen = name; },
    // The options of the setup are all off.
    isWifiEnabledInUi: () => false, isLedButtonPressEnabledInUi: () => false, isBuzzerButtonPressEnabledInUi: () => false,
    getFindMyProvisionFromUi: () => null, getEspDeepSleepSeconds: () => 300,
    tbTargetGeneration: () => 'v3', tbTargetClass: () => 'default', tbSyncDrivePackets() {},
    tbMode: 'setup', tbPath: 'ble', tbSharedConfig: null, tbDeviceFromLink: false, tbLinkDeviceKnown: false, tbNameWait: 0,
    resetInstallState() {}, updateProgressBar() {}, updateSimpleConfigStatus() {}, updateEditorChanges() {}, tbForgetDisplay() {},
    renderBuilderFromInstances() {}, renderEditor() {}, addLog() {}, bleLib: { isConnected: false, disconnect() {} }
  };
  vm.createContext(ctx);
  vm.runInContext([storageSource(), compositionSource(), usbButton].concat([
    'resetSetupFlow', 'readDeviceConfig', 'parseRawBytes', 'crc16ccittOpenDisplayOuter', 'hexPad', 'bytesToHex',
    'editorMarkClean', 'editorSnapshot', 'editorNormalize', 'toolboxDeviceName'
  ].map(cut)).join('\n'), ctx);
  return Object.assign(ctx, {
    /** Pick the board and build its settings, as the install and the Set up button do. */
    setUp(id) {
      const driverBoard = presets.driverBoards.find(b => b.id === id);
      ctx.simpleConfigSelections = { driverBoard, display: S.boardDisplays(presets, driverBoard)[0], power: presets.powerOptions[0] };
      ctx.mergeSimpleConfigToFull();
      return ctx.bytes();
    },
    bytes: () => Buffer.from(ctx.collectPacketBytes()).toString('hex'),
    async readFrom(hex) {
      ctx.bleLib.readConfig = done => done(Buffer.from(hex, 'hex'), null);
      assert.equal(await ctx.readDeviceConfig(), 'ok');
    },
    pids: () => ctx.instances.packets.map(p => String(p.pid)),
    installOverUsb: () => el('tbStartUsbBtn').onclick()
  });
}
/** The config of a display that was set up as `id` and has Wi-Fi, a key and Find My. */
function configOf(id) {
  const ctx = world();
  ctx.setUp(id);
  ctx.instances.packets.push(...SECRETS);
  return ctx.bytes();
}
const alone = id => world().setUp(id);

test('Set up another device: the next board gets its own packets only', () => {
  const ctx = world();
  assert.notEqual(ctx.setUp('reterminal-sticky'), alone('ee04'));
  ctx.resetSetupFlow();
  assert.equal(ctx.instances.packets.length, 0);
  assert.equal(ctx.setUp('ee04'), alone('ee04'));
});

test('Set up another device: Wi-Fi, key and Find My of the display before are gone', async () => {
  const ctx = world();
  await ctx.readFrom(configOf('ee04'));   // set up again after an update that erased its settings
  ctx.setUp('ee04');
  assert.ok(['38', '39', '45'].every(pid => ctx.pids().includes(pid)), 'it is the same display so far');
  ctx.resetSetupFlow();
  assert.equal(ctx.setUp('ee04'), alone('ee04'));
});

test('Install over USB: nothing that was read from another display', async () => {
  for (const board of ['ee04', 'reterminal-sticky']) {
    const ctx = world();
    await ctx.readFrom(configOf(board));
    ctx.installOverUsb();
    assert.equal(ctx.screen, 'device');
    assert.equal(ctx.setUp('ee04'), alone('ee04'), 'after ' + board);
  }
});

test('a board picked by mistake leaves nothing in the settings of the right one', () => {
  const ctx = world();
  ctx.setUp('reterminal-sticky');
  assert.equal(ctx.setUp('ee04'), alone('ee04'));
});

test('a draft made in the editor without a display stays for the install', () => {
  const ctx = world();
  ctx.setUp('ee04');
  ctx.instances.packets.push({ pid: '35', fields: { instance_number: '0x1', sensor_type: '4', bus_id: '0' } });
  const draft = ctx.bytes();
  ctx.installOverUsb();
  assert.equal(ctx.setUp('ee04'), draft);
});

test('a shared link keeps its settings', () => {
  const shared = Buffer.from(configOf('ee04'), 'hex');
  const ctx = world();
  ctx.tbSharedConfig = shared;
  ctx.parseRawBytes(shared);
  ctx.editorMarkClean();
  ctx.installOverUsb();
  assert.equal(ctx.bytes(), shared.toString('hex'));
  ctx.instances.packets.pop();
  ctx.resetSetupFlow();
  assert.equal(ctx.bytes(), shared.toString('hex'));
});
