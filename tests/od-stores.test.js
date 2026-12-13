'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const stores = require('../httpdocs/js/od-stores.js');
// Request/reply hex copied from opendisplay-protocol/tests/store_vectors.json.
const vectors = require('./fixtures/store_vectors.json');

const { CAP, ERROR, FLAG, GUARD, SLOT_STATE } = stores;
const context = { OpenDisplayStores: stores, Uint8Array, console, setTimeout, clearTimeout };
vm.createContext(context);
vm.runInContext(fs.readFileSync(path.join(__dirname, '../httpdocs/js/ble-common.js'), 'utf8') +
  ';this.OD = OpenDisplayBLE;', context);

const bytes = hex => Uint8Array.from(hex.split(' '), byte => parseInt(byte, 16));
const event = b => ({ target: { value: new DataView(b.buffer, b.byteOffset, b.byteLength) } });
const vector = (name, options = {}) => {
  const [request, reply] = vectors[name].map(bytes);
  if (options.limit) request[request.length - 1] = options.limit;
  if (options.editReply) options.editReply(reply);
  return { request, reply, ...options };
};
const ident = (flags = 0x18, minor = 15) => ({
  request: bytes('00 46'), reply: Uint8Array.of(0, 0x46, minor, 1, 0, flags), unsealed: true
});
const inventory = ['inventory_page', 'inventory_tail'].map(name => vector(name, { limit: 32 }));
const available = vector('available_info');

context.OD.prototype.loadYAMLConfig = async () => {};

function peer(script, { sealed = true, budget = 244 } = {}) {
  const ble = new context.OD({});
  const writes = [];
  ble.log = () => {};
  ble.setStatus = () => {};
  ble.isConnected = true;
  if (sealed) ble.sec2Link = {
    sealed: true, session: { rl: {}, maxFrame: budget },
    outgoing: async b => b,
    incoming: async b => b[0] === 0xe5 ? b.slice(1) : b,
    onDisconnect() { this.sealed = false; this.session.rl = null; }
  };
  const steps = script.slice();
  ble.characteristic = { async writeValueWithoutResponse(request) {
    writes.push(Uint8Array.from(request));
    const step = steps.shift();
    if (!step) assert.fail('Unexpected request ' + request);
    assert.deepEqual(request, step.request);
    if (step.error) throw step.error;
    if (step.reply) {
      const plain = step.unsealed || !sealed || request[1] === 0x46;
      await ble.handleNotification(event(plain ? step.reply : Uint8Array.of(0xe5, ...step.reply)));
    }
    if (step.hang) await new Promise(() => {});
  } };
  const client = ble.stores;
  client.timeoutMs = 80;
  client.eraseTimeoutMs = 80;
  return { ble, client, writes, done: () => assert.equal(steps.length, 0) };
}

function slotInfo(slot, state = SLOT_STATE.FREE, { mode = 0, passes = 0, availability = 1, digest = 0 } = {}) {
  const req = bytes('00 58 04 07 11 22 33 44 55 66 77 88 00');
  req[12] = slot;
  const reply = Uint8Array.of(...req, state, 0, slot, mode, passes, 0, availability, 0, 0, 0, 0, 0, 0, 0, 0, 127, 127);
  new DataView(reply.buffer).setUint32(20, digest, true);
  return { request: req, reply };
}

test('old peer never receives STORE and a zero-store LIST ACK still enables discovery', async () => {
  const old = peer([{ ...vector('old_peer'), unsealed: true }], { sealed: false });
  assert.equal(await old.client.discover(), null);
  old.done();
  const empty = peer([ident(0), vector('empty_inventory', { limit: 32 })], { sealed: false });
  const discovery = await empty.client.discover();
  assert.deepEqual(discovery.ids, []);
  assert.equal(empty.client.owner, false);
  empty.done();
});

test('inventory paging, INFO, terminal slots, and indexed detail replay canonical bytes', async () => {
  const { client, done } = peer([ident(), ...inventory, vector('absent_info'), available,
    vector('slot_list'), vector('slot_list_end'), vector('slot_detail')]);
  assert.deepEqual((await client.discover()).ids, [2, 7, 254]);
  assert.equal(client.owner, true);
  const absent = await client.info(2);
  assert.equal(absent.flags, FLAG.LEGACY);
  const info = await client.info(7);
  assert.equal(info.slots, 240);
  assert.equal(info.frameBytes, 4032);
  assert.deepEqual(await client.slotListPage(info, 238, 2), [
    { slot: 238, state: SLOT_STATE.VALID, digest: 0x10203040 },
    { slot: 239, state: SLOT_STATE.MEMBER, digest: 0 }
  ]);
  assert.deepEqual(await client.slotListPage(info, 240, 2), []);
  const detail = await client.inspectSlot(info, 239);
  assert.equal(detail.head, 238);
  assert.equal(detail.fingerprint, 0x507090a0);
  assert.equal(detail.scheme, 10);
  done();
});

