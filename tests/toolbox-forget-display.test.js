// The Toolbox opened with the code or the link of one display lists only that display. "Set up another
// device" is about the next one: the name, the address and the tracker code of the one before do not
// count for it. Copied links are for everybody: they name no display. Runs the complete page; the
// Bluetooth library is a stand-in.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { loadPage } = require('./helpers/page-dom.js');

const TOOLBOX = path.join(__dirname, '..', 'httpdocs', 'firmware', 'toolbox');
const fetch = async file => {
  const text = fs.readFileSync(path.join(TOOLBOX, String(file).replace('https://opendisplay.org/firmware/toolbox/', '')), 'utf8');
  return { ok: true, text: async () => text, json: async () => JSON.parse(text) };
};
/** The Bluetooth library: new displays. `radio.lists` has the names each list was limited to; the user takes `radio.next`. */
const LIBRARY = `OpenDisplayBLE = class {
  static isAuthError() { return false; }
  constructor(handlers) { Object.assign(this, handlers, { isConnected: false, device: null }); }
  async connect(names) { radio.lists.push(names); this.device = { id: radio.next, name: radio.next }; this.isConnected = true; this.onConnect(); }
  async disconnect() { if (this.isConnected) await null; this.isConnected = false; this.onDisconnect(); }
  async untilAnswering() {}
  async readIdent() { return Uint8Array.of(0, 0x46, 9, 1, 0, 1); }
  async readActionInfo() { return Uint8Array.of(0xFF, 0x4C); }
  async readFirmwareVersion(done) { done({ major: 3, minor: 4, patch: 0 }); }
  readConfig(done) { done(null, Object.assign(new Error('nothing stored'), { noConfig: true })); }
  async writeConfig(bytes) { radio.written = Uint8Array.from(bytes); }
  async reboot() { this.isConnected = false; this.onDisconnect(); }
  async delay() {}
}; ensureAuthenticatedOnConnect = async () => {}; tbAskMigration = async () => ({ ok: true });`;
const HARDWARE = '&driver=ee04&display=ep75-800x480&power=battery-2000';

async function toolbox(search) {
  const radio = { next: 'OD111111', lists: [], written: null }, copied = [];
  const location = new URL('https://opendisplay.org/firmware/toolbox/index.html' + search);
  const visit = (state, title, url) => { if (url) location.href = String(url); };
  const page = await loadPage('firmware/toolbox/index.html', { globals: { fetch, radio, location, history: { replaceState: visit, pushState: visit }, scrollTo() {},
    MutationObserver: class { observe() {} }, navigator: { userAgent: 'node', clipboard: { writeText: async text => { copied.push(text); } },
      bluetooth: { getAvailability: async () => true, addEventListener() {}, requestDevice() {} } } } });
  const settled = async () => { for (let i = 0; i < 20; i++) await page.settled(); };
  await settled();
  // A selector with several steps, which the stand-in DOM does not know.
  page.run("document.querySelector = steps => steps.split(' ').reduce((at, step) => at && at.querySelector(step), document.body)");
  page.run(LIBRARY);
  const t = {
    page, radio, location, copied, settled,
    screen: () => page.run('tbScreen'),
    /** What is in the address besides ?mode=. */
    address: () => String(new URLSearchParams([...location.searchParams].filter(([name]) => name !== 'mode'))),
    async press(id) { assert.equal(page.$('#' + id).disabled, false, id); page.$('#' + id).click(); await settled(); },
    type(id, text) { page.$('#' + id).value = text; page.$('#' + id).fire('input'); },
    /** Connects a new display and sets it up; `asks`: the page asks for its hardware first. */
    async setUp(name, asks) {
      radio.next = name;
      await t.press('tbStartBleBtn');
      assert.equal(t.screen(), asks ? 'device' : 'settings', name);
      if (asks) {
        for (const [id, value] of [['driverBoardSelect', 'ee04'], ['displaySelect', 'ep75-800x480'], ['powerSelect', 'battery-2000']]) {
          page.$('#' + id).value = value; page.$('#' + id).fire('change'); await settled();
        }
        await t.press('tbPartsContinueBtn');
      }
      await t.press('simpleAutoInstallBtn');
      assert.equal(t.screen(), 'done');
    }
  };
  return t;
}
const listed = async search => { const t = await toolbox(search); await t.press('tbStartBleBtn'); return t.radio.lists; };

