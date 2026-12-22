// Acknowledgement delivery in ble-common.js (EN04 / Nordic first hardware run): a reply can be
// delivered before the write that caused it resolves, notifications are handled one at a time
// in arrival order, and a 0x0085 START that carries data gets a pass-aware budget. Host-tested.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ctx = { window: {}, console, navigator: {}, document: {}, setTimeout, clearTimeout, crypto: globalThis.crypto };
vm.createContext(ctx);
vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'httpdocs', 'js', 'ble-common.js'), 'utf8') + ';this.OD = OpenDisplayBLE;', ctx);

function ble() {
  const b = new ctx.OD({});
  b.log = () => {};
  b.setStatus = () => {};
  b.isConnected = true;
  return b;
}
const ev = (bytes, pad = 0) => {
  // A DataView into a larger buffer: handlers must honour byteOffset / byteLength.
  const buf = new Uint8Array(pad + bytes.length + 3).fill(0xee);
  buf.set(bytes, pad);
  return { target: { value: new DataView(buf.buffer, pad, bytes.length) } };
};
const tick = () => new Promise(r => setTimeout(r, 0));

test('notifications reach the handler chain in arrival order even when opening one is slow', async () => {
  const b = ble();
  const seen = [];
  b.onNotification = bytes => seen.push(bytes[1]);
  // The first frame takes longer to open than the second (as an async record open can).
  b.sec2Link = {
    async incoming(bytes) {
      if (bytes[1] === 0x01) await new Promise(r => setTimeout(r, 20));
      return bytes;
    }
  };
  b._onNotification(ev([0x00, 0x01]));
  b._onNotification(ev([0x00, 0x02]));
  b._onNotification(ev([0x00, 0x03]));
  await b._rxChain;
  assert.deepEqual(seen, [0x01, 0x02, 0x03]);
});

test('a new SEC2 record opens replies queued behind the handshake that installs it', async () => {
  const b = ble();
  const seen = [];
  const oldRecord = {};
  const newRecord = {};
  b.onNotification = bytes => seen.push(Array.from(bytes));
  b.sec2Link = {
    session: { rl: oldRecord },
    async incoming(bytes) {
      if (bytes[1] === 0x56) {
        this.session.rl = newRecord;
        return null;
      }
      assert.equal(this.session.rl, newRecord);
      return Uint8Array.of(0x00, 0x30, 0x01);
    }
  };
  b._onNotification(ev([0x00, 0x56]));
  b._onNotification(ev([0xe5, 0x01]));
  await b._rxChain;
  assert.deepEqual(seen, [[0x00, 0x30, 0x01]]);
});

test('a notification view with an offset is read as its own bytes, copied at once', async () => {
  const b = ble();
  const seen = [];
  b.onNotification = bytes => seen.push(Array.from(bytes));
  const e = ev([0x00, 0x30, 0x01], 5);
  b._onNotification(e);
  new Uint8Array(e.target.value.buffer).fill(0);  // the stack reuses the buffer for the next one
  await b._rxChain;
  assert.deepEqual(seen, [[0x00, 0x30, 0x01]]);
});

test('a v1 auth challenge delivered before the write resolves is not lost', async () => {
  const b = ble();
  b.encryptionSession.masterKey = new Uint8Array(16);
  // The device answers inside the write: the reply event fires before sendCommand resolves.
  b.sendCommand = async cmd => {
    if (cmd[1] === 0x50) await b.handleNotification(ev([0x00, 0x50, 0x05]));
  };
  const t0 = Date.now();
  await assert.rejects(() => b.authenticate(), err => {
    assert.match(String(err && err.message), /status 0x5/);
    return true;
  });
  assert.ok(Date.now() - t0 < 1000, 'no 5 s timeout: the reply was taken');
});

test('identical config-write chunk ACKs, each delivered inside its write, are all taken', async () => {
  const b = ble();
  b.sendCommand = async cmd => {
    if (cmd[1] === 0x41 || cmd[1] === 0x42) await b.handleNotification(ev([0x00, cmd[1], 0x00, 0x00]));
  };
  const blob = new Uint8Array(900).fill(7);
  await b.writeConfig(blob);
  await tick();
  assert.equal(b.configWriteState.active, false);
});

test('a drive START carrying data waits for the pass refreshes it may run first; bounded', () => {
  const f = ctx.driveStartAckTimeoutMs;
  assert.equal(f(1), 15000 + 90000);
  assert.equal(f(3), 15000 + 90000);   // max(90 s, 2 x 45 s)
  assert.equal(f(8), 15000 + 7 * 45000);
  assert.ok(f(3) > 23000 && Number.isFinite(f(8)));
});

