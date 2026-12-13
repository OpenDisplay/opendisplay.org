'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const V3 = require('../httpdocs/js/od-v3.js');
const SP = require('../httpdocs/js/od-simple-presets.js');
const H = require('./helpers/toolbox-compose.js');

const panel = Buffer.from([0, 4, 0, 0, 0, 0, 0, 0, 1, 2, 3, 1, 0]);
const mode = Buffer.alloc(37);
mode[14] = 0xFF;
mode[15] = 1;
mode[35] = 2;
const full = Buffer.concat([mode, Buffer.from([0, 0, 1, 0])]);
const probe = Buffer.from([0, 6, 1, 0, 9, 0x12, 1, 0, 0, 0xFF, 0xFF]);
const framed = (id, body, number = 0) => ({ id, number, body_hex: body.toString('hex') });
const defaults = [framed(177, panel), framed(174, full)];
const candidate = [
  framed(180, probe, 11),
  framed(181, Buffer.concat([Buffer.from([0, 177]), panel]), 12),
  framed(181, Buffer.concat([Buffer.from([0, 174]), full]), 13)
];
const legacySize = id => H.schemaOf().packet_types[id]?.fields.reduce((n, f) => n + Number(f.size), 0) ?? null;
const alternates = pk => pk.filter(p => V3.isPanelCandidatePid(p.pid));
const asRaw = pk => pk.map(p => ({ pid: String(p.id), raw: p.body_hex, number: p.number }));

function fixture(withCandidates = true) {
  const tb = H.makeToolbox({});
  const sys = { ic_type: '2' }, mfr = { manufacturer_id: '1', board_type: '9', board_revision: '1' };
  const fields = { pixel_width: 800, pixel_height: 480, color_scheme: 0 };
  const board = { id: 'sticky', index: 20, drive_class: 'default', displays_3x: ['panel'],
    connector_pins: [1], packets: [framed(1, Buffer.from(tb.encode(1, sys))), framed(2, Buffer.from(tb.encode(2, mfr)))] };
  if (withCandidates) board.panel_candidates = { panel: candidate };
  const doc = { schema: SP.SCHEMA, schema_version: 2, boards: [board],
    displays: [{ id: 'panel', index: 40, connector_pins: [1], panel_ic_type_2x: 68, fields: { display: fields },
      drive: { default: { panel_ic_type: 69, status: 'glass', verified: 'glass', packets: defaults } } }], power: [] };
  const presets = SP.toToolboxPresets(doc, H.schemaOf());
  const db = V3.buildDriveDb({ presets });
  const stored = [
    { pid: '1', fields: sys }, { pid: '2', fields: mfr },
    { pid: '32', fields: { ...fields, panel_ic_type: '68', instance_number: '0' } }
  ];
  return { presets, db, board: presets.driverBoards[0], display: presets.displays[0], stored };
}

test('ready-made setup writes the board and display alternate after the default data', () => {
  for (const enabled of [false, true]) {
    const { presets, db, board, display } = fixture(enabled);
    const tb = H.makeToolbox({ presets, driveDb: db });
    const { bytes, packets } = tb.compose(board, display, null, [{ pid: '178', raw: '00', fields: {} }]);
    const read = V3.walkConfig(bytes, legacySize);
    assert.ok(read.ok && read.crcOk);
    assert.deepEqual(read.packets.filter(p => p.id >= 174).map(p => p.id), [174, 177, 178, ...(enabled ? [180, 181, 181] : [])]);
    assert.deepEqual(read.packets.filter(p => V3.isPanelCandidatePid(p.id)).map(p => [p.body, p.number]),
      enabled ? candidate.map(p => [p.body_hex, p.number]) : []);
    const changed = tb.compose(board, { ...display, id: 'other-panel' }, null, Array.from(packets));
    assert.equal(alternates(changed.packets).length, 0);
  }
});

test('migration looks up matching board and display and stamps both alternate instance bytes', () => {
  const { stored, db, presets } = fixture();
  stored[2].fields.instance_number = 1;
  const plan = V3.planMigration({ packets: stored, db, presets, gen: 'v3', targetClass: 'default', panelIcType: 69 });
  assert.ok(plan.needed && !plan.blocked);
  assert.deepEqual(alternates(plan.add).map(p => p.pid), ['180', '181', '181']);
  for (const p of plan.add) assert.equal(p.raw.slice(0, 2), '01');
  for (const p of plan.add.filter(p => p.pid === '181')) assert.equal(p.raw.slice(4, 6), '01');
  const written = V3.applyMigration(stored, plan);
  assert.equal(alternates(written).length, 3);
  for (const pk of [written, written.filter(p => !V3.isPanelCandidatePid(p.pid))]) {
    assert.equal(V3.planMigration({ packets: pk, db, presets, gen: 'v3', targetClass: 'default' }).needed, false);
  }
});

