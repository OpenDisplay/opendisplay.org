// Public synthetic inputs and expected exchanges from opendisplay-protocol
// 6fbe1622d6912540008802805ba16dad07a3adc3, tests/ble_claim_{vectors,credentials}.json.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const S = require('../httpdocs/js/od-sec2.js');
const { Sec2Session, Selection } = require('../httpdocs/js/od-sec2-session.js');
const { KeyStore, memoryStorage, STORE_KEY } = require('../httpdocs/js/od-keystore.js');
const { RefDevice, RefTransport } = require('./helpers/sec2-refdevice.js');
const { expected, input, status, invalid_shares } = require('./fixtures/ble_claim_vectors.json');
const { records: { A, B, C } } = require('./fixtures/ble_claim_credentials.json');
const h = S.hexToBytes, hex = S.bytesToHex, name = 'OD123456';

test('canonical Git blobs match byte for byte', () => {
  for (const [file, blob] of Object.entries({
    vectors: '5c1efccdd840e78fc3f4e0d5ed8cc62d27abc771',
    credentials: '5e915aa4c808a3dbe381784cc61fa9b1c4f860c5'
  })) {
    const data = fs.readFileSync(__dirname + '/fixtures/ble_claim_' + file + '.json');
    assert.equal(createHash('sha1').update('blob ' + data.length + '\0').update(data).digest('hex'), blob);
  }
});

function random() {
  let i = 0;
  return size => h(size === 12 ? input.H : input.x[i++]);
}
for (const [index, vector] of expected.success.entries()) {
  test('all SPAKE2 and SEC_AUTH values on attempt ' + (index + 1), async () => {
    const c = new S.ClaimClient(input.uid, random());
    assert.equal(hex(c.h), input.H);
    c.ready(h(expected.ready).slice(4));
    for (const v of expected.wrong.slice(0, index)) {
      assert.equal(hex(c.submit(input.wrong_digits)), v.submit.slice(8));
      c.mismatch(h(v.mismatch).slice(4));
    }
    assert.equal(hex(c.submit(input.digits)), vector.submit.slice(8));
    const owner = c.proof(h(vector.proof).slice(4));
    assert.equal(hex(owner), vector.owner);
    for (const install of [true, false]) {
      const a = install ? vector.install : vector.ordinary;
      const auth = new S.AuthClient({ uid: c.uid, kDev: owner, keyPair: await S.keyPairFromScalar(h(a.dc)), nc: h(a.Nc), install });
      assert.equal(hex(await auth.hello()), a.hello.slice(8));
      const swapped = h(a.hello_reply).slice(4);
      swapped[0] ^= 16;
      await assert.rejects(auth.onHelloReply(swapped), /INSTALL/);
      assert.equal(hex(await auth.onHelloReply(h(a.hello_reply).slice(4))), a.finish.slice(8));
      assert.equal(hex(auth.ta), a.Ta);
      const result = await auth.onFinishReply(h(a.finish_reply).slice(4));
      assert.equal(hex(result.keys.sid), a.sid);
    }
  });
}

test('validate READY before entry and never reuse the first share', () => {
  for (const ms of [0, 1, 180000, 180001]) {
    const body = h(expected.ready).slice(4);
    body.set(S.u32le(ms), 24);
    const ready = () => new S.ClaimClient().ready(body);
    if (ms && ms <= 180000) ready(); else assert.throws(ready);
  }
  assert.throws(() => new S.ClaimClient(C.uid).ready(h(expected.ready).slice(4)));
  for (const { bytes, name } of invalid_shares) {
    const c = new S.ClaimClient(input.uid, random());
    // Canonical invalid A cases use M. Reflect the host's A or use wN
    // instead for the corresponding two invalid B cases.
    let point = h(bytes);
    if (name === 'reflection') point = h(expected.success[0].A);
    if (name === 'unmasked identity') {
      const { p256 } = require('../httpdocs/js/noble-p256.min.js');
      point = p256.ProjectivePoint.fromHex('03d8bbd6c639c62937b04d997f38c3770719c629d7014d49a24b4f98baa1292b49')
        .multiply(BigInt('0x' + expected.success[0].host.w)).toRawBytes(false);
    }
    assert.throws(() => {
      c.ready(S.concat(h(expected.ready).slice(4, 32), point));
      c.submit(input.digits);
    }, name);
  }
  const c = new S.ClaimClient(input.uid, random());
  c.ready(h(expected.ready).slice(4));
  c.submit(input.digits);
  assert.throws(() => c.mismatch(S.concat(2, 0, 0, c.b)));
});