test('the drive START timer uses the pass-aware budget only when the START carries data', () => {
  for (const [carries, label, ms] of [[true, 'drive start', 105000], [false, 'start', undefined]]) {
    const b = ble();
    const armed = [];
    b._armDirectWriteAckTimer = (l, t) => armed.push([l, t]);
    b.sendHexCommand = async () => {};
    b._activateFullDirectWrite({ chunks: [], startCommandHex: '0085', passes: 3, startCarriesData: carries });
    assert.deepEqual(armed, [[label, ms]]);
  }
});

test('a sealed frame opened twice concurrently is delivered once (counter re-checked after the await)', async () => {
  const S = require('../httpdocs/js/od-sec2.js');
  const kD2h = new Uint8Array(16).fill(3);
  const rl = new S.ClientRecordLayer({ kH2d: new Uint8Array(16).fill(1), kD2h });
  const f5 = await S.sealD2h(kD2h, 5, Uint8Array.of(0x00, 0x42));
  const f6 = await S.sealD2h(kD2h, 6, Uint8Array.of(0x00, 0x42));
  const [a, b] = await Promise.all([rl.open(f5), rl.open(f5)]);
  assert.equal([a, b].filter(r => r.ok).length, 1);
  assert.equal((await rl.open(f6)).ok, true);   // a new counter is never a duplicate
  assert.equal(rl.rxLast, 6);
});

test('M2: an unavailable drive mode stops the upload and names the mode in plain words', () => {
  for (const mode of [0, 1, 3]) {
    const b = ble();
    let done = null;
    b.directWriteState = {
      active: true, driveModeInfo: { name: 'gray4' }, onComplete: (ok, err) => { done = { ok, err }; }
    };
    b.sendHexCommand = () => assert.fail('no more writes after the refusal');
    assert.equal(b.handleDirectWriteNotification(Uint8Array.of(0xff, 0x85, 0x03, mode), 'ff8503'), true, 'mode ' + mode);
    assert.equal(done && done.ok, false, 'mode ' + mode);
    assert.equal(done.err.code, 'drive_mode_unavailable');
    assert.equal(done.err.message, 'This display cannot use "gray4". A normal upload will work.');
    assert.equal(b.directWriteState, null);
  }
  // Other opcodes still need the trailing 0, so an unrelated frame is not taken for a NACK.
  const b = ble();
  b.directWriteState = { active: true, onComplete: () => { throw new Error('not a NACK'); } };
  b._clearDirectWriteAckTimer = () => {};
  b.handleDirectWriteNotification(Uint8Array.of(0xff, 0x70, 0x08, 0x05), 'ff700805');
});

function partialUpload(t, { pipe = false, partialTempLimited = false } = {}) {
  const b = ble();
  const sent = [];
  const reply = (...bytes) => {
    const data = Uint8Array.from(bytes);
    assert.ok(b.handlePipeWriteNotification(data, '') || b.handleDirectWriteNotification(data, ''));
  };
  b.sendHexCommand = async hex => { sent.push(hex.toLowerCase()); };
  t.after(() => { b._clearDirectWriteAckTimer(); b._clearPipeTimer(); });
  const w = 16, h = 2;
  const frame = (white) => {
    const data = new Uint8ClampedArray(w * h * 4).fill(255);
    data.fill(0, 0, (w * h - white) * 4);
    return { width: w, height: h, getContext: () => ({ getImageData: () => ({ data, width: w, height: h }) }) };
  };
  const seed = () => b._commitPartialState(123, new Uint8Array(w * h).fill(1), w, h);
  const send = (white = 16, options = {}) => b.sendCanvasToDisplay(frame(white), 0, {
    partialUpdateSupport: 1, partialTempLimited, transmissionModes: pipe ? 0x10 : 0, ...options
  });
  const full = bytes => pipe ? bytes.startsWith('00800100') : bytes === '0070';
  const partial = bytes => pipe ? bytes.startsWith('00800102') : bytes.startsWith('0076');
  const reject = code => reply(0xff, pipe ? 0x80 : 0x76, code ?? (pipe ? 0x06 : 0x07), 0);
  return { b, sent, seed, send, full, partial, reject, reply };
}