test('migration leaves out the alternate on a board or panel mismatch or an ambiguous preset', () => {
  const edits = [
    [0, 'ic_type', '8'], [1, 'manufacturer_id', '2'], [1, 'board_type', '8'],
    [1, 'board_revision', '0'], [1, 'simple_config_driver_index', '19'],
    [1, 'simple_config_display_index', '39'], [2, 'panel_ic_type', '30'],
    [2, 'pixel_width', '799'], [2, 'pixel_height', '479'], [2, 'color_scheme', '5']
  ];
  for (const [i, key, value] of edits) {
    const { stored, db, presets } = fixture();
    stored[i].fields[key] = value;
    const plan = V3.planMigration({ packets: stored, db, presets, gen: 'v3', targetClass: 'default', panelIcType: 69 });
    assert.ok(plan.needed && !plan.blocked, key);
    assert.equal(alternates(plan.add).length, 0, key);
  }
  const { stored, db, presets, board } = fixture();
  presets.driverBoards.push({ ...board, id: 'also-sticky' });
  const plan = V3.planMigration({ packets: stored, db, presets, gen: 'v3', targetClass: 'default', panelIcType: 69 });
  assert.equal(alternates(plan.add).length, 0);
  assert.match(V3.describePlan(plan).join('\n'), /could not be matched to one preset/);
});

test('migration and ready-made setup only block an unreadable record that could hide an alternate', () => {
  const { stored, db, presets, board, display } = fixture();
  const unknown = { pid: '50', rawTail: '32ab40', fields: {} };
  const tb = H.makeToolbox({ presets, driveDb: db });
  const migrate = p => V3.planMigration({ packets: [...stored, p], db, presets, gen: 'v3', targetClass: 'default', panelIcType: 69 });
  const plan = migrate(unknown);
  assert.ok(plan.needed && !plan.blocked);
  assert.equal(alternates(plan.add).length, 3);
  assert.ok(V3.applyMigration([...stored, unknown], plan).includes(unknown));
  const composed = tb.compose(board, display, null, [...stored, unknown]);
  assert.ok(composed.packets.includes(unknown));
  assert.equal(alternates(composed.packets).length, 3);
  for (const byte of ['b4', 'B5']) {
    const hidden = { ...unknown, rawTail: unknown.rawTail + byte };
    const blocked = migrate(hidden);
    assert.ok(blocked.blocked);
    assert.match(blocked.reason, /configuration can’t be read/);
    assert.throws(() => tb.compose(board, display, null, [...stored, hidden]), /configuration can’t be read/);
  }
});

test('alternate contract is checked against the first stored default panel and full mode', () => {
  for (const [id, offset] of [[177, 1], [177, 7], [174, 14], [174, 15], [174, full.length - 1]]) {
    const { stored, db, presets } = fixture();
    const entry = V3.driveEntryFor(db, 69, 'default');
    const original = entry.packets.find(p => p.pid === String(id));
    const body = Buffer.from(original.raw, 'hex');
    body[offset] ^= 4;
    const bad = { ...original, raw: body.toString('hex') };
    entry.packets.unshift(bad);
    const plan = V3.planMigration({ packets: stored, db, presets, gen: 'v3', targetClass: 'default', panelIcType: 69 });
    assert.equal(alternates(plan.add).length, 0, id + ' byte ' + offset);
    assert.match(V3.describePlan(plan).join('\n'), /does not match the panel settings/);
    entry.packets.shift();
    entry.packets.push(bad);
    assert.equal(alternates(V3.planMigration({ packets: stored, db, presets, gen: 'v3', targetClass: 'default', panelIcType: 69 }).add).length, 3);
  }
});

test('a ready-made alternate matches the drive class, panel, and modes of the selected default', () => {
  const { board, display, db } = fixture();
  const entry = V3.driveEntryFor(db, 69, 'default');
  const select = (b, e) => alternates(V3.syncDrivePackets([], e, 'v3', null, 'default', b, display));
  assert.equal(select(board, entry).length, 3);
  assert.deepEqual(select({ ...board, driveClass: 'bg22' }, entry), []);
  assert.deepEqual(select(board, { ...entry, panelIcType: 70 }), []);
  assert.deepEqual(select(board, { ...entry, packets: [...entry.packets, { pid: '179', raw: '000000' }] }), []);
  const modes = entry.packets.map(p => p.pid === '174' ? { ...p, raw: '0001' + p.raw.slice(4) } : p);
  assert.deepEqual(select(board, { ...entry, packets: modes }), []);
});