function rig(attempt = 1) {
  const storage = memoryStorage();
  const store = new KeyStore({ storage, persisted: async () => true });
  const win = expected.success[attempt - 1];
  const dev = new RefDevice({ uid: h(input.uid), kDev: win ? h(win.owner) : null });
  const t = new RefTransport(dev);
  const receive = dev.receive.bind(dev);
  const flags = dev.authDflags.bind(dev);
  dev.authDflags = () => flags() | 16;
  dev.receive = async frame => {
    if (frame[1] !== 0x5a) return receive(frame);
    if (frame[2] === 16) { assert.equal(hex(frame), expected.start); return [h(expected.ready)]; }
    const i = frame[2] - 16;
    const v = i === attempt ? win : expected.wrong[i - 1];
    assert.equal(hex(frame), v.submit);
    return [h(v.proof || v.mismatch)];
  };
  const session = new Sec2Session({ name, keyStore: store, transport: t });
  const selection = new Selection();
  const ui = { random: random(), askCode: ({ left }) => 4 - left === attempt ? '004 729' : input.wrong_digits };
  return { storage, store, dev, t, session, selection, ui, run: () => session.claim(ui, selection) };
}
for (const i of [1, 2, 3, 4]) {
  test('offline peer, success on ' + i + ' or terminal mismatch', async () => {
    const r = rig(i);
    if (i === 4) {
      await assert.rejects(r.run(), { code: 'attempts_exhausted', message: /^No attempts left/ });
      assert.equal(r.store.get(name), null);
    } else {
      const result = await r.run();
      assert.equal(result.key, expected.success[i - 1].owner);
      assert.equal(r.store.get(name).confirmed, result.key);
      assert.equal(r.session.hasSession, true);
    }
    assert.deepEqual(r.t.sent.map(f => f.length), [16, ...Array(Math.min(i, 3)).fill(101), ...(i === 4 ? [] : [86, 20])]);
  });
}
test('fail locally on unknown or insufficient link, with distinct login limits', async () => {
  const r = rig();
  const base = r.t.capacity();
  for (const [install, write, notify, mtu] of [[true, 101, 97, 104], [false, 86, 85, 89]]) {
    const limits = { ...base, write, notify, mtu };
    r.t.capacity = () => limits;
    r.session.checkLink(install);
    for (const key of Object.keys(limits)) {
      r.t.capacity = () => ({ ...limits, [key]: Number.isInteger(limits[key]) ? limits[key] - 1 : false });
      assert.throws(() => r.session.checkLink(install), { code: 'unsupported' });
    }
  }
  r.t.capacity = () => null;
  await assert.rejects(r.run(), { code: 'unsupported' });
  assert.equal(r.t.sent.length, 0);
});

test('suspension and expiry fence delayed UI callbacks', async () => {
  for (const expire of [true, false]) {
    const r = rig();
    r.ui.askCode = async () => {
      if (expire) r.selection.now = () => r.selection.end;
      else r.selection.suspend();
      return input.digits;
    };
    await assert.rejects(r.run(), { code: 'cancelled' });
    assert.equal(r.t.sent.length, 1);
  }
});

test('installation FINISH exceptions retain the credential across reopen for ordinary authentication', async () => {
  const r = rig();
  const send = r.t.send.bind(r.t);
  r.t.send = async f => {
    await send(f);
    if (f[1] === 86 && f[2] === 2) throw new Error('lost');
  };
  await assert.rejects(r.run(), { code: 'claim_unconfirmed' });
  const store = new KeyStore({ storage: r.storage });
  assert.equal(store.get(name).candidates[0].id, input.H + input.D);
  const t = new RefTransport(new RefDevice({ uid: h(input.uid), kDev: h(expected.success[0].owner) }));
  const s = new Sec2Session({ transport: t, keyStore: store, name });
  await s.authenticate();
  assert.equal(store.get(name).confirmed, expected.success[0].owner);
  assert.deepEqual(store.get(name).candidates, []);
  assert.deepEqual(t.sent.map(f => f[1]), [84, 86, 86]);
});

