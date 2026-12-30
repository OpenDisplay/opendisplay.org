// A link can carry the key of its display (?device=…&key=…). The key is for this display only: any
// other one that is connected in the same visit is asked for its own. Runs the complete pages with
// the real library; the displays are the simulated ones of the SEC2 tests.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const S = require('../httpdocs/js/od-sec2.js');
const { RefDevice } = require('./helpers/sec2-refdevice.js');
const { loadPage } = require('./helpers/page-dom.js');

const TOOLBOX = path.join(__dirname, '..', 'httpdocs', 'firmware', 'toolbox');
const fetch = async file => {
  const text = fs.readFileSync(path.join(TOOLBOX, path.basename(file)), 'utf8');
  return { ok: true, text: async () => text, json: async () => JSON.parse(text) };
};
const SPEED = 50;   // the fixed waits of the pages and their library, divided by this
// The file of each page, where it says which display is connected, and how it asks for a key.
const PAGES = {
  'the Toolbox': ['firmware/toolbox/index.html', '#editorDeviceName', /^This display is claimed Enter its key to continue\./],
  'the BLE Tester': ['firmware/display/index.html', '#connName', /^This display is claimed\. Enter its key/]
};
const KEY_A = 'a1'.repeat(16), KEY_B = 'b2'.repeat(16);
const LINK_A = '?device=OD11111A&key=' + KEY_A;
const a = () => claimed('OD11111A', KEY_A), b = () => claimed('OD22222B', KEY_B);

/** A claimed display. */
const claimed = (name, key, uid = name.slice(2)) => display(name, new RefDevice({ uid: S.hexToBytes(uid.padStart(16, '0')), kDev: S.hexToBytes(key) }), key);
/** A display with firmware 2.x that wants a key, and refuses every one. */
function old(name) {
  const answers = { 0x43: [0x00, 0x43, 2, 7, 0, 0], 0x40: [0x00, 0x40, 0xfe], 0x50: [0x00, 0x50, 0x01] };
  const firmware = { logins: 0, disconnect() {}, async receive(f) { if (f[1] === 0x50) this.logins++; return answers[f[1]] ? [answers[f[1]]] : []; } };
  return display(name, firmware, null);
}
/** A display that wants no key: not claimed, or with firmware 2.x. It is done when its settings were read. */
function withoutKey(name, firmware) {
  const d = display(name, firmware, null), receive = firmware.receive.bind(firmware);
  let read = false;
  firmware.receive = async f => { read ||= f[1] === 0x40; return f[1] === 0x40 ? [[0xff, 0x40, 0, 0]] : receive(f); };
  return Object.assign(d, { done: () => read });
}
/** Each as Web Bluetooth shows it. */
function display(name, firmware, key) {
  const on = {};
  const send = async data => {
    for (const reply of await firmware.receive(Uint8Array.from(data))) {
      characteristic.value = new DataView(Uint8Array.from(reply).buffer);
      on.answer?.({ target: characteristic });
    }
  };
  const characteristic = { properties: { writeWithoutResponse: true }, writeValueWithResponse: send, writeValueWithoutResponse: send,
    startNotifications: async () => {}, addEventListener(type, handler) { on.answer = handler; }, removeEventListener() {} };
  const gatt = { connected: false, async connect() { gatt.connected = true; return gatt; },
    disconnect() { gatt.connected = false; firmware.disconnect(); on.lost?.(); },
    getPrimaryService: async () => ({ getCharacteristic: async () => characteristic }) };
  return { id: 'id of ' + name, name, key, firmware, gatt, addEventListener(type, handler) { on.lost = handler; }, removeEventListener() { on.lost = null; } };
}

