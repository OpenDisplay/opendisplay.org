// Hardware added in the editor gets an instance number. A sensor or touch controller names its bus
// by this number, and the firmware uses no bus at all when two have the same one.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { makeToolbox, schemaOf, cut, storageSource } = require('./helpers/toolbox-compose.js');

function editor(packets) {
  const ctx = { schema: schemaOf(), instances: { packets }, editorOpenCards: new Set(), renderEditor() {}, tbFlash() {} };
  vm.createContext(ctx);
  vm.runInContext(storageSource() + '\n' + ['editorAddPacket', 'editorIsPinField', 'editorRemovePacket', 'parseValueToNumber'].map(cut).join('\n'), ctx);
  return ctx;
}
const of = (packets, pid) => packets.filter(p => p.pid === pid);
const numbers = (packets, pid) => of(packets, pid).map(p => Number(p.fields.instance_number));
const NUMBERED = Object.keys(schemaOf().packet_types)
  .filter(pid => schemaOf().packet_types[pid].fields.some(f => f.name === 'instance_number'));

test('hardware added after one was removed gets the free number', () => {
  assert.ok(NUMBERED.includes('36') && NUMBERED.includes('37'));
  for (const pid of NUMBERED) {
    const ctx = editor([]);
    for (let i = 0; i < 3; i++) ctx.editorAddPacket(pid);
    assert.deepEqual(numbers(ctx.instances.packets, pid), [0, 1, 2]);
    ctx.editorRemovePacket(of(ctx.instances.packets, pid)[0].uid);
    ctx.editorAddPacket(pid);
    assert.deepEqual(numbers(ctx.instances.packets, pid), [1, 2, 0], schemaOf().packet_types[pid].name + ': the others keep their numbers');
    ctx.editorAddPacket(pid);
    assert.deepEqual(numbers(ctx.instances.packets, pid), [1, 2, 0, 3]);
  }
});

test('hardware added to settings whose numbers do not start at 0 gets a free number', () => {
  const ctx = editor([{ uid: 'a', pid: '36', fields: { instance_number: '0x1' } }]);
  ctx.editorAddPacket('36');
  assert.deepEqual(numbers(ctx.instances.packets, '36'), [1, 0]);
});

test('setting up a board afterwards replaces the added hardware instead of adding it with the same number', () => {
  const presets = require('../httpdocs/js/od-simple-presets.js').toToolboxPresets(JSON.parse(fs.readFileSync(
    path.join(__dirname, '..', 'httpdocs', 'firmware', 'toolbox', 'simple_config_presets.json'), 'utf8')), schemaOf());
  const setUp = existing => makeToolbox({ presets }).compose(presets.driverBoards.find(b => b.id === 'reterminal-e1001'),
    presets.displays.find(d => d.id === 'ep75-800x480'), presets.powerOptions.find(p => p.id === 'battery-2000'), existing).packets;
  const ctx = editor([]);
  for (const pid of NUMBERED) ctx.editorAddPacket(pid);
  const packets = setUp(ctx.instances.packets), board = setUp([]);
  for (const pid of NUMBERED) {
    const own = numbers(board, pid);
    assert.deepEqual(numbers(packets, pid), own.length ? own : [0], schemaOf().packet_types[pid].name);
  }
});
