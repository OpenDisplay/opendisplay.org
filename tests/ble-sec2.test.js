// ble-common.js with a SEC2 link attached, over a fake GATT characteristic wired to the
// reference device: handshakes go raw, later commands are sealed by sendCommand(), sealed
// notifications are opened before the handler chain, an oversize refusal aborts at once, the
// v1 layer is never used, and chunk sizes follow the seal overhead. Host-tested only.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const S = require('../httpdocs/js/od-sec2.js');
const KS = require('../httpdocs/js/od-keystore.js');
const { Sec2Link } = require('../httpdocs/js/ble-sec2.js');
const { Selection } = require('../httpdocs/js/od-sec2-session.js');
const { RefDevice } = require('./helpers/sec2-refdevice.js');
const { input, expected } = require('./fixtures/ble_claim_vectors.json');

const ctx = { window: {}, console, navigator: {}, document: {}, setTimeout, clearTimeout, crypto: globalThis.crypto };
vm.createContext(ctx);
vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'httpdocs', 'js', 'ble-common.js'), 'utf8') + ';this.OD = OpenDisplayBLE;', ctx);

const NAME = 'OD1A2B3C';
function setup(devOpts) {
  const dev = new RefDevice(Object.assign({ uid: S.hexToBytes('0102030405060708') }, devOpts));
  const ble = new ctx.OD({});
  ble.log = () => {};
  ble.setStatus = () => {};
  ble.isConnected = true;
  const written = [];
  const notes = [];
  ble.onNotification = b => notes.push(Uint8Array.from(b));
  ble.characteristic = {
    properties: { writeWithoutResponse: true },
    writeValueWithResponse(data) { return this.writeValueWithoutResponse(data); },
    async writeValueWithoutResponse(data) {
      const f = Uint8Array.from(data);
      written.push(f);
      const replies = await dev.receive(f);
      if (dev._teardownAfterReply) { dev._teardownAfterReply = false; dev.session = null; }
      for (const r of replies) await ble.handleNotification({ target: { value: new DataView(Uint8Array.from(r).buffer) } });
    }
  };
  const store = new KS.KeyStore({ storage: KS.memoryStorage() });
  const errors = [];
  const link = new Sec2Link(ble, { keyStore: store, name: NAME, sleep: async () => {}, onError: (e, o) => errors.push([e.code, o.fatal]) });
  ble.attachSec2(link);
  ble.onSec2Error = () => {};
  link.onError = (e, o) => { errors.push([e.code, o.fatal]); ble._onSec2Error(e, o); };
  return { dev, ble, link, store, written, notes, errors };
}

test('auth over the link, then sendCommand seals and the reply reaches the handler chain in plaintext', async () => {
  const kDev = new Uint8Array(16).fill(0x42);
  const r = setup({ kDev });
  r.store.addCandidate(NAME, kDev);
  await r.link.own(async s => { assert.equal((await s.select()).mode, 'sec2'); await s.authenticate(); });
  assert.equal(r.link.sealed, true);
  r.dev.handlers[0x0030] = () => Uint8Array.of(0x00, 0x30, 0x01);
  await r.ble.sendCommand(Uint8Array.of(0x00, 0x30, 0xaa));
  const w = r.written[r.written.length - 1];
  assert.equal(w.length, 2 + 4 + 1 + 12, 'sealed on the wire');
  assert.deepEqual(Array.from(r.notes[r.notes.length - 1]), [0x00, 0x30, 0x01]);
  // v1 is never used for this connection.
  assert.equal(r.ble.encryptionSession.authenticated, false);
  assert.ok(!r.written.some(f => f[0] === 0x00 && f[1] === 0x50));
  // Chunk sizes from the frame limit minus the seal overhead.
  assert.equal(r.ble._directWriteChunkSize(), 226);
  assert.equal(r.link.pipeDataSize(244), 244 - 18 - 1);
});

