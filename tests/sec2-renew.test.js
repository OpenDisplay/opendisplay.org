// The display ends a secure session a fixed time after the login (one hour by default), however busy
// the connection is. A picture, a setting or a command sent after that logs in again first, with the
// key this browser has (Firmware_Unified docs/SECURITY_V3.md section 9.7, rules 4 and 5). ble-common.js,
// ble-sec2.js and sec2-page.js over a fake GATT characteristic wired to the reference display.
// Host-tested only: no Bluetooth here.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const zlib = require('node:zlib');
const S = require('../httpdocs/js/od-sec2.js');
const KS = require('../httpdocs/js/od-keystore.js');
const Page = require('../httpdocs/js/sec2-page.js');
const { RefDevice } = require('./helpers/sec2-refdevice.js');

const ctx = { window: {}, console, navigator: {}, document: {}, setTimeout, clearTimeout, crypto: globalThis.crypto,
  pako: { deflate: data => zlib.deflateSync(data) } };
vm.createContext(ctx);
ctx.OpenDisplayStores = require('../httpdocs/js/od-stores.js');
vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'httpdocs', 'js', 'ble-common.js'), 'utf8') + ';this.OD = OpenDisplayBLE;', ctx);
ctx.OD.secureOnConnect = ble => ble.login();

const NAME = 'OD1A2B3C';
const KEY = new Uint8Array(16).fill(0x42);
const HOUR = 3600;
const LOGIN = [0x56, 0x56];   // HELLO and FINISH
const settle = async () => { for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve)); };
/** Until the display took n frames. Sealing and opening them can take a while on a busy computer. */
const taken = async (r, n) => {
  for (const end = Date.now() + 10000; r.taken < n && Date.now() < end;) await new Promise(resolve => setTimeout(resolve, 1));
  await settle();
};

