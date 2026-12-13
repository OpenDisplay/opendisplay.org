'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const Policy = require('../httpdocs/js/od-sec2-policy.js');
const V3 = require('../httpdocs/js/od-v3.js');
const B = require('../httpdocs/js/od-store-bindings.js');

const packet = (type, number, ...body) => ({ type, number, body: Uint8Array.of(...body) });
const binding = (...ids) => packet(B.TYPE, 43, 0, ids.length, ...ids);
const flash = packet(0x2B, 14, 0, 1, 0, 0, 4, 5, 6, 0, 0, 0, 0, 0, 7, ...new Uint8Array(19));
const opaque = packet(0xBF, 51, 1, 3, 5);
const build = (...packets) => Policy.buildBlob(packets, { version: 1 });
const ident = { target: 1, board: 'test-board' };
const discover = (ids = [0], protoMinor = 15, capabilities = 0x10) => ({ ids, protoMinor, capabilities });
const catalogue = {
  '1:test-board': [{ id: 17, label: 'Test NOR', backend: 'raw' }, { id: 18, label: 'Test SD', backend: 'sd' }],
  '3:test-board': [{ id: 18, label: 'Test SD', backend: 'sd' }],
  '6:test-board': [{ id: 18, label: 'Test SD', backend: 'sd' }]
};

test('an unrelated rewrite preserves the device binding record verbatim and appends it after baseline extended packets', () => {
  const target = build(flash, opaque, binding(17));
  const proposed = build(flash, packet(0xB2, 63, 0), opaque);
  const out = B.preserve(target, proposed);
  const edited = Policy.walk(out).packets;
  assert.deepEqual(edited.slice(0, -1), Policy.walk(proposed).packets);
  assert.deepEqual(edited.at(-1).body, binding(17).body);
  assert.equal(edited.at(-1).number, 43);
  assert.equal(out[0] + out[1] * 256, out.length);
  assert.ok(Policy.crcOk(out));
  assert.throws(() => B.preserve(target, build(flash, binding(18))), /connected device/);
  assert.throws(() => B.preserve(build(flash), target), /connected device/);
  assert.equal(B.preserve(null, proposed), proposed);
});

test('a future binding body passes through unchanged but cannot be interpreted or edited', () => {
  const future = packet(B.TYPE, 9, 42, 6, 12);
  const out = B.preserve(build(opaque, future), build(flash));
  assert.deepEqual(B.inspect(out).binding.body, future.body);
  assert.throws(() => B.idsOf(B.inspect(out).binding), /cannot be edited/);
  assert.throws(() => B.inspect(build(binding(1), binding(2))), /more than one/);
  for (const invalid of [binding(), binding(1, 1), binding(255), packet(B.TYPE, 0, 0, 2, 1)]) {
    assert.throws(() => B.idsOf(invalid), /cannot be edited/);
  }
});

test('editing a binding alone keeps baseline bytes, legacy selection, and an unrelated endpoint', () => {
  const request = build(flash, opaque, binding(17, 18));
  const out = B.replace(request, [18], discover([0, 17, 18]), ident, catalogue);
  assert.deepEqual(out.subarray(2, B.inspect(out).binding.offset - 4), request.subarray(2, B.inspect(request).binding.offset - 4));
  assert.deepEqual(B.idsOf(B.inspect(out).binding), [18]);
  const removed = B.replace(out, [], discover([0, 18]), ident, catalogue);
  assert.deepEqual(Policy.walk(removed).packets, Policy.walk(build(flash, opaque)).packets);
  assert.ok(Policy.crcOk(removed));
});

test('only confirmed capabilities and exact board-approved endpoint IDs permit a new binding', () => {
  const cfg = build(flash, opaque);
  assert.throws(() => B.replace(cfg, [17], discover([0], 14), ident, catalogue), /confirmed support/);
  assert.throws(() => B.replace(cfg, [17], discover([0], 15, 8), ident, catalogue), /confirmed support/);
  assert.throws(() => B.replace(cfg, [17], discover(), ident), /board-approved/);
  assert.throws(() => B.replace(cfg, [17], discover(), { ...ident, board: 'wrong-board' }, catalogue), /board-approved/);
  assert.throws(() => B.replace(cfg, [17], discover([0, 17]), ident, catalogue), /existing stores/);
  assert.throws(() => B.replace(cfg, [18], discover(), ident, catalogue), /legacy SD/);
  for (const target of [3, 6]) {
    assert.throws(() => B.replace(build(opaque), [18], discover(), { ...ident, target }, catalogue), /conflicts/);
  }
  assert.throws(() => B.replace(cfg, [17, 17], discover(), ident, catalogue), /distinct/);
  assert.throws(() => B.replace(build(flash, binding(17)), [], discover(), ident, catalogue), /could not be confirmed/);
  const out = B.replace(cfg, [17], discover(), ident, catalogue);
  assert.deepEqual(B.idsOf(B.inspect(out).binding), [17]);
  assert.deepEqual(B.inspect(out).packets.slice(0, -1), B.inspect(cfg).packets);
});