test('an oversize refusal aborts the in-flight operation at once (no 90 s wait)', async () => {
  const kDev = new Uint8Array(16).fill(0x42);
  const r = setup({ kDev, maxFrame: 120 });
  r.store.addCandidate(NAME, kDev);
  await r.link.own(async s => { await s.select(); await s.authenticate(); });
  let aborted = null;
  r.ble.abortInFlightOperations = e => { aborted = e; };
  // 150 B of payload fits our 244 B limit but not this device's 120 B: it refuses sealed.
  await r.ble.sendCommand(S.concat(Uint8Array.of(0x00, 0x30), new Uint8Array(150)));
  assert.deepEqual(r.errors[r.errors.length - 1], ['frame_too_long', true]);
  assert.equal(aborted && aborted.code, 'frame_too_long');
  // Bigger than our own limit: refused before anything is written.
  const n = r.written.length;
  await assert.rejects(r.ble.sendCommand(S.concat(Uint8Array.of(0x00, 0x30), new Uint8Array(230))), e => e.code === 'frame_too_long');
  assert.equal(r.written.length, n);
});

test('disconnect drops the session; a claimed device without a session gets at most two gated commands', async () => {
  const kDev = new Uint8Array(16).fill(0x42);
  const r = setup({ kDev });
  r.store.addCandidate(NAME, kDev);
  await r.link.own(async s => { await s.select(); await s.authenticate(); });
  const ch = r.ble.characteristic;
  r.ble.resetState();
  assert.equal(r.link.sealed, false);
  r.dev.disconnect();
  r.ble.isConnected = true; r.ble.characteristic = ch;
  await r.ble.sendCommand(Uint8Array.of(0x00, 0x40));
  await r.ble.sendCommand(Uint8Array.of(0x00, 0x40));
  assert.deepEqual(r.errors.slice(-2), [['needs_session', false], ['needs_session', false]]);
  assert.ok(r.notes.slice(-2).every(n => n.length === 3 && n[2] === 0xfe), 'FE still reaches the old "needs a key" detection');
  await assert.rejects(r.ble.sendCommand(Uint8Array.of(0x00, 0x40)), e => e.code === 'not_authorised');
  assert.equal(r.dev.closed, false, 'the device abuse limit was never reached');
});

test('three refusals close the link: a write error BEFORE the disconnect event still reports "not authorised"', async () => {
  const r = setup({ kDev: new Uint8Array(16).fill(0x42) });
  // No SEC_STATUS read yet, so the client-side cap does not apply: the device's limit decides.
  const write = r.ble.characteristic.writeValueWithoutResponse;
  r.ble.characteristic.writeValueWithoutResponse = async data => {
    if (r.dev.closed) { const e = new Error('GATT operation failed for unknown reason.'); e.name = 'NetworkError'; throw e; }
    return write(data);
  };
  r.ble.gattMaxRetries = 0;
  const reported = [];
  r.ble.onSec2Error = (e, o) => reported.push([e.code, o.fatal]);
  for (let i = 0; i < 3; i++) await r.ble.sendCommand(Uint8Array.of(0x00, 0x40));
  assert.equal(r.dev.closed, true);
  assert.equal(r.ble.isConnected, true, 'the disconnect event has not arrived yet');
  await assert.rejects(r.ble.sendCommand(Uint8Array.of(0x00, 0x40)), e => e.code === 'not_authorised' && e.textKey === 'not_authorised');
  assert.deepEqual(reported[reported.length - 1], ['not_authorised', true]);
  // ...and the disconnect event that follows says the same.
  r.ble.handleDisconnect = r.ble.handleDisconnect.bind(r.ble);
  r.ble.autoReconnectEnabled = false;
  const n = reported.length;
  r.ble.handleDisconnect();
  assert.deepEqual(reported.slice(n), [['not_authorised', true]]);
});

test('with fewer refusals a link error is "not authorised" only once the disconnect is visible', async () => {
  const r = setup({ kDev: new Uint8Array(16).fill(0x42) });
  await r.ble.sendCommand(Uint8Array.of(0x00, 0x40));
  const sess = r.link.session;
  assert.equal(sess.feSeen, 1);
  assert.equal(sess.refusedAway(), false);
  r.ble.isConnected = false;
  assert.equal(sess.refusedAway(), true);
});