test('migration replaces instance-zero orphans when display one has no drive data', () => {
  const { stored, db, presets } = fixture();
  Object.assign(stored[2].fields, { panel_ic_type: '69', instance_number: '1' });
  const otherDisplay = { pid: '32', fields: { ...stored[2].fields, instance_number: '2' } };
  const other = asRaw(defaults).map(p => ({ ...p, raw: '02' + p.raw.slice(2) }));
  other.push({ pid: '179', raw: '020000' });
  const orphans = [...asRaw(defaults), { pid: '179', raw: '000000' }, { pid: '180', raw: '03' + probe.toString('hex').slice(2) }];
  const pk = [...stored, otherDisplay, ...other, ...orphans];
  const migrate = packets => V3.planMigration({ packets, db, presets, gen: 'v3', targetClass: 'default' });
  const plan = migrate(pk);
  assert.ok(plan.needed && !plan.blocked);
  assert.deepEqual(plan.remove, orphans);
  const written = V3.applyMigration(pk, plan);
  assert.ok(other.every(p => written.includes(p)));
  assert.ok(orphans.every(p => !written.includes(p)));
  assert.equal(migrate([...written, ...orphans]).needed, false);
  const orphan = { pid: '177', raw: '03' + panel.toString('hex').slice(2) };
  assert.ok(!V3.syncDrivePackets([...pk, orphan], null, 'v3').includes(orphan));
});

test('replacing a default keeps the other display alternate, and a layout-only write keeps both', () => {
  const { stored, db } = fixture();
  stored[2].fields.panel_ic_type = '69';
  stored.push({ pid: '32', fields: { ...stored[2].fields, instance_number: '1' } });
  const other = asRaw(candidate).map(p => ({ ...p, raw: '01' + p.raw.slice(2) }));
  const own = asRaw(candidate);
  const pk = [...stored, ...asRaw(defaults), ...own, ...other];
  const layoutOnly = V3.applyMigration(pk, { add: [], remove: [], display: { fields: { frame_split: '1' } } });
  assert.deepEqual(alternates(layoutOnly), [...own, ...other]);
  const plan = V3.planMigration({ packets: pk, db, gen: 'v3', targetClass: 'default', panelIcType: 69 });
  assert.deepEqual(alternates(plan.remove), own);
  assert.deepEqual(alternates(V3.applyMigration(pk, plan)), other);
  assert.deepEqual(alternates(V3.applyMigration(pk, { add: [asRaw(defaults)[1]], remove: [] })), other);
  assert.deepEqual(alternates(V3.syncDrivePackets(pk, null, 'v3')), other);
});

test('removing a windowed mode clears only its display alternate', () => {
  const windowMode = Buffer.from(mode);
  windowMode[35] = 7;
  const raw = Buffer.concat([windowMode, Buffer.from([0, 0x0D, 0, 0, 0, 0, 0])]).toString('hex');
  const own = asRaw(candidate);
  const other = [{ pid: '180', raw: '01' + own[0].raw.slice(2) }];
  const { packets, dropped } = V3.dropModesNeedingWindow([{ pid: '174', raw }, ...own, ...other]);
  assert.equal(dropped.length, 1);
  assert.deepEqual(packets, other);
  const unknown = { pid: '50', rawTail: '32ab40' };
  assert.deepEqual(V3.dropModesNeedingWindow([{ pid: '174', raw }, unknown]).packets, [unknown]);
  assert.throws(() => V3.dropModesNeedingWindow([{ pid: '174', raw }, { ...unknown, rawTail: '3200b5' }]), /configuration can’t be read/);
});

test('plain alternate labels do not expose wrapped modes to hosts', () => {
  assert.deepEqual(V3.drivePacketsOf(asRaw(candidate)), []);
  assert.equal(V3.hasPanelPacket(asRaw(candidate)), false);
  const [check, , alternateMode] = candidate.map(p => V3.decodeDrivePacket(p.id, p.body_hex));
  assert.equal(check.text, 'Panel identification check');
  assert.equal(alternateMode.text, 'Alternate panel data');
  assert.equal(alternateMode.modeName, undefined);
});

test('a probe takes bytes but only the alternate wrappers count in the packet index', () => {
  const tb = H.makeToolbox({});
  const raw = asRaw(candidate).map(p => ({ ...p, fields: {} }));
  const base = Array.from({ length: 30 }, () => ({ pid: '178', raw: '00', fields: {} }));
  const plain = tb.compose(null, null, null, [...base]).bytes;
  const withAlternate = tb.compose(null, null, null, [...base, ...raw]).bytes;
  assert.equal(withAlternate.length - plain.length, candidate.reduce((n, p) => n + 4 + p.body_hex.length / 2, 0));
  assert.equal(V3.checkConfigSize(withAlternate.length, 'esp32', 'v3', { deviceMax: plain.length }).ok, false);
  assert.equal(V3.checkConfigIndex(withAlternate, legacySize, 'esp32').count, 32);
  assert.equal(V3.checkConfigIndex(withAlternate, legacySize, 'esp32').ok, true);
  const excess = tb.compose(null, null, null, [...base, ...raw, base[0]]).bytes;
  assert.equal(V3.checkConfigIndex(excess, legacySize, 'esp32').ok, false);
  const native = tb.compose(null, null, null, [...base, ...raw, { pid: '179', raw: '000000', fields: {} }]).bytes;
  assert.equal(V3.checkConfigIndex(native, legacySize, 'esp32').ok, false);
  assert.equal(V3.checkConfigIndex(native, legacySize, 'nrf52840').ok, true);
});
