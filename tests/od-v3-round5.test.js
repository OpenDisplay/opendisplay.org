// The firmware additions the website did not know yet (PROTOCOL_CHANGES_3.0 rows 3-7, 13, 14,
// 18; SECURITY_V2 § 5.2): extended READ_IDENT, limits from the device, the new NACK bytes,
// ACTION_INFO's 10th byte.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const V3 = require('../httpdocs/js/od-v3.js');

const ident = (target, flags, tail) => Uint8Array.from([0x00, 0x46, 0x00, target, 0x01,
  0xb8, 0x0b, 0x28, 0x01, 0x80, 0x00, 0x01, flags, ...(tail || [])]);

test('READ_IDENT: the full 3.0 tail (flags, max_config, max_seq_steps, escapes)', () => {
  const r = V3.parseReadIdent(ident(0x03, 0x08 | 0x10 | 0x04, [0xd0, 0x0f, 0x80, 0x00, 0x00]));
  assert.equal(r.target, 3); assert.equal(r.targetName, 'EFR32BG22');
  assert.equal(r.displays.length, 1); assert.equal(r.displays[0].panelIcType, 3000);
  assert.equal(r.builtinDriver, true); assert.equal(r.sec2, true); assert.equal(r.claimed, true);
  assert.equal(r.claimMode, false); assert.equal(r.legacySecretsOpen, false); assert.equal(r.needsMigration, false);
  assert.equal(r.maxConfig, 4048); assert.equal(r.maxSeqSteps, 128); assert.equal(r.escapes, 0);
});

test('READ_IDENT: every SEC bit lands on its own field (bits 3-6, not 2)', () => {
  const names = { 0x08: 'sec2', 0x10: 'claimed', 0x20: 'claimMode', 0x40: 'legacySecretsOpen', 0x04: 'builtinDriver', 0x02: 'needsMigration' };
  for (const [bit, name] of Object.entries(names)) {
    const r = V3.parseReadIdent(ident(1, Number(bit)));
    for (const other of Object.values(names)) assert.equal(r[other], other === name, `${name} vs ${other}`);
  }
});

test('READ_IDENT: a 2.x reply (no tail) and a short tail parse without guessing', () => {
  const old = V3.parseReadIdent(Uint8Array.from([0x00, 0x46, 0x00, 0x01, 0x00]));
  assert.equal(old.flags, null); assert.equal(old.sec2, false); assert.equal(old.maxConfig, null);
  const short = V3.parseReadIdent(ident(1, 0x01, [0x00, 0x10]));
  assert.equal(short.maxConfig, 4096); assert.equal(short.maxSeqSteps, null); assert.equal(short.escapes, null);
  assert.equal(V3.parseReadIdent(Uint8Array.from([0x00, 0x47, 0, 0, 0])), null);
});

test('fw_target: one value per family, 0x05 nRF52840 is new; 0x01 is ESP32 only', () => {
  assert.equal(V3.targetFromIdent(0x01), 'esp32');
  assert.equal(V3.targetFromIdent(0x05), 'nrf52840');
  assert.equal(V3.targetFromIdent(0x03), 'bg22');
  assert.equal(V3.targetFromIdent(0x04), 'nrf52811');   // Firmware_NRF 3.0
  assert.equal(V3.targetClassFromIdent(0x04), 'nrf52811');
  assert.equal(V3.targetClassFromIdent(0x05), 'default');
  assert.equal(V3.deviceTargetClass({ identTarget: 0x05, target: 'nrf52840' }).how, 'read-ident');
});

