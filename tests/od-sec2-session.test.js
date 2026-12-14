// The session driver against the reference device (tests/helpers/sec2-refdevice.js): selection
// and pinning, auth with several keys, claim (typed code, no panel, blank panel, display seen),
// rotation (store before confirm), unclaim, sealed requests, oversize and FE handling, config
// read-back and the client-side secret refusal. Host-tested only: no Bluetooth here.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const S = require('../httpdocs/js/od-sec2.js');
const P = require('../httpdocs/js/od-sec2-policy.js');
const KS = require('../httpdocs/js/od-keystore.js');
const { Sec2Session, Sec2SessionError, secretsNeedKey, frameLimit, HandshakeBudget, BUSY_BACKOFF_MS, RATE_RING, BUSY_RETRY_RESERVE } = require('../httpdocs/js/od-sec2-session.js');
const { RefDevice, RefTransport } = require('./helpers/sec2-refdevice.js');

const NAME = 'OD1A2B3C';
const UID = S.hexToBytes('0102030405060708');
const noSleep = async () => {};
function rig(devOpts = {}, { storage = KS.memoryStorage(), persisted = async () => true } = {}) {
  const dev = new RefDevice(Object.assign({ uid: UID }, devOpts));
  const tr = new RefTransport(dev);
  const store = new KS.KeyStore({ storage, persisted });
  const budget = new HandshakeBudget();
  const s = new Sec2Session({ transport: tr, keyStore: store, name: NAME, sleep: noSleep, budget });
  return { dev, tr, store, s, storage, budget };
}
function reconnect(r) {
  r.dev.disconnect();
  r.tr = new RefTransport(r.dev);
  r.s = new Sec2Session({ transport: r.tr, keyStore: r.store, name: NAME, sleep: noSleep, budget: r.budget });
  return r;
}
const typed = code => async ({ display }) => code === 'right' ? display : code;
const ack = yes => async () => yes;

// A minimal valid config: 0x01 system packet and the CRC (P.buildBlob computes it).
function cfg(packets) { return P.buildBlob(packets); }
function sec27(key, flags = 0) {
  const b = new Uint8Array(64); b[0] = 1; b.set(S.u8(key), 1); b[19] = flags; return b;
}
function wifi() { const b = new Uint8Array(P.LEGACY_SIZES[0x26]); b[0] = 0x41; b.set([0x70, 0x77], 32); return b; }  // ssid "A", password "pw"

test('selection: firmware 2.x -> v1; 3.x with SEC_STATUS -> SEC2 and pinned; pinned + silence -> refuse', async () => {
  const old = rig({ fw: [2, 7, 0] });
  old.dev.handlers = {};
  old.dev._plaintext = async (cmd) => (cmd === 0x0043 ? [Uint8Array.of(0x00, 0x43, 2, 7, 0, 0)] : []);
  assert.equal((await old.s.select()).mode, 'v1');
  assert.equal(old.store.isPinned(NAME), false);

  const r = rig({ claimMode: 'fresh' });
  const sel = await r.s.select();
  assert.equal(sel.mode, 'sec2'); assert.equal(sel.fw.major, 3);
  assert.equal(r.store.isPinned(NAME), true);
  // The same name later stops answering SEC_STATUS (a v1 impostor, or a 2.x reflash): refused.
  const fake = new RefTransport({ receive: async f => (f[1] === 0x43 ? [Uint8Array.of(0x00, 0x43, 2, 7, 0, 0)] : []), closed: false });
  const s2 = new Sec2Session({ transport: fake, keyStore: r.store, name: NAME, sleep: noSleep });
  await assert.rejects(s2.select(), e => e.code === 'downgrade_refused' && e.textKey === 'seen_on_sec2' && e.fw && e.fw.text === '2.7.0');
  // No FIRMWARE_VERSION answer either: still refused, with no version to offer a release on.
  const mute = new Sec2Session({ transport: new RefTransport({ receive: async () => [], closed: false }), keyStore: r.store, name: NAME, sleep: noSleep });
  await assert.rejects(mute.select(), e => e.code === 'downgrade_refused' && e.fw === null);
});

test('claim with the typed code, then a sealed config read-back', async () => {
  const blob = cfg([{ type: 0x01, body: new Uint8Array(22) }]);
  const r = rig({ claimMode: 'fresh', config: blob });
  await r.s.select();
  let shown = null;
  const res = await r.s.claim({ askCode: async ({ display }) => { shown = display; return display.replace(' ', ''); }, acknowledge: ack(false) });
  assert.match(shown, /^\d{3} \d{3}$/);
  assert.equal(res.codeChecked, true);
  assert.equal(S.bytesToHex(r.dev.kDev), res.key);
  assert.equal(r.store.get(NAME).confirmed, res.key);
  assert.equal(r.store.displaySeen(NAME), true);
  assert.ok(r.s.hasSession);
  const back = await r.s.readConfig();
  assert.equal(S.bytesToHex(back), S.bytesToHex(blob));
  // Everything after the claim went sealed.
  const after = r.tr.sent.slice(r.tr.sent.findIndex(f => f[1] === 0x55 && f[2] === 3) + 1);
  assert.ok(after.length >= 1 && after.every(f => f[0] === 0x00 && f[1] === 0x40 && f.length >= S.H2D_OVERHEAD));
});

