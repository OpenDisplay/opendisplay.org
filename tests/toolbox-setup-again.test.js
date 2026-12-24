// "Set it up again for different hardware" on the page of a display, and then Back: the display still
// has its settings, and the page shows them. Runs the complete page; the Bluetooth library is a stand-in.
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
/** The Bluetooth library: connects the display `radio.next`, which has the settings `radio.stored[its name]`. */
const LIBRARY = `OpenDisplayBLE = class {
  static isAuthError() { return false; }
  constructor(handlers) { Object.assign(this, handlers, { isConnected: false, device: null }); }
  async connect() { this.device = { id: radio.next, name: radio.next }; this.isConnected = true; this.onConnect(); }
  async disconnect() { if (this.isConnected) await null; this.isConnected = false; this.onDisconnect(); }
  async untilAnswering() {}
  async readIdent() { return Uint8Array.of(0, 0x46, 9, 1, 0, 1); }
  async readActionInfo() { return Uint8Array.of(0xFF, 0x4C); }
  async readFirmwareVersion(done) { done({ major: 3, minor: 4, patch: 0 }); }
  readConfig(done) { const has = radio.stored[this.device.name]; if (has) done(has, null); else done(null, Object.assign(new Error('nothing stored'), { noConfig: true })); }
  async writeConfig(bytes) { radio.stored[this.device.name] = Uint8Array.from(bytes); }
  async reboot() { this.isConnected = false; this.onDisconnect(); this.isConnected = true; this.onConnect(); }
  async delay() {}
}; ensureAuthenticatedOnConnect = async () => {}; tbAskMigration = async () => ({ ok: true });`;

/**
 * The Toolbox with OD111111 connected: an EE04 called "Kitchen", with Wi-Fi. Unless `named`, its settings do not say
 * which hardware it has. OD222222 is an EE05 called "Office".
 */
async function connected(named = true) {
  const radio = { next: '', stored: {} }, visits = [];
  let at = 0, popstate;
  const page = await loadPage('firmware/toolbox/index.html', { globals: { fetch, radio, scrollTo() {}, MutationObserver: class { observe() {} },
    navigator: { userAgent: 'node', bluetooth: { getAvailability: async () => true, addEventListener() {}, requestDevice() {} } },
    addEventListener(type, handler) { if (type === 'popstate') popstate = handler; },
    history: { replaceState(state) { visits[at] = state; }, pushState(state) { visits.splice(++at, visits.length, state); } } } });
  const settled = async () => { for (let i = 0; i < 20; i++) await page.settled(); };
  await settled();
  // What these pages need beyond the stand-in DOM: prepend, and a selector with several steps.
  page.$('#tbStartOptions').prepend = () => {};
  page.run("document.querySelector = steps => steps.split(' ').reduce((at, step) => at && at.querySelector(step), document.body)");
  page.run(LIBRARY);
  const settingsOf = (board, name, named = true) => page.run(`applySimpleSelection({ driverBoardId: '${board}', displayId: 'ep75-800x480', powerId: 'battery-2000' });
    instances = { packets: [] }; mergeSimpleConfigToFull(); instances.packets.find(p => p.pid == 44).fields.friendly_name = '${name}';
    if (!${named}) for (const part of ['driver', 'display', 'power']) instances.packets.find(p => p.pid == 2).fields['simple_config_' + part + '_index'] = '0';
    instances.packets.push({ pid: '38', fields: { ssid: '${name}Net', password: 'secret', encryption_type: '0x3' } }); Uint8Array.from(collectPacketBytes())`);
  radio.stored = { OD111111: settingsOf('ee04', 'Kitchen', named), OD222222: settingsOf('ee05', 'Office') };
  page.run("clearBuilder(); document.getElementById('powerSelect').value = ''; handlePowerChange(); applySimpleSelection({})");
  const nameField = () => page.$$('input').find(i => i.id.endsWith('-friendly_name'));
  const t = {
    page, radio, settled,
    screen: () => page.run('tbScreen'),
    async press(id) { assert.equal(page.$('#' + id).disabled, false, id); page.$('#' + id).click(); await settled(); },
    /** Back and forward in the browser, by this many pages. */
    async go(steps) { at += steps; popstate({ state: visits[at] }); await settled(); },
    async connect(name, screen = 'home') { radio.next = name; await t.press('tbStartBleBtn'); assert.equal(t.screen(), screen); },
    /** Other hardware, up to the page that sets the display up. */
    async choose(board, display) {
      for (const [id, value] of [['driverBoardSelect', board], ['displaySelect', display], ['powerSelect', 'battery-2000']]) {
        page.$('#' + id).value = value; page.$('#' + id).fire('change'); await settled();
      }
      await t.press('tbPartsContinueBtn');
      assert.equal(t.screen(), 'settings');
    },
    /** What the page of the display says, and the hardware a firmware update or a new setup from there starts with. */
    home() {
      assert.equal(t.screen(), 'home');
      const chosen = ['driverBoardSelect', 'displaySelect', 'powerSelect'].map(id => page.$('#' + id).value);
      return { title: page.$('#tbHomeTitle').textContent, facts: page.$('#tbHomeFacts').textContent, board: page.run('simpleConfigSelections.driverBoard?.id'), chosen };
    },
    /** The editor, opened from the page of the display, and back again. */
    async editor() {
      await t.press('tbHomeEditBtn');
      const shown = { name: nameField()?.value, write: page.$('#editorWriteBtn').disabled ? 'off' : page.$('#editorWriteBtn').textContent };
      await t.go(-1);
      return shown;
    }
  };
  await t.connect('OD111111');
  return t;
}