test('limits come from the device; the table is the fallback', () => {
  const dev = V3.limitsFromIdent(V3.parseReadIdent(ident(1, 0x01, [0x00, 0x10, 0x40, 0x00, 0x00])));
  assert.equal(dev.how, 'device'); assert.equal(dev.limits.max_steps, 64); assert.equal(dev.limits.window, false);
  assert.equal(dev.maxConfig, 4096);
  const tab = V3.limitsFromIdent(V3.parseReadIdent(Uint8Array.from([0x00, 0x46, 0x00, 0x03, 0x00])));
  assert.equal(tab.how, 'table'); assert.equal(tab.cls, 'bg22'); assert.equal(tab.limits.sleep_max, 20);
  assert.equal(V3.limitsFromIdent(null, 'default').cls, 'default');
  // The device limit feeds the pre-write gate.
  const head = n => '00' + '00' + '66756c6c0000000000000000' + '01' + '01' + '00' + '00' + '00' + 'ff'.repeat(8) + '00'.repeat(8) + V3.bytesToHex([n & 0xff, n >> 8]);
  const seq = '0110'.repeat(70) + '0000';
  const p = [{ pid: '174', raw: head(seq.length / 2) + seq }];
  assert.equal(V3.checkDrivePacketsFit(p, 'default').ok, true);
  assert.equal(V3.checkDrivePacketsFit(p, dev.cls, dev.limits).ok, false);
});

test('NACK bytes: NEEDS_MIGRATION, PANEL_BUSY, drive PANEL_BUSY, CONFIG_WRITE_BUSY, 0x10/0x11', () => {
  assert.equal(V3.explainNack([0xff, 0x70, 0x08, 0x00]).kind, 'needs_migration');
  assert.equal(V3.explainNack([0xff, 0x80, 0x08, 0x00]).kind, 'needs_migration');
  const pb = V3.explainNack([0xff, 0x76, 0x09, 0x00]);
  assert.equal(pb.kind, 'panel_busy'); assert.equal(pb.retry, true);
  const db = V3.explainNack([0xff, 0x85, 0x08, 0x02]);
  assert.equal(db.kind, 'panel_busy'); assert.equal(db.mode, 2);
  assert.equal(V3.explainNack([0xff, 0x41, 0x01, 0x00]).kind, 'config_busy');
  assert.equal(V3.explainNack([0xff, 0x42, 0x01, 0x00]).retry, true);
  assert.equal(V3.explainNack([0xff, 0x41, 0x10, 0x00]).kind, 'secrets_need_key');
  assert.equal(V3.explainNack([0xff, 0x41, 0x11, 0x00]).kind, 'key_mismatch');
  assert.equal(V3.explainNack([0xff, 0x41, 0x00, 0x00]).kind, 'failed');
  assert.equal(V3.explainNack([0x00, 0x41]), null);
});

test('ACTION_INFO: 9-byte replies still parse; byte 9 is the table count', () => {
  const nine = V3.parseActionInfo([0x00, 0x4c, 1, 4, 3, 1, 0]);
  assert.equal(nine, null, 'too short');
  const old = V3.parseActionInfo([0x00, 0x4c, 4, 3, 1, 0, 5, 9, 0xfb]);
  assert.equal(old.tables, null); assert.equal(old.entries, 4); assert.equal(old.lastTempC, -5);
  const neu = V3.parseActionInfo([0x00, 0x4c, 4, 3, 1, 2, 0, 0, 21, 2]);
  assert.equal(neu.tables, 2); assert.equal(neu.extraTables, true); assert.equal(neu.rejected, 2);
  assert.equal(neu.lastTempC, 21);
});

test('the reconnect wait after a config write is at least 30 s', () => {
  assert.ok(V3.RECONNECT_AFTER_CONFIG_MS >= 30000);
});