test('claim, kind HOLD: CONFIRM is repeated until the accept hold, and the prompt shows once', async () => {
  const r = rig({ claimMode: 'gesture', dflags: 0x11 });
  r.dev.acceptPending = 3;
  await r.s.select();
  let prompts = 0;
  const res = await r.s.claim({ askCode: typed('right'), acknowledge: ack(false), onAcceptPending: () => { prompts++; } });
  assert.equal(prompts, 1);
  assert.equal(r.dev.confirmsWaiting, 3);
  const confirms = r.tr.sent.filter(f => f[1] === 0x55 && f[2] === S.CLAIM_SUB.CONFIRM);
  assert.equal(confirms.length, 4);
  assert.ok(confirms.every(f => S.bytesToHex(f) === S.bytesToHex(confirms[0])), 'the same CONFIRM each time');
  assert.equal(S.bytesToHex(r.dev.kDev), res.key);
  assert.ok(r.s.hasSession);
});

test('claim, kind HOLD: the accept window closes -> claim_not_accepted, the staged key stays', async () => {
  const r = rig({ claimMode: 'gesture', dflags: 0x11 });
  r.dev.acceptPending = 2; r.dev.acceptWindowCloses = true;
  await r.s.select();
  await assert.rejects(r.s.claim({ askCode: typed('right'), acknowledge: ack(false) }),
    e => e.code === 'claim_not_accepted' && e.textKey === 'claim_not_accepted');
  assert.equal(r.dev.claimed, false);
  assert.equal(r.store.keysToTry(NAME).length, 1, 'never deleted on the display\'s word (§ 8.8)');
});

test('claim, kind HOLD: the third code\'s window closes with ATTEMPTS_EXHAUSTED -> claim_not_accepted', async () => {
  const r = rig({ claimMode: 'gesture', dflags: 0x11 });
  r.dev.acceptPending = 1;
  await r.s.select();
  const realReceive = r.dev.receive.bind(r.dev);
  let confirms = 0;
  r.dev.receive = async f => (f[1] === 0x55 && f[2] === S.CLAIM_SUB.CONFIRM && ++confirms === 2
    ? [Uint8Array.of(0xff, 0x55, S.CLAIM_SUB.CONFIRM, S.SEC_ERR.ATTEMPTS_EXHAUSTED)] : realReceive(f));
  await assert.rejects(r.s.claim({ askCode: typed('right'), acknowledge: ack(false) }), e => e.code === 'claim_not_accepted');
  assert.equal(r.store.keysToTry(NAME).length, 1);
});

test('claim, kind HOLD: the link drops while waiting -> claim_unconfirmed, the key is kept', async () => {
  const r = rig({ claimMode: 'gesture', dflags: 0x11 });
  r.dev.acceptPending = Infinity;
  await r.s.select();
  r.s.sleep = async () => { r.tr.connected = false; };
  await assert.rejects(r.s.claim({ askCode: typed('right'), acknowledge: ack(false) }), e => e.code === 'claim_unconfirmed');
  assert.equal(r.store.keysToTry(NAME).length, 1);
});

test('claim, kind HOLD: no accept hold within our own limit -> ABORT and claim_not_accepted', async () => {
  let t = 0;
  const r = rig({ claimMode: 'gesture', dflags: 0x11 });
  r.dev.acceptPending = Infinity;
  r.s.now = () => t; r.s.sleep = async ms => { t += ms; };
  await r.s.select();
  await assert.rejects(r.s.claim({ askCode: typed('right'), acknowledge: ack(false) }), e => e.code === 'claim_not_accepted');
  assert.equal(r.tr.sent[r.tr.sent.length - 1][2], S.CLAIM_SUB.ABORT);
  assert.equal(r.store.keysToTry(NAME).length, 1);
});

test('the button hold: true once the link drops, false when it stays up', async () => {
  let t = 0;
  const r = rig({ dflags: 0x11 });
  r.s.now = () => t; r.s.sleep = async ms => { t += ms; if (t >= 1000) r.tr.connected = false; };
  assert.equal(await r.s.waitForButtonHold(5000), true);
  const up = rig({ dflags: 0x11 });
  up.s.now = () => t; up.s.sleep = async ms => { t += ms; };
  assert.equal(await up.s.waitForButtonHold(2000), false);
});

test('SEC_STATUS: HOLD marks a button claim only while unclaimed and in normal mode', async () => {
  const st = async opts => { const r = rig(opts); return r.s.readStatus(); };
  assert.equal((await st({ dflags: 0x11 })).buttonClaim, true);
  assert.equal((await st({ dflags: 0x11, claimMode: 'gesture' })).buttonClaim, false);
  assert.equal((await st({ dflags: 0x01 })).buttonClaim, false);
  assert.equal((await st({ dflags: 0x11, kDev: new Uint8Array(16).fill(3) })).buttonClaim, false);
});

