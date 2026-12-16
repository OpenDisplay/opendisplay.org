// Acceptance test for httpdocs/js/od-sec2.js: ordinary SEC2 vectors from py-opendisplay's
// tests/fixtures/sec2_vectors.json (copied verbatim to tests/fixtures/), recomputed with node's
// WebCrypto and this repository's own CMAC / CCM. The device-side negative cases run against the
// small reference device in tests/helpers/sec2-refdevice.js, which is written from the spec too.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const S = require('../httpdocs/js/od-sec2.js');
const { RefDevice } = require('./helpers/sec2-refdevice.js');

const V = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'sec2_vectors.json'), 'utf8'));
const h = S.hexToBytes;
const hex = S.bytesToHex;
const counts = {};
function count(group) { counts[group] = (counts[group] || 0) + 1; }

test('vector file identity', () => {
  assert.equal(V.schema, 'opendisplay-sec2-vectors/1');
  assert.match(V.spec, /revision [3-9]/);
});

test('V0 CMAC: the four RFC 4493 examples', async () => {
  for (const c of V.V0_primitives.cmac_rfc4493) {
    assert.equal(hex(await S.cmac(h(c.key), h(c.msg))), c.mac);
    count('V0');
  }
});

test('V0 CCM: 13-byte nonce, 12-byte tag, incl. zero-length plaintext; decrypt round-trips', async () => {
  for (const c of V.V0_primitives.ccm_m12_l2) {
    const ct = await S.ccmEncrypt(h(c.key), h(c.nonce), h(c.aad), h(c.pt));
    assert.equal(hex(ct), c.ct_tag);
    assert.equal(hex(await S.ccmDecrypt(h(c.key), h(c.nonce), h(c.aad), ct)), c.pt);
    const bad = Uint8Array.from(ct); bad[bad.length - 1] ^= 1;
    assert.equal(await S.ccmDecrypt(h(c.key), h(c.nonce), h(c.aad), bad), null);
    count('V0');
  }
});

test('V0 P-256: generator and a symmetric agreement', async () => {
  const g = V.V0_primitives.p256_generator;
  const kp = await S.keyPairFromScalar(h(g.scalar.padStart(64, '0')));
  assert.equal(hex(kp.Q), g.Q);
  assert.ok(S.isValidPoint(kp.Q));
  count('V0');
  const e = V.V0_primitives.p256_ecdh;
  const a = await S.keyPairFromScalar(h(e.d_a));
  const b = await S.keyPairFromScalar(h(e.d_b));
  assert.equal(hex(a.Q), e.Q_a);
  assert.equal(hex(b.Q), e.Q_b);
  assert.equal(hex(await S.ecdh(a.privateKey, b.Q)), e.Z);
  assert.equal(hex(await S.ecdh(b.privateKey, a.Q)), e.Z_check_ba);
  count('V0');
});

test('V1 KDF: every label and context length, input bytes and output', async () => {
  for (const c of V.V1_kdf) {
    assert.equal(c.label.length, c.label_len);
    assert.equal(c.context.length / 2, c.context_len);
    assert.equal(hex(S.kdfInput(c.label, h(c.context))), c.cmac_input);
    assert.equal(hex(await S.kdf(h(c.k_in), c.label, h(c.context))), c.out);
    count('V1');
  }
  await assert.rejects(S.kdf(new Uint8Array(16), 'OD2/k-ext', new Uint8Array(9)), /context of 9 bytes/);
  await assert.rejects(S.kdf(new Uint8Array(16), 'OD2/nope', new Uint8Array(8)), /unknown KDF label/);
});

test('V2 key hierarchy, LEGACY and CLAIMED', async () => {
  for (const c of V.V2_key_hierarchy) {
    const k = await S.keyHierarchy(h(c.k_dev), h(c.uid));
    assert.equal(hex(k.kExt), c.k_ext);
    assert.equal(hex(k.kConf), c.k_conf);
    assert.equal(hex(k.kLan), c.k_lan);
    assert.equal(hex(k.kV1), c.k_v1_derived);
    assert.equal(hex(await S.kV1AtRest(h(c.k_dev), h(c.uid), c.origin === 'LEGACY')), c.k_v1_at_rest);
    count('V2');
  }
});