test('READ_IDENT board name is taken only from a complete valid board tail', () => {
  const fixed = [0, 0x46, 15, ident.target, 0, 1, 0, 16, 0, 0, 0];
  const name = Array.from(Buffer.from(ident.board));
  assert.equal(V3.parseReadIdent([...fixed, name.length, ...name, 0xff]).board, ident.board);
  assert.equal(V3.parseReadIdent([...fixed, name.length, ...name.slice(1)]).board, undefined);
  assert.equal(V3.parseReadIdent([...fixed, 1, 0x2F]).board, undefined);
  assert.equal(V3.parseReadIdent(fixed).board, undefined);
});

function toolboxGuard({ current, discovery = discover([0, 17]), owner = true, minor = 15, firmware = '3.0.0' } = {}) {
  const fs = require('node:fs');
  const vm = require('node:vm');
  const context = vm.createContext({
    Error, OpenDisplayV3: V3, OpenDisplayStoreBindings: B, OpenDisplaySec2Policy: Policy,
    document: { readyState: 'loading', addEventListener() {} },
    bleLib: { isConnected: true, stores: { discovery, owner, ident: { ...ident, maxConfig: 4096 } } },
    tbFirmwareVersion: firmware, config: current, reads: 0, consent: false, prompts: [],
    toolboxDeviceName: () => 'ODTest'
  });
  const src = fs.readFileSync(require.resolve('../httpdocs/js/toolbox-v3.js'), 'utf8');
  vm.runInContext(src, context);
  vm.runInContext(`
    tbDeviceIdent = { protoMinor: ${minor}, maxConfig: 4096 };
    tbReadRawConfig = async () => {
      reads++;
      if (config instanceof Error) throw config;
      return config;
    };
    tbAskMigration = async opts => { prompts.push(opts); return { ok: consent }; };
    tbAssertConfigurable = () => {};
    tbConfigTarget = () => 'esp32';
    tbCheckConfigSize = () => ({ ok: true });
  `, context);
  return context;
}

test('the Toolbox write guard carries bindings forward through ordinary writes, including downgraded devices', async () => {
  for (const minor of [13, 15]) {
    const ctx = toolboxGuard({ current: build(flash, binding(17)), minor });
    if (minor === 13) ctx.tbRememberStoreBindings(ctx.config);
    const patched = await ctx.tbGuardStorageBindings(build(flash, opaque));
    assert.deepEqual(B.idsOf(B.inspect(patched).binding), [17]);
    await assert.rejects(ctx.tbGuardStorageBindings(build(flash, binding(18))), /connected device/);
  }
  const proposed = build(flash, opaque);
  const old = toolboxGuard({ current: new Error('Unexpected CONFIG_READ'), minor: 14 });
  assert.equal(await old.tbGuardStorageBindings(proposed), proposed);
  assert.equal(old.reads, 0);
  const oldOpaque = toolboxGuard({ current: new Error('Unexpected CONFIG_READ'), minor: 0, firmware: '2.27.1' });
  const raw = Uint8Array.of(1, 2, 3);
  assert.equal(await oldOpaque.tbGuardStorageBindings(raw), raw);
  assert.equal(oldOpaque.reads, 0);
});

test('an explicit Toolbox save refuses stale config, a changed connection, or lack of owner session', async () => {
  const before = build(flash, opaque, binding(17));
  const after = B.replace(before, [], discover([0, 17]), ident);
  const edit = { bytes: before, ids: [], generation: 0 };
  const ctx = toolboxGuard({ current: before });
  assert.deepEqual(await ctx.tbGuardStorageBindings(after, edit), after);
  ctx.config = build(flash, binding(17));
  await assert.rejects(ctx.tbGuardStorageBindings(after, edit), /connection or configuration changed/);
  ctx.config = before;
  await assert.rejects(ctx.tbGuardStorageBindings(after, { ...edit, generation: -1 }), /connection or configuration changed/);
  ctx.bleLib.stores.owner = false;
  await assert.rejects(ctx.tbGuardStorageBindings(after, edit), /connection or configuration changed/);
});

test('recovering an unreadable current configuration requires consent and refuses imported bindings', async () => {
  const bad = build(flash, binding(17), packet(0x03, 9, 1, 2, 3));
  const candidate = build(flash, opaque);
  const ctx = toolboxGuard({ current: bad });
  await assert.rejects(ctx.tbGuardStorageBindings(candidate), /cancelled/);
  assert.match(ctx.prompts[0].lines[0], /storage bindings.*cannot be carried over/i);
  ctx.consent = true;
  assert.equal(await ctx.tbGuardStorageBindings(candidate), candidate);
  await assert.rejects(ctx.tbGuardStorageBindings(build(flash, binding(17))), /could not be verified/);
  await assert.rejects(ctx.tbGuardStorageBindings(Uint8Array.of(1, 2, 3)), /proposed configuration/);
  ctx.config = new Error('Read timed out.');
  await assert.rejects(ctx.tbGuardStorageBindings(candidate), /timed out/);
  assert.equal(ctx.prompts.length, 2);
});
