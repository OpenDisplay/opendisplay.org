'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const stores = require('../httpdocs/js/od-stores.js');
// Request/reply hex copied from opendisplay-protocol/tests/store_vectors.json.
const vectors = require('./fixtures/store_vectors.json');
// Selected Section 14 wire vectors from opendisplay-protocol/tests/slideshow_vectors.json.
const slideshowVectors = require('./fixtures/slideshow_vectors.json');

const { CAP, ERROR, FLAG, GUARD, SLOT_STATE, SLIDESHOW_MODE } = stores;
const context = { OpenDisplayStores: stores, Uint8Array, console, setTimeout, clearTimeout };
vm.createContext(context);
vm.runInContext(fs.readFileSync(path.join(__dirname, '../httpdocs/js/ble-common.js'), 'utf8') +
  ';this.OD = OpenDisplayBLE;', context);

const bytes = hex => Uint8Array.from(hex.split(' '), byte => parseInt(byte, 16));
const compactBytes = hex => Uint8Array.from(Buffer.from(hex, 'hex'));
const event = b => ({ target: { value: new DataView(b.buffer, b.byteOffset, b.byteLength) } });
const vector = (name, options = {}) => {
  const [request, reply] = vectors[name].map(bytes);
  if (options.limit) request[request.length - 1] = options.limit;
  if (options.editReply) options.editReply(reply);
  return { request, reply, ...options };
};
const ident = (flags = 0x18, minor = 10) => ({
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

test('level 9 skips STORE and can still clear config', async () => {
  const old = peer([{ ...vector('old_peer'), unsealed: true },
    { request: bytes('00 45'), reply: bytes('00 45') }], { sealed: false });
  assert.equal(await old.client.discover(), null);
  await old.ble.clearConfig();
  assert.deepEqual(old.writes, [bytes('00 46'), bytes('00 45')]);
  old.done();
});

test('level 10 without STORE support leaves config available and storage disabled', async () => {
  const { client, ble, done } = peer([ident(0),
    { request: bytes('00 58 01 00 20'), reply: bytes('FF 58') },
    { request: bytes('00 45'), reply: bytes('00 45') }], { sealed: false });
  assert.equal(await client.discover(), null);
  await assert.rejects(client.info(0), /Discover storage/);
  await ble.clearConfig();
  done();
});

test('silent or malformed LIST leaves config usable but blocks STORE until reconnect', async () => {
  for (const reply of [null, bytes('00 58 01 00')]) {
    const { client, ble, writes, done } = peer([ident(0),
      { request: bytes('00 58 01 00 20'), reply },
      { request: bytes('00 45'), reply: bytes('00 45') },
      ident(0), ...inventory], { sealed: false });
    assert.equal(await client.discover(), null);
    assert.equal(ble.isConnected, true);
    await ble.clearConfig();
    await ble.handleNotification(event(vector('empty_inventory').reply));
    assert.equal(await client.discover(), null);
    await assert.rejects(client.info(0), /Discover storage/);
    assert.deepEqual(writes, [bytes('00 46'), bytes('00 58 01 00 20'), bytes('00 45')]);

    const characteristic = ble.characteristic;
    await ble.disconnect();
    ble.characteristic = characteristic;
    ble.isConnected = true;
    assert.deepEqual((await client.discover()).ids, [2, 7, 254]);
    done();
  }
});

test('a zero-store LIST ACK still enables discovery', async () => {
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

test('qualified capabilities at the minimum and future revisions ignore unrecognized bits', async () => {
  for (const minor of [10, 11]) {
    const { client, done } = peer([ident(0, minor), vector('empty_inventory', {
      limit: 32, editReply: b => { b[3] = 0xf8; b[4] = 0xff; }
    })], { sealed: false });
    assert.equal((await client.discover()).capabilities,
      CAP.SLIDESHOW | CAP.BINDINGS | CAP.ACTION);
    done();
  }
});

const slideshowList = (ids = [0, 7, 9]) => ({
  request: bytes('00 58 01 00 20'), reply: Uint8Array.of(0, 0x58, 1, CAP.SLIDESHOW, 0, 255, ids.length, ...ids)
});
const slideshowInfo = (reply = slideshowVectors.info_replies[0].reply) => ({
  request: compactBytes(slideshowVectors.info_request), reply: compactBytes(reply)
});

test('2.10 qualified discovery tolerates optional READ_IDENT board and trailing fields', async () => {
  const base = bytes('00 46 0A 01 01 1E 00 A8 00 80 01 03 00 10 00 00 00 00');
  const board = Buffer.from('xiao_nrf52840');
  for (const [tail, name] of [
    [[board.length, ...board, 0xfe, 0xdd], 'xiao_nrf52840'],
    [[0, 0xfe, 0xdd], undefined]
  ]) {
    const identity = { ...ident(), reply: Uint8Array.of(...base, ...tail) };
    const { client, done } = peer([identity, slideshowList()], { sealed: false });
    const discovery = await client.discover();
    assert.deepEqual(discovery, { protoMinor: 10, capabilities: CAP.SLIDESHOW, ids: [0, 7, 9] });
    assert.equal(client.ident.board, name);
    done();
  }
});

test('slideshow discovery requires both a valid 2.10 identity and a qualified LIST capability', async () => {
  for (const { name, ident: wireIdent, reply, supported } of slideshowVectors.peers) {
    const steps = [{ ...ident(), reply: compactBytes(wireIdent) }];
    const old = steps[0].reply[2] < 10;
    if (!old) steps.push({ ...slideshowList(), reply: compactBytes(reply) });
    const { client, done } = peer(steps, { sealed: false });
    const discovery = await client.discover();
    if (old) {
      assert.equal(discovery, null, name);
      await assert.rejects(client.slideshowInfo(), /Discover storage/);
      done();
      continue;
    }
    assert.deepEqual([CAP.SLIDESHOW, CAP.BINDINGS, CAP.ACTION].map(bit => !!(discovery.capabilities & bit)),
      supported, name);
    if (!supported[0]) await assert.rejects(client.slideshowInfo(), /does not offer slideshow sources/);
    done();
  }
  for (const [index, { name, ident: wireIdent, reply }] of slideshowVectors.malformed_discovery.entries()) {
    const steps = [{ ...ident(), reply: compactBytes(wireIdent) }];
    if (index >= 3) steps.push({ ...slideshowList(), reply: compactBytes(reply) });
    const { client, done } = peer(steps, { sealed: false });
    assert.equal(await client.discover(), null, name);
    done();
  }
});

test('slideshow INFO preserves owner order and independently reports cursor and completed draw', async () => {
  const identity = v => v && { id: v[0], binding: Array.from(compactBytes(v[1])), slot: v[2] };
  for (const { name, reply, status: [mode, ids, cursor, glass] } of slideshowVectors.info_replies) {
    // Store 9 may be absent from current discovery without disappearing from the saved order.
    const { client, done } = peer([ident(0), slideshowList([0, 7]), slideshowInfo(reply)], { sealed: false });
    await client.discover();
    const status = await client.slideshowInfo();
    assert.deepEqual(status, { mode, ids, cursor: identity(cursor), glass: glass &&
      { ...identity(glass), digest: glass[3], fingerprint: glass[4] } }, name);
    assert.ok(Object.isFrozen(status.ids));
    done();
  }
});

test('invalid slideshow status closes the connection before another STORE request', async () => {
  for (const { name, reply } of slideshowVectors.invalid_info_replies) {
    const { client, ble, done } = peer([ident(), slideshowList(), slideshowInfo(reply)]);
    await client.discover();
    await assert.rejects(client.slideshowInfo(), { kind: 'ambiguous' }, name);
    assert.equal(ble.isConnected, false, name);
    done();
  }
});

test('source configuration uses canonical ordered frames, verifies echoes, and reads back after discovery', async () => {
  for (const { stores: ids, exchanges } of slideshowVectors.selection.filter(v => v.exchanges[0].reply.startsWith('00'))) {
    const config = exchanges.map(({ request, reply }) => ({ request: compactBytes(request), reply: compactBytes(reply) }));
    const prior = [slideshowInfo()];
    for (const ack of config.slice(0, -1)) {
      prior.push({ ...slideshowInfo(), reply: Uint8Array.of(0, 0x58, 15, ...ack.reply.slice(3), 0) });
    }
    const last = config.at(-1);
    const saved = { ...slideshowInfo(), reply: Uint8Array.of(0, 0x58, 15, ...last.reply.slice(3), 0) };
    const { client, done } = peer([ident(), slideshowList(ids),
      ...config.flatMap((step, i) => [prior[i], step]), ident(), slideshowList(ids), saved]);
    await client.discover();
    for (const [i, { request }] of config.entries()) {
      const status = await client.slideshowInfo();
      const requested = Array.from(request.slice(5));
      assert.deepEqual(await client.configureSlideshow(status, request[3], requested), {
        mode: exchanges[i].order[0], ids: exchanges[i].order[1]
      });
      await assert.rejects(client.configureSlideshow(status, request[3], requested), { code: ERROR.STALE });
    }
    await client.discoverCurrent();
    assert.deepEqual((await client.slideshowInfo()).ids, Array.from(last.request.slice(5)));
    done();
  }
});

test('source changes require a live owner session and a fresh status for this device', async () => {
  for (const [flags, sealed] of [[0x08, true], [0x38, true], [0x18, false]]) {
    const { client, done } = peer([ident(flags), slideshowList(), slideshowInfo()], { sealed });
    await client.discover();
    const status = await client.slideshowInfo();
    await assert.rejects(client.configureSlideshow(status, SLIDESHOW_MODE.ORDERED, [7]), /owner session/);
    done();
  }

  const { client, ble, done } = peer([ident(), slideshowList([7]), slideshowInfo(slideshowVectors.info_replies[4].reply),
    ident(), slideshowList(), slideshowInfo()]);
  await client.discover();
  const prior = await client.slideshowInfo();
  await assert.rejects(client.configureSlideshow(prior, SLIDESHOW_MODE.ORDERED, prior.ids), /no longer configured/);
  for (const [mode, ids] of [[2, [7]], [0, [7]], [1, []], [1, [7, 7]], [1, [255]], [1, Array(9).fill(7)], [1, Array(1)]]) {
    await assert.rejects(client.configureSlideshow(prior, mode, ids), /valid slideshow mode and source order/);
  }
  ble.sec2Link.session.rl = {};
  await client.discover();
  await client.slideshowInfo();
  await assert.rejects(client.configureSlideshow(prior, SLIDESHOW_MODE.ORDERED, [7]), { code: ERROR.STALE });
  done();
});

test('source configuration surfaces device refusals and closes on a lost or wrong ACK', async () => {
  for (const { name, stores: ids, exchanges: [{ request, reply }] } of
    slideshowVectors.selection.filter(v => v.exchanges[0].reply.startsWith('ff'))) {
    const config = { request: compactBytes(request), reply: compactBytes(reply) };
    const requested = Array.from(config.request.slice(5));
    // For UNKNOWN_STORE, the endpoint disappeared after LIST.
    const directory = [...new Set([...ids, ...requested])].sort((a, b) => a - b);
    const { client, ble, done } = peer([ident(), slideshowList(directory), slideshowInfo(), config]);
    await client.discover();
    await assert.rejects(client.configureSlideshow(await client.slideshowInfo(), config.request[3], requested),
      { kind: 'refused', code: config.reply[2] }, name);
    assert.equal(ble.isConnected, true);
    if (config.reply[2] === ERROR.UNKNOWN_STORE) assert.equal(client.discovery, null);
    done();
  }
  for (const reply of [null, bytes('00 58 10 01 02 07 09'), bytes('00 58 10 01 02 09 07 FF')]) {
    const config = { request: bytes('00 58 10 01 02 09 07'), reply };
    const { client, ble, done } = peer([ident(), slideshowList(), slideshowInfo(), config]);
    await client.discover();
    await assert.rejects(client.configureSlideshow(await client.slideshowInfo(), SLIDESHOW_MODE.ORDERED, [9, 7]),
      { kind: 'ambiguous' });
    assert.equal(ble.isConnected, false);
    done();
  }
});

test('slideshow MTU checks include the sealed CONFIG echo and accept shorter INFO replies', async () => {
  const { client, ble, done } = peer([ident(), slideshowList([7]), slideshowInfo(),
    { request: bytes('00 58 10 01 01 07'), reply: bytes('00 58 10 01 01 07') },
    slideshowInfo(), slideshowInfo('ff580d0f')], { budget: 25 });
  await client.discover();
  const status = await client.slideshowInfo();
  // A six-byte request fits at 22, but its sealed echo needs 23.
  ble.sec2Link.session.maxFrame = 22;
  await assert.rejects(client.configureSlideshow(status, SLIDESHOW_MODE.ORDERED, [7]), { code: ERROR.MTU });
  ble.sec2Link.session.maxFrame = 23;
  await client.configureSlideshow(status, SLIDESHOW_MODE.ORDERED, [7]);
  assert.deepEqual((await client.slideshowInfo()).ids, []);
  await assert.rejects(client.slideshowInfo(), { kind: 'refused', code: ERROR.MTU });
  assert.equal(ble.isConnected, true);
  done();
});

test('non-owner or claim-mode connections cannot send qualified metadata mutations', async () => {
  for (const [flags, sealed] of [[0x08, true], [0x38, true], [0x18, false]]) {
    const { client, done } = peer([ident(flags), ...inventory, vector('unadopted_info')], { sealed });
    await client.discover();
    const info = await client.info(7);
    assert.equal(client.owner, false);
    assert.throws(() => client.adopt(info), /owner session/);
    assert.throws(() => client.initialize(info, { confirmed: true }), /owner session/);
    done();
  }
});

const probe = reply => ({ request: bytes('00 58 05'), reply: reply && bytes(reply) });

test('an unclaimed display that accepts the empty ADOPT takes store changes in plaintext', async () => {
  for (const answer of ['FF 58 01 05', 'FF 58 02 05']) {
    const { client, done } = peer([ident(0x08), ...inventory, probe(answer), vector('unadopted_info'), vector('adopt'),
      vector('blank_info'), vector('initialize'), available, vector('erase_all')], { sealed: false });
    await client.discover();
    await client.discover(); // The answer holds for this connection.
    assert.equal(client.owner, false);
    assert.equal(client.canChange, true);
    await client.adopt(await client.info(7));
    await client.initialize(await client.info(7), { confirmed: true });
    await client.eraseAll(await client.info(7));
    done();
  }

  const slideshow = peer([ident(0x08), slideshowList(), probe('FF 58 01 05'), slideshowInfo(),
    { request: bytes('00 58 10 01 01 07'), reply: bytes('00 58 10 01 01 07') }], { sealed: false });
  await slideshow.client.discover();
  await slideshow.client.configureSlideshow(await slideshow.client.slideshowInfo(), SLIDESHOW_MODE.ORDERED, [7]);
  slideshow.done();
});

test('an unclaimed display that refuses the empty ADOPT stays readable and is sent no change', async () => {
  for (const answer of ['FF 58 06 05', 'FF 58 07 05']) {
    const { client, ble, done } = peer([ident(0x08), ...inventory, probe(answer), available], { sealed: false });
    assert.deepEqual((await client.discover()).ids, [2, 7, 254]);
    assert.equal(client.canChange, false);
    await assert.rejects(client.eraseAll(await client.info(7)), /owner session/);
    assert.equal(ble.isConnected, true);
    done();
  }
});

test('an uncertain answer to the empty ADOPT blocks storage but keeps the connection', async () => {
  for (const answer of [null, '00 58 05', 'FF 58 01 06']) {
    const { client, ble, done } = peer([ident(0x08), ...inventory, probe(answer)], { sealed: false });
    assert.equal(await client.discover(), null);
    assert.equal(client.canChange, false);
    assert.equal(ble.isConnected, true);
    assert.equal(await client.discover(), null);
    done();
  }
});

test('permission to change an unclaimed display ends with its connection or a claim', async () => {
  const { client, ble, done } = peer([ident(0x08), ...inventory, probe('FF 58 01 05'), available,
    ident(0x08), ...inventory, probe('FF 58 06 05')], { sealed: false });
  await client.discover();
  const info = await client.info(7);
  ble.sec2Link = { sealed: true, session: { rl: {} } };
  assert.equal(client.canChange, false);
  await assert.rejects(client.eraseAll(info), /Discover storage/);
  ble.sec2Link = null;
  const characteristic = ble.characteristic;
  await ble.disconnect();
  Object.assign(ble, { characteristic, isConnected: true });
  assert.equal(client.canChange, false);
  await client.discover();
  assert.equal(client.canChange, false);
  done();
});

test('a quarantine refusal allows discovery again later on the same connection', async () => {
  const { client, done } = peer([ident(0x08), { ...inventory[0], reply: bytes('FF 58 FB') },
    ident(0x08), ...inventory, probe('FF 58 01 05')], { sealed: false });
  assert.equal(await client.discover(), null);
  assert.deepEqual((await client.discover()).ids, [2, 7, 254]);
  assert.equal(client.canChange, true);
  done();
});

test('adoption and initialization replace the binding instead of allowing reuse', async () => {
  const { client, done } = peer([ident(), ...inventory, vector('unadopted_info'), vector('adopt'),
    vector('blank_info'), vector('initialize'), vector('initialized_info')]);
  await client.discover();
  const unadopted = await client.info(7);
  const adopted = await client.adopt(unadopted);
  assert.notDeepEqual(adopted.binding, unadopted.binding);
  assert.throws(() => client.adopt(unadopted), { code: ERROR.STALE });
  const blank = await client.info(7);
  assert.throws(() => client.initialize(blank), /Confirm/);
  assert.throws(() => client.initialize(blank, { confirmed: true, scrub: 1 }), /Confirm/);
  const initialized = await client.initialize(blank, { confirmed: true });
  assert.throws(() => client.initialize(blank, { confirmed: true }), { code: ERROR.STALE });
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

test('WRITE_START waits while the display clears the whole slot before it answers', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  // 235 blocks of 4 kB: the slot of a 13.3" or 7.09" six-colour panel. A card reports no slot size.
  for (const [backend, blocks, limit] of [[stores.BACKEND.RAW, 235, 114000], [stores.BACKEND.SD, 0, 20000]]) {
    for (const answered of [true, false]) {
      const start = vector('write_direct');
      const { client, ble, done } = peer([ident(), ...inventory, vector('available_info', { editReply: b => {
        b[4] = backend;
        new DataView(b.buffer).setUint32(14, blocks * 4096, true);
        if (backend === stores.BACKEND.SD) b.fill(0, 18, 26);
      } }), slotInfo(1), { ...start, reply: null }]);
      client.timeoutMs = 6000; // the pages' wait for every other request
      await client.discover();
      const info = await client.info(7);
      const writing = client.writeStart(info, await client.inspectSlot(info, 1), { guard: GUARD.EMPTY, startCmd: 0x70 });
      await new Promise(resolve => setImmediate(resolve)); // the request is out
      t.mock.timers.tick(limit - 1);
      if (answered) {
        await ble.handleNotification(event(Uint8Array.of(0xe5, ...start.reply)));
        assert.deepEqual(await writing, start.reply.slice(15));
      } else {
        t.mock.timers.tick(1);
        await assert.rejects(writing, { kind: 'ambiguous' });
      }
      assert.equal(ble.isConnected, answered);
      done();
    }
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
  for (const problem of ['short_inventory_count', 'unsorted_inventory',
    'unknown_subcommand_nack', 'wrong_list_cursor']) {
    const { client, ble, done } = peer([ident(), vector(problem, { limit: 32 })]);
    assert.equal(await client.discover(), null);
    assert.equal(ble.isConnected, true);
    assert.equal(await client.discover(), null);
    done();
  }
  for (const problem of ['available_unadopted', 'operations_without_binding', 'unadopted_display_flag',
    'read_only_write_flag', 'absent_with_operation_flag', 'foreign_with_slot_flag', 'unknown_with_init_flag',
    'reserved_state_with_slot_flag', 'sd_with_init_flag']) {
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

test('reserved LIST bits are ignored and foreign RAW initialization sends the scrub option', async () => {
  const { client, done } = peer([ident(), vector('reserved_capability_bits_ignored', { limit: 32 }), inventory[1],
    vector('blank_info', { editReply: b => { b[6] = stores.STATE.FOREIGN; } }), vector('initialize_scrub')]);
  assert.equal((await client.discover()).capabilities, 0);
  await client.initialize(await client.info(7), { confirmed: true, scrub: true });
  done();
});

test('another INFO and an initialization refusal each consume the current offer', async () => {
  const { client, done } = peer([ident(), ...inventory, vector('blank_info'), vector('absent_info'),
    vector('blank_info'), vector('initialize_offer_missing')]);
  await client.discover();
  const previous = await client.info(7);
  await client.info(2);
  assert.throws(() => client.initialize(previous, { confirmed: true }), { code: ERROR.STALE });
  const current = await client.info(7);
  await assert.rejects(client.initialize(current, { confirmed: true }), { code: ERROR.CONFIRMATION });
  assert.throws(() => client.initialize(current, { confirmed: true }), { code: ERROR.STALE });
  done();
});

test('an echoed legacy RECOVERY refusal preserves the connection and consumes the offer', async () => {
  const failure = vector('initialize', { reply: bytes('FF 58 0B 06') });
  const { client, ble, done } = peer([ident(), ...inventory, vector('blank_info'), failure]);
  await client.discover();
  const info = await client.info(7);
  await assert.rejects(client.initialize(info, { confirmed: true }), { kind: 'refused', code: 11 });
  assert.equal(ble.isConnected, true);
  assert.throws(() => client.initialize(info, { confirmed: true }), { code: ERROR.STALE });
  done();
});

test('an initialization IO failure warns about partial completion and needs a new inspection', async () => {
  const failure = vector('initialize', { reply: bytes('FF 58 0A 06') });
  const { client, done } = peer([ident(), ...inventory, vector('blank_info'), failure]);
  await client.discover();
  const info = await client.info(7);
  await assert.rejects(client.initialize(info, { confirmed: true }), /may be incomplete/);
  assert.throws(() => client.initialize(info, { confirmed: true }), { code: ERROR.STALE });
  done();
});

test('lost and invalid initialization replies close the connection without a retry', async () => {
  for (const step of [vector('initialize', { error: new Error('link lost') }),
    vector('initialize', { reply: bytes('FF 58 0B 05') }),
    vector('initialize_unchanged_binding_ack'), vector('initialize_ack_seventeen_byte_body')]) {
    const { client, ble, writes, done } = peer([ident(), ...inventory, vector('blank_info'), step]);
    await client.discover();
    await assert.rejects(client.initialize(await client.info(7), { confirmed: true }), { kind: 'ambiguous' });
    assert.equal(writes.length, 5);
    assert.equal(ble.isConnected, false);
    done();
  }
});

test('initialization requires usable RAW erase geometry and a destructive layout state', async () => {
  for (const editReply of [b => b.fill(0, 22, 26), b => b.fill(0, 18, 22), b => { b[18]++; },
    b => { b[6] = stores.STATE.READ_ONLY; }]) {
    const { client, done } = peer([ident(), ...inventory, vector('blank_info', { editReply })]);
    await client.discover();
    await assert.rejects(client.info(7), { kind: 'ambiguous' });
    done();
  }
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
  ble.characteristic.writeValueWithResponse = ble.characteristic.writeValueWithoutResponse;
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