// Drive the client and the reference device through one whole claim, byte for byte.
for (const c of V.V4_auth) {
  test(`V4 auth (${c.inputs.origin}, frag_max ${c.frag_max}): whole-value login`, async () => {
    const I = c.inputs;
    const uid = h(I.uid);
    const kDev = h(I.k_dev);
    const client = new S.AuthClient({ uid, kDev, keyPair: await S.keyPairFromScalar(h(I.dc)), nc: h(I.Nc) });
    const dev = new RefDevice({ uid, dflags: parseInt(I.dflags, 16), kDev, origin: I.origin, timeoutS: I.session_timeout_s,
      rng: { keyPair: await S.keyPairFromScalar(h(I.dd)), nd: h(I.Nd) } });
    assert.equal(hex(await S.kdf(kDev, 'OD2/k-ext', uid)), c.K_ext);
    const M = c.messages;
    const hello = await client.hello();
    assert.equal(hex(hello), '0256' + M.HELLO.h2d_body.slice(4));
    const [hr] = await dev.receive(S.concat(0, 0x56, 1, 0x80, hello));
    const rh = hr.slice(4);
    assert.equal(hex(rh), M.HELLO.d2h_body);
    const fin = await client.onHelloReply(rh);
    assert.equal(hex(client.qc), c.Qc);
    assert.equal(hex(client.qd), c.Qd);
    assert.equal(hex(client.ta), c.Ta);
    assert.equal(hex(fin), c.tag_c);
    const z = await S.ecdh((await S.keyPairFromScalar(h(I.dc))).privateKey, h(c.Qd));
    assert.equal(hex(z), c.Z);
    assert.equal(hex(await S.extract(h(c.K_ext), z)), c.PRK);
    const [fr] = await dev.receive(S.concat(0, 0x56, 2, 0x80, fin));
    const rf = fr.slice(4);
    assert.equal(hex(rf.subarray(0, 16)), c.tag_d);
    const done = await client.onFinishReply(rf);
    assert.equal(done.keyLegacy, I.origin === 'LEGACY');
    assert.equal(hex(done.keys.kH2d), c.k_h2d);
    assert.equal(hex(done.keys.kD2h), c.k_d2h);
    assert.equal(hex(done.keys.sid), c.sid);
    count('V4');
  });
}

test('V5 sealed records, both directions; counters 0 and 0xFFFFFFFF rejected', async () => {
  const R = V.V5_records;
  for (const f of R.h2d) {
    const frame = await S.sealH2d(h(R.k_h2d), parseInt(f.cmd, 16), f.ctr, h(f.payload));
    assert.equal(hex(frame), f.frame);
    assert.equal(hex(await S.openH2d(h(R.k_h2d), frame)), f.payload);
    count('V5');
  }
  for (const f of R.d2h) {
    assert.equal(hex(await S.sealD2h(h(R.k_d2h), f.ctr, h(f.plaintext))), f.frame);
    const rl = new S.ClientRecordLayer({ kH2d: h(R.k_h2d), kD2h: h(R.k_d2h) });
    rl.rxLast = f.ctr - 1;
    const r = await rl.open(h(f.frame));
    assert.ok(r.ok);
    assert.equal(hex(r.plaintext), f.plaintext);
    count('V5');
  }
  // The client sealer counts from 1 and refuses the plaintext set.
  const rl = new S.ClientRecordLayer({ kH2d: h(R.k_h2d), kD2h: h(R.k_d2h) });
  assert.equal(hex(await rl.seal(h('0040'))), R.h2d[0].frame);
  assert.equal(hex(await rl.seal(h('0040'))), R.h2d[1].frame);
  await assert.rejects(rl.seal(h('0054')), /plaintext set/);
  rl.txCtr = 0xfffffffd;
  assert.equal(hex(await rl.seal(h('0040'))), R.h2d[4].frame);
  await assert.rejects(rl.seal(h('0040')), /exhausted/);
  for (const f of R.rejected_counters) {
    if (f.direction === 'h2d') {
      const dev = await RefDevice.withSession(h(R.k_h2d), h(R.k_d2h));
      const out = await dev.receive(h(f.frame));
      assert.equal(out.length, 1);
      const r = await dev.openOwnReply(out[0]);
      assert.equal(hex(r.plaintext), 'ff40' + f.sealed_nack);
    } else {
      const c = new S.ClientRecordLayer({ kH2d: h(R.k_h2d), kD2h: h(R.k_d2h) });
      const r = await c.open(h(f.frame));
      assert.equal(r.ok, false);
      assert.equal(f.client, 'discard');
    }
    count('V5');
  }
});