test('capacity and revision failures before FINISH fence the write', async () => {
  for (const full of [true, false]) {
    const r = rig();
    const set = r.storage.setItem;
    r.storage.setItem = (k, value) => {
      if (full && k === STORE_KEY && value.includes('pending-claim')) throw new Error('full');
      set(k, value);
    };
    const send = r.t.send.bind(r.t);
    r.t.send = async f => {
      await send(f);
      if (f[1] === 86 && f[2] === 1) r.store.addCandidate(name, C.owner);
    };
    await assert.rejects(r.run());
    assert.equal(r.t.sent.length, full ? 2 : 3);
  }
});

test('known owner routing decodes eligibility before the LOCKED placeholder', async () => {
  for (const v of status) {
    const r = rig();
    r.store.promote(name, A.owner, { uid: input.uid });
    r.dev.status = () => h(v.status);
    if (v.reason === 0) await r.run();
    else await assert.rejects(r.run());
    assert.equal(r.t.sent[0][1], 84);
    if (v.reason === 3) assert.equal(r.t.sent[1][1], 86);
    else if (v.reason) {
      assert.equal(r.t.sent.length, 1);
      assert.equal(r.store.get(name).confirmed, A.owner);
    }
  }
});

test('migration, same-name separation, frozen pass, interrupted promotion and stale revision', () => {
  const storage = memoryStorage();
  let s = new KeyStore({ storage });
  s.promote(name, A.owner, { uid: A.uid });
  s.pending(name, B.uid, B.transaction, B.owner);
  const first = s.recovery(name, A.uid);
  assert.equal(first.key, A.owner);
  s.settle(first, 'advance');
  s = new KeyStore({ storage });
  const next = s.recovery(name, A.uid);
  assert.equal(next.key, B.owner);
  s.pending(name, A.uid, A.transaction, A.owner);
  assert.throws(() => s.settle(next, 'verified'));
  const resume = s.recovery(name, A.uid);
  assert.equal(resume.id, B.transaction);
  const set = storage.setItem;
  storage.setItem = () => { throw new Error('quota'); };
  assert.throws(() => s.settle(resume, 'verified'));
  storage.setItem = set;
  s = new KeyStore({ storage });
  s.settle(s.recovery(name, A.uid), 'verified');
  s.pending(name, C.uid, C.transaction, C.owner);
  assert.equal(s.get(name).confirmed, null);
  s.bind(name, A.uid);
  assert.equal(s.get(name).confirmed, B.owner);
  assert.deepEqual(s.get(name).candidates.map(c => c.id), [A.transaction]);
  assert.equal(s.get(name).pass, undefined);
});

test('mismatch metadata, ordinal, header and lengths cannot advance installation', async () => {
  for (const corrupt of [
    f => { f[2]++; return f; },
    f => { f[3] = 0; return f; },
    f => { f[4]++; return f; },
    f => { f[5]++; return f; },
    f => f.slice(0, -1),
    f => S.concat(f, 0)
  ]) {
    const r = rig(2);
    r.t.tamper = f => f[2] === 0xb1 ? corrupt(f) : f;
    await assert.rejects(r.run());
    assert.equal(r.t.sent.length, 2);
    assert.equal(r.store.get(name), null);
  }
});

test('cancel while waiting for the FINISH lock fences callbacks and permits only unsent cleanup', async () => {
  const r = rig();
  const lock = r.store.locked.bind(r.store);
  let delayed;
  r.store.locked = fn => {
    if (r.t.sent.length !== 3 || delayed) return lock(fn);
    return new Promise((resolve, reject) => {
      delayed = () => lock(fn).then(resolve, reject);
      r.selection.cancel();
    });
  };
  await assert.rejects(r.run(), { code: 'cancelled' });
  await delayed();
  assert.equal(r.t.sent.length, 3);
  assert.equal(r.store.hasAnyKey(name), false);
});

test('cancel after invocation fences the server proof and retains the candidate', async () => {
  const r = rig();
  const send = r.t.send.bind(r.t);
  r.t.send = async f => {
    await send(f);
    if (f[1] === 86 && f[2] === 2) r.selection.cancel();
  };
  await assert.rejects(r.run(), { code: 'claim_unconfirmed' });
  assert.equal(r.session.hasSession, false);
  assert.equal(r.t.sent.length, 4);
  assert.equal(r.store.get(name).candidates[0].key, expected.success[0].owner);
});