test('claim: a wrong code aborts, nothing is stored, the device stays unclaimed', async () => {
  const r = rig({ claimMode: 'fresh' });
  await r.s.select();
  await assert.rejects(r.s.claim({ askCode: async () => '000000x', acknowledge: ack(true) }), e => e.code === 'code_mismatch');
  await assert.rejects(rig({ claimMode: 'fresh' }).s.claim({ askCode: async ({ display }) => String((Number(display.replace(' ', '')) + 1) % 1e6).padStart(6, '0'), acknowledge: ack(true) }),
    e => e.textKey === 'code_mismatch');
  assert.equal(r.dev.claimed, false);
  assert.equal(r.store.hasAnyKey(NAME), false);
  assert.ok(r.tr.sent.some(f => f[1] === 0x55 && f[2] === S.CLAIM_SUB.ABORT));
});

test('claim: no panel needs the acknowledgement; refused when this browser saw a panel before', async () => {
  const r = rig({ claimMode: 'fresh', dflags: 0 });
  await r.s.select();
  let asked = null;
  await assert.rejects(r.s.claim({ askCode: async () => { throw new Error('must not ask'); }, acknowledge: async k => { asked = k; return false; } }),
    e => e.code === 'cancelled');
  assert.equal(asked, 'no_panel');
  assert.equal(r.dev.claimed, false);
  const ok = await r.s.claim({ askCode: async () => { throw new Error('must not ask'); }, acknowledge: ack(true) });
  assert.equal(ok.codeChecked, false);
  assert.equal(r.store.displaySeen(NAME), false);

  const seen = rig({ claimMode: 'fresh', dflags: 0 });
  seen.store.setDisplaySeen(NAME);
  await assert.rejects(seen.s.claim({ askCode: async () => '1', acknowledge: ack(true) }), e => e.textKey === 'display_seen');
  assert.equal(seen.dev.claimed, false);
});

test('claim: a blank panel is the user\'s acknowledgement path', async () => {
  const r = rig({ claimMode: 'fresh' });
  let asked = null;
  const res = await r.s.claim({ askCode: async () => ({ blank: true }), acknowledge: async k => { asked = k; return true; } });
  assert.equal(asked, 'blank_panel'); assert.equal(res.codeChecked, false); assert.equal(r.dev.claimed, true);
  assert.equal(r.store.displaySeen(NAME), false);
});

test('claim: NOT_IN_CLAIM_MODE gives the two-cycle text; non-durable storage refuses before BEGIN', async () => {
  const r = rig({});
  await assert.rejects(r.s.claim({ askCode: typed('right'), acknowledge: ack(true) }), e => e.textKey === 'not_in_claim_mode');
  const broken = { getItem: () => null, setItem: () => { throw new Error('QuotaExceeded'); }, removeItem: () => {} };
  const nd = rig({ claimMode: 'fresh' }, { storage: broken });
  await assert.rejects(nd.s.claim({ askCode: typed('right'), acknowledge: ack(true) }), e => e.textKey === 'storage_not_durable');
  assert.ok(!nd.tr.sent.some(f => f[1] === 0x55), 'nothing sent');
  // The device itself refuses BEGIN outside claim mode with 0x04.
  const t = rig({});
  t.s.status = S.parseSecStatus(Uint8Array.from([...t.dev.status().slice(0, 4), 0x01, ...t.dev.status().slice(5)]));
  t.s.readStatus = async () => t.s.status;
  await assert.rejects(t.s.claim({ askCode: typed('right'), acknowledge: ack(true) }), e => e.code === 'not_in_claim_mode');
});

test('claim: beforeOnlyKey sees persisted=false and can abort; the staged key stays a candidate', async () => {
  const r = rig({ claimMode: 'fresh' }, { persisted: async () => false });
  let info = null;
  await assert.rejects(r.s.claim({ askCode: async ({ display }) => display, acknowledge: ack(true),
    beforeOnlyKey: async i => { info = i; return false; } }), e => e.code === 'cancelled');
  assert.equal(info.persisted, false); assert.equal(info.kind, 'claim');
  assert.equal(r.dev.claimed, false);
  assert.equal(r.store.get(NAME).candidates[0].source, 'pending-claim');
});

test('claim: CONFIRM sent but no reply -> claim_unconfirmed, the key is kept and opens the next session', async () => {
  const r = rig({ claimMode: 'fresh' });
  const orig = r.tr.send.bind(r.tr);
  r.tr.send = async f => { await orig(f); if (f[1] === 0x55 && f[2] === S.CLAIM_SUB.CONFIRM) r.tr.drain(); };
  await assert.rejects(r.s.claim({ askCode: async ({ display }) => display, acknowledge: ack(true) }), e => e.code === 'claim_unconfirmed');
  assert.equal(r.dev.claimed, true);
  assert.equal(r.store.get(NAME).confirmed, null);
  assert.equal(r.store.keysToTry(NAME).length, 1);
  reconnect(r);
  await r.s.select();
  const a = await r.s.authenticate();
  assert.equal(a.key, S.bytesToHex(r.dev.kDev));
  assert.equal(r.store.get(NAME).confirmed, a.key);
});

