// The editor's Export JSON and Import JSON: a display's settings come back as they were.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { cut, schemaOf, storageSource, compositionSource } = require('./helpers/toolbox-compose.js');
const presets = require('../httpdocs/js/od-simple-presets.js').toToolboxPresets(JSON.parse(fs.readFileSync(
  path.join(__dirname, '..', 'httpdocs', 'firmware', 'toolbox', 'simple_config_presets.json'), 'utf8')), schemaOf());

function world() {
  const ctx = {
    console: { log() {}, warn() {} }, TextEncoder, schema: schemaOf(), bleLib: null, simpleConfigMode: false, simpleConfigSelections: {},
    OpenDisplayV3: require('../httpdocs/js/od-v3.js'), OpenDisplaySlideshow: require('../httpdocs/js/od-slideshow.js'),
    instances: { packets: [] }, flashes: [], tbFlash: m => ctx.flashes.push(m), renderBuilderFromInstances() {},
    document: { getElementById: () => ({}), createElement: () => ({ click() {}, remove() {} }), body: { appendChild() {} } },
    Blob: class { constructor(parts) { ctx.file = JSON.parse(parts.join('')); } }, URL: { createObjectURL: () => '', revokeObjectURL() {} }
  };
  vm.createContext(ctx);
  vm.runInContext([storageSource(), compositionSource()].concat(['exportJsonConfig', 'importJsonConfig', 'editorPanelWait', 'parseRawBytes', 'bytesToHex', 'hexPad', 'crc16ccittOpenDisplayOuter'].map(cut)).join('\n'), ctx);
  return ctx;
}
const hex = ctx => Buffer.from(ctx.collectPacketBytes()).toString('hex');
const board = presets.driverBoards.find(b => b.id === 'ee04');
const display = presets.displays.find(d => d.id === 'ep29yr-168x384');
const settings = () => [
  { pid: '1', fields: { ...board.systemConfig } }, { pid: '2', fields: { ...board.manufacturerData } }, { pid: '32', fields: { ...display.config } }
];

test('export and import: the panel drive data of a firmware 3 display is kept', () => {
  const ctx = world();
  const drive = display.drive[board.driveClass].packets;
  assert.ok(drive.length);
  ctx.instances.packets = settings().concat(drive.map(p => ({ pid: p.pid, raw: p.raw, fields: {} })));
  const before = hex(ctx);
  ctx.exportJsonConfig();
  assert.deepEqual(ctx.file.packets.map(p => p.name), ['system_config', 'manufacturer_data', 'display']);
  assert.deepEqual(ctx.file.length_prefixed_packets.map(p => p.id).sort(), drive.map(p => String(p.pid)).sort());
  ctx.instances.packets = [];
  ctx.importJsonConfig(ctx.file);
  assert.equal(hex(ctx), before);
  assert.deepEqual(ctx.flashes, []);
});

test('export: settings without such packets look as before', () => {
  const ctx = world();
  ctx.instances.packets = settings();
  ctx.exportJsonConfig();
  assert.deepEqual(Object.keys(ctx.file), ['version', 'minor_version', 'packets', 'exported_at', 'exported_by']);
});

test('export and import: a Wi-Fi password of 61 characters and the server address stay', () => {
  const ctx = world(), end = 'q'.repeat(29), password = 'p'.repeat(32) + end;
  const server = Buffer.from('screens.example').toString('hex').padEnd(128, '0') + '8e09';   // address and port, the start of `reserved`
  ctx.instances.packets = settings().concat({ pid: '38', fields: { ssid: 'HomeNet', password, encryption_type: '3', reserved: server } });
  const before = hex(ctx);
  assert.ok(before.includes(server + Buffer.from(end).toString('hex')), 'the end of the password follows the server');
  ctx.exportJsonConfig();
  assert.equal(ctx.file.packets[3].fields.password, password);
  ctx.instances.packets = [];
  ctx.importJsonConfig(ctx.file);
  assert.equal(hex(ctx), before);
});

test('the USB pin keeps its byte: read and written back, exported and imported, and in a file of py-opendisplay', () => {
  const ctx = world(), power = { ...presets.powerOptions.find(p => p.id === 'battery-2000').powerOption, reserved: '0a090000' };   // wake info byte, USB pin
  ctx.instances.packets = settings().concat({ pid: '4', fields: power });
  const before = hex(ctx);
  assert.ok(before.includes('0a090000'));
  ctx.parseRawBytes(Buffer.from(before, 'hex'));
  assert.equal(hex(ctx), before, 'read and written back');
  ctx.exportJsonConfig();
  ctx.importJsonConfig(ctx.file);
  assert.equal(hex(ctx), before, 'exported and imported');
  ctx.instances.packets.find(p => p.pid === '4').fields.reserved = '0x0a090000';
  assert.equal(hex(ctx), before, 'as py-opendisplay writes it');
});

const HOLD_AND_TAIL = '27ff15000000000584' + '00' + '0102030405';   // hold pins, their levels, the panel wait, reserved

test('panel power wait: an edit changes its byte only', () => {
  const ctx = world(), fields = { reserved: HOLD_AND_TAIL };
  assert.equal(ctx.editorPanelWait(fields), 0);
  ctx.editorPanelWait(fields, 20);
  assert.equal(fields.reserved, '27ff15000000000584' + '14' + '0102030405');
  ctx.editorPanelWait(fields, 0);
  assert.equal(fields.reserved, HOLD_AND_TAIL);
});

test('import: a panel power wait that py-opendisplay names ends up in its byte, once', () => {
  const ctx = world();
  ctx.importJsonConfig({ packets: [{ id: '1', fields: { reserved: HOLD_AND_TAIL, pwr_settle_10ms: 20 } }] });
  assert.deepEqual({ ...ctx.instances.packets[0].fields }, { reserved: '27ff15000000000584' + '14' + '0102030405' });
});