test('"Set up another device" lists all displays again, also after the page is loaded again', async () => {
  // The code on the screen of a display, and the other links that name one. Its hardware is not that of the next one either.
  for (const link of ['?device=OD111111&setup=OD111111' + HARDWARE, '?setup=OD111111&kind=reset&newer=1',
    '?mode=setup&device=OD111111', '?mode=setup&filter=OD111111', '?mode=setup&prefix=OD111111']) {
    const t = await toolbox(link);
    await t.setUp('OD111111', !link.includes('driver'));
    await t.press('tbDoneAgainBtn');
    assert.equal(t.screen(), 'start');
    assert.equal(t.address(), '', link);
    await t.setUp('OD222222', true);
    assert.deepEqual(t.radio.lists, ['OD111111', 'OD'], link);
    assert.deepEqual(await listed(t.location.search), ['OD'], link);
  }
});

test('the page asks for the hardware of the next display, also when the link to the setup was copied', async () => {
  const t = await toolbox('?device=OD111111&setup=OD111111' + HARDWARE);
  await t.setUp('OD111111', false);
  await t.press('shareSimpleConfigBtn');
  assert.equal('&' + t.address(), HARDWARE);
  await t.press('tbDoneAgainBtn');
  assert.equal(t.address(), '', 'nor does it come back when the page is loaded again');
  await t.setUp('OD222222', true);
});

test('a link that names only the hardware is for more than one display: it stays', async () => {
  const t = await toolbox('?' + HARDWARE.slice(1));
  await t.setUp('OD111111', false);
  await t.press('tbDoneAgainBtn');
  await t.setUp('OD222222', false);
  assert.equal('&' + t.address(), HARDWARE);
});

test('copied links name no display', async () => {
  const names = 'device=OD111111&setup=OD111111&kind=reset&newer=1&filter=OD111111&prefix=OD111111';
  const t = await toolbox('?' + names + HARDWARE);
  await t.press('shareSimpleConfigBtn');
  assert.equal(new URL(t.copied[0]).search, '?' + HARDWARE.slice(1));
  assert.deepEqual(await listed(new URL(t.copied[0]).search), ['OD']);

  const e = await toolbox('?mode=edit&' + names + HARDWARE);
  await e.press('shareConfigBtn');
  assert.deepEqual([...new URL(e.copied[0]).searchParams.keys()], ['config']);
});

test('a key in the link is for one display: it leaves the address, and the next display does not get it', async () => {
  const key = '0123456789abcdef0123456789abcdef';
  for (const name of ['key', 'k', 'enc', 'encryption_key', 'encryptionKey', 'password', 'pw']) {
    const t = await toolbox('?device=OD111111&' + name + '=' + key + HARDWARE);
    assert.equal(t.location.href.includes(key), false, name);
    assert.equal(t.page.run('getEncryptionKeyFromUrl()'), key);
    await t.setUp('OD111111', false);
    await t.press('shareSimpleConfigBtn');
    assert.equal(t.copied[0].includes(key), false, name);
    await t.press('tbDoneAgainBtn');
    assert.equal(t.page.run('getEncryptionKeyFromUrl()') || '', '', name);
  }
});

test('the tracker code is for one display, the Wi-Fi for all; a line names both while the options are closed', async () => {
  const code = 'ODFM1.' + Buffer.from([1, 10, 0, 0, 0, 0, 0, 0, ...new Array(32).fill(0xA1), ...new Array(20).fill(0xB2), 4, ...Buffer.from('Keys')]).toString('base64url');
  const t = await toolbox('');
  const summary = () => t.page.$('#configOptionsSummary').textContent, hint = () => t.page.$('#findMyProvisionHint').textContent;
  const empty = hint();
  t.type('findMyProvisionInput', code);
  assert.equal(summary(), 'No encryption, Tracker');
  assert.match(hint(), /^Ready: "Keys"/);
  t.type('findMyProvisionInput', '');
  assert.equal(summary(), 'No encryption');

  t.type('findMyProvisionInput', code);
  t.type('wifiSsidInput', 'HomeNet');
  await t.setUp('OD111111', true);
  const tracker = Buffer.alloc(32, 0xA1);
  assert.ok(Buffer.from(t.radio.written).includes(tracker));
  await t.press('tbDoneAgainBtn');
  assert.deepEqual([t.page.$('#findMyProvisionInput').value, hint(), summary()], ['', empty, 'No encryption']);
  assert.equal(t.page.$('#wifiSsidInput').value, 'HomeNet');
  await t.setUp('OD222222', true);
  assert.equal(Buffer.from(t.radio.written).includes(tracker), false);
});
