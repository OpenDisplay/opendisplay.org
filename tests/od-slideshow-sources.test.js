'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const Stores = require('../httpdocs/js/od-stores.js');
const { CAP, FLAG, STATE, BACKEND, LOCATION, SLIDESHOW_MODE } = Stores;
const { LEGACY, ORDERED } = SLIDESHOW_MODE;
const toolbox = fs.readFileSync(path.join(__dirname, '../httpdocs/js/toolbox-v3.js'), 'utf8');
const page = fs.readFileSync(path.join(__dirname, '../httpdocs/firmware/toolbox/index.html'), 'utf8');

class Element {
  constructor(tag = '', id = '') {
    this.tagName = tag;
    this.id = id;
    this.attributes = {};
    this.children = [];
    this.textContent = '';
    this.hidden = false;
    this.disabled = false;
  }
  appendChild(item) { this.children.push(item); }
  replaceChildren(...items) { this.children = items; }
  setAttribute(key, value) { this.attributes[key] = value; }
  getAttribute(key) { return this.attributes[key]; }
  get options() { return this.children; }
  get value() { return this.selected ?? this.options[0]?.value; }
  set value(value) { this.selected = value; }
  focus() {}
  querySelectorAll(tag) {
    return this.children.flatMap(child => [
      ...(child.tagName === tag ? [child] : []), ...child.querySelectorAll(tag)
    ]);
  }
}

function makeEditor({ mode = LEGACY, ids = [], canChange = true, minor = 10,
  capabilities = CAP.SLIDESHOW, loseSave = false } = {}) {
  const elements = new Map(Array.from(page.matchAll(/<([a-z]+)[^>]+id="([^"]+)"/g),
    ([, tag, id]) => [id, new Element(tag, id)]));
  const el = id => elements.get(id);
  const writes = [], flashes = [];
  const known = new Map([
    [7, { id: 7, flags: FLAG.LEGACY, backend: BACKEND.SD, state: STATE.ABSENT }],
    [42, { id: 42, flags: FLAG.ADOPTED, backend: BACKEND.RAW, location: LOCATION.MODULE, state: STATE.AVAILABLE }],
    [86, { id: 86, flags: FLAG.ADOPT, backend: BACKEND.RAW, location: LOCATION.CARRIER, state: STATE.READ_ONLY }]
  ]);
  let preference = { mode, ids };
  let lastRead, init;
  const client = {
    canChange, discovery: null,
    async discoverCurrent() {
      return this.discovery = { protoMinor: minor, capabilities, ids: [...known.keys()] };
    },
    async slideshowInfo() {
      return lastRead = { ...preference, cursor: { id: 42, slot: 2 }, glass: { id: 7, slot: 2 } };
    },
    async info(id) { return known.get(id); },
    async configureSlideshow(info, mode, ids) {
      assert.equal(info, lastRead);
      preference = { mode, ids: Array.from(ids) };
      writes.push(preference);
      if (loseSave) {
        disconnect();
        throw Object.assign(new Error('Reply lost'), { kind: 'ambiguous' });
      }
      return preference;
    }
  };
  const ble = { isConnected: true, stores: client, _storeConnection: {} };
  const window = { confirm: () => false };
  const ctx = vm.createContext({
    configureRunning: false, bleLib: ble, window, OpenDisplayV3: {}, OpenDisplayStores: Stores,
    tbFlash: text => flashes.push(text), toolboxDeviceName: () => 'Test display',
    document: {
      readyState: 'loading', addEventListener: (_event, handler) => { init = handler; },
      getElementById: el, createElement: tag => new Element(tag)
    },
    Option: class extends Element {
      constructor(name, value) { super('option'); this.textContent = name; this.value = String(value); }
    }
  });
  vm.runInContext(toolbox + '\ntbDeviceIdent = { protoMinor: ' + minor + ' }; tbRenderSlideshowSources();', ctx);
  init();
  const disconnect = () => {
    ble.isConnected = false;
    ble._storeConnection = {};
    client.discovery = null;
    vm.runInContext('tbResetSlideshowSources()', ctx);
  };
  const click = id => el(id).onclick();
  const rows = () => el('tbSlideshowSourceOrder').children;
  const action = (id, title) => rows().find(row => row.textContent.includes('store ' + id) ||
    row.textContent.startsWith('Store ' + id + ' ')).querySelectorAll('button').find(button => button.textContent === title).onclick();
  return { client, ble, window, el, click, rows, action, writes, flashes, known, disconnect,
    setOrder: value => vm.runInContext('tbSourcesView.ids = ' + JSON.stringify(value), ctx) };
}