test('0xB3 for native-controller panels (IT8951 / parallel) from native_controllers, ESP32 only', () => {
  const fs = require('node:fs'), path = require('node:path');
  const gen = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'httpdocs', 'firmware', 'toolbox', 'drive-presets.json'), 'utf8'));
  assert.ok(gen.native_controllers && Object.keys(gen.native_controllers).length >= 6, 'vendored file keeps native_controllers');
  const db = V3.buildDriveDb({ generated: gen });
  const n = V3.nativeControllerFor(db, 3000);
  assert.equal(n.controllerClass, 'IT8951');
  assert.equal(n.packets[0].pid, '179');
  const disp = { uid: 'd', pid: '32', fields: { panel_ic_type: '3000' } };
  const plan = V3.planMigration({ packets: [disp], gen: 'v3', db, targetClass: 'default', chip: 'esp32' });
  assert.equal(plan.needed, true); assert.equal(plan.native, true);
  // schema_minor 6: the 0xB3, then the E1003's native modes (seq_len 0, a controller waveform each).
  const modes = gen.native_controllers['0x0BB8'].packets.filter(p => p.id === 0xAE);
  assert.ok(modes.length >= 10);
  // Firmware_Unified f894870: the native GRAY16 modes carry their 0xB0 palette (cal_flags CODES_4BIT).
  const cals = gen.native_controllers['0x0BB8'].packets.filter(p => p.id === 0xB0);
  assert.ok(cals.length >= 1);
  assert.equal(plan.add.length, 1 + modes.length + cals.length); assert.equal(plan.add[0].pid, '179');
  assert.match(plan.add[0].summary.text, /IT8951/);
  assert.deepEqual(plan.add.filter(p => p.pid === '174').map(p => p.raw), modes.map(p => p.body_hex));
  assert.deepEqual(plan.add.filter(p => p.pid === '176').map(p => p.raw), cals.map(p => p.body_hex));
  const gc16 = plan.add.find(p => p.summary.modeName === 'gc16');
  assert.equal(gc16.summary.native, true);
  assert.equal(gc16.summary.waveform, 'GC16');
  assert.match(gc16.summary.text, /controller waveform GC16/);
  const load = plan.add.find(p => p.summary.modeName === 'load');
  assert.equal(load.summary.waveform, 'load state');
  const out = V3.applyMigration([disp], plan, () => 'u');
  assert.equal(out.filter(p => p.pid === '179').length, 1);
  assert.equal(out.filter(p => p.pid === '174').length, modes.length);
  assert.equal(out.filter(p => p.pid === '176').length, cals.length);
  // Already there and the device drives it: nothing to do.
  const again = V3.planMigration({ packets: out, gen: 'v3', db, targetClass: 'default', chip: 'esp32', builtinDriver: true });
  assert.equal(again.needed, false);
  // Present but the device says it has no builtin driver: replace, never append a second.
  const fix = V3.planMigration({ packets: out, gen: 'v3', db, targetClass: 'default', chip: 'esp32', builtinDriver: false });
  assert.equal(fix.needed, true); assert.equal(fix.remove.length, 1 + modes.length + cals.length);
  const fixed = V3.applyMigration(out, fix, () => 'v');
  assert.equal(fixed.filter(p => p.pid === '179').length, 1);
  assert.equal(fixed.filter(p => p.pid === '174').length, modes.length, 'native modes replaced, never doubled');
  assert.equal(fixed.filter(p => p.pid === '176').length, cals.length, 'native palettes replaced, never doubled');
  // A sequence-driven mode left on a native panel is stale; the native modes are not.
  const seqMode = gen.panels['0x0002'].packets.find(p => p.id === 0xAE);
  const mixed = out.concat([{ uid: 's', pid: '174', raw: seqMode.body_hex, fields: {} }]);
  const clean = V3.planMigration({ packets: mixed, gen: 'v3', db, targetClass: 'default', chip: 'esp32', builtinDriver: true });
  assert.deepEqual(clean.remove.map(p => p.uid), ['s']);
  // Not an ESP32: blocked with a reason.
  const nrf = V3.planMigration({ packets: [disp], gen: 'v3', db, targetClass: 'default', chip: 'nrf52840' });
  assert.equal(nrf.blocked, true); assert.match(nrf.reason, /only by ESP32/);
});