test('auth: up to three keys, wrong keys are never deleted before a success, the right one is promoted', async () => {
  const kDev = new Uint8Array(16).fill(0x42);
  const r = rig({ kDev });
  r.store.addCandidate(NAME, new Uint8Array(16).fill(1), 'user');
  r.store.addCandidate(NAME, kDev, 'link');
  await r.s.select();
  const a = await r.s.authenticate();
  assert.equal(a.key, S.bytesToHex(kDev));
  assert.deepEqual(r.store.get(NAME).candidates, []);
  // Only wrong keys: not authorised, and they are all still there.
  const w = rig({ kDev });
  for (const b of [1, 2, 3, 4]) w.store.addCandidate(NAME, new Uint8Array(16).fill(b), 'user');
  await w.s.select();
  await assert.rejects(w.s.authenticate(), e => e.code === 'not_authorised' && e.textKey === 'not_authorised');
  assert.equal(w.store.get(NAME).candidates.length, 4);
  assert.equal(w.tr.sent.filter(f => f[1] === 0x56 && f[2] === 1 && f[3] === 0).length, 3, 'three HELLOs at most');
});

test('auth: BUSY backs off and retries; a 2.x key from the old store is a candidate', async () => {
  const kDev = new Uint8Array(16).fill(0x42);
  const storage = KS.memoryStorage();
  storage.setItem(KS.V1_STORE_KEY, JSON.stringify({ [NAME]: S.bytesToHex(kDev) }));
  const r = rig({ kDev, origin: 'LEGACY' }, { storage });
  let busy = 2;
  const orig = r.dev._auth.bind(r.dev);
  r.dev._auth = async (sub, body) => { if (sub === 1 && busy-- > 0) return r.dev._err(0x56, 1, S.SEC_ERR.BUSY); return orig(sub, body); };
  const slept = [];
  r.s.sleep = async ms => { slept.push(ms); };
  await r.s.select();
  const a = await r.s.authenticate();
  assert.equal(a.keyLegacy, true); assert.equal(slept.length, 2);
  assert.equal(JSON.parse(storage.getItem(KS.V1_STORE_KEY))[NAME], S.bytesToHex(kDev), '2.x store untouched');
});

test('rotation: the new key is stored before ROTATE_CONFIRM; the old key stays a candidate until the new one authenticated', async () => {
  const kDev = new Uint8Array(16).fill(0x42);
  const r = rig({ kDev, origin: 'LEGACY' });
  r.store.addCandidate(NAME, kDev);
  await r.s.select();
  await r.s.authenticate();
  assert.equal(r.s.rotationWanted(), true);
  let stagedBeforeConfirm = false;
  const orig = r.tr.send.bind(r.tr);
  r.tr.send = async f => {
    if (r.s.rl && f[0] === 0x00 && f[1] === 0x57 && r.store.get(NAME).candidates.some(c => c.source === 'pending-rotate')) stagedBeforeConfirm = true;
    return orig(f);
  };
  const res = await r.s.rotate();
  assert.ok(stagedBeforeConfirm);
  assert.equal(S.bytesToHex(r.dev.kDev), res.key);
  // After the ACK: nothing confirmed, the new key first, the old one kept as 'pre-rotation'.
  const mid = r.store.get(NAME);
  assert.equal(mid.confirmed, null);
  assert.deepEqual(r.store.keysToTry(NAME), [res.key, S.bytesToHex(kDev)]);
  assert.equal(mid.candidates[1].source, 'pre-rotation');
  assert.equal(r.s.hasSession, false);
  await r.s.readStatus();
  const again = await r.s.authenticate();
  assert.equal(again.key, res.key); assert.equal(again.keyLegacy, false);
  // The new key's first session confirms it; only now is the old key dropped.
  assert.equal(r.store.get(NAME).confirmed, res.key);
  assert.deepEqual(r.store.get(NAME).candidates, []);
});

test('rotation: opt-out, refused confirm and a lost ACK keep the old key usable', async () => {
  const kDev = new Uint8Array(16).fill(0x42);
  const r = rig({ kDev, origin: 'LEGACY' });
  r.store.addCandidate(NAME, kDev);
  r.store.setNoRotate(NAME, true);
  await r.s.select(); await r.s.authenticate();
  assert.equal(r.s.rotationWanted(), false);

  const f = rig({ kDev, origin: 'LEGACY' });
  f.dev.failRotatePersist = true;
  f.store.addCandidate(NAME, kDev);
  await f.s.select(); await f.s.authenticate();
  await assert.rejects(f.s.rotate(), e => e.code === 'rotate_refused');
  assert.equal(f.store.get(NAME).confirmed, S.bytesToHex(kDev));
  assert.deepEqual(f.store.keysToTry(NAME).slice(0, 2).sort(), [S.bytesToHex(kDev), f.store.get(NAME).candidates[0].key].sort());

  const l = rig({ kDev, origin: 'LEGACY' });
  l.store.addCandidate(NAME, kDev);
  await l.s.select(); await l.s.authenticate();
  const orig = l.tr.send.bind(l.tr);
  l.tr.send = async fr => { await orig(fr); if (fr[0] === 0x00 && fr[1] === 0x57 && fr.length === 2 + 4 + 17 + 12) l.tr.drain(); };
  await assert.rejects(l.s.rotate(), e => e.code === 'rotation_unconfirmed');
  // The device did rotate; the staged key opens the next session.
  reconnect(l);
  await l.s.select();
  assert.equal((await l.s.authenticate()).key, S.bytesToHex(l.dev.kDev));
});