test('qualified capabilities obey revision and ignore unrecognized bits', async () => {
  for (const minor of [14, 15]) {
    const { client, done } = peer([ident(0, minor), vector('empty_inventory', {
      limit: 32, editReply: b => { b[3] = 0xf8; b[4] = 0xff; }
    })], { sealed: false });
    assert.equal((await client.discover()).capabilities,
      minor === 15 ? CAP.SLIDESHOW | CAP.BINDINGS | CAP.ACTION : 0);
    done();
  }
});

test('non-owner or claim-mode connections cannot send qualified metadata mutations', async () => {
  for (const [flags, sealed] of [[0x08, true], [0x38, true], [0x18, false]]) {
    const { client, done } = peer([ident(flags), ...inventory, vector('unadopted_info')], { sealed });
    await client.discover();
    const info = await client.info(7);
    assert.equal(client.owner, false);
    assert.throws(() => client.adopt(info), /owner session/);
    await assert.rejects(client.resetReport(), /owner session/);
    done();
  }
});

test('adoption and initialization replace the binding instead of allowing reuse', async () => {
  const { client, done } = peer([ident(), ...inventory, vector('unadopted_info'), vector('adopt'),
    vector('blank_info'), vector('initialize_prepare'), vector('initialize_confirm'), vector('initialized_info')]);
  await client.discover();
  const unadopted = await client.info(7);
  const adopted = await client.adopt(unadopted);
  assert.notDeepEqual(adopted.binding, unadopted.binding);
  assert.throws(() => client.adopt(unadopted), { code: ERROR.STALE });
  const blank = await client.info(7);
  const token = await client.prepareInitialize(blank);
  const initialized = await client.confirmInitialize(token);
  assert.throws(() => client.confirmInitialize(token), /Prepare initialization/);
  assert.deepEqual(initialized.binding, (await client.info(7)).binding);
  done();
});

test('guarded named display and deletion re-read a matching slot snapshot', async () => {
  const head = vector('slot_detail', { editReply: b => {
    b[12] = 238; b[13] = SLOT_STATE.VALID; b[14] = 1;
  } });
  head.request[12] = 238;
  const { client, done } = peer([ident(), ...inventory, available, head, vector('display'),
    head, vector('erase'), vector('erase_all')]);
  await client.discover();
  const info = await client.info(7);
  const image = await client.inspectSlot(info, 238);
  assert.throws(() => client.display(info, { ...image }), /Inspect the selected slot/);
  await client.display(info, image);
  assert.throws(() => client.erase(info, image), /Inspect the selected slot/);
  await client.erase(info, await client.inspectSlot(info, 238));
  await client.eraseAll(info);
  done();
});

test('guarded WRITE_START replays canonical Direct, compressed Direct, PIPE and named selectors', async () => {
  for (const [name, slot, cmd, guard] of [
    ['write_direct', 1, 0x70, GUARD.EMPTY], ['write_direct_compressed', 1, 0x70, GUARD.EMPTY],
    ['write_pipe', 2, 0x80, GUARD.EMPTY], ['write_named', 10, 0x85, GUARD.EMPTY],
    ['write_direct_exact', 0, 0x70, GUARD.EXACT]
  ]) {
    const start = vector(name);
    const prior = guard === GUARD.EXACT ? slotInfo(slot, SLOT_STATE.VALID,
      { passes: 1, availability: 0, digest: 0x10203040 }) : slotInfo(slot);
    const { client, done } = peer([ident(), ...inventory, available, prior, start]);
    await client.discover();
    const info = await client.info(7);
    assert.deepEqual(await client.writeStart(info, await client.inspectSlot(info, slot), {
      guard, startCmd: cmd, startBody: start.request.slice(24)
    }), start.reply.slice(15));
    done();
  }
});

test('stale media refusal preserves the BLE link and forbids using the previous INFO', async () => {
  const { client, ble, done } = peer([ident(), ...inventory, available, vector('stale_removed_binding')]);
  await client.discover();
  const info = await client.info(7);
  await assert.rejects(client.eraseAll(info), { code: ERROR.STALE, kind: 'refused' });
  assert.equal(ble.isConnected, true);
  await assert.rejects(client.eraseAll(info), { code: ERROR.STALE, kind: 'local' });
  done();
});

