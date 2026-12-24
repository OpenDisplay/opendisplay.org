// Displays that get their updates over Bluetooth, with another program than the Toolbox: BG22, nRF52811 and an
// E1001 on 3.x. The page says what is new and leads to the steps on the upgrade page; it shows no install, and
// not the page about flashing a tag for the first time. Runs the complete page; the Bluetooth library is a stand-in.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { loadPage } = require('./helpers/page-dom.js');

const FIRMWARE = path.join(__dirname, '..', 'httpdocs', 'firmware');
const read = file => fs.readFileSync(path.join(FIRMWARE, file), 'utf8');
const NEWEST = JSON.parse(read('toolbox/v3/index.json')).version;
const PARTS = [...read('upgrade-3.html').matchAll(/ id="([^"]+)"/g)].map(found => '/firmware/upgrade-3.html#' + found[1]);
const fetch = async file => {
  const text = read('toolbox/' + String(file).replace('https://opendisplay.org/firmware/toolbox/', ''));
  return { ok: true, text: async () => text, json: async () => JSON.parse(text) };
};
/** The Bluetooth library. `radio.next` is the display that the user takes from the list. */
const LIBRARY = `OpenDisplayBLE = class {
  static isAuthError() { return false; }
  constructor(handlers) { Object.assign(this, handlers, { isConnected: false, device: null }); }
  async connect() { this.device = radio.next; this.isConnected = true; this.onConnect(); }
  async disconnect() { this.isConnected = false; this.onDisconnect(); }
  async untilAnswering() {}
  async readIdent() { return Uint8Array.of(0, 0x46, 9, this.device.target, 0, 1, 0, 16, 0, 2, 0, 0); }
  async readActionInfo() { return Uint8Array.of(0xFF, 0x4C); }
  async readFirmwareVersion(done) { const [major, minor, patch] = this.device.version.split('.').map(Number); done({ major, minor, patch }); }
  readConfig(done) { done(this.device.settings, null); }
}; ensureAuthenticatedOnConnect = async () => {};`;
const TARGET = { 'm3-core-silabs': 3, 'm3-nrf': 4, 'reterminal-e1001': 1, 'reterminal-e1002': 1 };

async function toolbox() {
  const radio = { next: null }, location = new URL('https://opendisplay.org/firmware/toolbox/index.html'), left = [];
  const link = to => { const url = new URL(to, 'https://opendisplay.org/firmware/toolbox/'); return url.pathname + url.hash; };
  Object.defineProperty(location, 'href', { get: () => String(location), set: to => { left.push(link(to)); } });
  const page = await loadPage('firmware/toolbox/index.html', { globals: { fetch, radio, location, Blob, scrollTo() {},
    navigator: { userAgent: 'node', serial: {}, bluetooth: { getAvailability: async () => true, addEventListener() {}, requestDevice() {} } },
    MutationObserver: class { observe() {} }, history: { replaceState() {}, pushState() {} } } });
  const settled = async () => { for (let i = 0; i < 20; i++) await page.settled(); };
  await settled();
  // What these screens need beyond the stand-in DOM: prepend, and a selector with several steps.
  page.$('#tbStartOptions').prepend = () => {};
  page.run("document.querySelector = steps => steps.split(' ').reduce((at, step) => at && at.querySelector(step), document.body)");
  page.run(LIBRARY);
  const t = {
    page, left,
    async press(id) { page.$('#' + id).click(); await settled(); },
    /** Connects a display that was set up as `board`; `named` false: without the presets it was made from. */
    async connect(board, version, named = true) {
      const settings = page.run(`applySimpleSelection({ driverBoardId: '${board}' });
        applySimpleSelection({ driverBoardId: '${board}', powerId: 'battery-prim-2p',
          displayId: simpleConfigPresets.displays.find(d => tbDisplayAvailability(d, 'v3', simpleConfigSelections.driverBoard).selectable).id });
        mergeSimpleConfigToFull();
        if (!${named}) for (const k of ['driver', 'display', 'power']) instances.packets.find(p => p.pid == 2).fields['simple_config_' + k + '_index'] = '0';
        var made = Uint8Array.from(collectPacketBytes()); clearBuilder(); instances = { packets: [] }; applySimpleSelection({}); made`);
      radio.next = { id: 'OD111111', name: 'OD111111', target: TARGET[board], version, settings };
      await t.press('tbStartBleBtn');
      assert.equal(page.run('tbScreen'), 'home');
    },
    /** The board picked by hand, then the page that installs the firmware. */
    async pick(board) {
      page.$('#driverBoardSelect').value = board; page.$('#driverBoardSelect').fire('change'); await settled();
      page.run("showScreen('firmware')"); await settled();
    },
    text: id => page.$('#' + id).textContent,
    links: id => page.$('#' + id).querySelectorAll('a').map(a => link(a.getAttribute('href'))),
    /** What the install page shows below its text. */
    shown: () => ['tbUpdateBackup', 'installButtonContainer', 'tbNoUsbContinueBtn', 'tbSkipInstallBtn']
      .filter(id => !page.$('#' + id).hidden && page.$('#' + id).style.display !== 'none')
  };
  return t;
}
const guide = part => '/firmware/upgrade-3.html#' + part;