test('the global opt-out "Do not replace keys carried over from firmware 2.x" applies to every device', async () => {
  const kDev = new Uint8Array(16).fill(0x42);
  const r = rig({ kDev, origin: 'LEGACY' });
  r.store.addCandidate(NAME, kDev);
  r.store.setNoRotateAll(true);
  assert.equal(r.store.noRotateFor('ODFFFFFF'), true, 'also for a device never seen before');
  await r.s.select(); await r.s.authenticate();
  assert.equal(r.s.rotationWanted(), false);
  r.store.setNoRotateAll(false);
  assert.equal(r.s.rotationWanted(), true);
  const t = new KS.KeyStore({ storage: r.storage });
  assert.equal(t.noRotateAll(), false);
  r.store.setNoRotateAll(true);
  assert.equal(new KS.KeyStore({ storage: r.storage }).noRotateAll(), true, 'persists');
});

test('automatic rotation needs a store the browser keeps: private window / evictable -> skipped', async () => {
  const blocked = new KS.KeyStore({ storage: { getItem: () => null, setItem: () => { throw new Error('denied'); }, removeItem() {} }, persisted: async () => true });
  assert.equal(await blocked.keepsKeys(), false);
  const evictable = new KS.KeyStore({ storage: KS.memoryStorage(), persisted: async () => false, persist: async () => false });
  assert.equal(await evictable.keepsKeys(), false);
  const granted = new KS.KeyStore({ storage: KS.memoryStorage(), persisted: async () => false, persist: async () => true });
  assert.equal(await granted.keepsKeys(), true);
  const kept = new KS.KeyStore({ storage: KS.memoryStorage(), persisted: async () => true });
  assert.equal(await kept.keepsKeys(), true);
});

test('frame limit: min(MTU - 3, 244) on every target; frag_max 20..limit; sealed frames are refused, never split', async () => {
  assert.equal(frameLimit(null), 244);
  assert.equal(frameLimit(247), 244);
  assert.equal(frameLimit(256), 244);
  assert.equal(frameLimit(517), 244);
  assert.equal(frameLimit(185), 182);
  const tr = new RefTransport(new RefDevice({ uid: UID }));
  assert.equal(new Sec2Session({ transport: tr, maxFrame: 300 }).maxFrame, 244);
  assert.equal(new Sec2Session({ transport: tr, mtu: 185 }).maxFrame, 182);
  assert.equal(new Sec2Session({ transport: tr, mtu: 185, fragMax: 244 }).fragMax, 182);
  assert.equal(new Sec2Session({ transport: tr, fragMax: 5 }).fragMax, 20);
  // The HELLO declares the session's frag_max, and no handshake frame exceeds it.
  const kDev = new Uint8Array(16).fill(0x42);
  for (const fragMax of [20, 182]) {
    const dev = new RefDevice({ uid: UID, kDev });
    const t = new RefTransport(dev);
    const store = new KS.KeyStore({ storage: KS.memoryStorage(), persisted: async () => true });
    store.addCandidate(NAME, kDev);
    const s = new Sec2Session({ transport: t, keyStore: store, name: NAME, sleep: noSleep, mtu: 185, fragMax });
    await s.select(); await s.authenticate();
    const hello = t.sent.find(f => f[0] === 0x00 && f[1] === 0x56 && f[2] === 0x01 && (f[3] & 0x7f) === 0);
    assert.ok(hello, 'HELLO sent');
    assert.equal(hello[5], fragMax);   // [00][56][sub][frag][ver][frag_max]
    assert.ok(t.sent.filter(f => f[1] === 0x56).every(f => f.length <= fragMax));
    // A sealed request one byte over the 182 B limit is refused before anything is sent.
    const n = t.sent.length;
    await assert.rejects(s.request(S.concat(Uint8Array.of(0x00, 0x30), new Uint8Array(182 - 18 + 1))), e => e.code === 'frame_too_long');
    assert.equal(t.sent.length, n);
  }
});

test('rotation is refused when the browser cannot store the key', async () => {
  const kDev = new Uint8Array(16).fill(0x42);
  const r = rig({ kDev, origin: 'LEGACY' });
  r.store.addCandidate(NAME, kDev);
  await r.s.select(); await r.s.authenticate();
  r.store.storage.setItem = () => { throw new Error('quota'); };
  await assert.rejects(r.s.rotate(), e => e.textKey === 'storage_not_durable');
  assert.equal(S.bytesToHex(r.dev.kDev), S.bytesToHex(kDev));
});

