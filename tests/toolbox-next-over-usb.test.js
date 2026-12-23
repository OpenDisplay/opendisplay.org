// One display over Bluetooth, the next one over USB, in the same visit: an install is about the display
// on the cable. The name, the connection and the saved settings of the one before do not count for it.
// Runs the complete page; the Bluetooth library and the installers are stand-ins.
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
/**
 * The Bluetooth library. Its list shows the displays whose name starts with what was asked for, and the
 * user takes `radio.next`. Like the real one it keeps the display after the connection has ended, and
 * connects again by itself (`restarted`) when the display has restarted.
 */
const LIBRARY = `OpenDisplayBLE = class {
  static isAuthError() { return false; }
  constructor(handlers) { Object.assign(this, handlers, { isConnected: false, device: null }); }
  async connect(names) {
    radio.lists.push(names);
    if (!radio.next.startsWith(names)) throw Object.assign(new Error('cancelled'), { name: 'NotFoundError' });
    this.device = { name: radio.next }; this.isConnected = true; this.onConnect();
  }
  async disconnect() { if (this.isConnected) await null; this.isConnected = false; this.onDisconnect(); }
  async untilAnswering() {}
  async readIdent() { return Uint8Array.of(0, 0x46, 9, radio.target, 0, 1); }
  async readActionInfo() { return Uint8Array.of(0xFF, 0x4C); }
  async readFirmwareVersion(done) { done({ major: 3, minor: 4, patch: 0 }); }
  readConfig(done) { const has = radio.stored[this.device.name]; if (has) done(has, null); else done(null, Object.assign(new Error('nothing stored'), { noConfig: true })); }
  async writeConfig(bytes) { radio.writes.push(this.device.name); radio.written = String.fromCharCode(...bytes); }
  async reboot() { this.isConnected = false; this.onDisconnect(); }
  restarted() { this.isConnected = true; this.onConnect(); }
  async delay() {}
}; ensureAuthenticatedOnConnect = async () => {};`;
const ESP32 = { board: 'ee04', target: 1 }, NRF52840 = { board: 'en04', target: 5 };

/** The Toolbox on its start page, for displays with this board. Their settings have a name and Wi-Fi. */
async function toolbox({ board, target }) {
  const radio = { next: '', target, stored: {}, writes: [], lists: [] }, visits = [];
  let installer, popstate;
  const page = await loadPage('firmware/toolbox/index.html', { globals: { fetch, radio, Blob: class {}, scrollTo() {},
    navigator: { userAgent: 'node', serial: {}, bluetooth: { getAvailability: async () => true, addEventListener() {}, requestDevice() {} } },
    MutationObserver: class { constructor(seen) { installer = seen; } observe() {} },
    addEventListener(type, handler) { if (type === 'popstate') popstate = handler; },
    history: { replaceState(state) { visits[Math.max(visits.length - 1, 0)] = state; }, pushState(state) { visits.push(state); } } } });
  const settled = async () => { for (let i = 0; i < 20; i++) await page.settled(); };
  await settled();
  // What these screens need beyond the stand-in DOM: prepend, and a selector with several steps.
  page.$('#tbStartOptions').prepend = option => page.$('#tbStartOptions').insertBefore(option, page.$('#tbStartOptions').firstChild);
  page.run("document.querySelector = steps => steps.split(' ').reduce((at, step) => at && at.querySelector(step), document.body)");
  page.run(LIBRARY);
  const settings = page.run(`applySimpleSelection({ driverBoardId: '${board}', displayId: 'ep75-800x480', powerId: 'battery-2000' });
    mergeSimpleConfigToFull(); instances.packets.find(p => p.pid == 44).fields.friendly_name = 'Kitchen';
    instances.packets.push({ pid: '38', fields: { ssid: 'HomeNet', password: 'secret', encryption_type: '0x3' } });
    const made = Uint8Array.from(collectPacketBytes()); clearBuilder(); instances = { packets: [] }; simpleConfigSelections = {}; made`);
  const press = async id => { assert.equal(page.$('#' + id).disabled, false, id); page.$('#' + id).click(); await settled(); };
  const t = {
    page, radio, press, settled,
    screen: () => page.run('tbScreen'),
    /** The browser's Back button. */
    async back() { visits.pop(); popstate({ state: visits.at(-1) }); await settled(); },
    async connect(name, configured = true) {
      radio.next = name;
      if (configured) radio.stored[name] = settings;
      await press('tbStartBleBtn');
      assert.equal(t.screen(), configured ? 'home' : 'device');
    },
    async pickParts() {
      for (const [id, value] of [['driverBoardSelect', board], ['displaySelect', 'ep75-800x480'], ['powerSelect', 'battery-2000']]) {
        page.$('#' + id).value = value; page.$('#' + id).fire('change'); await settled();
      }
      await press('tbPartsContinueBtn');
    },
    /** An ESP32 install as the page sees it: the click, the installer's dialog, the address of the chip in its log, the end. */
    async installEsp32(name) {
      const dialog = Object.assign(page.run("document.createElement('ewt-install-dialog')"), { nodeName: 'EWT-INSTALL-DIALOG', isConnected: true });
      page.$('#installButtonContainer').fire('click', { composedPath: () => [page.$('#firmwareInstallButton')] });
      page.run('document.body').appendChild(dialog);
      installer([{ addedNodes: [dialog] }]);
      page.run(`console.log('MAC: aa:bb:cc:${name.slice(2).match(/../g).reverse().join(':')}')`);
      dialog._installState = { state: 'finished' };
      radio.next = name;
      dialog.remove();
      dialog.fire('closed');
      await settled();
    },
    /** An nRF52840 install, and the click on Continue in its installer. */
    async installNrf(name) {
      page.run('OpenDisplayInstallHooks.onSuccess()'); await settled();
      radio.next = name;
      const plan = page.run('tbReconfigAfterUpdate');
      page.run('OpenDisplayInstallHooks.onNext()'); await settled();
      return plan;
    },
    lastPage() {
      assert.equal(t.screen(), 'done');
      return [page.$('#tbDoneName').hidden ? '' : page.$('#tbDoneNameId').textContent, new URL(page.$('#tbDoneTesterLink').href, 'https://opendisplay.org').searchParams.get('device')];
    }
  };
  return t;
}
const both = name => [name, name];