test('Toolbox distinguishes an erased format sector from erased image data', async () => {
  const { known, el, click } = makeEditor();
  known.get(42).state = STATE.BLANK;
  await click('tbReadSlideshowSources');
  assert.match(el('tbSlideshowSourceChoice').children.find(option => option.value === '42').textContent,
    /Format sector erased, image data may remain/);
});

test('Toolbox names the format of the SD card where it asks for images on it, and only an SD card needs one', async () => {
  assert.match(/put images on the tag or its SD card\.[^<]*/.exec(page)[0], /FAT32 \(MBR\)/);
  const { known, el, click } = makeEditor();
  known.get(42).state = STATE.ABSENT;
  known.get(42).flags = 0;
  await click('tbReadSlideshowSources');
  const option = id => el('tbSlideshowSourceChoice').children.find(item => item.value === id).textContent;
  assert.equal(option('42'), 'Module flash (store 42) · Media absent');
  assert.match(option('7'), /No card, or not .*FAT32/);
});

test('Toolbox saves the chosen order as stable IDs and reloads it with independent image status', async () => {
  const { el, click, action, rows, writes } = makeEditor();
  await click('tbReadSlideshowSources');
  assert.match(el('tbSlideshowSavedMode').textContent, /SD card \(store 7\).*No card, or not formatted as FAT32/);
  const choice = el('tbSlideshowSourceChoice');
  choice.value = '42';
  click('tbAddSlideshowSource');
  choice.value = '7';
  click('tbAddSlideshowSource');
  action(7, 'Move up');
  assert.deepEqual(rows().map(row => row.textContent), [
    'SD card (store 7) · No card, or not formatted as FAT32', 'Module flash (store 42) · Available'
  ]);
  await click('tbSaveSlideshowSources');
  assert.deepEqual(writes, [{ mode: ORDERED, ids: [7, 42] }]);
  await click('tbReadSlideshowSources');
  assert.match(rows()[0].textContent, /store 7/);
  assert.match(rows()[1].textContent, /store 42/);
  assert.match(el('tbSlideshowCursor').textContent, /store 42.*slot 2/);
  assert.match(el('tbSlideshowGlass').textContent, /store 7.*slot 2/);
  assert.equal(el('tbSaveSlideshowSources').disabled, true);
  action(42, 'Move up');
  await click('tbSaveSlideshowSources');
  assert.deepEqual(writes[1], { mode: ORDERED, ids: [42, 7] });
});

test('Removed and unadopted sources retain their places until an explicit edit or default reset', async () => {
  const { el, click, action, rows, writes, window } = makeEditor({ mode: ORDERED, ids: [99, 86, 7] });
  await click('tbReadSlideshowSources');
  assert.deepEqual(rows().map(row => row.textContent), [
    'Store 99 · Removed from this device', 'Carrier flash (store 86) · Media not adopted',
    'SD card (store 7) · No card, or not formatted as FAT32'
  ]);
  action(7, 'Move up');
  assert.match(el('tbSlideshowSourceWarning').textContent, /Remove each/);
  assert.equal(el('tbSaveSlideshowSources').disabled, true);
  await click('tbSaveSlideshowSources');
  assert.deepEqual(writes, []);
  click('tbDiscardSlideshowSources');
  action(99, 'Remove');
  await click('tbSaveSlideshowSources');
  assert.deepEqual(writes, [{ mode: ORDERED, ids: [86, 7] }]);

  await click('tbResetSlideshowSources');
  assert.equal(writes.length, 1);
  window.confirm = () => true;
  await click('tbResetSlideshowSources');
  assert.deepEqual(writes[1], { mode: LEGACY, ids: [] });
  await click('tbReadSlideshowSources');
  assert.match(el('tbSlideshowSavedMode').textContent, /default store/);
  assert.deepEqual(rows(), []);
});

test('Legacy firmware, missing capabilities, read-only sessions, and stale drafts cannot write', async () => {
  const old = makeEditor({ minor: 9 });
  assert.equal(old.el('tbSlideshowSources').hidden, true);
  await old.click('tbReadSlideshowSources');
  assert.equal(old.client.discovery, null);

  const unsupported = makeEditor({ capabilities: CAP.BINDINGS });
  await unsupported.click('tbReadSlideshowSources');
  assert.equal(unsupported.el('tbSlideshowSourcesSnapshot').hidden, true);

  const reader = makeEditor({ canChange: false });
  await reader.click('tbReadSlideshowSources');
  assert.equal(reader.el('tbSlideshowSourceEdit').hidden, true);
  reader.setOrder([42]);
  await reader.click('tbSaveSlideshowSources');
  assert.equal(reader.writes.length, 0);

  const stale = makeEditor();
  await stale.click('tbReadSlideshowSources');
  stale.setOrder([42]);
  await stale.client.discoverCurrent();
  await stale.click('tbSaveSlideshowSources');
  assert.equal(stale.writes.length, 0);
});

