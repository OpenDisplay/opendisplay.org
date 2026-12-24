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

/** The settings page connected to a claimed display. This browser has its key. */
async function openEditor() {
  const dev = new RefDevice({ uid: S.hexToBytes('0102030405060708'), kDev: S.hexToBytes(KEY),
    config: P.buildBlob([packet(0x01), packet(0x04), packet(0x27)]) });
  const listeners = {}, dialogs = [], said = [];
  const send = async data => {
    const replies = await dev.receive(Uint8Array.from(data));
    if (dev._teardownAfterReply) { dev._teardownAfterReply = false; dev.session = null; }
    for (const reply of replies) { characteristic.value = new DataView(Uint8Array.from(reply).buffer); listeners.answer({ target: characteristic }); }
  };
  const characteristic = { properties: { writeWithoutResponse: true }, writeValueWithResponse: send, writeValueWithoutResponse: send,
    startNotifications: async () => {}, addEventListener(type, handler) { listeners.answer = handler; }, removeEventListener() {} };
  const gatt = { connected: false, async connect() { gatt.connected = true; return gatt; },
    disconnect() { gatt.connected = false; dev.disconnect(); listeners.lost(); },
    getPrimaryService: async () => ({ getCharacteristic: async () => characteristic }) };
  const display = { id: 'a', name: NAME, gatt, addEventListener(type, handler) { listeners.lost = handler; }, removeEventListener() {} };
  const page = await loadPage('firmware/toolbox/index.html', {
    saved: { 'opendisplay.deviceKeys': JSON.stringify({ [NAME]: KEY }) },
    globals: { fetch, dialogs, said, performance, setTimeout: (done, ms) => setTimeout(done, ms / SPEED), clearTimeout, history: { replaceState() {}, pushState() {} },
      navigator: { userAgent: 'node', locks: { request: (_, use) => use() }, storage: { persisted: async () => true },
        bluetooth: { getAvailability: async () => true, addEventListener() {}, requestDevice: async () => display } } } });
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
    page, dev, field, text,
    async connect(says) { page.$('#connectbutton').click(); await until(says, () => text('statusText').startsWith(says)); },
    async disconnect() { page.$('#connectbutton').click(); await until('disconnected', () => text('connectbutton') === 'Connect'); },
    change(name, value) { field(name).value = value; field(name).fire('input'); field(name).fire('change'); },
    async replaceKey() {
      const security = page.$('#tbSecurityBtn');
      said.length = 0;
      security.click();
      await until('asked', () => {
        if (said.length) { said.length = 0; security.click(); }   // it was still busy with reading
        return dialogs.length;
      });
      dialogs.pop().querySelectorAll('button').find(b => b.textContent === 'Replace the key').click();
      await until('replaced', () => said.includes('Key replaced.'));
    },
    /** What the button in the notice about a new key offers to save. */
    backup() {
      page.$$('button').find(b => b.textContent === 'Back up this key').click();
      return dialogs.pop().querySelector('pre').textContent.toLowerCase();
    },
    writeButton() { const b = page.$('#editorWriteBtn'); return b.disabled ? 'off' : b.textContent; },
    /** Presses the button; what the page says when it did not work, otherwise ''. */
    async write() {
      said.length = 0;
      page.$('#editorWriteBtn').click();
      await until('done', () => ['Written', 'Failed'].includes(text('editorWriteBtn')));
      return said.join();
    },
    key: () => S.bytesToHex(dev.kDev),
    /** The seconds of deep sleep the display has stored. */
    sleep: () => S.readU16le(P.walk(dev.config).packets.find(p => p.type === 0x04).body, 18)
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
  const onConnect = async e => { await e.disconnect(); e.dev.origin = 'LEGACY'; await e.connect('Connected. Write your configuration'); };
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

test('the notice after a key from firmware 2.x was replaced offers the present key', async () => {
  const e = await openEditor();
  await e.disconnect();
  e.dev.origin = 'LEGACY';
  await e.connect('Configuration read from the device.');
  await e.replaceKey();
  assert.match(e.backup(), new RegExp('\\nkey: ' + e.key()));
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
