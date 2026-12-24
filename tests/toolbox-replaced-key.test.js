// "Replace the key" under Security: a claimed display takes only settings with its present key, so
// the settings on the page get the new one and can be written at once. Runs the complete page with
// the real library; the display is the simulated one of the SEC2 tests.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const S = require('../httpdocs/js/od-sec2.js');
const P = require('../httpdocs/js/od-sec2-policy.js');
const { RefDevice } = require('./helpers/sec2-refdevice.js');
const { loadPage } = require('./helpers/page-dom.js');

const TOOLBOX = path.join(__dirname, '..', 'httpdocs', 'firmware', 'toolbox');
const fetch = async file => {
  const text = fs.readFileSync(path.join(TOOLBOX, path.basename(file)), 'utf8');
  return { ok: true, text: async () => text, json: async () => JSON.parse(text) };
};
const SPEED = 50;   // the fixed waits of the page and its library, divided by this
const NAME = 'OD1A2B3C', KEY = '42'.repeat(16), OTHER = '99'.repeat(16);
const packet = type => ({ number: 0, type, body: new Uint8Array(P.LEGACY_SIZES[type]) });

/** A display claimed with KEY, as Web Bluetooth shows it. All have the same name. */
function claimed(uid) {
  const dev = new RefDevice({ uid: S.hexToBytes(uid), kDev: S.hexToBytes(KEY), config: P.buildBlob([packet(0x01), packet(0x04), packet(0x27)]) });
  const listeners = {};
  const send = async data => {
    dev.heard = (dev.heard || 0) + 1;
    const key = dev.kDev, replies = await dev.receive(Uint8Array.from(data));
    if (dev._teardownAfterReply) { dev._teardownAfterReply = false; dev.session = null; }
    if (dev.silent && dev.kDev !== key) return;   // it has its new key, and the answer is lost
    for (const reply of replies) { characteristic.value = new DataView(Uint8Array.from(reply).buffer); listeners.answer({ target: characteristic }); }
  };
  const characteristic = { properties: { writeWithoutResponse: true }, writeValueWithResponse: send, writeValueWithoutResponse: send,
    startNotifications: async () => {}, addEventListener(type, handler) { listeners.answer = handler; }, removeEventListener() {} };
  const gatt = { connected: false, async connect() { gatt.connected = true; return gatt; },
    disconnect() { gatt.connected = false; dev.disconnect(); listeners.lost(); },
    getPrimaryService: async () => ({ getCharacteristic: async () => characteristic }) };
  dev.bluetooth = { id: uid, name: NAME, gatt, addEventListener(type, handler) { listeners.lost = handler; }, removeEventListener() {} };
  return dev;
}

/** The settings page connected to a claimed display. This browser has its key. */
async function openEditor() {
  const dialogs = [], said = [];
  const page = await loadPage('firmware/toolbox/index.html', {
    saved: { 'opendisplay.deviceKeys': JSON.stringify({ [NAME]: KEY }) },
    globals: { fetch, dialogs, said, performance, setTimeout: (done, ms) => setTimeout(done, ms / SPEED), clearTimeout, history: { replaceState() {}, pushState() {} },
      navigator: { userAgent: 'node', locks: { request: (_, use) => use() }, storage: { persisted: async () => true },
        bluetooth: { getAvailability: async () => true, addEventListener() {}, requestDevice: async () => e.dev.bluetooth } } } });
  page.run(`{ const make = document.createElement, flash = tbFlash;
    document.createElement = tag => Object.assign(make(tag), tag === 'dialog' && { showModal() { dialogs.push(this); }, close() {} });
    tbFlash = (text, kind) => { said.push(text); flash(text, kind); }; }`);
  const text = id => page.$('#' + id).textContent;
  const until = async (what, done) => {
    for (let i = 0; i < 400 && !done(); i++) await new Promise(next => setTimeout(next, 5));
    assert.ok(done(), 'not ' + what + '; log:\n' + page.$('#logDisplay').children.slice(-15).map(e => e.textContent).join('\n'));
  };
  const field = name => page.$$('input').find(i => i.id.endsWith('-' + name));
  const e = {
    page, dev: claimed('0102030405060708'), field, text,
    /** Connects. It is done when the page has not sent anything for a while: its status line can still be an old one. */
    async connect(says) {
      let quiet = 0, heard = 0;
      page.$('#connectbutton').click();
      await until(says, () => {
        quiet = e.dev.heard === heard ? quiet + 1 : 0;
        heard = e.dev.heard;
        return quiet > 20 && e.dev.session && text('statusText').startsWith(says);
      });
    },
    async disconnect() { page.$('#connectbutton').click(); await until('disconnected', () => text('connectbutton') === 'Connect'); },
    change(name, value) { field(name).value = value; field(name).fire('input'); field(name).fire('change'); },
    /** Connects to another display, or to the same one again. */
    async next(dev, says) { await e.disconnect(); e.dev = dev; await e.connect(says); },
    async replaceKey(says = 'Key replaced.') {
      const security = page.$('#tbSecurityBtn');
      said.length = 0;
      security.click();
      await until('asked', () => {
        if (said.length) { said.length = 0; security.click(); }   // it was still busy with reading
        return dialogs.length;
      });
      dialogs.pop().querySelectorAll('button').find(b => b.textContent === 'Replace the key').click();
      await until('replaced', () => said.some(text => text.startsWith(says)));
    },
    /** The keys that the notices about a new key offer to save, one text for each of so many notices. */
    async backups(count) {
      const buttons = () => page.$$('button').filter(b => b.textContent === 'Back up this key');
      await until(count + ' notices', () => buttons().length === count);
      return buttons().map(b => { b.click(); return dialogs.pop().querySelector('pre').textContent.toLowerCase().match(/\b[0-9a-f]{32}\b/g).join(); });
    },
    writeButton() { const b = page.$('#editorWriteBtn'); return b.disabled ? 'off' : b.textContent; },
    /** Presses the button; what the page says when it did not work, otherwise ''. */
    async write() {
      said.length = 0;
      page.$('#editorWriteBtn').click();
      await until('done', () => ['Written', 'Failed'].includes(text('editorWriteBtn')));
      return said.join();
    },
    key: (dev = e.dev) => S.bytesToHex(dev.kDev),
    /** The seconds of deep sleep the display has stored. */
    sleep: () => S.readU16le(P.walk(e.dev.config).packets.find(p => p.type === 0x04).body, 18)
  };
  page.run("setMode('edit')");
  await e.connect('Configuration read from the device.');
  return e;
}