test('unclaim: keys are dropped only after the sealed ACK; the pin stays', async () => {
  const kDev = new Uint8Array(16).fill(0x42);
  const r = rig({ kDev });
  r.store.addCandidate(NAME, kDev);
  await r.s.select(); await r.s.authenticate();
  await r.s.unclaim();
  assert.equal(r.dev.claimed, false);
  assert.equal(r.store.hasAnyKey(NAME), false);
  assert.equal(r.store.isPinned(NAME), true);
});

test('sealed requests: chunk sizes come from the limit minus the seal overhead; oversize fails at once', async () => {
  const kDev = new Uint8Array(16).fill(0x42);
  const r = rig({ kDev });
  r.store.addCandidate(NAME, kDev);
  await r.s.select(); await r.s.authenticate();
  assert.equal(r.s.payloadBudget(), 244 - 18);
  assert.deepEqual(r.s.configChunkSizes(), { first: 200, next: 200 }, 'L1: what od_config_asm.c accepts');
  // Too big for one sealed frame: refused before sending.
  const n = r.tr.sent.length;
  await assert.rejects(r.s.request(S.concat(Uint8Array.of(0x00, 0x30), new Uint8Array(227))), e => e.code === 'frame_too_long');
  assert.equal(r.tr.sent.length, n);
  // A device with a smaller limit answers the sealed refusal; it is an error at once, no wait.
  r.dev.maxFrame = 100;
  await assert.rejects(r.s.request(S.concat(Uint8Array.of(0x00, 0x30), new Uint8Array(150))), e => e.code === 'frame_too_long' && /sealed/.test(e.message));
  // ...and the plaintext form, on an unclaimed device.
  const u = rig({ maxFrame: 50 });
  await u.s.select();
  await assert.rejects(u.s.request(S.concat(Uint8Array.of(0x00, 0x30), new Uint8Array(60)), { timeoutMs: 1 }), e => e.code === 'frame_too_long');
});

test('FE: a claimed device without a session -> "not authorised"; at most two gated commands are sent', async () => {
  const r = rig({ kDev: new Uint8Array(16).fill(0x42) });
  await r.s.select();
  await assert.rejects(r.s.request(Uint8Array.of(0x00, 0x40)), e => e.code === 'needs_session' && e.textKey === 'not_authorised');
  await assert.rejects(r.s.request(Uint8Array.of(0x00, 0x40)), e => e.textKey === 'not_authorised');
  const before = r.tr.sent.length;
  await assert.rejects(r.s.request(Uint8Array.of(0x00, 0x40)), e => e.code === 'not_authorised');
  assert.equal(r.tr.sent.length, before, 'third gated command not sent');
  assert.equal(r.dev.closed, false, 'the device never reached its abuse limit');
});

test('session gone mid-way: an idempotent request re-authenticates once', async () => {
  const kDev = new Uint8Array(16).fill(0x42);
  const blob = cfg([{ type: 0x01, body: new Uint8Array(22) }]);
  const r = rig({ kDev, config: blob });
  r.store.addCandidate(NAME, kDev);
  await r.s.select(); await r.s.authenticate();
  r.dev.session = null;  // the device dropped the session (reboot, timeout)
  const back = await r.s.readConfig();
  assert.ok(back.length > 0);
  r.dev.session = null;
  await assert.rejects(r.s.request(Uint8Array.of(0x00, 0x30)), e => e.code === 'session_gone');
});

test('secrets need a key: refused client-side on an unclaimed SEC2 device, mapped NACKs on a claimed one', async () => {
  const withWifi = cfg([{ type: 0x01, body: new Uint8Array(22) }, { type: 0x26, body: wifi() }]);
  assert.equal(secretsNeedKey(withWifi, { sec2: true, claimed: false }), true);
  assert.equal(secretsNeedKey(withWifi, { sec2: false, claimed: false }), false, '2.x devices are not refused');
  const u = rig({});
  await u.s.select();
  await assert.rejects(u.s.writeConfig(withWifi), e => e.textKey === 'secrets_need_key');
  assert.ok(!u.tr.sent.some(f => f[1] === 0x41), 'nothing sent');

  const kDev = new Uint8Array(16).fill(0x42);
  const c = rig({ kDev });
  c.store.addCandidate(NAME, kDev);
  await c.s.select(); await c.s.authenticate();
  assert.equal(await c.s.writeConfig(withWifi), true);
  const other = cfg([{ type: 0x01, body: new Uint8Array(22) }, { type: 0x27, body: sec27(new Uint8Array(16).fill(9)) }]);
  await assert.rejects(c.s.writeConfig(other), e => e.textKey === 'key_mismatch');
  // The device's own NACK is mapped too (the client check bypassed).
  c.dev.handlers[0x0041] = () => Uint8Array.of(0xff, 0x41, 0x01, 0x00);
  await assert.rejects(c.s.writeConfig(withWifi), e => e.textKey === 'config_busy' && e.busy === true);
  c.dev.handlers[0x0041] = () => Uint8Array.of(0xff, 0x41, 0x10, 0x00);
  await assert.rejects(c.s.writeConfig(withWifi), e => e.textKey === 'claim_first');
});