for (const pipe of [false, true]) {
  const transport = pipe ? 'pipe' : 'legacy';
  test(`${transport}: unsupported partial retries the same full frame and forgets the old baseline`, async t => {
    const { b, sent, seed, send, full, partial, reject, reply } = partialUpload(t, { pipe });
    seed();
    await send();
    assert.ok(partial(sent[0]));
    reject();
    assert.equal(sent.length, 2);
    assert.ok(full(sent[1]), 'no second partial attempt before the full upload');
    assert.equal(b.partialState.etag, 0);
    assert.equal(b.partialState.lastPalette, null);
    if (pipe) {
      reply(0, 0x80, 1, 1, 1, 232, 0, 0);
      assert.equal(sent[2], '0081000000ffff');
      // Use the failed refresh to check what a retry of the prior image does.
      reply(0, 0x74);
    } else {
      reply(0, 0x70);
      assert.equal(sent[2], '00710000ffff');
      reply(0, 0x71);
      assert.match(sent[3], /^007200/);
      reply(0, 0x74);
    }
    await send(32);
    assert.ok(full(sent.at(-1)), 'a failed refresh cannot make the prior image a no-op');
  });

  for (const [name, code, partialTempLimited, remembered] of [
    ['permanent refusal', undefined, false, true],
    ['temperature-limited partial', undefined, true, false],
    ['invalid rectangle', pipe ? 0x07 : 0x03, false, false]
  ]) {
    test(`${transport}: ${name} ${remembered ? 'is' : 'is not'} remembered after the full fallback`, async t => {
      const { b, sent, seed, send, full, partial, reject, reply } = partialUpload(t, { pipe, partialTempLimited });
      seed();
      await send();
      assert.ok(partial(sent.at(-1)));
      reject(code);
      assert.ok(full(sent.at(-1)));
      reply(0, 0x74);
      seed();
      if (remembered) {
        const commandCount = sent.length;
        await send(32);
        assert.equal(sent.length, commandCount, 'the displayed frame still counts as unchanged');
      }
      await send();
      assert.ok((remembered ? full : partial)(sent.at(-1)));
      assert.equal(b.partialUnavailable, remembered);
    });
  }
}

test('a changed image uses the retained partial baseline after reconnecting', async t => {
  const { b, sent, seed, send, partial, reject, reply } = partialUpload(t, { pipe: true });
  seed();
  await send();
  reject();
  reply(0, 0x74);
  assert.equal(b.partialUnavailable, true);
  seed();
  b.resetState();
  b.isConnected = true;
  await send();
  assert.ok(partial(sent.at(-1)));
});

for (const [writeSize, accepted] of [[40, true], [900, true], [40, false]]) {
  test(`a ${writeSize}-byte config write ${accepted ? 'clears partial state on success' : 'preserves partial state on failure'}`, async t => {
    const { b, sent, seed, send, full, partial, reject, reply } = partialUpload(t, { pipe: true });
    seed();
    await send();
    reject();
    reply(0, 0x74);
    assert.equal(b.partialUnavailable, true);
    seed();
    const baseline = b.partialState;
    const sendHexCommand = b.sendHexCommand;
    b.sendHexCommand = async hex => {
      const opcode = parseInt(hex.slice(2, 4), 16);
      b.handleConfigWriteNotification(Uint8Array.of(accepted ? 0 : 0xff, opcode, 0, 0));
    };
    const write = b.writeConfig(new Uint8Array(writeSize));
    if (accepted) await write;
    else await assert.rejects(write, /config write/i);
    b.sendHexCommand = sendHexCommand;
    assert.equal(b.partialUnavailable, !accepted);
    if (accepted) {
      assert.equal(b.partialState.etag, 0);
      assert.equal(b.partialState.lastPalette, null);
      seed();
    } else {
      assert.equal(b.partialState, baseline);
    }
    await send();
    assert.ok((accepted ? partial : full)(sent.at(-1)));
  });
}

test('an upload of raw swatches invalidates the previous partial baseline', async t => {
  const { b, sent, seed, send, full, reply } = partialUpload(t);
  seed();
  await b.sendRawMultipass(Uint8Array.of(0), 2);
  reply(0, 0x85, 2, 1, 20);
  reply(0, 0x71);
  reply(0, 0x72);
  reply(0, 0x73);
  await send(32);
  assert.ok(full(sent.at(-1)), 'the image from before the swatches needs a full upload');
});