test('settings can be written right after the key was replaced', async () => {
  const e = await openEditor();
  await e.replaceKey();
  assert.notEqual(e.key(), KEY);
  assert.equal(e.field('encryption_key').value.toLowerCase(), e.key());
  assert.equal(e.writeButton(), 'off', 'the new key is not an unsaved change');
  e.change('deep_sleep_time_seconds', '3600');
  assert.equal(e.writeButton(), 'Write 1 change');
  assert.equal(await e.write(), '');
  assert.deepEqual([e.sleep(), e.field('encryption_key').value.toLowerCase()], [3600, e.key()]);
});

test('changes that wait to be written stay, also when a key from firmware 2.x is replaced on connecting', async () => {
  const byHand = async e => e.replaceKey();
  const onConnect = e => { e.dev.origin = 'LEGACY'; return e.next(e.dev, 'Connected. Write your configuration'); };
  for (const replace of [byHand, onConnect]) {
    const e = await openEditor();
    e.change('deep_sleep_time_seconds', '3600');
    await replace(e);
    assert.notEqual(e.key(), KEY);
    assert.equal(e.writeButton(), 'Write 1 change');
    assert.equal(await e.write(), '');
    assert.equal(e.sleep(), 3600);
  }
});

test('a field that needs fixing stays marked', async () => {
  const e = await openEditor();
  e.change('deep_sleep_time_seconds', '70000');
  await e.replaceKey();
  assert.ok(e.field('deep_sleep_time_seconds').closest('.tb-field').classList.contains('is-invalid'));
});

test('the old key is also replaced when somebody typed it with 0x', async () => {
  const e = await openEditor();
  e.change('encryption_key', '0x' + KEY);
  e.change('deep_sleep_time_seconds', '3600');
  await e.replaceKey();
  assert.equal(e.writeButton(), 'Write 1 change');
  assert.equal(await e.write(), '');
});

test('the settings of another display stay as they are, also when it has the same key', async () => {
  const e = await openEditor(), first = e.dev;
  e.change('deep_sleep_time_seconds', '3600');
  await e.next(claimed('1112131415161718'), 'Connected. Write your configuration');
  await e.replaceKey();
  assert.equal(e.field('encryption_key').value.toLowerCase(), KEY);
  await e.next(first, 'Connected. Write your configuration');
  assert.equal(await e.write(), '');
  assert.equal(e.sleep(), 3600);
});

test('the notice after a key from firmware 2.x was replaced offers the present key of its display, and no other', async () => {
  const e = await openEditor(), first = e.dev, second = claimed('1112131415161718');
  first.origin = second.origin = 'LEGACY';
  await e.next(first, 'Configuration read from the device.');
  assert.deepEqual(await e.backups(1), [e.key()]);
  e.page.run(`new OpenDisplayKeyStore.KeyStore({ storage: localStorage }).addCandidate('${NAME}', '${OTHER}')`);
  await e.replaceKey();
  assert.deepEqual(await e.backups(1), [e.key()]);
  await e.next(second, 'Configuration read from the device.');
  assert.deepEqual(await e.backups(2), [e.key(first), e.key(second)]);
  await e.replaceKey();
  assert.deepEqual(await e.backups(2), [e.key(first), e.key(second)]);
});

test('that notice goes when nobody knows whether the display took yet another key', async () => {
  const e = await openEditor();
  e.dev.origin = 'LEGACY';
  await e.next(e.dev, 'Configuration read from the device.');
  assert.deepEqual(await e.backups(1), [e.key()]);
  e.dev.silent = true;
  await e.replaceKey('This display still uses the key');
  await e.backups(0);
});

test('any other key in the settings is still refused', async () => {
  const e = await openEditor();
  e.change('encryption_key', OTHER);
  await e.replaceKey();
  assert.equal(e.field('encryption_key').value, OTHER);
  assert.match(await e.write(), /a different key/);
  assert.equal(e.dev.writes, undefined);
});

test('the key shown after a claim follows', async () => {
  const e = await openEditor();
  const shown = () => e.text('tbDoneKeyValue').toLowerCase();
  await e.replaceKey();
  assert.equal(shown(), '', 'it shows none without a claim');
  e.page.run(`tbOnClaimed('${NAME}', '${e.key()}')`);
  await e.replaceKey();
  assert.equal(shown(), e.key());
});

test('it stays when another display that had the same key gets a new one', async () => {
  const e = await openEditor();
  e.page.run(`tbOnClaimed('${NAME}', '${KEY}')`);
  await e.next(claimed('1112131415161718'), 'Configuration read from the device.');
  await e.replaceKey();
  assert.notEqual(e.key(), KEY);
  assert.equal(e.text('tbDoneKeyValue').toLowerCase(), KEY);
});
