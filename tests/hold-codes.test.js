// Hold codes (0xAE tail [4] hold_mask, [5] held_k_code) on the display page and the designer: a
// single-pass drive write names its frame in END (etag, protocol 2.5); the next write in a mode
// with hold codes claims that frame and sends a hold code for every unchanged pixel. Mirrors
// py-opendisplay encoding/hold.py and device/api.py _write_mode. Host-tested, no device.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const zlib = require('node:zlib');

const ROOT = path.join(__dirname, '..', 'httpdocs');
const ctx = { window: {}, console, navigator: {}, document: {}, setTimeout, clearTimeout, crypto: globalThis.crypto };
vm.createContext(ctx);
vm.runInContext(fs.readFileSync(path.join(ROOT, 'js', 'pako.js'), 'utf8'), ctx);
vm.runInContext(fs.readFileSync(path.join(ROOT, 'js', 'ble-common.js'), 'utf8') + ';this.OD = OpenDisplayBLE;', ctx);
ctx.OpenDisplayFrameLayout = require('../httpdocs/js/od-frame-layout.js');
const OD = ctx.OD;

function modeBody(modeIndex, name, passes, tail) {
  const d = new Array(37).fill(0);
  d[1] = modeIndex;
  for (let i = 0; i < name.length; i++) d[2 + i] = name.charCodeAt(i);
  d[14] = 0xff; d[15] = passes;
  for (let i = 0; i < 8; i++) d[19 + i] = 0xff;
  return d.concat(tail || []);
}

test('the 0xAE tail hold_mask and held_k_code are read; 0xFF and a short tail mean none', () => {
  const ble = Object.create(OD.prototype);
  const { modes } = ble.extractDriveModes({ packets: [
    { id: 0xAE, data: modeBody(0, 'full', 1, [1, 0x00, 0, 0xff]) },
    { id: 0xAE, data: modeBody(5, 'partialcool', 1, [1, 0x01, 1, 0xff, 0x10, 0xff, 0]) },
    { id: 0xAE, data: modeBody(6, 'partial_bw', 1, [1, 0x01, 1, 0xff, 0x08, 0x02]) },
    { id: 0xAE, data: modeBody(7, 'odd', 1, [1, 0x00, 0, 0xff, 0xff]) },
  ] });
  const by = i => modes.find(m => m.modeIndex === i);
  assert.equal(by(0).holdMask, 0); assert.equal(by(0).heldKCode, null);
  assert.equal(by(5).holdMask, 0x10); assert.equal(by(5).heldKCode, null);
  assert.equal(by(6).holdMask, 0x08); assert.equal(by(6).heldKCode, 2);
  assert.equal(by(7).holdMask, 0, '0xFF = none');
});

test('holdUnchanged: unchanged cells get the lowest hold code, black ones held_k_code', () => {
  // 4-bit cells (Spectra 6, code 4 = hold): prior K W | Y R, new K B | Y G.
  const prior = Uint8Array.of(0x01, 0x23), frame = Uint8Array.of(0x05, 0x26);
  let r = OD.holdUnchanged(frame, prior, 0x10, null, 4);
  assert.deepEqual(Array.from(r.frame), [0x45, 0x46]);
  assert.equal(r.changed, 2);
  r = OD.holdUnchanged(frame, prior, 0x10, 7, 4);
  assert.deepEqual(Array.from(r.frame), [0x75, 0x46], 'held black gets held_k_code');
  // A changed pixel whose new code is a hold code cannot be drawn.
  r = OD.holdUnchanged(Uint8Array.of(0x04, 0x23), prior, 0x10, null, 4);
  assert.equal(r.frame, null);
  assert.equal(r.conflict, 1);
  // 2-bit cells, two hold codes: the lowest is sent.
  r = OD.holdUnchanged(Uint8Array.of(0b00011001), Uint8Array.of(0b00011000), 0b1100, null, 2);
  assert.deepEqual(Array.from(r.frame), [0b10101001]);
  assert.throws(() => OD.holdUnchanged(frame, prior, 0, null, 4), /no hold codes/);
});