test('Back shows the settings of the display again, right away and after other hardware was chosen', async () => {
  for (const named of [true, false]) for (const chosen of [false, true]) {
    const t = await connected(named);
    const before = t.home();
    assert.match(before.facts, /KitchenNet/);
    await t.press('tbHomeResetupBtn');
    assert.equal(t.screen(), 'device');
    if (chosen) { await t.choose('esp32s3-xiao', 'ep42yr-400x300'); await t.go(-1); }
    await t.go(-1);
    assert.deepEqual(t.home(), before);
    assert.deepEqual(await t.editor(), { name: 'Kitchen', write: 'off' }, 'as read from the display: nothing to write');
  }
});

test('a new setup holds nothing of the settings from before, also after Back and forward', async () => {
  for (const detour of [false, true]) {
    const t = await connected();
    await t.press('tbHomeResetupBtn');
    if (detour) { await t.go(-1); await t.go(1); }
    assert.equal(t.screen(), 'device');
    await t.choose('ee04', 'ep75-800x480');
    await t.press('simpleAutoInstallBtn');
    assert.equal(t.screen(), 'done');
    await t.go(-3);   // the pages of the setup
    assert.doesNotMatch(t.home().facts, /KitchenNet/);
    assert.deepEqual(await t.editor(), { name: '', write: 'off' }, 'what the display has now');
  }
});

test('the settings of one display are not shown for the next one', async () => {
  const t = await connected();
  const kitchen = t.home();
  await t.press('tbHomeResetupBtn');
  t.page.run('bleLib.disconnect()'); await t.settled();
  await t.go(-1);
  assert.equal(t.screen(), 'start');

  await t.connect('OD222222');
  const office = t.home();
  assert.notDeepEqual(office, kitchen);
  await t.press('tbHomeResetupBtn');
  await t.go(-1);
  assert.deepEqual(t.home(), office);
  assert.equal((await t.editor()).name, 'Office');
});

test('nor when the history leads to the page of a display while one without settings is connected', async () => {
  for (const next of ['OD333333', 'OD111111']) {   // another one, and the same one after a reset
    const t = await connected();
    await t.press('tbHomeResetupBtn');
    await t.choose('ee04', 'ep75-800x480');
    t.page.run('bleLib.disconnect()'); await t.settled();
    await t.go(-1);
    assert.equal(t.screen(), 'start');
    t.radio.stored = {};
    await t.connect(next, 'device');
    await t.go(-2);
    assert.doesNotMatch(t.home().facts, /KitchenNet/);
  }
});

test('nor for another display that was connected in the editor', async () => {
  const t = await connected();
  await t.press('tbHomeResetupBtn');
  t.page.run("setMode('edit')");
  t.page.run('bleLib.disconnect()'); await t.settled();
  t.radio.next = 'OD222222';
  await t.press('connectbutton');
  assert.equal(t.page.run('bleLib.device.name'), 'OD222222');
  while (t.screen() !== 'home') await t.go(-1);
  assert.doesNotMatch(t.home().facts, /KitchenNet/);
});

test('nor after a write that took other settings to the display', async () => {
  // A backup is restored, and the display does not answer when it is read back.
  const t = await connected();
  await t.press('tbHomeResetupBtn');
  t.page.run("setMode('edit', { push: true })");
  t.page.run(`tbPickFile = async () => ({ arrayBuffer: async () => radio.stored.OD222222.buffer });
    bleLib.writeConfig = async bytes => { bleLib.readConfig = done => done(null, new Error('no answer')); }`);
  await t.press('editorRestoreBtn');
  assert.match(t.page.$('#tbToast').textContent, /could not be read back/);
  while (t.screen() !== 'home') await t.go(-1);
  assert.match(t.home().facts, /OfficeNet/);
  await t.press('tbHomeResetupBtn');
  await t.go(-1);
  assert.match(t.home().facts, /OfficeNet/, 'they are its own now');

  // The settings of a shared link.
  const s = await connected();
  await s.press('tbHomeResetupBtn');
  s.page.run('tbSharedConfig = radio.stored.OD222222');
  await s.choose('ee05', 'ep75-800x480');
  await s.press('simpleAutoInstallBtn');
  assert.equal(s.screen(), 'done');
  await s.go(-3);
  assert.match(s.home().facts, /OfficeNet/);
});

test('storage that was chosen for the display in between is in its settings after Back', async () => {
  const t = await connected();
  await t.press('tbHomeResetupBtn');
  t.page.run("setMode('edit', { push: true })");
  t.page.run(`window.confirm = () => true;
    var binding = { body: Uint8Array.of(1, 2), number: 9 };
    OpenDisplayStoreBindings = { TYPE: 0xB6, equal: () => false, replace: bytes => bytes, inspect: () => ({ binding, packets: [binding] }) };
    bleLib.stores = {}; tbBindingsView = { editable: true, ids: [], bytes: radio.stored.OD111111 }`);
  await t.page.run('tbSaveStoreBindings()');
  while (t.screen() !== 'home') await t.go(-1);
  assert.match(t.home().facts, /KitchenNet/);
  assert.deepEqual([...t.page.run('instances.packets.filter(p => p.pid == 0xB6).map(p => p.raw)')], ['0102']);
});

test('Back and forward between the page of a display and its update keep the settings', async () => {
  const t = await connected(), packets = () => t.page.run('instances.packets.length'), all = packets();
  await t.press('tbHomeUpdateBtn');
  await t.go(-1);
  await t.go(1);
  assert.deepEqual([t.screen(), packets()], ['firmware', all]);
});