let displays = 0;   // each with its own id: the page counts the login starts per display
async function connected(devOpts = { kDev: KEY }) {
  const dev = new RefDevice(Object.assign({ uid: Uint8Array.of(1, 2, 3, 4, 5, 6, 7, ++displays) }, devOpts));
  const ble = new ctx.OD({});
  const keyStore = new KS.KeyStore({ storage: KS.memoryStorage() });
  keyStore.addCandidate(NAME, KEY);
  const r = { dev, ble, keyStore, logs: [], sent: [], taken: 0, asked: 0, hold: false, beforeFrame: null,
    drops: 0, window: 1, ahead: false, data: [] };
  ble.log = (m, k) => r.logs.push([k, m]);
  ble.setStatus = () => {};
  ble.isConnected = true;
  // The link drops: the display forgets the session and what it had of a picture, and the page connects again.
  r.drop = () => { r.drops++; dev.disconnect(); dev.busy = false; ble.handleDisconnect(); };
  ble.device = { name: NAME, gatt: { disconnect: r.drop } };
  ble.reconnectDelay = 0;
  const notify = f => ble.handleNotification({ target: { value: new DataView(Uint8Array.from(f).buffer) } });
  // An answer of its own accord: sealed inside a session, as the display sends it.
  r.say = async plain => notify(dev.session ? await dev._seal(Uint8Array.from(plain)) : plain);
  // The display takes a picture: every frame is acknowledged; the result follows the redraw. A whole
  // picture over PIPE ends by itself with its last byte. From its start to that end every login is
  // answered with "busy", also when the session is over by then (Firmware_Unified shared/core/od_sec2.c
  // auth_hello(), and od_sec2_app_display_busy() of each kind of display).
  for (const op of [0x70, 0x71, 0x72, 0x76, 0x82]) {
    dev.handlers[op] = () => { dev.busy = true; return r.hold ? null : Uint8Array.of(0x00, op); };
  }
  let pipeLeft = Infinity;
  dev.handlers[0x80] = p => {
    dev.busy = true;
    r.data = [];
    pipeLeft = p[1] & 2 ? Infinity : S.readU32le(p, 6);
    return Uint8Array.of(0x00, 0x80, 1, r.window, 1, 244, 0, 1 | p[1] & 2);
  };
  dev.handlers[0x81] = p => {
    r.data.push(...p.subarray(1));
    pipeLeft -= p.length - 1;
    return Uint8Array.of(0x00, 0x81, p[0], 0xff, 0xff, 0xff, 0xff);
  };
  const take = async f => {
    if (dev.closed) return;
    const replies = await dev.receive(f);
    for (const x of replies) await notify(x);
    r.taken++;
    if (dev.closed) return r.drop();   // too many refusals in a row
    if (r.hold || (dev.claimed && !dev.session)) return;
    if (f[1] === 0x81 && pipeLeft <= 0) await r.say([0x00, 0x82]);
    if (f[1] === 0x72 || f[1] === 0x82 || (f[1] === 0x81 && pipeLeft <= 0)) { dev.busy = false; await r.say([0x00, 0x73]); }
  };
  let queue = Promise.resolve();
  const characteristic = () => ({
    properties: { writeWithoutResponse: true },
    writeValueWithResponse(data) { return this.writeValueWithoutResponse(data); },
    async writeValueWithoutResponse(data) {
      const f = Uint8Array.from(data);
      if (r.beforeFrame) r.beforeFrame(f[1]);
      if (ble.characteristic !== this) throw new Error('GATT Server is disconnected.');
      r.sent.push(f[1]);
      const done = queue = queue.then(() => take(f));
      if (!r.ahead) await done;   // ahead: more frames may follow before the display answers this one
    }
  });
  ble.characteristic = characteristic();
  ble.login = () => Page.secure(ble, { keyStore, ask: async () => { r.asked++; return null; } });
  r.state = await ble.login();
  // Resolves once the page has connected and logged in again, with what it had sent on the old connection.
  r.back = new Promise(resolve => {
    ble.connectToGATT = async () => {
      const before = r.sent.splice(0);
      ble.characteristic = characteristic();
      ble.isConnected = true;
      r.state = await ble.login();
      r.sent.length = r.taken = 0;
      resolve(before);
    };
  });
  r.sent.length = r.taken = 0;
  /** Seconds pass since the last login. At the end of its time the display forgets the session. */
  r.pass = seconds => {
    const { rl } = ble.sec2Link.session;
    rl.openedAt -= seconds * 1000;
    if (rl.expired()) dev.session = null;
  };
  /** The display forgets the session just before the n-th frame from here on. */
  r.endAt = n => {
    const from = r.sent.length;
    r.beforeFrame = () => { if (r.sent.length === from + n - 1) { dev.session = null; r.beforeFrame = null; } };
  };
  r.logins = () => r.sent.filter(op => op === 0x56).length / 2;
  return r;
}

/** A white picture with `dots` black pixels. One of 64 x 64 takes three data frames when it is sent whole. */
function picture(dots = 0, side = 64) {
  const data = new Uint8ClampedArray(side * side * 4).fill(255);
  for (let i = 0; i < dots; i++) data.fill(0, i * 4, i * 4 + 3);
  return { width: side, height: side, getContext: () => ({ getImageData: () => ({ data, width: side, height: side }) }) };
}
/** Sends a picture. `results` holds every onComplete() call, `thrown` what the call itself threw. */
async function send(r, opts = {}, canvas = picture()) {
  const s = { results: [], texts: [], thrown: null };
  await new Promise(resolve => {
    r.ble.sendCanvasToDisplay(canvas, 0, Object.assign({ transmissionModes: 0, onStatusChange: m => s.texts.push(m),
      onComplete: (ok, err) => { s.results.push(ok ? 'sent' : err.message); resolve(); } }, opts))
      .catch(e => { s.thrown = e.message; resolve(); });
  });
  await settle();
  return s;
}
const sent = async (...args) => (await send(...args)).results;
const PICTURE = [0x70, 0x71, 0x71, 0x71, 0x72];
const PIPE = [0x80, 0x81, 0x81, 0x81];
const NO_STORES = Uint8Array.of(0x00, 0x58, 1, 0, 0, 0xff, 0);
/** The display knows the storage commands (protocol 10); `list` answers the first of them. */
function storage(r, list) {
  const ident = r.dev.ident();
  ident[2] = 10;
  r.dev.ident = () => ident;
  r.dev.handlers[0x58] = list;
}

