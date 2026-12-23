// The settings editor with one display after the other: it never treats the settings of the first
// one as those of the next. Runs the complete page; only the Bluetooth library is a stand-in.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { loadPage } = require('./helpers/page-dom.js');

const TOOLBOX = path.join(__dirname, '..', 'httpdocs', 'firmware', 'toolbox');
const fetch = async file => {
  const text = fs.readFileSync(path.join(TOOLBOX, file), 'utf8');
  return { ok: true, text: async () => text, json: async () => JSON.parse(text) };
};
/** The Bluetooth library: connects the display `radio.next` ({ id, name }), which stores `radio.stored[its id]`. */
const LIBRARY = `OpenDisplayBLE = class {
  static isAuthError(e) { return /encryption/.test(e.message); }
  constructor(handlers) { Object.assign(this, handlers, { isConnected: false, device: null }); }
  async connect() { this.device = { ...radio.next }; this.isConnected = true; this.onConnect(); }
  async disconnect() { this.isConnected = false; this.onDisconnect(); }
  async readIdent() { return Uint8Array.of(0, 0x46, 9, 1, 0, 1); }
  async readActionInfo() { return Uint8Array.of(0xFF, 0x4C); }
  async readFirmwareVersion(done) { done({ major: 3, minor: 4, patch: 0 }); }
  // An error is known by its message: the page has an Error class of its own.
  readConfig(done) { const answer = radio.stored[this.device.id]; if (answer.message) done(null, answer); else done(answer, null); }
  async writeConfig(bytes) { radio.writes.push({ to: this.device.id, settings: String.fromCharCode(...bytes) }); }
}; ensureAuthenticatedOnConnect = async () => {};
tbAskMigration = async question => { radio.asked.push(question); return { ok: radio.answer }; };`;

/** The editor and two displays: OD111111 is set up as "Kitchen", OD222222 as "Office". */
async function openEditor() {
  const radio = { next: {}, stored: {}, writes: [], asked: [], answer: true };
  const page = await loadPage('firmware/toolbox/index.html', { globals: { fetch, radio, history: { replaceState() {}, pushState() {} },
    navigator: { userAgent: 'node', bluetooth: { getAvailability: async () => true, addEventListener() {}, requestDevice() {} } } } });
  const settled = async () => { for (let i = 0; i < 10; i++) await page.settled(); };
  await settled();
  page.$('#tbStartOptions').prepend = () => {};   // the start page puts its first choice on top; the stand-in DOM cannot
  page.run(LIBRARY);
  const settingsOf = (board, name) => page.run(`applySimpleSelection({ driverBoardId: '${board}', displayId: 'ep75-800x480', powerId: 'battery-2000' });
    instances = { packets: [] }; mergeSimpleConfigToFull();
    instances.packets.find(p => p.pid == 44).fields.friendly_name = '${name}'; Uint8Array.from(collectPacketBytes())`);
  radio.stored = { OD111111: settingsOf('ee04', 'Kitchen'), OD222222: settingsOf('en04', 'Office') };
  page.run("clearBuilder(); simpleConfigSelections = {}; setMode('edit')");
  const press = async id => { page.$('#' + id).click(); await settled(); };
  const nameField = () => page.$$('input').find(i => i.id.endsWith('-friendly_name'));
  return { page, radio, press,
    async connect(id, name = id) { radio.next = { id, name }; await press('connectbutton'); assert.equal(page.$('#editorDeviceName').textContent, name || 'Connected device'); },
    disconnect: () => press('connectbutton'),
    rename(name) { nameField().value = name; nameField().fire('input'); nameField().fire('change'); },
    shown: () => nameField()?.value,
    cards: () => page.$$('.tb-packet').length,
    writeButton: () => { const b = page.$('#editorWriteBtn'); return b.disabled ? 'off' : b.textContent; } };
}

/** What a display without readable settings answers, and what the page says then. */
const UNREADABLE = {
  'No configuration on this device yet.': Object.assign(new Error('The device has no stored configuration'), { noConfig: true }),
  'Couldn\u2019t read the configuration. Keep the device close and try again.': new Error('Config read timed out'),
  'Couldn\u2019t unlock the device: the encryption key is needed.': new Error('encryption key needed')
};

test('the settings of one display are gone when the next one has none or cannot be read', async () => {
  for (const [says, answer] of Object.entries(UNREADABLE)) {
    const e = await openEditor();
    const office = e.radio.stored.OD222222;
    e.radio.stored.OD222222 = answer;
    await e.connect('OD111111');
    assert.equal(e.shown(), 'Kitchen');
    await e.disconnect();
    await e.connect('OD222222');
    assert.equal(e.page.$('#statusText').textContent, says);
    assert.equal(e.page.$('#editorNotConfigured').hidden, !answer.noConfig, 'a new setup is only offered when nothing is stored');
    assert.deepEqual([e.cards(), e.shown(), e.writeButton()], [0, undefined, 'off'], says);
    e.radio.stored.OD222222 = office;
    await e.press('editorReadBtn');
    assert.equal(e.shown(), 'Office');
  }
});