test('reopen a complete promoted snapshot when cancellation races storage readback', async () => {
  const r = rig();
  const set = r.storage.setItem;
  r.storage.setItem = (key, value) => {
    set(key, value);
    if (key === STORE_KEY && JSON.parse(value).devices[name].confirmed) r.selection.cancel();
  };
  await assert.rejects(r.run(), { code: 'claim_unconfirmed' });
  const record = new KeyStore({ storage: r.storage }).get(name);
  assert.equal(record.confirmed, expected.success[0].owner);
  assert.equal(record.pass, undefined);
  assert.equal(r.session.hasSession, false);
});

test('malformed, uncorrelated and bad-tag FINISH pause a frozen pass, only correlated AUTH_FAILED advances', async () => {
  for (const fault of ['bad_tag', 'wrong_sub', 'split', 'malformed', 'auth_failed']) {
    const store = new KeyStore({ storage: memoryStorage() });
    store.pending(name, A.uid, A.transaction, A.owner);
    store.pending(name, B.uid, B.transaction, B.owner);
    const t = new RefTransport(new RefDevice({ uid: h(B.uid), kDev: h(B.owner) }));
    const s = new Sec2Session({ transport: t, keyStore: store, name });
    t.close = () => { t.connected = false; };
    t.tamper = f => {
      if (f[1] !== 86 || f[2] !== 2) return f;
      if (fault === 'bad_tag') f[4] ^= 1;
      if (fault === 'split') f[3] = 0;
      if (fault === 'malformed') return h('ff560201');
      if (fault === 'wrong_sub') return h('ff560107');
      if (fault === 'auth_failed') return h('ff560207');
      return f;
    };
    await assert.rejects(s.authenticate());
    assert.equal(store.get(name).pass.cursor, fault === 'auth_failed' ? 2 : 0);
    assert.equal(store.get(name).candidates.length, 2);
    if (fault !== 'auth_failed') {
      assert.equal(t.connected, false);
      const sent = t.sent.length;
      t.queue.push(h('ff560207'));
      await assert.rejects(s.authenticate(), { code: 'disconnected' });
      assert.equal(t.sent.length, sent);
      assert.equal(store.get(name).pass.cursor, 0);
      const fresh = new RefTransport(new RefDevice({ uid: h(B.uid), kDev: h(B.owner) }));
      fresh.queue.push(h('ff560207'));
      const resumed = new Sec2Session({ transport: fresh, keyStore: store, name });
      assert.equal((await resumed.authenticate()).key, B.owner);
    } else {
      const resumed = new Sec2Session({ transport: t, keyStore: store, name });
      await assert.rejects(resumed.authenticate(), { code: 'exhausted' });
      t.tamper = null;
      assert.equal((await resumed.authenticate({ restart: true })).key, B.owner);
    }
  }
});

test('preserve pending identity on an address mismatch, including an old format-1 entry', async () => {
  const storage = memoryStorage();
  storage.setItem(STORE_KEY, JSON.stringify({ format: 1, devices: {
    [name]: { name, uid: B.uid, sec2: true, confirmed: null, candidates: [{ key: B.owner, source: 'pending-claim', added: 1 }] }
  } }));
  const store = new KeyStore({ storage });
  const open = async record => {
    const t = new RefTransport(new RefDevice({ uid: h(record.uid), kDev: h(record.owner) }));
    t.deviceId = 'same-address';
    return new Sec2Session({ name, keyStore: store, transport: t }).authenticate();
  };
  assert.equal((await open(B)).key, B.owner);
  await assert.rejects(open(C), { code: 'wrong_uid' });
  assert.equal(store.get(name).confirmed, B.owner);
});
test('legacy unknown START is unsupported, silence remains unclassified', async () => {
  for (const reply of [true, false]) {
    const r = rig();
    r.dev.receive = async () => reply ? [h('ff5a')] : [];
    await assert.rejects(r.run(), { code: reply ? 'unsupported' : 'timeout' });
    assert.deepEqual(r.t.sent.map(f => hex(f)), [expected.start]);
    assert.equal(r.store.get(name), null);
  }
});