test('the last page names the display on the cable, not one that Bluetooth knew before', async () => {
  const routes = {
    'Set up another device': async t => {
      await t.connect('OD111111', false);
      await t.pickParts();
      await t.press('simpleAutoInstallBtn');
      assert.deepEqual(t.lastPage(), both('OD111111'));
      await t.press('tbDoneAgainBtn');
      await t.press('tbStartUsbBtn');
      await t.pickParts();
    },
    'Disconnect': async t => {
      await t.connect('OD111111');
      await t.press('tbHomeDisconnectBtn');
      await t.press('tbStartUsbBtn');
      await t.pickParts();
    },
    'Back after a claim': async t => {
      await t.press('tbStartUsbBtn');
      await t.pickParts();
      await t.installEsp32('OD111111');
      assert.deepEqual(t.lastPage(), both('OD111111'));
      t.page.run('connectToBleDevice()'); await t.settled();   // a claim on the last page is a Bluetooth connection
      await t.back();
      assert.equal(t.screen(), 'firmware');
    }
  };
  for (const [route, go] of Object.entries(routes)) {
    const t = await toolbox(ESP32);
    await go(t);
    await t.installEsp32('OD222222');
    assert.deepEqual(t.lastPage(), both('OD222222'), route);
    assert.equal(t.page.run('!!bleLib && bleLib.isConnected'), false, route);
  }
});

test('back on the install page, the settings of the next display do not go to the one still connected', async () => {
  const t = await toolbox(ESP32);
  await t.press('tbStartUsbBtn');
  await t.pickParts();
  for (const name of ['OD111111', 'OD222222']) {
    t.page.run('tbFwFactory = null');   // a firmware that cannot take the settings along: they follow over Bluetooth
    await t.installEsp32(name);
    assert.equal(t.radio.writes.at(-1), name);
    assert.deepEqual(t.lastPage(), both(name));
    t.page.run('bleLib.restarted()'); await t.settled();
    await t.back();
    await t.back();
    assert.equal(t.screen(), 'firmware');
  }
});

test('after the update of another display the Bluetooth list is not limited to the one before', async () => {
  const routes = {
    'Only update the firmware': async t => { await t.press('tbHomeDisconnectBtn'); await t.press('tbGoUpdateBtn'); },
    'Update another device': async t => {
      await t.press('tbHomeUpdateBtn');
      t.page.$('#tbUpdateSkipBackup').checked = true;
      t.page.run('markToolboxFirmwareInstalled()');
      await t.press('tbDoneAgainBtn');
    }
  };
  for (const [route, go] of Object.entries(routes)) {
    const t = await toolbox(NRF52840);
    await t.connect('OD111111');
    await go(t);
    await t.pickParts();
    t.page.$('#tbUpdateSkipBackup').checked = true;
    assert.equal(await t.installNrf('OD222222'), 'setup', route);
    assert.equal(t.radio.lists.at(-1), 'OD', route);
    assert.deepEqual(t.radio.writes, ['OD222222'], route);
  }
});