/** One of the pages, opened with a link. Whoever is asked for a key types the one of the chosen display, or nothing when it has none. */
async function open(page, link) {
  const [file, shown] = PAGES[page], asked = [];
  let chosen = null;
  const answer = text => { asked.push(text); return chosen.key; };
  const p = await loadPage(file, { search: link, globals: {
    fetch, performance, setTimeout: (done, ms) => setTimeout(done, ms / SPEED), clearTimeout, history: { state: null, replaceState() {}, pushState() {} },
    prompt: answer, confirm: text => { asked.push(text); return true; },
    navigator: { userAgent: 'node', locks: { request: (_, use) => use() }, storage: { persisted: async () => true },
      bluetooth: { getAvailability: async () => true, addEventListener() {}, requestDevice: async () => chosen } } } });
  const typeInto = dialog => () => {
    const key = answer(dialog.querySelectorAll('h2,p').map(e => e.textContent).filter(Boolean).join(' '));
    if (key) dialog.querySelector('input').value = key;
    const buttons = dialog.querySelectorAll('button');
    setImmediate(() => (key ? buttons.find(b => b.classList.contains('bt-btn--primary')) : buttons[0]).click());
  };
  // The stand-in page has no storage panel, and this is not about it.
  p.run('globalThis.OpenDisplayStoreManager = class { connect() {} disconnect() {} onBusyChange() {} }');
  const make = p.run('document').createElement;
  p.run('document').createElement = tag => { const e = make(tag); if (tag === 'dialog') Object.assign(e, { showModal: typeInto(e), close() {} }); return e; };
  if (page === 'the Toolbox') {
    const dialog = p.$('#tbKeyDialog');   // its question for firmware 2.x
    Object.assign(dialog, { showModal: typeInto(dialog), close() {} });
    p.$('#tbKeyInput').focus = () => {};
    p.run("setMode('edit')");
  }
  const until = async (what, done) => {
    for (let i = 0; i < 600 && !done(); i++) await new Promise(next => setTimeout(next, 5));
    assert.ok(done(), 'not ' + what + '; log:\n' + p.$('#logDisplay').children.slice(-15).map(e => e.textContent).join('\n'));
  };
  return {
    p,
    /** Connects a display and unlocks it (firmware 2.x: up to the first question). Returns what the page asked. */
    async connect(d) {
      if (chosen) { p.$('#connectbutton').click(); await until('disconnected', () => !chosen.gatt.connected); }
      asked.length = 0;
      chosen = d;
      p.$('#connectbutton').click();
      await until('unlocked', () => (!d.name || p.$(shown).textContent === d.name) && (d.done ? d.done() : d.key ? d.firmware.session : asked.length));
      return [...asked];
    },
    /** The backup that the page offers for a display. */
    backup: name => p.run('new OpenDisplayKeyStore.KeyStore({ storage: localStorage })').exportText(name)
  };
}
for (const [page, [, , asksForKey]] of Object.entries(PAGES)) {
  test(`${page}: the key of a link is used for the display that the link names, and for no other`, async () => {
    for (const [link, ...order] of [[LINK_A, a(), b()], [LINK_A, b(), a()], [LINK_A.replace('device', 'filter'), b(), a()], [LINK_A.replace('device', 'prefix'), b(), a()]]) {
      const v = await open(page, link);
      for (const d of order) {
        const asked = await v.connect(d);
        if (d.key === KEY_A) assert.deepEqual(asked, []);
        else { assert.equal(asked.length, 1, asked.join(' | ')); assert.match(asked[0], asksForKey); }
      }
      assert.match(v.backup('OD22222B'), new RegExp(KEY_B));
      assert.doesNotMatch(v.backup('OD22222B'), new RegExp(KEY_A));
    }
  });

  test(`${page}: the key of a link that names no display is for the first one that is connected`, async () => {
    for (const link of ['?key=' + KEY_A, '?device=OD&key=' + KEY_A]) {
      for (const first of [a(), claimed('XY33333C', KEY_A)]) {   // a display can have a name of its own
        const v = await open(page, link);
        assert.deepEqual(await v.connect(first), []);
        assert.match((await v.connect(b()))[0], asksForKey);
        assert.doesNotMatch(v.backup('OD22222B'), new RegExp(KEY_A));
      }
    }
  });

  test(`${page}: the first display keeps the key of such a link also when it needs none`, async () => {
    const unclaimed = withoutKey('OD33333C', new RefDevice({ uid: S.hexToBytes('33333c'.padStart(16, '0')) }));
    const v = await open(page, '?key=' + KEY_A);
    assert.deepEqual(await v.connect(unclaimed), []);
    assert.match((await v.connect(b()))[0], asksForKey);
    assert.doesNotMatch(v.backup('OD22222B'), new RegExp(KEY_A));
  });

  test(`${page}: a link that names several displays does not say which one the key is for`, async () => {
    const v = await open(page, LINK_A.replace('OD11111A', 'OD11111A,OD22222B'));
    for (const d of [a(), b()]) assert.match((await v.connect(d))[0], asksForKey);
    assert.doesNotMatch(v.backup('OD22222B'), new RegExp(KEY_A));
  });

  test(`${page}: a display whose name only begins in the same way does not get the key`, async () => {
    const v = await open(page, '?device=OD1&key=' + KEY_A);
    assert.deepEqual(await v.connect(claimed('OD1', KEY_A, '1')), []);
    assert.match((await v.connect(claimed('OD12', KEY_B, '2')))[0], asksForKey);

    const w = await open(page, '?device=OD1&key=' + KEY_A);
    assert.match((await w.connect(claimed('OD12', KEY_B, '2')))[0], asksForKey);
    assert.deepEqual(await w.connect(claimed('OD1', KEY_A, '1')), []);
  });

  test(`${page}: a display with firmware 2.x is not tried with the key of another one either`, async () => {
    const v = await open(page, LINK_A), other = old('OD22222B'), named = old('OD11111A');
    await v.connect(other);
    assert.equal(other.firmware.logins, 0);
    await v.connect(named);
    assert.ok(named.firmware.logins > 0);
  });
}