test('ambiguous, unsealed, hung, or failed writes close the link without retransmission', async () => {
  for (const bad of [
    vector('wrong_binding_ack'), vector('bare_nack_to_mutation'), vector('trailing_ack_byte'),
    vector('erase_all', { unsealed: true }), vector('erase_all', { reply: null }),
    vector('erase_all', { hang: true }),
    vector('erase_all', { error: Object.assign(new Error('GATT busy'), { name: 'NetworkError' }) })
  ]) {
    const { client, ble, done } = peer([ident(), ...inventory, available, bad]);
    await client.discover();
    const info = await client.info(7);
    await assert.rejects(client.eraseAll(info), { kind: 'ambiguous' });
    assert.equal(ble.isConnected, false);
    assert.equal(client.discovery, null);
    assert.equal(client.owner, false);
    done();
  }
});

test('invalid discovery and an invalid INFO never grant qualified availability', async () => {
  for (const problem of ['short_inventory_count', 'unsorted_inventory', 'recovery_without_reporting',
    'unknown_subcommand_nack', 'wrong_list_cursor']) {
    const { client, ble, done } = peer([ident(), vector(problem, { limit: 32 })]);
    assert.equal(await client.discover(), null);
    assert.equal(ble.isConnected, false);
    done();
  }
  for (const problem of ['available_unadopted', 'operations_without_binding', 'unadopted_display_flag',
    'read_only_write_flag', 'absent_with_operation_flag', 'foreign_with_slot_flag', 'unknown_with_init_flag',
    'quarantined_with_slot_flag', 'sd_with_init_flag']) {
    const { client, ble, done } = peer([ident(), ...inventory, vector(problem)]);
    await client.discover();
    await assert.rejects(client.info(bytes(vectors[problem][0])[3]), { kind: 'ambiguous' });
    assert.equal(ble.isConnected, false);
    done();
  }
});

test('only one request waits on a connection and a new session invalidates old bindings', async () => {
  const { client, ble, done } = peer([ident(), ...inventory, available]);
  await client.discover();
  const read = client.info(7);
  await assert.rejects(client.info(7), /Another storage request/);
  const info = await read;
  ble.sec2Link.session.rl = {};
  assert.equal(client.discovery, null);
  assert.equal(client.owner, false);
  await assert.rejects(client.eraseAll(info), /Discover storage/);
  done();
});

test('reset report restarts on a changed epoch, preserves history, and matches recovery echoes', async () => {
  const changedTail = vector('reset_report_tail', { limit: 32, editReply: b => { b[3] = 9; } });
  const { client, done } = peer([ident(), ...inventory,
    vector('reset_report', { limit: 32 }), changedTail, vector('reset_report_after_retry', { limit: 32 }),
    vector('retire'), vector('reset_report_after_retire', { limit: 32 })]);
  await client.discover();
  const report = await client.resetReport();
  assert.equal(report.epoch[0], 9);
  assert.equal(report.flags, 1);
  assert.equal(report.records[0].outcome, stores.OUTCOME.VERIFIED_AFTER_INCOMPLETE);
  await client.retire(report, 2);
  assert.throws(() => client.retire(report, 2), { code: ERROR.STALE });
  assert.equal((await client.resetReport()).records[2].outcome, stores.OUTCOME.RETIRED_UNSANITIZED);
  done();
});

test('unavailable reset recovery keeps its prior outcome and requires another report before consent', async () => {
  const { client, done } = peer([ident(), ...inventory, vector('reset_report', { limit: 32 }),
    vector('reset_report_tail', { limit: 32 }), vector('retry_stale_epoch')]);
  await client.discover();
  const report = await client.resetReport();
  assert.equal(report.records[0].outcome, stores.OUTCOME.ABSENT);
  await assert.rejects(client.resetRetry(report, 0), { code: ERROR.STALE });
  assert.throws(() => client.resetRetry(report, 0), { code: ERROR.STALE });
  done();
});

async function authenticatedPeer() {
  const S = require('../httpdocs/js/od-sec2.js');
  const KS = require('../httpdocs/js/od-keystore.js');
  const { Sec2Link } = require('../httpdocs/js/ble-sec2.js');
  const { RefDevice } = require('./helpers/sec2-refdevice.js');
  const name = 'OD1A2B3C', key = new Uint8Array(16).fill(0x42);
  const keyStore = new KS.KeyStore({ storage: KS.memoryStorage() });
  keyStore.addCandidate(name, key);
  const device = new RefDevice({ uid: S.hexToBytes('0102030405060708'), kDev: key });
  device.ident = () => ident(device.claimMode ? 0x38 : 0x18).reply;
  const expected = [...inventory, available];
  const writes = [];
  let erased = 0;
  device.handlers[0x58] = payload => {
    const erase = vector('erase_all');
    if (payload[0] === erase.request[2]) {
      assert.deepEqual(payload, erase.request.slice(2));
      erased++;
      return erase.reply;
    }
    const next = expected.shift();
    assert.ok(next, 'one sealed request per reply');
    assert.deepEqual(payload, next.request.slice(2));
    return next.reply;
  };
  const ble = new context.OD({});
  ble.log = () => {};
  ble.setStatus = () => {};
  ble.isConnected = true;
  const transport = { exchange: request => device.receive(request) };
  ble.characteristic = { async writeValueWithoutResponse(request) {
    writes.push(Uint8Array.from(request));
    for (const reply of await transport.exchange(request)) await ble.handleNotification(event(Uint8Array.from(reply)));
  } };
  const link = new Sec2Link(ble, { keyStore, name, onError: (error, options) => ble._onSec2Error(error, options) });
  ble.attachSec2(link);
  await link.own(async session => { await session.select(); await session.authenticate(); });
  const client = ble.stores;
  client.timeoutMs = 1000;
  client.eraseTimeoutMs = 1000;
  await client.discover();
  const info = await client.info(7);
  assert.equal(expected.length, 0);
  assert.equal(client.owner, true);
  return { device, ble, link, client, info, writes, transport, erased: () => erased };
}