test('nor does the editor make new settings of its hardware for the next one', async () => {
  for (const [says, answer] of Object.entries(UNREADABLE)) {
    const e = await openEditor();
    e.radio.stored.OD222222 = answer;
    await e.connect('OD111111');
    e.page.run('renderDeviceHome()');   // the page of a display takes over its hardware
    assert.equal(e.page.$('#driverBoardSelect').value, 'ee04');
    await e.disconnect();
    await e.connect('OD222222');
    e.page.run("setMode('setup', { fromHistory: true }); setMode('edit', { fromHistory: true })");   // Back, and forward again
    assert.deepEqual([e.cards(), e.writeButton()], [0, 'off'], says);
    assert.deepEqual(['driverBoardSelect', 'displaySelect', 'powerSelect'].map(id => e.page.$('#' + id).value), ['', '', ''], says);
    // Back on the start page it has to ask which device it is, also if the link of the page had said it.
    for (const start of answer.noConfig ? ['tbStartUsbBtn', 'tbStartBleBtn'] : ['tbStartUsbBtn']) {
      e.page.run("tbDeviceFromLink = true; setMode('setup', { fromHistory: true })");
      await e.press(start);
      assert.equal(e.page.run('tbScreen'), 'device', start);
    }
  }
});

test('two displays with the same name, or without one, are still two displays', async () => {
  for (const name of ['OD111111', '']) {
    const e = await openEditor();
    const office = e.radio.stored.OD222222;
    e.radio.stored.OD222222 = new Error('Config read timed out');
    await e.connect('OD111111', name);
    await e.disconnect();
    await e.connect('OD222222', name);
    assert.deepEqual([e.cards(), e.writeButton()], [0, 'off']);

    e.radio.stored.OD222222 = office;
    await e.press('editorReadBtn');
    e.rename('Bath');
    await e.disconnect();
    await e.connect('OD111111', name);
    assert.equal(e.writeButton(), 'Write to device');
    assert.equal(e.page.$('#editorChanges').textContent, 'These are the settings of another display.');
    e.radio.answer = false;
    await e.press('editorWriteBtn');
    assert.deepEqual([e.radio.asked.map(q => q.title), e.radio.writes], [['Replace the settings of ' + (name || 'this display') + '?'], []]);
  }
});

test('unsaved settings of one display are only written to another one when the user wants that', async () => {
  for (const answer of [false, true]) {
    const e = await openEditor();
    await e.connect('OD111111');
    e.rename('Bath');
    assert.equal(e.writeButton(), 'Write 1 change');
    await e.disconnect();
    await e.connect('OD222222');
    assert.equal(e.shown(), 'Bath', 'the unsaved work is kept');
    assert.equal(e.writeButton(), 'Write to device', 'not one change: all settings are written');
    assert.equal(e.page.$('#editorChanges').textContent, 'These are the settings of OD111111.');
    e.page.run('updateEditorDeviceBar()');
    assert.doesNotMatch(e.page.$('#statusText').textContent, /read from the device/);
    e.radio.answer = answer;
    await e.press('editorWriteBtn');
    assert.deepEqual(e.radio.asked.map(q => q.title), ['Replace the settings of OD222222?']);
    assert.match(e.radio.asked[0].text, /OD111111/);
    assert.deepEqual(e.radio.writes.map(w => [w.to, w.settings.includes('Bath')]), answer ? [['OD222222', true]] : []);
    if (!answer) continue;
    e.rename('Hall');
    await e.press('editorWriteBtn');
    assert.deepEqual([e.radio.asked.length, e.radio.writes.length], [1, 2], 'now they are its own: no second question');
  }
});

test('the same display keeps its unsaved changes over a new connection, also under another name', async () => {
  for (const name of ['OD111111', 'New name']) {
    const e = await openEditor();
    await e.connect('OD111111');
    e.rename('Bath');
    await e.disconnect();
    await e.connect('OD111111', name);
    assert.deepEqual([e.shown(), e.writeButton()], ['Bath', 'Write 1 change']);
    await e.press('editorWriteBtn');
    assert.deepEqual([e.radio.asked.length, e.radio.writes.map(w => w.to)], [0, ['OD111111']]);
  }
});

test('settings from a file belong to no display: they are written without that question', async () => {
  const e = await openEditor();
  await e.connect('OD111111');
  await e.disconnect();
  e.page.run("importJsonConfig({ packets: [{ id: '44', fields: { friendly_name: 'From a file' } }] })");
  await e.connect('OD222222');
  assert.equal(e.shown(), 'From a file');
  await e.press('editorWriteBtn');
  assert.deepEqual([e.radio.asked.length, e.radio.writes.map(w => w.to)], [0, ['OD222222']]);
});