test('the page of the display names the new version and leads to the steps for its board', async () => {
  for (const [board, version, news, part] of [
    ['m3-core-silabs', '3.2.0', `Version ${NEWEST} is available.`, 'bg22'],
    ['m3-core-silabs', '2.9.0', `Firmware ${NEWEST} is available.`, 'bg22'],
    ['reterminal-e1001', '3.2.0', `Version ${NEWEST} is available.`, 'reterminal-e1001'],
    ['m3-nrf', '3.0.0', '', 'nrf52811']   // released apart from the others: this page does not know its newest version
  ]) {
    const t = await toolbox();
    await t.connect(board, version);
    const text = t.text('tbHomeFwText');
    assert.ok(text.startsWith(`Version ${version}. ${news}`), text);
    assert.match(text, /updated over Bluetooth with another program/);
    assert.doesNotMatch(text, /asks you to save/);
    assert.equal(t.text('tbHomeMeta'), news && 'Update available');
    assert.equal(t.text('tbHomeUpdateBtn'), 'How to update it');
    await t.press('tbHomeUpdateBtn');
    assert.deepEqual(t.left, [guide(part)]);
    assert.ok(PARTS.includes(guide(part)), 'the upgrade page has this part');
  }
});

test('a display that runs the newest version, and one with settings that name no board', async () => {
  const t = await toolbox();
  await t.connect('m3-core-silabs', NEWEST);
  assert.equal(t.text('tbHomeFwText'), `Version ${NEWEST}, the latest.`);
  const own = await toolbox();
  await own.connect('m3-core-silabs', '3.2.0', false);
  await own.press('tbHomeUpdateBtn');
  assert.deepEqual(own.left, [guide('bg22')]);
});

test('"Only update the firmware": the steps for the picked board, and nothing to save or install', async () => {
  for (const [board, part] of [['m3-core-silabs', 'bg22'], ['m3-nrf', 'nrf52811']]) {
    const t = await toolbox();
    await t.press('tbGoUpdateBtn');
    await t.pick(board);
    assert.equal(t.page.$('#tbNoUsbInstallNote').hidden, false);
    assert.deepEqual(t.links('tbNoUsbInstallNote'), [guide(part)]);
    assert.deepEqual(t.shown(), []);
    // Another board after it is updated from this page as ever.
    await t.pick('reterminal-e1002');
    assert.ok(t.shown().includes('tbUpdateBackup'));
  }
});

test('an E1001 on 3.x that was picked for an update over USB: why not, and the steps', async () => {
  const t = await toolbox();
  await t.connect('reterminal-e1001', '3.2.0');
  t.page.run("setMode('update')");
  await t.pick('reterminal-e1001');
  assert.match(t.text('tbNoUsbInstallNote'), /^No USB update can safely keep/);
  assert.deepEqual(t.links('tbNoUsbInstallNote'), [guide('reterminal-e1001')]);
  assert.deepEqual(t.shown(), []);
});

test('unchanged: an update over USB, the move of an E1001 from 2.x, and the first install on a tag', async () => {
  for (const [board, version, news] of [['reterminal-e1002', '3.2.0', 'Version'], ['reterminal-e1001', '2.9.0', 'Firmware']]) {
    const t = await toolbox();
    await t.connect(board, version);
    assert.ok(t.text('tbHomeFwText').includes(`${news} ${NEWEST} is available.`));
    assert.equal(t.text('tbHomeUpdateBtn'), 'Update to ' + NEWEST);
    await t.press('tbHomeUpdateBtn');
    assert.equal(t.page.run('tbScreen'), 'firmware');
    assert.deepEqual([t.left, t.shown()], [[], ['tbUpdateBackup', 'installButtonContainer']]);
  }
  const t = await toolbox();
  await t.press('tbStartUsbBtn');
  await t.pick('m3-core-silabs');
  assert.deepEqual(t.links('tbNoUsbInstallNote'), ['/firmware/reusing_solum_displays.html']);
  assert.deepEqual(t.shown(), ['tbNoUsbContinueBtn']);
});