test('a picture sent more than an hour after the login logs in first and arrives', async () => {
  const r = await connected();
  assert.equal(r.state, 'sec2');
  assert.deepEqual(await sent(r), ['sent']);
  r.sent.length = 0;
  r.pass(HOUR + 10);
  assert.deepEqual(await sent(r), ['sent']);
  assert.deepEqual(r.sent, [...LOGIN, ...PICTURE], 'one login, then the picture');
  assert.equal(r.asked, 0, 'the stored key is used, nobody is asked');
  assert.ok(!r.logs.some(([, m]) => /ended the session|requires authentication/.test(m)), 'nothing was refused');
  // The time counts again from this login.
  r.sent.length = 0;
  assert.deepEqual(await sent(r), ['sent']);
  assert.deepEqual(r.sent, PICTURE);
});

test('the login comes a little early, so that a picture and its redraw fit into the session', async () => {
  for (const [timeoutS, early, due] of [[HOUR, 53 * 60, 55 * 60], [60, 25, 35], [20 * 60, 14 * 60, 16 * 60]]) {
    const r = await connected({ kDev: KEY, timeoutS });
    r.pass(early);
    assert.deepEqual(await sent(r), ['sent']);
    assert.equal(r.logins(), 0, `${timeoutS} s: not yet after ${early} s`);
    r.pass(due - early);
    assert.deepEqual(await sent(r), ['sent']);
    assert.equal(r.logins(), 1, `${timeoutS} s: after ${due} s`);
  }
});

test('a picture on its way is not interrupted by a login', async () => {
  const r = await connected();
  r.hold = true;
  const s = send(r);
  await taken(r, 1);
  assert.deepEqual(r.sent, [0x70]);
  r.pass(55 * 60);
  for (const [i, op] of PICTURE.entries()) { await r.say([0x00, op]); await taken(r, Math.min(i + 2, PICTURE.length)); }
  await r.ble.sendHexCommand('007700');   // nor by a command in between
  await r.say([0x00, 0x73]);
  assert.deepEqual((await s).results, ['sent']);
  assert.deepEqual(r.sent, [...PICTURE, 0x77]);
});

test('a storage request that waits for its answer is not interrupted either', async () => {
  const r = await connected();
  storage(r, () => null);
  const found = r.ble.stores.discover();
  await taken(r, 2);
  r.pass(55 * 60);
  await r.ble.sendHexCommand('007700');
  await r.say(NO_STORES);
  assert.ok(await found);
  assert.deepEqual(r.sent, [0x46, 0x58, 0x77]);
});

test('the session was over at the start of a picture: one login, and the picture goes out again', async () => {
  for (const [modes, frames] of [[0, PICTURE], [0x10, PIPE]]) {
    const r = await connected();
    r.endAt(1);
    const { results, texts } = await send(r, { transmissionModes: modes });
    assert.deepEqual(results, ['sent']);
    assert.deepEqual(r.sent, [frames[0], ...LOGIN, ...frames]);
    assert.ok(texts.includes('Secure connection renewed, sending the image again...'));
    assert.equal(r.asked, 0);
    assert.equal(r.drops, 0);
  }
});

test('the session ends in the middle of a picture: the page says so, connects again, and the next press works', async () => {
  for (const [name, modes, frames] of [['direct', 0, PICTURE], ['PIPE', 0x10, PIPE]]) {
    for (const n of [2, frames.length]) {
      const r = await connected();
      r.ble.sec2Link.session.sleep = async () => assert.fail('waited');
      r.endAt(n);
      const where = `${name}, frame ${n}`;
      assert.deepEqual(await sent(r, { transmissionModes: modes }), ['the display ended the session'], where);
      assert.equal(r.drops, 1, where);
      assert.deepEqual(await r.back, [...frames.slice(0, n), 0x56], where);
      assert.equal(r.state, 'sec2', where);
      assert.deepEqual(await sent(r, { transmissionModes: modes }), ['sent'], where);
      assert.deepEqual(r.sent, frames, where);
      assert.equal(r.asked, 0, where);
    }
  }
});