test('a large config goes out in sealed chunks that fit the frame', async () => {
  const kDev = new Uint8Array(16).fill(0x42);
  const big = cfg([{ type: 0x01, body: new Uint8Array(22) }, { type: 0xb2, body: new Uint8Array(900) }]);
  const r = rig({ kDev });
  r.store.addCandidate(NAME, kDev);
  let got = [];
  r.dev.handlers[0x0041] = p => { got = [p]; return Uint8Array.of(0x00, 0x41); };
  r.dev.handlers[0x0042] = p => { got.push(p); return Uint8Array.of(0x00, 0x42); };
  await r.s.select(); await r.s.authenticate();
  await r.s.writeConfig(big);
  const sealed = r.tr.sent.filter(f => f[0] === 0x00 && (f[1] === 0x41 || f[1] === 0x42));
  assert.ok(sealed.length >= 5);
  assert.ok(sealed.every(f => f.length <= 244));
  assert.equal(S.readU16le(got[0], 0), big.length);
  assert.equal(S.bytesToHex(S.concat(got[0].subarray(2), ...got.slice(1))), S.bytesToHex(big));
  // L1: the firmware's framing (od_config_asm.c): start = [total:2][200], non-final chunks 200 B.
  assert.equal(got[0].length, 202);
  assert.ok(got.slice(1, -1).every(c => c.length === 200));
  assert.ok(got[got.length - 1].length <= 200);
});

test('READ_MSD and READ_IDENT work without a session on a claimed device', async () => {
  const r = rig({ kDev: new Uint8Array(16).fill(0x42) });
  await r.s.select();
  assert.equal((await r.s.readMsd()).length, 16);
  assert.equal((await r.s.readIdent())[1], 0x46);
});

test('Sec2SessionError carries a text key', () => {
  const e = new Sec2SessionError('x', 'claim_first', 'm');
  assert.equal(e.textKey, 'claim_first'); assert.ok(e instanceof Error);
});

// ---- BUSY back-off inside the device's handshake rate limit (same policy as py-opendisplay) --------
test('BUSY back-off: 2/4/8/16 s, the same numbers as py-opendisplay', () => {
  assert.deepEqual(BUSY_BACKOFF_MS, [2000, 4000, 8000, 16000]);
  assert.equal(RATE_RING, 10); assert.equal(BUSY_RETRY_RESERVE, 3);
});

function busyRig(busyCount, opts = {}) {
  const kDev = new Uint8Array(16).fill(0x42);
  const r = rig({ kDev, rateLimit: true });
  r.store.addCandidate(NAME, kDev);
  r.dev.busyStarts = busyCount;   // the next N BEGIN/HELLO answer BUSY (counted by the device)
  r.slept = [];
  r.s.sleep = async ms => { r.slept.push(ms); };
  return r;
}

test('a brief BUSY is retried with spaced delays and the handshake then succeeds', async () => {
  const r = busyRig(2);
  await r.s.select();
  await r.s.authenticate();
  assert.deepEqual(r.slept, [2000, 4000]);
  assert.equal(r.budget.used(UID), 3, 'three starts mirrored');
  assert.equal(r.dev.rateRing.length, 3, 'the device counted the same three');
});

test('BUSY stops being retried while 3 starts must stay free; it never turns into RATE_LIMITED', async () => {
  const r = busyRig(100);
  await r.s.select();
  await assert.rejects(r.s.authenticate(), e => e.code === 'busy' && e.textKey === 'busy_retry');
  assert.deepEqual(r.slept, [2000, 4000, 8000, 16000], 'five starts, then the BUSY surfaces');
  assert.equal(r.dev.rateRing.length, 5);
  assert.ok(RATE_RING - r.dev.rateRing.length >= BUSY_RETRY_RESERVE);
  // The display pass ends: a full authenticate still fits the ring.
  r.dev.busyStarts = 0;
  await r.s.authenticate();
  assert.equal(r.s.hasSession, true);
  assert.ok(!r.dev.rateLimitedAnswers, 'the device never answered RATE_LIMITED');
});

test('the budget is shared per uid across sessions: a reconnect does not reset it', async () => {
  const r = busyRig(100);
  await r.s.select();
  await assert.rejects(r.s.authenticate());
  reconnect(r);
  r.s.sleep = async ms => { r.slept.push(ms); };
  r.slept.length = 0;
  await r.s.select();
  await assert.rejects(r.s.authenticate(), e => e.code === 'busy');
  assert.deepEqual(r.slept, [2000], 'only one more retry fits (5 + 2 = 7 of 10)');
  assert.equal(r.dev.rateRing.length, 7);
});