// A fake link: records what is written and answers like firmware 3.x would.
function rig({ startAnswer = null, pipeStart = [0x00, 0x80, 1, 16, 4, 244, 0, 1] } = {}) {
  const b = new OD({});
  b.log = () => {};
  b.setStatus = () => {};
  b.isConnected = true;
  b._armDirectWriteAckTimer = () => {};
  b._clearDirectWriteAckTimer = () => {};
  const sent = [];
  let frame = null;
  b.encodeCanvasToByteData = () => Array.from(frame);
  b.sendHexCommand = async hex => {
    sent.push(hex);
    const op = hex.slice(0, 4);
    const answer = bytes => setTimeout(() => b.handlePipeWriteNotification(Uint8Array.from(bytes), '')
      || b.handleDirectWriteNotification(Uint8Array.from(bytes), ''), 0);
    if (op === '0085') {
      const mode = parseInt(hex.slice(4, 6), 16);
      answer(startAnswer ? startAnswer(hex, mode) : [0x00, 0x85, mode, 1, 20]);
    } else if (op === '0070') {
      answer([0x00, 0x70]);
    } else if (op === '0080') {
      answer(pipeStart);
    } else if (op === '0081') {
      answer([0x00, 0x81, parseInt(hex.slice(4, 6), 16), 0xff, 0xff, 0xff, 0xff]);
    } else if (op === '0082') {
      answer([0x00, 0x82]);
      answer([0x00, 0x73]);
    } else if (op === '0072') {
      answer([0x00, 0x72]);
      setTimeout(() => b.handleDirectWriteNotification(Uint8Array.of(0x00, 0x73), ''), 1);
    } else {
      answer([0x00, 0x71]);
    }
  };
  const canvas = { width: 4, height: 2 };
  const send = (data, opts) => new Promise((resolve, reject) => {
    frame = Uint8Array.from(data);
    sent.length = 0;
    b.sendCanvasToDisplay(canvas, 4, Object.assign({ transmissionModes: 0, frameLayout: ctx.OpenDisplayFrameLayout.IDENTITY,
      onComplete: (ok, err) => (ok ? resolve(sent.slice()) : reject(err)) }, opts)).catch(() => {});
  });
  return { b, send };
}
const HOLD = { driveModeIndex: 5, holdMask: 0x10, heldKCode: null, driveEtag: true, keepDriveFrame: true };
const FULL = { driveModeIndex: 0, driveEtag: true, keepDriveFrame: true };
const startFlags = hex => parseInt(hex.slice(8, 10), 16);
const claimOf = hex => hex.slice(14, 22).toLowerCase();
const endEtag = cmds => cmds.find(h => h.startsWith('0072')).slice(6).toLowerCase();
const data = cmds => cmds.filter(h => h.startsWith('0071')).map(h => h.slice(4)).join('');

test('mode 0 goes out on 0x0085 naming its frame; the hold mode then sends only what changed', async () => {
  const { b, send } = rig();
  const a = [0x01, 0x23, 0x01, 0x11];   // 4x2 at 4 bpp
  const first = await send(a, FULL);
  assert.match(first[0], /^008500/, 'mode 0 on 0x0085');
  assert.equal(startFlags(first[0]) & 0x08, 0, 'no claim without a kept frame');
  const etag1 = endEtag(first);
  assert.equal(etag1.length, 8, 'END names the frame');
  assert.equal(b.driveFrameState.etag.toString(16).padStart(8, '0'), etag1);

  const second = await send([0x01, 0x26, 0x01, 0x11], HOLD);
  assert.match(second[0], /^008505/);
  assert.equal(startFlags(second[0]) & 0x08, 0x08, 'ETAG flag');
  assert.equal(claimOf(second[0]), etag1, 'claims the kept frame');
  assert.equal(data(second), '44464444', 'only the changed pixel is driven');
  // The kept frame is the whole new frame, not the held one.
  assert.deepEqual(Array.from(b.driveFrameState.frame), [0x01, 0x26, 0x01, 0x11]);
  assert.notEqual(endEtag(second), etag1);
});

