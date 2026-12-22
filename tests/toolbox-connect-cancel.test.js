// Closing the Bluetooth list without a choice ends that attempt: the next one starts clean.
// Runs the page's connection functions on the real ble-common.js.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { cut } = require('./helpers/toolbox-compose.js');

const LIBRARY = fs.readFileSync(path.join(__dirname, '..', 'httpdocs', 'js', 'ble-common.js'), 'utf8') + ';this.OpenDisplayBLE = OpenDisplayBLE;';
const cancelled = () => Object.assign(new Error('User cancelled the requestDevice() chooser.'), { name: 'NotFoundError' });

/** The page, not connected. Every Bluetooth list it opens waits in `lists` for a choice. */
function page() {
  const characteristic = { properties: {}, async startNotifications() {}, addEventListener() {}, removeEventListener() {} };
  const display = { id: 'a', name: 'OD_A', addEventListener() {}, removeEventListener() {}, gatt: { connected: false,
    async connect() { this.connected = true; return this; }, disconnect() { this.connected = false; },
    getPrimaryService: async () => ({ getCharacteristic: async () => characteristic }) } };
  const lists = [], ready = [], reads = [];
  const none = () => {};
  const ctx = {
    window: {}, console, crypto: globalThis.crypto, URL, clearTimeout, setTimeout: (fn, ms) => setTimeout(fn, ms / 100),
    navigator: { bluetooth: { requestDevice: () => new Promise((resolve, reject) => {
      lists.push({ choose: () => resolve(display), close: () => reject(cancelled()) });
      ready.splice(0).forEach(r => r());
    }) } },
    document: { getElementById: () => ({ value: 'OD' }), querySelector: () => null },
    bleLib: null, bleConnectResolve: null, bleConnectReject: null, tbMode: 'setup', tbFirmwareVersion: '', tbConnectTarget: null,
    OpenDisplayV3: { firmwareGeneration: () => 'v3' }, ensureWebBluetoothAvailable: async () => true, tbInstalledNameFilter: () => '',
    ensureAuthenticatedOnConnect: async () => {}, tbReadFirmwareVersion: async () => '3.4.0', tbReadSlideshowInfo: async () => {},
    addLog: none, setStatus: none, tbSetBusy: none, tbClearBusy: none, updateEditorDeviceBar: none, handleNotification: none,
    tbAskForKey: none, tbRefreshInstallFlow: none,
    editorChangeSummary: () => ({ count: 0 }), editorReadConfig: () => reads.push(ctx.bleLib.device.name)
  };
  vm.createContext(ctx);
  vm.runInContext(LIBRARY + ['connectToBleDevice', 'ensureToolboxBleLib', 'preConnect'].map(cut).join('\n'), ctx);
  const list = async n => { while (lists.length <= n) await new Promise(r => ready.push(r)); return lists[n]; };
  return { ctx, list, reads };
}
const settled = () => new Promise(r => setTimeout(r, 200));

test('the editor reads the display it connects to, also after a list was closed without a choice', async () => {
  for (const closedBefore of [0, 1, 2]) {
    const { ctx, list, reads } = page();
    for (let i = 0; i < closedBefore; i++) {
      const attempt = ctx.connectToBleDevice();
      (await list(i)).close();
      await assert.rejects(attempt, /cancelled/);
    }
    ctx.tbMode = 'edit';
    ctx.preConnect();
    (await list(closedBefore)).choose();
    await settled();
    assert.equal(ctx.bleLib.isConnected, true);
    assert.deepEqual(reads, ['OD_A'], closedBefore + ' closed before');
  }
});

test('a list that closes because a second attempt opened its own leaves that attempt alone', async () => {
  const { ctx, list } = page();
  const first = ctx.connectToBleDevice();
  await list(0);
  const second = ctx.connectToBleDevice();
  const open = await list(1);
  (await list(0)).close();
  await assert.rejects(first, /cancelled/);
  open.choose();
  await Promise.race([second, settled().then(() => assert.fail('the second attempt never settled'))]);
  assert.equal(ctx.bleLib.isConnected, true);
});