test('V6 rotation: K_conf_new, the tag, the new K_v1 and the sealed exchange', async () => {
  const R = V.V6_rotation;
  const uid = h(R.uid);
  const { kConfNew, tag } = await S.rotateTag(h(R.K_new), uid, h(R.sid));
  assert.equal(hex(kConfNew), R.K_conf_new);
  assert.equal(hex(tag), R.rotate_tag);
  assert.equal(hex(await S.kV1AtRest(h(R.K_new), uid, false)), R.K_v1_new_at_rest);
  const s = R.sealed;
  const rl = new S.ClientRecordLayer({ kH2d: h(s.k_h2d), kD2h: h(s.k_d2h) });
  assert.equal(hex(await rl.seal(h('005701'))), s.ROTATE_request_ctr1);
  const rep = await rl.open(h(s.ROTATE_reply_ctr1));
  assert.ok(rep.ok);
  assert.equal(hex(rep.plaintext), '005701' + R.K_new);
  assert.equal(hex(await rl.seal(S.concat(h('005702'), tag))), s.ROTATE_CONFIRM_request_ctr2);
  const rep2 = await rl.open(h(s.ROTATE_CONFIRM_reply_ctr2));
  assert.ok(rep2.ok);
  assert.equal(hex(rep2.plaintext), '005702');
  assert.equal(hex(await rl.seal(S.concat(h('005703'), S.UNCLAIM_GUARD))), s.UNCLAIM_request_ctr3);
  count('V6');
});

test('V7 negative cases: the exact error, refusal, silence or discard', async () => {
  const auth0 = V.V4_auth[0], R = V.V5_records;
  for (const c of V.V7_negative) {
    if (c.h2d?.[0].startsWith('0056')) {
      const dev = await RefDevice.afterHello(auth0);
      assert.deepEqual((await dev.receive(h(c.h2d[0]))).map(hex), c.d2h);
    } else if (c.h2d || c.begin_reply || c.case.startsWith('index 127')) {
      continue; // Retired split and claim-mode transcripts.
    } else if (c.side === 'device' && c.frame) {
      const dev = await RefDevice.withSession(h(R.k_h2d), h(R.k_d2h));
      if (c.verdict_first) {
        const first = await dev.receive(h(c.frame));
        assert.equal(first.length, 0, 'first copy accepted (no reply from the stub handler)');
      }
      const out = await dev.receive(h(c.frame));
      if (Array.isArray(c.d2h) && c.d2h.length === 0) {
        assert.equal(out.length, 0, c.case);
        assert.equal(dev.strikes, c.strikes, c.case);
      } else {
        assert.equal(out.length, 1, c.case);
        const code = { integrity: 'f3', replay: 'f2', record: 'f1' }[c.verdict];
        const r = await dev.openOwnReply(out[0]);
        assert.equal(hex(r.plaintext), 'ff' + c.frame.slice(2, 4) + code, c.case);
        assert.equal(dev.strikes, c.verdict === 'integrity' ? 1 : 0, c.case);
      }
    } else if (c.side === 'client' && c.frame) {
      const rl = new S.ClientRecordLayer({ kH2d: h(R.k_h2d), kD2h: h(R.k_d2h) });
      if (c.case.includes('repeated')) {
        const own = await S.sealD2h(h(R.k_d2h), 7, h('0041'));
        assert.ok((await rl.open(own)).ok);
      }
      const r = await rl.open(h(c.frame));
      assert.equal(r.ok, false, c.case);
      if (c.case.includes('repeated')) {
        const fresh = new S.ClientRecordLayer({ kH2d: h(R.k_h2d), kD2h: h(R.k_d2h) });
        assert.ok((await fresh.open(h(c.frame))).ok, 'the vector frame itself is genuine');
      }
    } else {
      assert.fail('unhandled V7 case ' + c.case);
    }
    count('V7');
  }
});