test('An ambiguous save is never retried and the editor reads the actual device preference after reconnect', async () => {
  const { client, ble, el, click, rows, writes, flashes } = makeEditor({ loseSave: true });
  await click('tbReadSlideshowSources');
  el('tbSlideshowSourceChoice').value = '86';
  click('tbAddSlideshowSource');
  await click('tbSaveSlideshowSources');
  assert.equal(writes.length, 1);
  assert.match(flashes[0], /result is uncertain/);
  assert.equal(el('tbSlideshowSources').hidden, true);
  await click('tbSaveSlideshowSources');
  assert.equal(writes.length, 1);
  ble.isConnected = true;
  ble._storeConnection = {};
  client.discovery = null;
  await click('tbReadSlideshowSources');
  assert.equal(writes.length, 1);
  assert.match(rows()[0].textContent, /store 86/);
  assert.equal(el('tbSaveSlideshowSources').disabled, true);
});

test('Legacy playback shows media state regardless of adoption', async () => {
  const { known, el, click } = makeEditor();
  known.get(7).state = STATE.READ_ONLY;
  await click('tbReadSlideshowSources');
  assert.match(el('tbSlideshowSavedMode').textContent, /default store.*Read-only/);
  assert.match(el('tbSlideshowSourceChoice').options[0].textContent, /Media not adopted/);
});

test('Inventory invalidation ends the read with a message and permits a fresh read', async () => {
  const { client, el, click } = makeEditor();
  const info = client.info;
  client.info = async id => {
    client.discovery = null;
    return info(id);
  };
  await click('tbReadSlideshowSources');
  assert.match(el('tbSlideshowSourcesStatus').textContent, /Storage changed.*Read them again/);
  assert.equal(el('tbReadSlideshowSources').disabled, false);
  client.info = info;
  await click('tbReadSlideshowSources');
  assert.equal(el('tbSlideshowSourcesStatus').textContent, '');
});

test('A refusal clears the draft, and a successful save reports success when status readback fails', async () => {
  const busy = makeEditor();
  await busy.click('tbReadSlideshowSources');
  busy.setOrder([42]);
  busy.client.configureSlideshow = async () => { throw new Error('Device is busy.'); };
  await busy.click('tbSaveSlideshowSources');
  assert.equal(busy.el('tbSlideshowSourcesStatus').textContent, 'Device is busy. Read slideshow sources again before retrying.');
  assert.equal(busy.el('tbReadSlideshowSources').disabled, false);

  for (const invalidate of [true, false]) {
    const saved = makeEditor();
    await saved.click('tbReadSlideshowSources');
    saved.setOrder([42]);
    const status = saved.client.slideshowInfo.bind(saved.client);
    saved.client.slideshowInfo = async () => {
      if (!invalidate) throw new Error('Status reply failed.');
      saved.client.discovery = null;
      return status();
    };
    await saved.click('tbSaveSlideshowSources');
    assert.deepEqual(saved.writes, [{ mode: ORDERED, ids: [42] }]);
    assert.equal(saved.el('tbSlideshowSourcesStatus').textContent, 'Slideshow sources were saved. Read them again to update slideshow status.');
    assert.equal(saved.el('tbReadSlideshowSources').disabled, false);
  }
});

test('A confirmed save reports success if the display disconnects, with no stale message on a new connection', async () => {
  for (const reconnect of [false, true]) {
    const editor = makeEditor();
    await editor.click('tbReadSlideshowSources');
    editor.setOrder([42]);
    const configure = editor.client.configureSlideshow.bind(editor.client);
    editor.client.configureSlideshow = async (...args) => {
      const result = await configure(...args);
      editor.disconnect();
      if (reconnect) {
        editor.ble.isConnected = true;
        editor.ble._storeConnection = {};
        await editor.click('tbReadSlideshowSources');
      }
      return result;
    };
    await editor.click('tbSaveSlideshowSources');
    if (reconnect) {
      assert.deepEqual(editor.flashes, []);
      assert.equal(editor.el('tbSlideshowSourcesStatus').textContent, '');
      assert.match(editor.rows()[0].textContent, /store 42/);
    } else {
      assert.deepEqual(editor.flashes, ['Slideshow sources were saved. Read them again to update slideshow status.']);
    }
  }
});