test('the same with many frames under way, whether or not the display closes the link after so many refusals', async () => {
  for (const [name, window, abuseLimit] of [['Telink, OnMicro', 6, 3], ['ESP32', 16, 10], ['Nordic', 16, Infinity]]) {
    const r = await connected({ kDev: KEY, abuseLimit });
    Object.assign(r, { window, ahead: true });
    r.endAt(4);
    assert.deepEqual(await sent(r, { transmissionModes: 0x10 }, picture(0, 192)), ['the display ended the session'], name);
    assert.equal(r.drops, 1, name);
    await r.back;
    assert.ok(!r.logs.some(([, m]) => /key/.test(m)), name + ': nothing is wrong with the key');
    assert.deepEqual(await sent(r, { transmissionModes: 0x10 }, picture(0, 192)), ['sent'], name);
  }
});

test('a picture whose compressed start was refused goes out again uncompressed, all of it', async () => {
  const r = await connected();
  const start = r.dev.handlers[0x80];
  r.dev.handlers[0x80] = p => (p[1] & 1 ? Uint8Array.of(0xff, 0x80, 0x02, 0x00) : start(p));
  r.endAt(2);
  assert.deepEqual(await sent(r, { transmissionModes: 0x11 }), ['sent']);
  assert.deepEqual(r.sent, [0x80, 0x80, ...LOGIN, ...PIPE]);
  assert.deepEqual(r.data, Array(64 * 64 / 8).fill(0xff));
});

test('a partial update that meets the end of the session goes out again as a full picture', async () => {
  for (const [modes, start, frames] of [[0, 0x76, PICTURE], [0x10, 0x80, PIPE]]) {
    const r = await connected();
    assert.deepEqual(await sent(r, { partialUpdateSupport: 1 }), ['sent']);
    r.sent.length = 0;
    r.endAt(1);
    const { results, texts } = await send(r, { transmissionModes: modes, partialUpdateSupport: 1 }, picture(8));
    assert.deepEqual(results, ['sent']);
    assert.match(texts[0], /^Partial update/);
    assert.deepEqual(r.sent, [start, ...LOGIN, ...frames]);
  }
});

test('a display that ends every session gets one more try, then the page says so once', async () => {
  const r = await connected();
  r.beforeFrame = op => { if (op === 0x70) r.dev.session = null; };
  assert.deepEqual(await sent(r), ['the display ended the session']);
  assert.deepEqual(r.sent, [0x70, ...LOGIN, 0x70]);
  // The next press starts with a login: nobody has to connect again.
  r.beforeFrame = null;
  r.sent.length = 0;
  assert.deepEqual(await sent(r), ['sent']);
  assert.deepEqual(r.sent, [...LOGIN, ...PICTURE]);
});

const CONFIG = Uint8Array.from({ length: 40 }, (_, i) => i);
const ACTION_INFO = Uint8Array.of(0x00, 0x4c, 1, 1, 0, 0, 0, 0, 20);
const read = r => new Promise((resolve, reject) => {
  r.ble.readConfig((bytes, e) => (e ? reject(e) : resolve(bytes))).catch(e => reject(new Error('not reported: ' + e.message)));
});
const STEPS = [
  ['read the settings', 0x40, read],
  ['write the settings', 0x41, r => r.ble.writeConfig(CONFIG)],
  ['clear the settings', 0x45, r => r.ble.clearConfig()],
  ['restart', 0x0f, r => r.ble.reboot()],
  ['switch off', 0x52, r => r.ble.powerOff()],
  ['a single command', 0x77, r => r.ble.sendHexCommand('007700')],
  ['raw frames', 0x85, r => new Promise((resolve, reject) => {
    r.ble.sendRawMultipass(new Uint8Array(10), 1, { onComplete: (ok, e) => (ok ? resolve() : reject(e)) }).catch(reject);
  })],
  ['the slideshow', 0x4c, async r => assert.ok(await r.ble.readActionInfo())]
];
function answerSteps(r) {
  r.dev.handlers[0x40] = () => S.concat(Uint8Array.of(0x00, 0x40, 0, 0), S.u16le(CONFIG.length), CONFIG);
  r.dev.handlers[0x41] = () => Uint8Array.of(0x00, 0x41);
  r.dev.handlers[0x85] = () => Uint8Array.of(0x00, 0x85, 1, 2, 20);
  r.dev.handlers[0x4c] = () => ACTION_INFO;
}