// transmission_modes 25, as in most board presets: compressed pictures and the fast upload
// (PIPE_WRITE, 0x0080), which cannot name a mode but names the frame in its END (0x0082).
const FAST = { transmissionModes: 25 };
const unzip = hex => zlib.inflateSync(Buffer.from(hex, 'hex')).toString('hex');
const fastData = cmds => unzip(cmds.filter(h => h.startsWith('0081')).map(h => h.slice(6)).join(''));
const fastEtag = cmds => cmds.find(h => h.startsWith('0082')).slice(6).toLowerCase();

test('mode 0 keeps the fast upload, whose END names the frame; the hold mode claims it', async () => {
  const { b, send } = rig();
  const first = await send([0x01, 0x23, 0x01, 0x11], { ...FULL, ...FAST });
  assert.deepEqual(first.map(h => h.slice(0, 4)), ['0080', '0081', '0082']);
  assert.equal(fastData(first), '01230111');
  const etag1 = fastEtag(first);
  assert.equal(etag1.length, 8, 'END names the frame');
  assert.equal(b.driveFrameState?.etag.toString(16).padStart(8, '0'), etag1);

  const second = await send([0x01, 0x26, 0x01, 0x11], { ...HOLD, ...FAST });
  assert.match(second[0], /^008505/, 'a named mode needs 0x0085');
  assert.equal(startFlags(second[0]), 0x09, 'ETAG and compressed');
  assert.equal(claimOf(second[0]), etag1, 'claims the frame of the fast upload');
  assert.equal(unzip(second[0].slice(30)), '44464444', 'only the changed pixel is driven');
});

test('the full refresh a hold mode starts with takes the fast upload too', async () => {
  const { send } = rig();
  const first = await send([0x01, 0x23, 0x01, 0x11], { ...HOLD, ...FAST });
  assert.deepEqual(first.map(h => h.slice(0, 4)), ['0080', '0081', '0082']);
  assert.equal(fastData(first), '01230111');
  const second = await send([0x01, 0x26, 0x01, 0x11], { ...HOLD, ...FAST });
  assert.match(second[0], /^008505/);
  assert.equal(claimOf(second[0]), fastEtag(first));
});

test('mode 0 stays on 0x0085 where the fast upload cannot name the frame or is missing', async () => {
  // An uncompressed fast upload ends by itself, without an END that could name the frame.
  let r = rig();
  let cmds = await r.send([0x01, 0x23, 0x01, 0x11], { ...FULL, transmissionModes: 0x10 });
  assert.match(cmds[0], /^008500/);
  assert.equal(r.b.driveFrameState.etag.toString(16).padStart(8, '0'), endEtag(cmds));
  // BG22 (transmission_modes 9) has no fast upload.
  r = rig();
  cmds = await r.send([0x01, 0x23, 0x01, 0x11], { ...FULL, transmissionModes: 9 });
  assert.match(cmds[0], /^008500/);
});

test('a refused fast upload goes on as a plain one that names the frame as well', async () => {
  const { b, send } = rig({ pipeStart: [0xff, 0x80, 0x04, 0x00] });
  const first = await send([0x01, 0x23, 0x01, 0x11], { ...FULL, ...FAST });
  assert.deepEqual(first.map(h => h.slice(0, 4)), ['0080', '0070', '0072']);
  assert.equal(b.driveFrameState?.etag.toString(16).padStart(8, '0'), endEtag(first));
  const second = await send([0x01, 0x26, 0x01, 0x11], { ...HOLD, ...FAST });
  assert.equal(claimOf(second[0]), endEtag(first));
});

test('nothing changed: nothing is sent and the kept frame stays', async () => {
  const { b, send } = rig();
  await send([0x01, 0x23, 0x01, 0x11], FULL);
  const kept = b.driveFrameState;
  const cmds = await send([0x01, 0x23, 0x01, 0x11], HOLD);
  assert.deepEqual(cmds, []);
  assert.equal(b.driveFrameState, kept);
});

test('reconnecting on the same link object preserves the frame used for hold codes', async () => {
  const { b, send } = rig();
  const first = await send([0x01, 0x23, 0x01, 0x11], FULL);
  b.resetState();
  b.isConnected = true;
  const changed = await send([0x01, 0x26, 0x01, 0x11], HOLD);
  assert.match(changed[0], /^008505/);
  assert.equal(claimOf(changed[0]), endEtag(first));
  assert.equal(data(changed), '44464444');
});

