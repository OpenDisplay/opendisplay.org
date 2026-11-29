// The v3 setup tool's presets come from Firmware_Unified (presets/generated/simple_config_presets.json,
// vendored as /firmware/toolbox/simple_config_presets.json by .github/scripts/sync-simple-config-presets.py)
// and are adapted to the toolbox shape by /js/od-simple-presets.js. 2.x targets keep composing from the
// legacy simple-config-presets.json.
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
const legacy = J('simple-config-presets.json');
const presets = SP.withLegacyDisplays(SP.toToolboxPresets(doc, schema), legacy);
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

test('2.x targets compose from the legacy presets, byte for byte as before', () => {
  const dbN = V3.buildDriveDb({ presets });
  let n = 0;
  for (const ob of legacy.driverBoards) {
    const nb = presets.driverBoards.find(x => x.id === ob.id);
    assert.ok(nb, ob.id + ' is in simple_config_presets.json');
    const tO = H.makeToolbox({ presets: legacy, gen: 'v2', cls: nb.driveClass });
    const tN = H.makeToolbox({ presets, legacyPresets: legacy, gen: 'v2', cls: nb.driveClass, driveDb: dbN });
    const displays = legacy.displays.filter(d => d.connectorPins.some(p => ob.connectorPins.includes(p)));
    for (const od of displays.slice(0, 6)) {
      const nd = presets.displays.find(x => x.id === od.id);
      for (const op of legacy.powerOptions.slice(0, 3)) {
        const np = presets.powerOptions.find(x => x.id === op.id);
        assert.equal(hex(tN.compose(nb, nd, np).bytes), hex(tO.compose(ob, od, op).bytes), ob.id + '+' + od.id + '+' + op.id);
        n++;
      }
    }
  }
  assert.ok(n > 200, n + ' combos');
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

test('3.x offers exactly each board\'s displays_3x; 2.x exactly the 2.x presets\' pairings', () => {
  const db = V3.buildDriveDb({ presets });
  for (const b of presets.driverBoards) {
    assert.ok(Array.isArray(b.displays3x), b.id + ' has displays_3x');
    const v3 = presets.displays.filter(d => SP.offeredOn(presets, b, d, 'v3').offered).map(d => d.id).sort();
    assert.deepEqual(v3, b.displays3x.slice().sort(), b.id + ' on 3.x');
    // Everything displays_3x names is driveable on the board's class.
    for (const id of b.displays3x) {
      const d = presets.displays.find(x => x.id === id);
      assert.ok(d, id);
      assert.equal(V3.driveAvailability(d, db, 'v3', b.driveClass).selectable, true, id + ' on ' + b.id);
    }
    const lb = legacy.driverBoards.find(x => x.id === b.id);
    const v2 = presets.displays.filter(d => SP.offeredOn(presets, b, d, 'v2').offered).map(d => d.id).sort();
    const want = lb ? legacy.displays.filter(d => d.connectorPins.some(p => lb.connectorPins.includes(p))).map(d => d.id).sort() : [];
    if (lb) assert.deepEqual(v2, want, b.id + ' on 2.x');
    // The picker lists the union; nothing else.
    const listed = SP.boardDisplays(presets, b).map(d => d.id).sort();
    assert.deepEqual(listed, [...new Set(v3.concat(v2))].sort(), b.id + ' listed');
  }
  // A 2.x display Firmware_Unified dropped stays for 2.x and is never offered on 3.x.
  for (const d of presets.displays.filter(x => x.legacyOnly)) {
    for (const b of presets.driverBoards) assert.equal(SP.offeredOn(presets, b, d, 'v3').offered, false, d.id);
  }
});