test('point validation rejects off-curve, (0,0), X >= p and Y >= p', () => {
  const q = h(V.V3_claim[0].Qc);
  assert.ok(S.isValidPoint(q));
  const off = Uint8Array.from(q); off[63] ^= 1;
  assert.ok(!S.isValidPoint(off));
  assert.ok(!S.isValidPoint(new Uint8Array(64)));
  assert.ok(!S.isValidPoint(new Uint8Array(64).fill(0xff)));
  assert.ok(!S.isValidPoint(q.subarray(0, 63)));
});

test('client receive classification (§ 9.5 client rules)', () => {
  const sent = { cmdLos: new Set([0x41, 0x43, 0x54, 0x56]) };
  assert.equal(S.classifyInbound(h('e501000000ea7a6f6eee4f7a247da8f7a9224c'), sent), 'sealed');
  assert.equal(S.classifyInbound(h('0041fe'), sent), 'session_gone');
  assert.equal(S.classifyInbound(h('ff41fe'), sent), 'oversize');
  assert.equal(S.classifyInbound(h('ff71fe'), sent), 'discard'); // not something we sent
  assert.equal(S.classifyInbound(h('ff560207'), sent), 'sec_error');
  assert.equal(S.classifyInbound(h('00430102030405'), sent), 'plaintext');
  assert.equal(S.classifyInbound(h('0041'), sent), 'discard'); // a plaintext ACK of a gated opcode
  assert.equal(S.classifyInbound(h('ff4110'), sent), 'discard');
  // M6: the firmware's plaintext hard NACKs for a command in flight (od_reply.c queue_hard_nack).
  assert.equal(S.classifyInbound(h('ff4100'), sent), 'hard_nack');
  assert.equal(S.classifyInbound(h('ff410000'), sent), 'hard_nack');
  assert.equal(S.classifyInbound(h('ff7100'), sent), 'discard', 'not something we sent');
  assert.equal(S.classifyInbound(h('ff410001'), sent), 'discard');
  assert.deepEqual(S.parseRefusal(h('ff71fe')), { cmdLo: 0x71, code: 0xfe, name: 'OVERSIZE' });
  assert.equal(S.parseRefusal(h('ff4110')), null);
});

test('SEC_STATUS parse', () => {
  const st = S.parseSecStatus(h('005402023102000011223344556677100e0503'));
  assert.equal(st.state, 2);
  assert.ok(st.claimed);
  assert.equal(st.uidHex, '0011223344556677');
  assert.equal(st.timeoutS, 0x0e10);
  assert.ok(st.claimMode && st.rotationSuggested && st.claimModeFresh);
  assert.ok(st.hasPanel && st.keyLegacy);
  assert.equal(st.rendersLeft, 3);
  assert.equal(S.parseSecStatus(h('0054')), null);
});

test.after(() => {
  // Printed so the report can quote the counts (the run's TAP output carries them).
  console.log('# SEC2 vectors reproduced: ' + Object.entries(counts).map(([k, v]) => k + '=' + v).join(' '));
});