test('the first write in a hold mode or a conflict is a stock full refresh in mode 0 that names its frame', async () => {
  let r = rig();
  let cmds = await r.send([0x01, 0x23, 0x01, 0x11], HOLD);
  assert.match(cmds[0], /^008500/, 'mode 0, not the hold mode over every pixel');
  assert.equal(startFlags(cmds[0]) & 0x08, 0);
  assert.equal(data(cmds), '01230111');
  assert.ok(r.b.driveFrameState, 'the frame is kept');
  // The next update in the hold mode is partial.
  cmds = await r.send([0x01, 0x26, 0x01, 0x11], HOLD);
  assert.match(cmds[0], /^008505/);
  assert.equal(data(cmds), '44464444');
  // A changed pixel that needs code 4: mode 0, whole frame, no claim.
  cmds = await r.send([0x04, 0x26, 0x01, 0x11], HOLD);
  assert.match(cmds[0], /^008500/);
  assert.equal(startFlags(cmds[0]) & 0x08, 0);
  assert.equal(data(cmds), '04260111');
  // Firmware without the etag check (protocol < 2.5): the mode as asked, no END etag, nothing kept.
  r = rig();
  cmds = await r.send([0x01, 0x23, 0x01, 0x11], Object.assign({}, HOLD, { driveEtag: false }));
  assert.match(cmds[0], /^008505/);
  assert.equal(endEtag(cmds), '');
  assert.equal(r.b.driveFrameState, null);
});

test('etag mismatch (0x0085 NACK 0x09): a stock full refresh in mode 0, without a claim', async () => {
  const { b, send } = rig({ startAnswer: (hex, mode) => (startFlags(hex) & 0x08 ? [0xff, 0x85, 0x09, mode] : [0x00, 0x85, mode, 1, 20]) });
  await send([0x01, 0x23, 0x01, 0x11], FULL);
  const all = [];
  const orig = b.sendHexCommand;
  b.sendHexCommand = hex => { all.push(hex); return orig(hex); };
  await send([0x01, 0x26, 0x01, 0x11], HOLD);
  const starts = all.filter(h => h.startsWith('0085'));
  assert.equal(starts.length, 2);
  assert.equal(startFlags(starts[0]) & 0x08, 0x08);
  assert.equal(startFlags(starts[1]) & 0x08, 0, 'the retry claims nothing');
  assert.match(starts[0], /^008505/);
  assert.match(starts[1], /^008500/, 'the retry is mode 0');
  assert.equal(data(all.slice(all.indexOf(starts[1]))), '01260111', 'whole frame');
  assert.deepEqual(Array.from(b.driveFrameState.frame), [0x01, 0x26, 0x01, 0x11]);
});

test('a temperature substitution on a held write stops before the hold codes are drawn', async () => {
  const { b, send } = rig({ startAnswer: (hex, mode) => [0x00, 0x85, startFlags(hex) & 0x08 ? 0 : mode, 1, 30] });
  await send([0x01, 0x23, 0x01, 0x11], FULL);
  await assert.rejects(send([0x01, 0x26, 0x01, 0x11], HOLD), e => e.code === 'drive_temp_substituted');
  assert.equal(b.driveFrameState, null);
});

test('both pages pass the hold options only with an etag-checking firmware and a hold mode', () => {
  for (const p of ['firmware/display/index.html', 'designer/index.html']) {
    const html = fs.readFileSync(path.join(ROOT, p), 'utf8');
    assert.match(html, /protoMinor >= 5/, p);
    assert.match(html, /keepDriveFrame: true/, p);
    assert.match(html, /holdMask: (driveMode|mode)\.holdMask \|\| 0/, p);
  }
});

test('an upload refused with QUARANTINED (FB) names the failed claim and how it ends', () => {
  for (const op of [0x70, 0x76, 0x80, 0x85]) assert.match(OD.uploadNackReason(op, 0xfb), /left claim mode without being claimed less than 10 minutes ago/);
  assert.equal(OD.uploadNackReason(0x70, 0x01), null);
});