test('drain pending notifications and ignore out-of-phase FINISH during HELLO', async () => {
  const kDev = new Uint8Array(16).fill(0x42);
  const r = setup({ kDev });
  r.store.addCandidate(NAME, kDev);
  const send = r.ble.characteristic.writeValueWithResponse.bind(r.ble.characteristic);
  r.ble.characteristic.writeValueWithResponse = async frame => {
    if (frame[2] === 1) await r.link.incoming(S.u8('ff560207'));
    return send(frame);
  };
  await r.link.own(async s => {
    await s.select();
    await r.link.incoming(S.u8('ff560107'));
    assert.equal((await s.authenticate()).key, S.bytesToHex(kDev));
  });
  assert.equal(r.link.sealed, true);
});

// An ordinary Web Bluetooth characteristic: it writes whole values and reports no limits.
// answer(frame, replies) may replace or withhold the display's notifications.
function browser(store, dev, answer = (f, replies) => replies) {
  const ble = new ctx.OD({});
  ble.log = ble.setStatus = () => {};
  ble.isConnected = true;
  const sent = [];
  ble.characteristic = {
    properties: { write: true, notify: true },
    async writeValueWithResponse(data) {
      const f = Uint8Array.from(data);
      sent.push(f);
      for (const r of await answer(f, await dev.receive(f), ble)) {
        await ble.handleNotification({ target: { value: new DataView(Uint8Array.from(r).buffer) } });
      }
    }
  };
  ble.writeCommandValue = data => ble.characteristic.writeValueWithResponse(data);
  const link = new Sec2Link(ble, { keyStore: store, name: NAME, sleep: async () => {} });
  ble.attachSec2(link);
  return { ble, link, auth: () => sent.filter(f => f[1] === 0x56).length, sent,
    login: o => link.own(async s => { await s.select(); return s.authenticate(o); }) };
}
const isAuth = (f, sub) => f[1] === 0x56 && f[2] === sub;
const faults = {
  refused: (f, r) => [Uint8Array.of(0xff, f[1], f[2], 0x11)],
  truncated: (f, r) => [r[0].slice(0, 20)],
  dropped: (f, r, ble) => { ble.resetState(); return []; }
};

test('login: a refused, truncated or dropped handshake is no verdict on the key', async () => {
  const good = '42'.repeat(16), bad = '01'.repeat(16);
  for (const [fault, spoil] of Object.entries(faults)) {
    for (const sub of [1, 2]) {
      for (const recovery of [false, true]) {
        const label = [fault, sub, recovery].join(' ');
        const store = new KS.KeyStore({ storage: KS.memoryStorage() });
        const dev = new RefDevice({ uid: S.u8('0102030405060708'), kDev: S.u8(good) });
        store.addCandidate(NAME, bad, 'v1-store');
        if (recovery) {
          await assert.rejects(browser(store, dev).login(), { code: 'exhausted' });
        }
        store.addCandidate(NAME, good);
        const r = browser(store, dev, (f, replies, ble) => (isAuth(f, sub) ? spoil(f, replies, ble) : replies));
        await assert.rejects(r.login({ restart: recovery }), e => {
          if (fault === 'refused') assert.deepEqual([e.code, e.textKey], ['unsupported', 'secure_link_refused'], label);
          return true;
        });
        assert.equal(r.auth(), sub, label + ': no further credential is tried');
        assert.equal(r.ble.isConnected, false, label);
        const rec = store.get(NAME);
        assert.equal(rec.pass.cursor, 0, label);
        assert.deepEqual(rec.candidates.map(c => c.key), [good, bad], label);
        assert.equal((await browser(store, dev).login()).key, good, label);
      }
    }
  }
});