test('a display that lost its settings in an update is not set up with those of the one before', async () => {
  for (const board of [ESP32, NRF52840]) {
    const t = await toolbox(board);
    await t.connect('OD111111');
    await t.press('tbHomeDisconnectBtn');
    await t.press('tbGoUpdateBtn');
    await t.pickParts();   // the same hardware as the first one
    t.page.$('#tbUpdateSkipBackup').checked = true;
    await (board === ESP32 ? t.installEsp32('OD222222') : t.installNrf('OD222222'));
    assert.deepEqual(t.radio.writes, ['OD222222'], board.board);
    assert.deepEqual(['Kitchen', 'HomeNet'].filter(text => t.radio.written.includes(text)), [], board.board);
  }
});

test('the saved settings of one display do not count for the update of another', async () => {
  const t = await toolbox(NRF52840);
  await t.connect('OD111111');
  await t.press('tbHomeBackupBtn');
  assert.equal(t.page.run('tbLastBackup.meta.name'), 'OD111111');
  await t.press('tbHomeDisconnectBtn');
  await t.press('tbGoUpdateBtn');
  await t.pickParts();
  assert.equal(t.page.$('#tbUpdateBackupStatus').textContent, '');
  assert.equal(t.page.$('#installNrfBtn').disabled, true, 'its own settings are not saved yet');
});

test('a display that was updated before does not count for the next one either', async () => {
  const updated = async board => {
    const t = await toolbox(board);
    await t.connect('OD111111');
    await t.press('tbHomeUpdateBtn');
    t.page.$('#tbUpdateSkipBackup').checked = true;
    t.page.run('bleLib.reboot(); markToolboxFirmwareInstalled(); tbReconfigAfterUpdate = null'); await t.settled();   // no display chosen after it
    assert.equal(t.page.run('tbUpdatedName'), 'OD111111');
    await t.back();
    await t.back();
    assert.equal(t.screen(), 'start');
    return t;
  };
  const inside = await updated(ESP32);
  await inside.press('tbStartUsbBtn');
  await inside.pickParts();
  await inside.installEsp32('OD222222');
  assert.deepEqual(inside.lastPage(), both('OD222222'));

  const over = await updated(NRF52840);
  await over.press('tbStartUsbBtn');
  await over.pickParts();
  await over.installNrf('OD222222');
  assert.equal(over.radio.lists.at(-1), 'OD');
  assert.deepEqual(over.radio.writes, ['OD222222']);

  const again = await updated(NRF52840);
  await again.press('tbGoUpdateBtn');
  await again.pickParts();
  again.radio.next = 'OD222222';
  again.radio.stored.OD222222 = again.radio.stored.OD111111;
  await again.press('tbUpdateBackupBtn');
  assert.equal(again.radio.lists.at(-1), 'OD');
  assert.equal(again.page.run('tbLastBackup.meta.name'), 'OD222222');
});

test('an update from the page of a display does not take the settings saved from another one', async () => {
  const t = await toolbox(NRF52840);
  await t.connect('OD111111');
  await t.press('tbHomeBackupBtn');
  await t.press('tbHomeDisconnectBtn');
  await t.connect('OD222222');
  await t.press('tbHomeUpdateBtn');
  t.page.$('#tbUpdateSkipBackup').checked = true;
  t.page.run('bleLib.reboot(); bleLib.device = null'); await t.settled();   // a long install: the library gives up on it
  delete t.radio.stored.OD222222;   // the install erased its settings
  assert.equal(await t.installNrf('OD222222'), 'setup');
  assert.equal(t.radio.lists.at(-1), 'OD');
  assert.deepEqual(t.radio.writes, ['OD222222']);
});

test('an update from the page of a display stays about that display', async () => {
  for (const [saved, plan] of [[true, 'restore'], [false, 'setup']]) {
    const t = await toolbox(NRF52840);
    await t.connect('OD111111');
    if (saved) await t.press('tbHomeBackupBtn');
    await t.press('tbHomeUpdateBtn');
    assert.equal(t.screen(), 'firmware');
    assert.equal(t.page.$('#tbUpdateBackupStatus').textContent.includes('from OD111111'), saved);
    t.page.$('#tbUpdateSkipBackup').checked = !saved;
    t.page.run('bleLib.reboot()'); await t.settled();   // the install restarts it
    assert.equal(await t.installNrf('OD111111'), plan);
    assert.equal(t.radio.lists.at(-1), 'OD111111', plan);
  }
});

test('a setup over Bluetooth names its display, also after an install of another one over USB', async () => {
  const t = await toolbox(ESP32);
  await t.press('tbStartUsbBtn');
  await t.pickParts();
  await t.installEsp32('OD111111');
  await t.back();
  await t.press('tbSkipInstallBtn');
  await t.press('tbShowAllBtn');
  t.radio.next = 'OD222222';
  await t.press('simpleAutoInstallBtn');
  assert.deepEqual(t.lastPage(), both('OD222222'));
});
