// The v3 setup tool's presets come from Firmware_Unified (presets/generated/simple_config_presets.json,
// vendored as /firmware/toolbox/simple_config_presets.json by .github/scripts/sync-simple-config-presets.py)
// and are adapted to the toolbox shape by /js/od-simple-presets.js. They are the only presets: firmware
// 2.x is not set up any more (a 2.x display is updated to 3.x first).
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const TOOLBOX = path.join(__dirname, '..', 'httpdocs', 'firmware', 'toolbox');
const J = f => JSON.parse(fs.readFileSync(path.join(TOOLBOX, f), 'utf8'));
const V3 = require('../httpdocs/js/od-v3.js');
const SP = require('../httpdocs/js/od-simple-presets.js');
const H = require('./helpers/toolbox-compose.js');

const doc = J('simple_config_presets.json');
const schema = H.schemaOf();
const presets = SP.toToolboxPresets(doc, schema);
const hex = b => Buffer.from(b).toString('hex');

test('vendored file: the upstream schema, v1, no framed_hex', () => {
  assert.equal(doc.schema, SP.SCHEMA);
  assert.equal(doc.schema_version, SP.SCHEMA_VERSION);
  for (const d of doc.displays) for (const v of Object.values(d.drive || {})) assert.equal(v.framed_hex, undefined, d.id);
  assert.throws(() => SP.toToolboxPresets(Object.assign({}, doc, { schema_version: 2 }), schema), /schema_version/);
});

test('adapter: every board and power packet decodes and re-encodes to its body_hex byte for byte', () => {
  const tb = H.makeToolbox({ presets, gen: 'v3' });
  let n = 0;
  for (const b of doc.boards) {
    for (const p of b.packets) {
      assert.equal(hex(tb.encode(p.id, SP.decodeBody(schema, p.id, p.body_hex))), p.body_hex.toLowerCase(), b.id + ' 0x' + p.id.toString(16));
      n++;
    }
  }
  for (const p of doc.power) {
    assert.equal(hex(tb.encode(4, SP.decodeBody(schema, 4, p.body_hex))), p.body_hex.toLowerCase(), p.id);
    n++;
  }
  assert.ok(n > 100, n + ' packets');
});

test('ids and indexes agree with the website id registry (the shared ids /l and the setup links use)', () => {
  const reg = J('simple-config-id-registry.json');
  for (const [sec, list] of [['driverBoards', presets.driverBoards], ['displays', presets.displays], ['powerOptions', presets.powerOptions]]) {
    let shared = 0;
    for (const x of list) {
      if (reg[sec][x.id] == null) continue;
      assert.equal(Number(x.index), Number(reg[sec][x.id]), sec + ' ' + x.id);
      shared++;
    }
    assert.ok(shared > 0, sec);
  }
});

test('preset drive db: every display with drive data is driveable on its class', () => {
  const db = V3.buildDriveDb({ presets });
  for (const d of presets.displays) {
    for (const [cls, v] of Object.entries(d.drive)) {
      const t = V3.displayPanelIcType(d, 'v3', cls);
      if (v.status === 'native') { assert.ok(db.natives.get(t), d.id + ' native'); continue; }
      if (!V3.panelNeedsDriveData(t)) continue;
      assert.equal(V3.driveEntryFor(db, t, cls).usable, true, d.id + ' ' + cls);
      assert.equal(V3.driveAvailability(d, db, 'v3', cls).selectable, true, d.id + ' ' + cls);
    }
  }
});

test('3.x composes the board packets from the presets file', () => {
  const db = V3.buildDriveDb({ presets });
  for (const b of doc.boards) {
    const nb = presets.driverBoards.find(x => x.id === b.id);
    const disp = presets.displays.find(d => d.connectorPins.some(p => nb.connectorPins.includes(p)));
    if (!disp) continue;
    const tb = H.makeToolbox({ presets, gen: 'v3', cls: nb.driveClass, driveDb: db });
    const { packets } = tb.compose(nb, disp, presets.powerOptions[0]);
    const ids = new Set(packets.map(p => Number(p.pid)));
    for (const p of b.packets) assert.ok(ids.has(p.id), b.id + ' writes 0x' + p.id.toString(16));
  }
});

test('identifyPreset: a migrated nRF52811 config (3.0 panel id) is matched to its display preset', () => {
  const d = presets.displays.find(x => x.id === 'ssd1619-029-bwr');
  const pk = [
    { pid: '1', fields: {} },
    { pid: '2', fields: { simple_config_display_index: String(d.index) } },
    { pid: '32', fields: { panel_ic_type: String(0xE011), pixel_width: d.config.pixel_width, pixel_height: d.config.pixel_height } }
  ];
  const r = V3.identifyPreset(pk, presets);
  assert.equal(r.display && r.display.id, 'ssd1619-029-bwr');
  assert.equal(r.how.display, 'simple-config-index');
  delete pk[1].fields.simple_config_display_index;
  const r2 = V3.identifyPreset(pk, presets);
  assert.ok(r2.candidates.displays.some(x => x.id === 'ssd1619-029-bwr'), 'found by its 3.0 id');
});