test('a sealed claim-mode refusal invalidates the owner view without ending the SEC2 record', async () => {
  const { device, ble, link, client, info, writes, erased } = await authenticatedPeer();
  device.claimMode = 'existing';
  const before = writes.length, record = link.session.rl;
  await assert.rejects(client.eraseAll(info), { kind: 'gate', code: 0xfd });
  assert.equal(erased(), 0);
  assert.equal(writes.length, before + 1);
  assert.equal(ble.isConnected, true);
  assert.equal(link.session.rl, record);
  assert.equal(client.discovery, null);
  assert.equal(client.owner, false);
  assert.equal(await client.discover(), null);
  assert.equal(client.owner, false);
});

test('a sealed RECORD refusal leaves SEC2 live but requires explicit rediscovery', async () => {
  const { device, ble, link, client, info, transport, erased } = await authenticatedPeer();
  transport.exchange = request => device.receive(request.slice(0, 2));
  await assert.rejects(client.eraseAll(info), { kind: 'gate', code: 0xf1 });
  assert.equal(erased(), 0);
  assert.ok(device.session);
  assert.equal(ble.isConnected, true);
  assert.equal(link.sealed, true);
  assert.equal(client.discovery, null);
  assert.equal(client.owner, false);
});

test('a sealed REPLAY refusal can follow an executed erase and makes the outcome uncertain', async () => {
  const { device, ble, link, client, info, writes, transport, erased } = await authenticatedPeer();
  const before = writes.length;
  transport.exchange = async request => {
    await device.receive(request); // The original operation ran but its ACK never reached the client.
    const replayReplies = await device.receive(request);
    assert.ok(device.session, 'a replay refusal does not tear down the peer session');
    assert.deepEqual((await device.openOwnReply(replayReplies[0])).plaintext, vector('sealed_replay_nack').reply);
    return replayReplies;
  };
  await assert.rejects(client.eraseAll(info), { kind: 'ambiguous' });
  assert.equal(erased(), 1);
  assert.equal(writes.length, before + 1);
  assert.equal(ble.isConnected, false);
  assert.equal(link.sealed, false);
  assert.equal(client.discovery, null);
  assert.equal(client.owner, false);
});

test('the third bad tag returns a sealed refusal even though the peer session has ended', async () => {
  const { device, ble, link, client, info, writes, transport, erased } = await authenticatedPeer();
  const before = writes.length;
  device.strikes = 2;
  transport.exchange = request => {
    const corrupted = request.slice();
    corrupted[corrupted.length - 1] ^= 1;
    return device.receive(corrupted);
  };
  await assert.rejects(client.eraseAll(info), { kind: 'gate', code: 0xf3 });
  assert.equal(erased(), 0);
  assert.equal(writes.length, before + 1);
  assert.equal(device.session, null);
  assert.equal(ble.isConnected, false);
  assert.equal(link.sealed, false);
  assert.equal(client.discovery, null);
  assert.equal(client.owner, false);
});

test('late queued notifications from the previous connection cannot acknowledge a new request', async () => {
  const first = peer([ident(), ...inventory, available]);
  const { ble, client } = first;
  await client.discover();
  const info = await client.info(7);
  const oldCharacteristic = ble.characteristic;
  let release;
  ble._rxChain = new Promise(resolve => { release = resolve; });
  oldCharacteristic.value = event(bytes('E5 00 58 0B 07 11 22 33 44 55 66 77 88')).target.value;
  ble._onNotification({ target: oldCharacteristic });
  await ble.disconnect();
  release();
  await ble._rxChain;
  assert.equal(client.discovery, null);
  await assert.rejects(client.eraseAll(info), { kind: 'local' });
  first.done();
});
