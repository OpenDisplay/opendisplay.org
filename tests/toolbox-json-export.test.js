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
    instances: { packets: [] }, flashes: [], TB_NOT_IN_FILE: 'secrets not in the file', tbFlash: m => ctx.flashes.push(m), renderBuilderFromInstances() {},
    document: { getElementById: () => ({}), createElement: () => ({ click() {}, remove() {} }), body: { appendChild() {} } },
    Blob: class { constructor(parts) { ctx.file = JSON.parse(parts.join('')); } }, URL: { createObjectURL: () => '', revokeObjectURL() {} }
  };
  vm.createContext(ctx);
  vm.runInContext([storageSource(), compositionSource()].concat(['exportJsonConfig', 'importJsonConfig'].map(cut)).join('\n'), ctx);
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

// server_url, server_port, then password_ext, whose first byte says that the display has a password.
const SERVER = Buffer.from('screens.example').toString('hex').padEnd(128, '0') + '8e09';
const wifi = fields => ({ pid: '38', fields: { ssid: 'HomeNet', password: '', encryption_type: '3', ...fields } });

test('export and import: a stored Wi-Fi password stays marked, and the server address stays', () => {
  const ctx = world();
  ctx.instances.packets = settings().concat(wifi({ reserved: SERVER + '01' + '00'.repeat(28) }));
  const before = hex(ctx);
  ctx.exportJsonConfig();
  assert.equal(ctx.file.packets[3].fields.password_stored, '1');
  assert.deepEqual(ctx.flashes, ['secrets not in the file']);
  ctx.importJsonConfig(ctx.file);
  assert.equal(hex(ctx), before);
});

test('import: a file of py-opendisplay says that the display has a Wi-Fi password', () => {
  const ctx = world();
  ctx.importJsonConfig({ packets: [{ id: '38', fields: wifi({ reserved: '0x0', password_stored: '1' }).fields }] });
  assert.equal(ctx.instances.packets[0].fields.reserved, '00'.repeat(66) + '01' + '00'.repeat(28));
  ctx.instances.packets[0].fields.password = 'typed';
  ctx.exportJsonConfig();
  assert.equal(ctx.file.packets[0].fields.password_stored, undefined, 'a typed one is in the file');
});