test('3.x offers exactly each board\'s displays_3x; firmware 2.x is offered nothing', () => {
  const db = V3.buildDriveDb({ presets });
  for (const b of presets.driverBoards) {
    assert.ok(Array.isArray(b.displays3x), b.id + ' has displays_3x');
    const v3 = presets.displays.filter(d => SP.offeredOn(presets, b, d, 'v3').offered).map(d => d.id).sort();
    assert.deepEqual(v3, b.displays3x.slice().sort(), b.id + ' on 3.x');
    assert.deepEqual(SP.boardDisplays(presets, b).map(d => d.id).sort(), v3, b.id + ' listed');
    for (const id of b.displays3x) {
      const d = presets.displays.find(x => x.id === id);
      assert.ok(d, id);
      assert.equal(V3.driveAvailability(d, db, 'v3', b.driveClass).selectable, true, id + ' on ' + b.id);
    }
    for (const d of presets.displays) {
      for (const gen of ['v2', 'unknown']) {
        const o = SP.offeredOn(presets, b, d, gen);
        assert.equal(o.offered, false, d.id + ' on ' + b.id + ' ' + gen);
        assert.equal(o.code, 'firmware');
      }
    }
  }
});

test('the 2.x presets file is gone; every page reads simple_config_presets.json', () => {
  assert.equal(fs.existsSync(path.join(TOOLBOX, 'simple-config-presets.json')), false);
  const ROOT = path.join(TOOLBOX, '..', '..');
  for (const f of ['firmware/toolbox/index.html', 'designer/index.html', 'firmware/battery/index.html', 'l/index.html', 'js/ble-common.js']) {
    const src = fs.readFileSync(path.join(ROOT, f), 'utf8');
    assert.ok(!src.includes('simple-config-presets.json'), f);
  }
});

test('light presets (designer, battery, /l): names, sizes and power values from the canonical fields', () => {
  const L = SP.toLightPresets(doc);
  assert.equal(L.driverBoards.length, doc.boards.length);
  assert.equal(L.displays.length, doc.displays.length);
  assert.equal(L.powerOptions.length, doc.power.length);
  for (const d of L.displays) {
    const full = presets.displays.find(x => x.id === d.id);
    assert.deepEqual(d.config, full.config, d.id + ': same 0x20 fields as the toolbox reads');
  }
  const b = L.powerOptions.find(p => p.id === 'battery-2000');
  assert.equal(b.powerOption.battery_capacity_mah, '2000');
  // ble-common's layout lookup and every premade (designer) preset resolve.
  const ctx = { module: { exports: {} } };
  const src = fs.readFileSync(path.join(TOOLBOX, '..', '..', 'js', 'ble-common.js'), 'utf8');
  const m = /const PREMADE_SIMPLE_PRESETS = \[[\s\S]*?\n\];/.exec(src);
  assert.ok(m, 'PREMADE_SIMPLE_PRESETS');
  const premade = require('node:vm').runInNewContext(m[0] + ' PREMADE_SIMPLE_PRESETS', ctx);
  for (const p of premade) {
    const board = L.driverBoards.find(x => x.id === p.driverBoardId);
    assert.ok(board, p.name + ' board');
    assert.ok(board.displays3x.includes(p.displayId), p.name + ': display offered on its board');
    assert.ok(L.powerOptions.some(x => x.id === p.powerId), p.name + ' power');
  }
});

test('toolbox writes: refused on firmware 2.x and on an unread version, before any byte is sent', () => {
  const src = fs.readFileSync(path.join(TOOLBOX, '..', '..', 'js', 'toolbox-v3.js'), 'utf8');
  for (const fn of ['tbAssertConfigFits', 'tbWriteRawConfig']) {
    const body = src.slice(src.indexOf('function ' + fn), src.indexOf('\n}', src.indexOf('function ' + fn)));
    assert.match(body, /tbAssertConfigurable\(\)/, fn + ' checks the firmware first');
  }
});

test('every board install.board names a board of the vendored firmware 3 release (v3/index.json)', (t) => {
  const indexFile = path.join(TOOLBOX, 'v3', 'index.json');
  if (!fs.existsSync(indexFile)) return t.skip('v3/index.json not synced');
  const index = JSON.parse(fs.readFileSync(indexFile, 'utf8'));
  const missing = doc.boards
    .filter(b => b.install && b.install.board && !index.boards[b.install.board])
    .map(b => `${b.id} -> ${b.install.board}`);
  assert.deepEqual(missing, []);
});