test('H3: verifyDriveReadback accepts a 0xB3 set; syncDrivePackets writes and replaces a native entry', () => {
  const fs = require('node:fs'), path = require('node:path');
  const gen = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'httpdocs', 'firmware', 'toolbox', 'drive-presets.json'), 'utf8'));
  const db = V3.buildDriveDb({ generated: gen });
  assert.equal(V3.nativeDriveEntry(db, 3000, 'nrf52840'), null, 'ESP32 only');
  assert.equal(V3.nativeDriveEntry(db, 2, 'esp32'), null, 'not a native panel');
  const e = V3.nativeDriveEntry(db, 3000, 'esp32');
  const disp = { uid: 'd', pid: '32', fields: { panel_ic_type: '3000' } };
  const once = V3.syncDrivePackets([disp], e, 'v3', () => 'u', 'default');
  const twice = V3.syncDrivePackets(once, e, 'v3', () => 'v', 'default');
  assert.equal(twice.filter(p => p.pid === '179').length, 1);
  assert.equal(twice.length, once.length);
  // A config with the 0xB3 set and nothing else drive-related, as the device would read it back.
  const body = [];
  let n = 0;
  for (const p of twice.filter(p => p.raw != null)) { const b = V3.hexToBytes(p.raw); body.push(n++, Number(p.pid), b.length & 0xff, b.length >> 8, ...b); }
  const out = [0, 0, 1, ...body, 0, 0];
  out[0] = out.length & 0xff; out[1] = out.length >> 8;
  const bytes = Uint8Array.from(out);
  const crc = V3.outerCrc(bytes); bytes[bytes.length - 2] = crc & 0xff; bytes[bytes.length - 1] = crc >> 8;
  assert.deepEqual(V3.verifyDriveReadback(bytes, () => null).ok, true);
});

test('M13: the 0x27 the device inserts, its read view and the unclaimed SHOW_KEY are not "not kept"', () => {
  const P = require('../httpdocs/js/od-sec2-policy.js');
  const size = id => ({ 1: 22, 0x27: 64 })[id] ?? null;
  const sys = { number: 0, type: 0x01, body: new Uint8Array(22).fill(3) };
  const s27 = (key, flags = 0, pin = 0xff, enabled = 0, marker = 0) => {
    const b = new Uint8Array(64); b[0] = enabled; b.set(key, 1); b[19] = flags; b[20] = pin; b[21] = marker; return b;
  };
  const zero = new Uint8Array(16), kDev = new Uint8Array(16).fill(0x42);
  // Claimed: written without the key, stored at rest, read back with K_dev and the stored CRC.
  const written = P.buildBlob([sys, { number: 0, type: 0x27, body: s27(zero, 0x02) }]);
  const stored = P.buildBlob([sys, { number: 0, type: 0x27, body: s27(new Uint8Array(16).fill(7), 0x02, 0xff, 1, 2) }]);
  const read = P.deviceReadView(stored, { kDev });
  assert.equal(V3.walkConfig(read, size).crcOk, false, 'the read view keeps the stored CRC');
  assert.deepEqual({ ...V3.compareConfigs(written, read, size) }, { equal: true, reason: 'same packets' });
  // A write with no 0x27 on a claimed device: the stored one is inserted.
  assert.equal(V3.compareConfigs(P.buildBlob([sys]), read, size).equal, true);
  // Unclaimed: SHOW_KEY stored as 0.
  assert.equal(V3.compareConfigs(written, P.buildBlob([sys, { number: 0, type: 0x27, body: s27(zero) }]), size).equal, true);
  // A reset pin in force stays when the write has none.
  assert.equal(V3.compareConfigs(P.buildBlob([sys, { number: 0, type: 0x27, body: s27(zero) }]),
    P.buildBlob([sys, { number: 0, type: 0x27, body: s27(kDev, 0x04, 5, 1) }]), size).equal, true);
  // Anything else in 0x27 must be kept: the no-reset-pattern flag, the timeout.
  const other = s27(zero); other[19] = 0x08;
  assert.equal(V3.compareConfigs(written, P.buildBlob([sys, { number: 0, type: 0x27, body: other }]), size).equal, false);
  const t = s27(zero, 0x02); t[17] = 9;
  assert.equal(V3.compareConfigs(written, P.buildBlob([sys, { number: 0, type: 0x27, body: t }]), size).equal, false);
  // Other packets are compared as before.
  const sys2 = { number: 0, type: 0x01, body: new Uint8Array(22).fill(4) };
  assert.equal(V3.compareConfigs(written, P.buildBlob([sys2, { number: 0, type: 0x27, body: s27(kDev, 0x02, 0xff, 1) }]), size).equal, false);
  // The drive read-back check after a migration accepts the read view's CRC when a 0x27 is there.
  assert.equal(V3.verifyDriveReadback(read, size).reason, 'read-back is missing 0xB1 display_panel');
  const bad = P.buildBlob([sys]); bad[bad.length - 1] ^= 0xff;
  assert.equal(V3.verifyDriveReadback(bad, size).reason, 'read-back CRC mismatch');
});

