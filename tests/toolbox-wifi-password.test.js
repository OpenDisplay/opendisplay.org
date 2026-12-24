// Wi-Fi with a password, and the password was forgotten: the setup asks for it, next to its field. The
// network is not stored as an open one, which the display could never join. Runs the complete page;
// the Bluetooth library is a stand-in.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { loadPage } = require('./helpers/page-dom.js');
const P = require('../httpdocs/js/od-sec2-policy.js');

const TOOLBOX = path.join(__dirname, '..', 'httpdocs', 'firmware', 'toolbox');
const fetch = async file => {
  const text = fs.readFileSync(path.join(TOOLBOX, String(file).replace('https://opendisplay.org/firmware/toolbox/', '')), 'utf8');
  return { ok: true, text: async () => text, json: async () => JSON.parse(text) };
};
/** The Bluetooth library: one new display. */
const LIBRARY = `OpenDisplayBLE = class {
  static isAuthError() { return false; }
  constructor(handlers) { Object.assign(this, handlers, { isConnected: false, device: null }); }
  async connect() { this.device = { id: 'OD111111', name: 'OD111111' }; this.isConnected = true; this.onConnect(); }
  async disconnect() { if (this.isConnected) await null; this.isConnected = false; this.onDisconnect(); }
  async untilAnswering() {}
  async readIdent() { return Uint8Array.of(0, 0x46, 9, 1, 0, 1); }
  async readActionInfo() { return Uint8Array.of(0xFF, 0x4C); }
  async readFirmwareVersion(done) { done({ major: 3, minor: 4, patch: 0 }); }
  readConfig(done) { done(null, Object.assign(new Error('nothing stored'), { noConfig: true })); }
  async writeConfig(bytes) { radio.writes.push(Uint8Array.from(bytes)); }
  async reboot() { this.isConnected = false; this.onDisconnect(); }
  async delay() {}
}; ensureAuthenticatedOnConnect = async () => {}; tbAskMigration = async () => ({ ok: true });`;
const WAYS = { 'over Bluetooth': 'tbStartBleBtn', 'after an install over USB': 'tbStartUsbBtn' };

/** The page that sets up an EE04, with Wi-Fi switched on. `start`: how the setup began. */
async function setupPage(start) {
  const radio = { writes: [] };
  const page = await loadPage('firmware/toolbox/index.html', { globals: { fetch, radio, scrollTo() {}, MutationObserver: class { observe() {} },
    navigator: { userAgent: 'node', serial: {}, bluetooth: { getAvailability: async () => true, addEventListener() {}, requestDevice() {} } },
    history: { replaceState() {}, pushState() {} } } });
  const settled = async () => { for (let i = 0; i < 20; i++) await page.settled(); };
  await settled();
  // What these pages need beyond the stand-in DOM: prepend, focus, and a selector with several steps.
  page.$('#tbStartOptions').prepend = () => {};
  page.run("document.querySelector = steps => steps.split(' ').reduce((at, step) => at && at.querySelector(step), document.body)");
  page.run(LIBRARY);
  const t = {
    page, radio, cursor: null,
    set(id, value) { const el = page.$('#' + id); if (typeof value === 'boolean') el.checked = value; else el.value = value; el.fire('input'); el.fire('change'); },
    async press(id) { assert.equal(page.$('#' + id).disabled, false, id); page.$('#' + id).click(); await settled(); },
    screen: () => page.run('tbScreen'),
    says: () => page.$('#simpleConfigStatus').textContent,
    /** The Wi-Fi in the settings that were written last. */
    stored() {
      const { body } = P.walk(radio.writes.at(-1)).packets.find(p => p.type === P.PKT_WIFI);
      const text = (from, to) => Buffer.from(body.subarray(from, to)).toString().replace(/\0+$/, '');
      return { name: text(0, 32), password: text(32, 64), security: body[64] };
    }
  };
  for (const id of ['wifiSsidInput', 'wifiPasswordInput']) {
    const field = page.$('#' + id);   // as in a browser: only a field that can be seen takes the cursor
    field.focus = () => { if (field.closest('details').open && field.closest('section') === page.$('#simpleConfigStatus').closest('section')) t.cursor = id; };
  }
  await t.press(start);
  for (const [id, value] of [['driverBoardSelect', 'ee04'], ['displaySelect', 'ep75-800x480'], ['powerSelect', 'battery-2000']]) t.set(id, value);
  await t.press('tbPartsContinueBtn');
  if (t.screen() === 'firmware') await t.press('tbSkipInstallBtn');
  assert.equal(t.screen(), 'settings');
  t.set('wifiEnableSlider', true);
  t.set('wifiSsidInput', 'HomeNet');
  return t;
}

for (const [way, start] of Object.entries(WAYS)) test('a forgotten password is asked for, next to its field, ' + way, async () => {
  const t = await setupPage(start);
  for (const security of ['3', '4', '2']) {   // WPA2, as preset, WPA3 and WPA
    t.set('wifiEncTypeSelect', security);
    t.cursor = null;
    await t.press('simpleAutoInstallBtn');
    assert.deepEqual([t.radio.writes.length, t.screen(), t.cursor], [0, 'settings', 'wifiPasswordInput'], security);
    assert.equal(t.says(), 'Enter the Wi-Fi password, or set Security to Open in Options.');
    const options = t.page.$('#wifiPasswordInput').closest('details');
    assert.equal(options.open, true);
    assert.equal(options.closest('section'), t.page.$('#simpleConfigStatus').closest('section'), 'on the page that says it');
  }
  t.set('wifiEncTypeSelect', '3');
  t.set('wifiPasswordInput', 'secret');
  await t.press('simpleAutoInstallBtn');
  assert.equal(t.screen(), 'done');
  assert.deepEqual(t.stored(), { name: 'HomeNet', password: 'secret', security: 3 });
});

test('an open network is stored without a password when Security says so', async () => {
  const t = await setupPage(WAYS['over Bluetooth']);
  t.set('wifiEncTypeSelect', '0');
  await t.press('simpleAutoInstallBtn');
  assert.equal(t.screen(), 'done');
  assert.deepEqual(t.stored(), { name: 'HomeNet', password: '', security: 0 });
});