test('the BLE Tester asks once for the key of a display whose name the browser does not know', async () => {
  for (const link of ['', LINK_A, LINK_A.replace('OD11111A', 'OD11111A,OD22222B')]) {
    const v = await open('the BLE Tester', link), d = old(null);
    assert.equal((await v.connect(d)).length, 1, link);
    assert.equal(d.firmware.logins, 0, link);
  }
  // It can be the first one that is connected as well: the key is for it then, also when it needs none.
  for (const first of [old(null), withoutKey(null, old(null).firmware)]) {
    const v = await open('the BLE Tester', '?key=' + KEY_A);
    await v.connect(first);
    assert.equal(first.firmware.logins > 0, !first.done);
    assert.equal((await v.connect(b())).length, 1);
    assert.doesNotMatch(v.backup('OD22222B'), new RegExp(KEY_A));
  }
});

test('the BLE Tester keeps the key that was typed for a display with firmware 2.x', async () => {
  const v = await open('the BLE Tester', ''), d = old('OD22222B'), locked = d.firmware.receive;
  let login = false, read = false;
  Object.assign(d, { key: KEY_B, done: () => read });
  // The login itself is not what this is about: any key is right, and an encrypted command only ends with 0xee.
  Object.assign(v.p.run('OpenDisplayBLE').prototype, { encryptCommand: async bytes => Uint8Array.of(...bytes, 0xee),
    async authenticate() { this.encryptionSession.authenticated = login = true; } });
  Object.assign(d.firmware, { disconnect() { login = read = false; }, async receive(f) {
    if (f[1] !== 0x40 || !login || f.at(-1) !== 0xee) return locked.call(this, f);
    read = true;
    return [[0xff, 0x40, 0, 0]];   // nothing stored
  } });
  assert.equal((await v.connect(d)).length, 1);
  assert.deepEqual(await v.connect(d), []);
});

test('the BLE Tester hands the key on to the Toolbox and the slideshow page only with the display it is for', async () => {
  let v;
  const link = filter => {
    if (filter) { v.p.$('#namePrefix').value = filter; v.p.run('updateToolboxLink()'); }
    const toolbox = new URL(v.p.$('#toolboxLink').href);
    assert.equal(v.p.$('#slideshowLink').href, '../slideshow/index.html' + toolbox.search);
    return Object.fromEntries(toolbox.searchParams);
  };
  v = await open('the BLE Tester', '?key=' + KEY_A);
  assert.deepEqual([link(), link('OD22222B')], [{}, { device: 'OD22222B' }], 'no display is connected yet');
  await v.connect(a());
  assert.deepEqual(link(), { device: 'OD11111A', key: KEY_A.toUpperCase() });

  v = await open('the BLE Tester', '?key=' + KEY_A);
  await v.connect(withoutKey(null, old(null).firmware));
  assert.deepEqual(link('OD22222B'), { device: 'OD22222B' }, 'the display that has the key is connected without a name');

  v = await open('the BLE Tester', LINK_A.replace('OD11111A', 'OD11111A,OD22222B'));
  assert.deepEqual(link(), { device: 'OD11111A,OD22222B' }, 'it may be for either');

  v = await open('the BLE Tester', LINK_A);
  assert.deepEqual(link('OD22222B'), { device: 'OD22222B' });
  assert.deepEqual(link('OD11111A'), { device: 'OD11111A', key: KEY_A.toUpperCase() });
  await v.connect(b());
  assert.deepEqual(link(), { device: 'OD22222B' });
  await v.connect(a());
  assert.deepEqual(link(), { device: 'OD11111A', key: KEY_A.toUpperCase() });
});