test('settings, restart and single commands log in first, too', async () => {
  for (const [name, op, run] of STEPS) {
    const r = await connected();
    answerSteps(r);
    r.pass(HOUR + 10);
    await run(r);
    assert.deepEqual(r.sent.slice(0, 3), [...LOGIN, op], name);
  }
});

test('commands the display takes without a login need none', async () => {
  const r = await connected();
  r.pass(HOUR + 10);
  await r.ble.sendHexCommand('0044');   // the BLE Tester asks for the sensor values again and again
  await r.ble.readIdent();
  assert.deepEqual(r.sent, [0x44, 0x46]);
});

/** The questions that need no login. */
const questions = r => [r.ble.readMsd(), r.ble.readIdent(),
  new Promise((resolve, reject) => { r.ble.readFirmwareVersion((v, e) => (e ? reject(e) : resolve(v))).catch(reject); })];

test('a question that needs no login keeps its answer when a login comes in between', async () => {
  const r = await connected();
  // The display answers in turn: first what was asked before the login.
  const answer = r.dev._plaintext.bind(r.dev), first = [];
  r.dev._plaintext = async (cmd, f) => {
    const answers = await answer(cmd, f);
    if (cmd === 0x56) return [...first.splice(0), ...answers];
    first.push(...answers);
    return [];
  };
  const asked = questions(r);
  await taken(r, 3);
  r.pass(55 * 60);
  await r.ble.sendHexCommand('007700');
  for (const x of await Promise.all(asked)) assert.ok(x);
  assert.deepEqual(r.sent, [0x44, 0x46, 0x43, ...LOGIN, 0x77]);
});

test('a question asked during a login waits for its end, also when that fails', async () => {
  for (const fails of [false, true]) {
    const r = await connected();
    if (fails) r.dev.kDev = new Uint8Array(16).fill(0x43);
    r.pass(55 * 60);
    let asked = null;
    r.beforeFrame = () => { asked ||= questions(r); };
    assert.deepEqual(await sent(r), [fails ? 'Ownership unconfirmed' : 'sent']);
    for (const x of await Promise.all(asked)) assert.ok(x);
    assert.deepEqual(r.sent.slice(0, 2), LOGIN);
  }
});

test('no login while the display still owes the answer about the slideshow', async () => {
  const r = await connected();
  r.dev.handlers[0x4c] = () => null;
  const info = r.ble.readActionInfo();
  await taken(r, 1);
  r.pass(55 * 60);
  await r.ble.sendHexCommand('007700');
  assert.deepEqual(r.sent, [0x4c, 0x77]);
  await r.say(ACTION_INFO);
  assert.ok(await info);
});

test('settings that meet the end of the session fail at once, and as "needs a login"', async () => {
  // The Toolbox and the BLE Tester answer such an error with a login and one more try.
  for (const [name, , run] of STEPS.slice(0, 5)) {
    const r = await connected();
    r.dev.session = null;
    const started = Date.now();
    await assert.rejects(run(r), e => ctx.OD.isAuthError(e), name);
    assert.ok(Date.now() - started < 1500, name + ': no wait for an answer that never comes');
    answerSteps(r);
    await r.ble.ensureAuthenticated();
    await run(r);
    assert.equal(r.asked, 0, name);
  }
});

test('while the display is drawing the running session goes on, without a wait', async () => {
  const r = await connected();
  r.ble.sec2Link.session.sleep = async () => assert.fail('waited');
  r.dev.busy = true;
  r.pass(55 * 60);
  assert.deepEqual(await sent(r), ['sent']);
  assert.deepEqual(r.sent, [0x56, ...PICTURE]);
  assert.equal(r.ble.isConnected, true);
  // After the redraw the next picture logs in.
  r.dev.busy = false;
  r.sent.length = 0;
  assert.deepEqual(await sent(r), ['sent']);
  assert.deepEqual(r.sent, [...LOGIN, ...PICTURE]);
});

test('without a session the login waits for the redraw, and the reply timers start after it', async () => {
  for (const [name, , run] of STEPS) {
    const r = await connected();
    answerSteps(r);
    let waits = 0;
    r.ble.sec2Link.session.sleep = async () => {
      for (const state of ['commandResponseState', 'configWriteState', 'configReadState']) {
        assert.equal(r.ble[state].active, false, `${name}: ${state}`);
      }
      assert.ok(!r.ble.actionInfoRead, `${name}: actionInfoRead`);
      if (++waits === 2) r.dev.busy = false;
    };
    r.pass(HOUR + 10);
    r.dev.busy = true;
    await run(r);
    assert.equal(waits, 2, name);
  }
});