test('RATE_LIMITED is not counted (the mirror drops that start); AUTH_FAILED on FINISH is counted', async () => {
  const b = new HandshakeBudget(() => 0);
  b.note(UID); b.note(UID); b.forgetLast(UID);
  assert.equal(b.used(UID), 1);
  let t = 0;
  const c = new HandshakeBudget(() => t);
  for (let i = 0; i < 12; i++) c.note(UID);
  assert.equal(c.used(UID), RATE_RING, 'a ring of 10');
  t = 60000;
  assert.equal(c.used(UID), 0, 'the 60 s window rolls off');

  const kDev = new Uint8Array(16).fill(0x42);
  const r = rig({ kDev, rateLimit: true });
  r.store.addCandidate(NAME, new Uint8Array(16).fill(1));
  await r.s.select();
  await assert.rejects(r.s.authenticate(), e => e.code === 'not_authorised');
  assert.equal(r.budget.used(UID), 2, 'HELLO + the AUTH_FAILED');
  assert.equal(r.dev.rateRing.length, 2);
  // A full device ring answers RATE_LIMITED (not counted on either side).
  r.dev.rateRing = new Array(10).fill(r.dev.now());
  r.store.addCandidate(NAME, kDev);
  await assert.rejects(r.s.authenticate(), e => e.code === 'rate_limited');
  assert.equal(r.budget.used(UID), 2);
});

test('rotation ACKed, then the device came back with its OLD key (reset between its storage steps): both kept, the old one opens and is promoted', async () => {
  // EN04 first hardware run: a reset landed after the key generation was written and before
  // the 0x27 rewrite, so which key opens the device afterwards is unknown to the client.
  const kDev = new Uint8Array(16).fill(0x42);
  const oldHex = S.bytesToHex(kDev);
  const r = rig({ kDev, origin: 'LEGACY' });
  r.store.addCandidate(NAME, kDev);
  await r.s.select(); await r.s.authenticate();
  const res = await r.s.rotate();
  assert.deepEqual(r.store.keysToTry(NAME), [res.key, oldHex]);   // nothing discarded yet
  r.dev.kDev = Uint8Array.from(kDev);                              // the device reverted
  reconnect(r);
  await r.s.select();
  assert.equal((await r.s.authenticate()).key, oldHex);            // new key refused, old one opens
  assert.equal(r.store.get(NAME).confirmed, oldHex);
  assert.deepEqual(r.store.get(NAME).candidates, []);
});

test('M6: a plaintext hard NACK [FF][lo][00] inside a session fails the command at once, never completes it', async () => {
  const kDev = new Uint8Array(16).fill(0x42);
  const r = rig({ kDev, config: cfg([{ type: 0x01, body: new Uint8Array(22) }]) });
  r.store.addCandidate(NAME, kDev);
  await r.s.select(); await r.s.authenticate();
  // request(): the device's sealed reply is replaced by the hard NACK it sends when sealing fails.
  r.tr.tamper = x => (x[0] === 0xe5 ? Uint8Array.of(0xff, 0x30, 0x00) : x);
  await assert.rejects(r.s.request(Uint8Array.of(0x00, 0x30)), e => e.code === 'hard_nack');
  r.tr.tamper = null;
  // The filter for ble-common: delivered as the NACK, not dropped.
  await r.s.sealOutgoing(Uint8Array.of(0x00, 0x40));
  assert.deepEqual([...(await r.s.openIncoming(Uint8Array.of(0xff, 0x40, 0x00, 0x00))).deliver], [0xff, 0x40, 0x00, 0x00]);
  assert.deepEqual([...(await r.s.openIncoming(Uint8Array.of(0xff, 0x40, 0x00))).deliver], [0xff, 0x40, 0x00]);
  // Not sent: still dropped.
  assert.equal((await r.s.openIncoming(Uint8Array.of(0xff, 0x71, 0x00))).drop, true);
});

test('L2: the firmware version patch comes after the SHA, not from the SHA length', async () => {
  const r = rig({ fw: [3, 0, 2] });
  assert.deepEqual(await r.s.readFirmwareVersion(), { major: 3, minor: 0, patch: 2, text: '3.0.2' });
  // An older build stops after the SHA: patch 0.
  const t = { connected: true, send: async () => {}, receive: async () => Uint8Array.of(0x00, 0x43, 3, 1, 2, 0x61, 0x62) };
  const s = new Sec2Session({ transport: t, keyStore: null, name: NAME, sleep: noSleep });
  s._plainRequest = async () => Uint8Array.of(0x00, 0x43, 3, 1, 2, 0x61, 0x62);
  assert.equal((await s.readFirmwareVersion()).text, '3.1.0');
});

test('QUARANTINED: an unclaimed display after a failed claim refuses with FB; the text says why', async () => {
  const r = rig();
  await r.s.select();
  r.dev.handlers[0x0070] = () => Uint8Array.of(0xff, 0x70, 0xfb);
  await assert.rejects(r.s.request(Uint8Array.of(0x00, 0x70, 0x00)), e => e.code === 'quarantined' && e.textKey === 'quarantined');
});