function claiming(answer) {
  const win = expected.success[0];
  const store = new KS.KeyStore({ storage: KS.memoryStorage(), persisted: async () => true });
  const dev = new RefDevice({ uid: S.u8(input.uid), kDev: S.u8(win.owner) });
  const receive = dev.receive.bind(dev), flags = dev.authDflags.bind(dev), status = dev.status;
  dev.status = () => S.concat(0, 0x54, 2, 0, 0x80, 0, 0, dev.uid, 0, 0, 1, 0);
  dev.authDflags = () => flags() | 16;
  dev.receive = async f => (f[1] !== 0x5a ? receive(f) : [S.u8(f[2] === 16 ? expected.ready : win.proof)]);
  const r = browser(store, dev, answer);
  let scalar = 0, asked = 0;
  const ui = { random: n => S.u8(n === 12 ? input.H : input.x[scalar++]), askCode: () => { asked++; return input.digits; } };
  return Object.assign(r, { store, owner: win.owner, asked: () => asked,
    claim: () => r.link.own(s => s.claim(ui, new Selection())),
    again: () => { dev.authDflags = flags; dev.status = status; dev.disconnect(); return browser(store, dev).login(); } });
}

test('claim: one write per message, then login with the installed key', async () => {
  const r = claiming();
  assert.equal((await r.claim()).installed, true);
  assert.deepEqual(r.sent.map(f => f.length), [16, 101, 86, 20]);
  assert.equal((await r.again()).key, r.owner);
});

test('claim: START refused for the link asks for no code and stores nothing', async () => {
  for (const fault of ['refused', 'truncated', 'dropped']) {
    const r = claiming((f, replies, ble) => (f[1] !== 0x5a ? replies :
      fault === 'refused' ? [S.u8('005a9180090000')] : faults[fault](f, replies, ble)));
    await assert.rejects(r.claim(), e => {
      if (fault === 'refused') assert.deepEqual([e.code, e.textKey], ['refused', 'secure_link_refused']);
      return true;
    });
    assert.equal(r.asked(), 0);
    assert.equal(r.sent.length, 1);
    assert.equal(r.store.get(NAME), null);
    assert.equal(r.ble.isConnected, false);
  }
});

test('claim: the staged key is kept once the installing FINISH may have arrived, and other keys always', async () => {
  for (const [fault, spoil] of Object.entries(faults)) {
    for (const sub of [1, 2]) {
      const label = fault + ' ' + sub;
      const r = claiming((f, replies, ble) => (isAuth(f, sub) ? spoil(f, replies, ble) : replies));
      r.store.promote(NAME, 'ab'.repeat(16), { uid: input.uid });
      await assert.rejects(r.claim(), e => {
        if (sub === 2) assert.equal(e.code, 'claim_unconfirmed', label);
        else if (fault === 'refused') assert.equal(e.textKey, 'secure_link_refused', label);
        return true;
      });
      await new Promise(resolve => setImmediate(resolve));
      const rec = r.store.get(NAME);
      assert.equal(rec.confirmed, 'ab'.repeat(16), label);
      assert.deepEqual(rec.candidates.map(c => c.key), sub === 2 ? [r.owner] : [], label);
      if (sub === 2) assert.equal((await r.again()).key, r.owner, label);
    }
  }
});

test('a browser without writeValueWithResponse is refused before any handshake write', async () => {
  const key = '42'.repeat(16);
  const store = new KS.KeyStore({ storage: KS.memoryStorage(), persisted: async () => true });
  store.addCandidate(NAME, key);
  const r = browser(store, new RefDevice({ uid: S.u8('0102030405060708'), kDev: S.u8(key) }));
  const write = r.ble.characteristic.writeValueWithResponse;
  delete r.ble.characteristic.writeValueWithResponse;
  r.ble.writeCommandValue = data => write.call(r.ble.characteristic, data);
  const link = new Sec2Link(r.ble, { keyStore: store, name: NAME });
  r.ble.attachSec2(link);
  const refused = { code: 'unsupported', textKey: 'secure_browser_unsupported' };
  await assert.rejects(link.own(async s => { await s.select(); await s.authenticate(); }), refused);
  assert.equal(r.auth(), 0);
  assert.equal(store.get(NAME).candidates[0].key, key);
  link.session.status = null;
  store.forget(NAME);
  await assert.rejects(link.own(s => s.claim({}, new Selection())), refused);
  assert.ok(!r.sent.some(f => f[1] === 0x5a));
});