test('a login that fails ends the action with that reason, and only once; then the page connects again', async () => {
  const upload = async r => { const { results } = await send(r); assert.equal(results.length, 1); throw new Error(results[0]); };
  for (const [name, run] of [['a picture', upload], STEPS[0], STEPS[1]].map(step => [step[0], step.at(-1)])) {
    const r = await connected();
    r.ble.sec2Link.session.sleep = async () => {};
    r.pass(HOUR + 10);
    r.dev.busy = true;   // it still waits for the rest of a picture that the page gave up long ago
    await assert.rejects(run(r), { message: 'Display busy' }, name);
    assert.equal(r.drops, 1, name);
    assert.ok((await r.back).every(op => op === 0x56), 'nothing was sent without a session');
    assert.deepEqual(await sent(r), ['sent'], name);
  }
});

test('a key that was replaced meanwhile: nothing goes out in the session that the login has ended', async () => {
  const r = await connected();
  r.dev.kDev = new Uint8Array(16).fill(0x43);
  r.pass(55 * 60);
  assert.deepEqual(await sent(r), ['Ownership unconfirmed']);
  assert.deepEqual(r.sent, LOGIN);
  await assert.rejects(r.ble.writeConfig(CONFIG), e => ctx.OD.isAuthError(e));
  // The page asks for the new key, and goes on with it.
  r.ble.login = () => Page.secure(r.ble, { keyStore: r.keyStore, recover: async () => true, ask: async () => S.bytesToHex(r.dev.kDev) });
  await r.ble.ensureAuthenticated();
  assert.deepEqual(await sent(r), ['sent']);
});

test('a key that was removed from this browser is asked for again', async () => {
  const r = await connected();
  r.keyStore.forget(NAME);
  r.pass(55 * 60);
  assert.deepEqual(await sent(r), ['sent'], 'as long as the session runs, it is used');
  r.pass(HOUR);
  await assert.rejects(r.ble.writeConfig(CONFIG), e => ctx.OD.isAuthError(e));
  await assert.rejects(r.ble.ensureAuthenticated(), /key required/);
  assert.equal(r.asked, 1);
});

test('two presses share one login; the second is told that an upload is running', async () => {
  const r = await connected();
  r.pass(HOUR + 10);
  const [a, b] = await Promise.all([send(r), send(r)]);
  assert.deepEqual(a.results, ['sent']);
  assert.deepEqual(b.results, []);
  assert.equal(b.thrown, 'Direct write already in progress');
  assert.equal(r.logins(), 1);
});

test('a connection that drops during the login ends the upload once', async () => {
  const r = await connected();
  r.beforeFrame = op => {
    if (op === 0x70) r.dev.session = null;
    if (op === 0x56) { r.beforeFrame = null; r.drop(); }
  };
  assert.deepEqual(await sent(r), ['the display ended the session']);
  assert.equal(r.ble.directWriteState, null);
  assert.equal(r.drops, 1);
  await r.back;
  assert.deepEqual(await sent(r), ['sent']);
});

test('a login that is due comes before the storage of the display is looked up', async () => {
  const r = await connected();
  storage(r, () => NO_STORES);
  r.pass(HOUR + 10);
  assert.ok(await r.ble.stores.discover());
  assert.deepEqual(r.sent, [...LOGIN, 0x46, 0x58]);
  assert.ok(r.ble.stores.discovery, 'the result belongs to the new session');
});

test('no login where none is needed: an unclaimed display, and firmware 2.x', async () => {
  const open = await connected({});
  assert.equal(open.state, 'open');
  assert.deepEqual(await sent(open), ['sent']);
  assert.deepEqual(open.sent, PICTURE);
  const old = await connected({ fw: [2, 27, 0] });
  old.ble.attachSec2(null);
  assert.deepEqual(await sent(old), ['sent']);
  assert.deepEqual(old.sent, PICTURE);
});