test('a refused legacy partial followed by a full pipe upload leaves the link ready for the next upload', async t => {
  const { b, sent, seed, send, full, reply } = partialUpload(t, { pipe: true });
  seed();
  await send();
  reply(0, 0x80, 1, 1, 1, 232, 0, 0);
  assert.match(sent.at(-1), /^0076/);
  const legacy = b.directWriteState;
  const timer = legacy.ackTimeoutId;
  t.after(() => clearTimeout(timer));
  reply(0xff, 0x76, 0x07, 0);
  assert.ok(!legacy.ackTimeoutId, 'the legacy acknowledgement timer is cleared');
  assert.ok(full(sent.at(-1)));
  reply(0, 0x80, 1, 1, 1, 232, 0, 0);
  assert.equal(sent.at(-1), '0081000000ffff');
  reply(0, 0x82);
  reply(0, 0x73);
  const commandCount = sent.length;
  await send(8);
  assert.equal(sent.length, commandCount + 1);
  assert.ok(full(sent.at(-1)));
});

test('a failed write during legacy partial fallback completes the upload with the error', async t => {
  const { b, seed, send, reject } = partialUpload(t);
  const error = new Error('Write failed');
  const completed = [];
  seed();
  await send(16, { onComplete: (...args) => completed.push(args) });
  b.sendHexCommand = async () => { throw error; };
  reject(0x03);
  await tick();
  assert.deepEqual(completed, [[false, error]]);
});

test('L3: a config write answered [FF][41][FE] (oversize) is a failure, not "authentication required"', async () => {
  const run = bytes => new Promise(resolve => {
    const b = ble();
    b.configWriteState.ackResolve = () => resolve({ ok: true });
    b.configWriteState.ackReject = e => resolve({ ok: false, e });
    b.handleConfigWriteNotification(Uint8Array.from(bytes));
  });
  const over = await run([0xff, 0x41, 0xfe]);
  assert.equal(over.ok, false);
  assert.doesNotMatch(over.e.message, /Authentication/);
  assert.match(over.e.message, /too long/);
  const auth = await run([0x00, 0x42, 0xfe]);
  assert.match(auth.e.message, /Authentication required/);
  assert.equal((await run([0x00, 0x41, 0x00, 0x00])).ok, true);
});

test('L4: upload NACKs 0x08 (needs migration) and 0x09 (panel busy) end the upload with the reason', () => {
  const direct = (bytes, partial = false) => {
    const b = ble();
    let done = null, fellBack = false;
    b.directWriteState = { active: true, awaitingPartialStart: partial, onComplete: (ok, err) => { done = { ok, err }; } };
    b._clearDirectWriteAckTimer = () => {};
    b._fallbackToFullDirectWrite = () => { fellBack = true; };
    b.handleDirectWriteNotification(Uint8Array.from(bytes), '');
    return { done, fellBack };
  };
  const mig = direct([0xff, 0x70, 0x08, 0x00]);
  assert.equal(mig.done.ok, false);
  assert.match(mig.done.err.message, /no drive data/);
  const busy = direct([0xff, 0x76, 0x09, 0x00], true);
  assert.equal(busy.fellBack, false, 'a partial START refused as busy does not fall back to a full upload');
  assert.match(busy.done.err.message, /busy/);
  // Another partial-START refusal still falls back.
  assert.equal(direct([0xff, 0x76, 0x01, 0x00], true).fellBack, true);
  // PIPE: needs migration aborts instead of falling back to the legacy path.
  const b = ble();
  let done = null, legacy = false;
  b.pipeWriteState = { active: true, phase: 'start', onComplete: (ok, err) => { done = { ok, err }; } };
  b._clearPipeTimer = () => {};
  b._fallbackToLegacyFromPipe = () => { legacy = true; };
  b.handlePipeWriteNotification(Uint8Array.of(0xff, 0x80, 0x08, 0x00), '');
  assert.equal(legacy, false);
  assert.match(done.err.message, /no drive data/);
});

test('M4: firmware 3.x short upload NACKs [FF][cmd] and [FF][cmd][00] end the upload at once', () => {
  for (const bytes of [[0xff, 0x70], [0xff, 0x71], [0xff, 0x72], [0xff, 0x71, 0x00], [0xff, 0x85, 0x00]]) {
    const b = ble();
    let done = null;
    b.directWriteState = { active: true, onComplete: (ok, err) => { done = { ok, err }; } };
    b._clearDirectWriteAckTimer = () => {};
    assert.equal(b.handleDirectWriteNotification(Uint8Array.from(bytes), ''), true, bytes.join(','));
    assert.equal(done && done.ok, false, bytes.join(','));
    assert.match(String(done.err.message), new RegExp('0x' + bytes[1].toString(16)));
  }
  // A short refusal of a partial START still falls back to a full upload.
  const b = ble();
  let fellBack = false;
  b.directWriteState = { active: true, awaitingPartialStart: true, onComplete: () => {} };
  b._clearDirectWriteAckTimer = () => {};
  b._fallbackToFullDirectWrite = () => { fellBack = true; };
  assert.equal(b.handleDirectWriteNotification(Uint8Array.of(0xff, 0x76), ''), true);
  assert.equal(fellBack, true);
});