test('M7: frame packing follows the config while the firmware version is unknown', () => {
  const none = { modes: [], codeMap: null };
  const v3cfg = { modes: [{ modeIndex: 0 }], codeMap: null };
  assert.equal(V3.deviceIsConfigDriven(null, v3cfg), true, 'no version yet: 0xAE says 3.x');
  assert.equal(V3.deviceIsConfigDriven(undefined, { modes: [], codeMap: [0, 1, 3, 2] }), true, '0xB1 says 3.x');
  assert.equal(V3.deviceIsConfigDriven(null, none), false);
  assert.equal(V3.deviceIsConfigDriven('3.3.0', none), true);
  assert.equal(V3.deviceIsConfigDriven('2.7.0', v3cfg), false, 'a version read wins');
  // Both upload pages decide the 3.x packing (frame layout, code map) with it.
  const fs = require('node:fs'), path = require('node:path');
  for (const f of ['firmware/display/index.html', 'designer/index.html']) {
    const src = fs.readFileSync(path.join(__dirname, '..', 'httpdocs', f), 'utf8');
    const fn = src.slice(src.indexOf('function deviceCodeMap4()'), src.indexOf('function deviceCodeMap4()') + 200);
    assert.match(fn, /deviceIsConfigDriven\(\w+, deviceDriveModes\)/, f);
  }
});

test('BLE tester: a single-pass drive mode with its own colour scheme is encoded in that scheme (E1003 gray16)', () => {
  const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
  const page = fs.readFileSync(path.join(__dirname, '..', 'httpdocs', 'firmware', 'display', 'index.html'), 'utf8');
  const fn = name => {
    const i = page.indexOf('function ' + name + '(');
    let d = 0, k = page.indexOf('{', i);
    for (let j = k; j < page.length; j++) { if (page[j] === '{') d++; else if (page[j] === '}' && --d === 0) return page.slice(i, j + 1); }
    throw new Error(name);
  };
  const sel = { colorSchemeSelect: { value: '0', disabled: false }, driveModeSelect: { value: '2', disabled: false } };
  const ctx = { document: { getElementById: id => sel[id] }, deviceDriveModes: { modes: [
    { modeIndex: 0, passes: 1, colorScheme: 0xFF }, { modeIndex: 2, passes: 1, colorScheme: 6 }, { modeIndex: 9, passes: 3, colorScheme: 10 }] } };
  vm.runInNewContext(fn('selectedDriveMode') + fn('currentColorScheme') + ';this.cs = currentColorScheme;', ctx);
  assert.equal(ctx.cs(), 6, 'gray16 draws in 16 greys on a panel set up monochrome');
  sel.driveModeSelect.value = '0';
  assert.equal(ctx.cs(), 0, 'mode 0 (0xFF): the display\'s scheme');
  sel.driveModeSelect.value = '9';
  assert.equal(ctx.cs(), 0, 'multi-pass keeps its own path');
  sel.driveModeSelect.disabled = true;
  assert.equal(ctx.cs(), 0);
});