test('M6: a temperature substitution to a single-pass mode stops the multi-pass upload with the reason', () => {
  const run = (ack) => {
    const b = ble();
    let done = null, sent = 0;
    b.directWriteState = { active: true, passes: 3, requestedDriveMode: 2, onComplete: (ok, err) => { done = { ok, err }; } };
    b._clearDirectWriteAckTimer = () => {};
    b.sendNextDirectWriteChunk = () => { sent++; };
    assert.equal(b.handleDirectWriteNotification(Uint8Array.from(ack), ''), true);
    return { done, sent };
  };
  const sub = run([0x00, 0x85, 0x00, 0x01, 0x7f]);
  assert.equal(sub.sent, 0, 'no multi-pass frames after the substitution');
  assert.equal(sub.done.ok, false);
  assert.equal(sub.done.err.code, 'drive_temp_substituted');
  assert.match(sub.done.err.message, /temperature range/);
  const same = run([0x00, 0x85, 0x02, 0x03, 0x14]);
  assert.equal(same.sent, 1, 'the requested mode: frames go out');
  assert.equal(same.done, null);
});

test('a single-pass drive mode other than 0 goes out on 0x0085 with its mode, never PIPE or partial', async () => {
  const b = ble();
  let prepared = null;
  b._startFullUpload = p => { prepared = p; };
  b._beginPartialDirectWrite = () => { throw new Error('no partial for a named mode'); };
  const W = 16, H = 2, data = new Uint8ClampedArray(W * H * 4).fill(255);
  const canvas = { width: W, height: H, getContext: () => ({ getImageData: () => ({ data, width: W, height: H }) }) };
  // E1003 "gray16": mode 2, colour scheme 6 (4 bpp), single pass; the device advertises PIPE.
  await b.sendCanvasToDisplay(canvas, 6, { driveModeIndex: 2, transmissionModes: 0x10, partialUpdateSupport: 1 });
  assert.ok(prepared, 'a full upload');
  assert.match(prepared.startCommandHex, /^008502/, '0x0085 naming mode 2');
  assert.equal(prepared.requestedDriveMode, 2);
  assert.equal(b._pipeEligible(prepared), false, 'PIPE cannot name a mode');
  assert.equal(prepared.passes, 1);
  // Mode 0 (or no mode) keeps the 0x0070 path.
  prepared = null;
  await b.sendCanvasToDisplay(canvas, 6, { driveModeIndex: 0 });
  assert.match(prepared.startCommandHex, /^0070/);
});

function lostLink(connect) {
  const b = ble();
  b.reconnectDelay = 1;
  b.maxReconnectAttempts = 3;
  b.device = { id: 'synthetic' };
  let calls = 0;
  b.connectToGATT = async () => { await connect(b, ++calls); };
  b.handleDisconnect();
  return { b, calls: () => calls, settle: async () => { while (b.reconnectTimer) await new Promise(r => setTimeout(r, 5)); } };
}

test('a failed reconnect schedules the next one, up to the cap', async () => {
  const late = lostLink(async (b, n) => { if (n < 3) throw new Error('still restarting'); b.isConnected = true; });
  const device = late.b.device;
  await late.settle();
  assert.equal(late.calls(), 3);
  assert.equal(late.b.device, device);

  const gone = lostLink(async () => { throw new Error('gone'); });
  await gone.settle();
  assert.equal(gone.calls(), 3);
  assert.equal(gone.b.device, null);
});

test('a reconnect leaves the device alone once a claim selection owns the link', async () => {
  // connectToGATT(selection) switches auto-reconnect off; before the timer fires, or while it runs.
  const pending = lostLink(async () => {});
  const running = lostLink(async b => { b.autoReconnectEnabled = false; throw new Error('shared failure'); });
  pending.b.autoReconnectEnabled = false;
  await pending.settle();
  await running.settle();
  assert.equal(pending.calls(), 0);
  assert.equal(running.calls(), 1);
  for (const r of [pending, running]) assert.deepEqual(r.b.device, { id: 'synthetic' });
});
