// Choosing another display while the previous one is still reconnecting: the timer, an attempt in
// flight and the events of the previous display must not reach the one chosen now. Runs the real
// ble-common.js, and on top of it the connection functions of the Toolbox page and the whole designer
// and battery page.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { cut } = require('./helpers/toolbox-compose.js');
const { loadPage } = require('./helpers/page-dom.js');

const HTTPDOCS = path.join(__dirname, '..', 'httpdocs');
const LIBRARY = fs.readFileSync(path.join(HTTPDOCS, 'js', 'ble-common.js'), 'utf8') + ';this.OpenDisplayBLE = OpenDisplayBLE;';
const PAGE = fs.readFileSync(path.join(HTTPDOCS, 'firmware', 'toolbox', 'index.html'), 'utf8');
const SPEED = 100;   // the library's fixed waits, divided by this
const wait = ms => new Promise(r => setTimeout(r, ms / SPEED));

/**
 * A display as Web Bluetooth shows it. While `away`, gatt.connect() stays pending until answer() or refuse().
 * It answers only the version question.
 */
function display(name) {
  const listeners = new Set();
  let onFrame = () => {};
  const characteristic = {
    owner: name, properties: {}, async startNotifications() {},
    addEventListener: (type, fn) => { onFrame = fn; }, removeEventListener() {},
    async writeValueWithResponse(data) {
      if (data[1] !== 0x43) return;
      characteristic.value = new DataView(Uint8Array.of(0x00, 0x43, 2, 7, 0, 0).buffer);
      onFrame({ target: characteristic });
    }
  };
  let pending = [];
  const d = {
    id: name, name, away: false, stale: false, broken: false,
    addEventListener: (type, fn) => listeners.add(fn),
    removeEventListener: (type, fn) => listeners.delete(fn),
    gatt: {
      connected: false,
      async connect() {
        if (d.away) await new Promise((resolve, reject) => pending.push({ resolve, reject }));
        this.connected = true;
        return this;
      },
      disconnect() { if (this.connected) d.drop(); },
      async getPrimaryService() {
        if (d.stale) throw Object.assign(new Error('No Services matching UUID'), { name: 'NotFoundError' });
        return { getCharacteristic: async () => { if (d.broken) throw new Error('Setup failed'); return characteristic; } };
      }
    },
    drop() { d.gatt.connected = false; for (const fn of [...listeners]) fn(); },
    answer() { d.away = false; for (const p of pending.splice(0)) p.resolve(); },
    refuse() { for (const p of pending.splice(0)) p.reject(Object.assign(new Error('Connection failed for unknown reason.'), { name: 'NetworkError' })); }
  };
  return d;
}

function browser() {
  const bluetooth = { picks: 0, async requestDevice() { this.picks++; return this.choose(); } };
  const ctx = {
    window: {}, console, document: {}, navigator: { bluetooth }, crypto: globalThis.crypto, URL,
    setTimeout: (fn, ms) => setTimeout(fn, ms / SPEED), clearTimeout
  };
  vm.createContext(ctx);
  vm.runInContext(LIBRARY, ctx);
  return { ctx, bluetooth };
}

/** The library, connected to display A. `seen` holds what the page is told. */
async function connected() {
  const { ctx, bluetooth } = browser();
  const seen = [];
  const a = display('OD_A'), b = display('OD_B');
  const ble = new ctx.OpenDisplayBLE({
    maxReconnectAttempts: 3, reconnectDelay: 2500, onLog() {}, onStatusChange() {},
    onConnect: () => seen.push('connect ' + ble.device?.name + ' on ' + ble.characteristic?.owner),
    onDisconnect: () => seen.push('disconnect'),
    onError: e => seen.push('error ' + e.message)
  });
  bluetooth.choose = () => a;
  await ble.connect('OD');
  assert.deepEqual(seen.splice(0), ['connect OD_A on OD_A']);
  return { ble, a, b, seen, bluetooth };
}

test('a display chosen while the previous one reconnects gets the commands', { concurrency: true }, async t => {
  const before = {
    'reconnect timer still running': [0, 0],
    'reconnect starts while the list is open': [0, 4000],
    'reconnect already in flight': [4000, 0]
  };
  const runs = [];
  for (const [when, [lost, choosing]] of Object.entries(before)) for (const outcome of ['answer', 'refuse']) for (const delay of [500, 6000]) {
    // The previous display answers, or fails for good, while the new one connects or later.
    runs.push(t.test(`${when}, ${outcome} ${delay} ms after the choice`, async () => {
      const { ble, a, b, seen, bluetooth } = await connected();
      a.away = true;
      a.drop();
      await wait(lost);
      bluetooth.choose = async () => { await wait(choosing); return b; };
      const connect = ble.connect('OD');
      await wait(choosing + delay);
      a[outcome]();
      await connect;
      await wait(20000);
      assert.deepEqual(seen, ['disconnect', 'connect OD_B on OD_B']);
      assert.equal(ble.isConnected, true);
      assert.equal(ble.device, b);
      assert.equal(ble.characteristic.owner, 'OD_B');
      assert.equal(a.gatt.connected, false);
    }));
  }
  await Promise.all(runs);
});

test('a previous display that answers while the list is open does not take the connection', async () => {
  const { ble, a, b, seen, bluetooth } = await connected();
  a.drop();
  bluetooth.choose = async () => { await wait(12000); return b; };
  await ble.connect('OD');
  assert.deepEqual(seen, ['disconnect', 'connect OD_B on OD_B']);
  assert.equal(a.gatt.connected, false);
});

test('a previous display whose setup failed can drop without ending the new connection', async () => {
  const { ble, a, b, seen, bluetooth } = await connected();
  await ble.disconnect();
  a.broken = true;
  await assert.rejects(ble.connect('OD'), /Setup failed/);
  assert.equal(a.gatt.connected, true);
  bluetooth.choose = () => b;
  await ble.connect('OD');
  a.drop();
  assert.equal(seen.at(-1), 'connect OD_B on OD_B');
  assert.equal(ble.isConnected, true);
});

test('a choice that fails is not tried again for the previous display', async () => {
  const { ble, a, b, bluetooth } = await connected();
  a.drop();
  b.away = true;
  bluetooth.choose = () => b;
  const connect = ble.connect('OD');
  await wait(500);
  b.refuse();
  await assert.rejects(connect, /Connection failed/);
  b.away = false;
  await wait(20000);
  assert.equal(ble.isConnected, false);
  assert.equal(b.gatt.connected, false);
});

test('the display chosen again while it reconnects connects once', async () => {
  // Browsers may hand out a new object for the same display.
  for (const same of [d => d, d => ({ ...d })]) {
    const { ble, a, seen, bluetooth } = await connected();
    a.away = true;
    a.drop();
    await wait(4000);
    bluetooth.choose = () => same(a);
    const connect = ble.connect('OD');
    await wait(1000);
    a.answer();
    await connect;
    await wait(20000);
    assert.deepEqual(seen, ['disconnect', 'connect OD_A on OD_A']);
    assert.equal(ble.isConnected, true);
    assert.equal(a.gatt.connected, true);
  }
});

test('closing the list without a choice ends the reconnect', async () => {
  const { ble, a, seen, bluetooth } = await connected();
  a.away = true;
  a.drop();
  await wait(4000);
  bluetooth.choose = () => { throw Object.assign(new Error('User cancelled'), { name: 'NotFoundError' }); };
  await assert.rejects(ble.connect('OD'), /cancelled/);
  a.answer();
  await wait(20000);
  assert.deepEqual(seen, ['disconnect']);
  assert.equal(ble.isConnected, false);
  assert.equal(a.gatt.connected, false);
});

test('what the previous display shows and measured is not taken for the one chosen now', async () => {
  const { ble, a, b, bluetooth } = await connected();
  const kept = ble.driveFrameState = { etag: 7, frame: [1], key: 'drive' };
  ble.partialState.etag = 7;
  ble.lastPanelTempC = 8;
  a.drop();
  await wait(10000);
  assert.deepEqual([ble.isConnected, ble.driveFrameState, ble.partialState.etag, ble.lastPanelTempC], [true, kept, 7, 8]);
  await ble.disconnect();
  bluetooth.choose = () => b;
  await ble.connect('OD');
  assert.deepEqual([ble.isConnected, ble.driveFrameState, ble.partialState.etag, ble.lastPanelTempC], [true, null, 0, null]);
});

test('the key of the previous display is not tried at the one chosen now', async () => {
  const { ble, a, b, bluetooth } = await connected();
  const has = () => !!ble.encryptionSession.masterKey;
  await ble.setEncryptionKey('42'.repeat(16));
  await ble.disconnect();
  await ble.connect('OD');
  assert.deepEqual([ble.device, has()], [a, true]);
  await ble.disconnect();
  bluetooth.choose = () => b;
  await ble.connect('OD');
  assert.deepEqual([ble.device, has()], [b, false]);
});

test('a display chosen after all attempts for the previous one failed is reconnected as well', async () => {
  const { ble, a, b, bluetooth } = await connected();
  a.away = true;
  a.drop();
  for (let i = 0; i < 3; i++) { await wait(9000); a.refuse(); }
  await wait(1000);
  assert.equal(ble.device, null);
  bluetooth.choose = () => b;
  const connect = ble.connect('OD');
  await wait(500);
  b.drop();   // while the page is still setting it up
  await assert.rejects(connect);
  await wait(9000);
  assert.deepEqual([ble.isConnected, ble.device], [true, b]);
});

test('a lost display still reconnects by itself, after failed attempts too', async () => {
  const { ble, a, seen } = await connected();
  a.away = true;
  a.drop();
  await wait(4000);
  a.refuse();
  await wait(1000);
  a.answer();
  await wait(9000);
  assert.equal(ble.isConnected, true);
  assert.equal(ble.device, a);
  assert.deepEqual(seen.filter(x => !x.startsWith('error')), ['disconnect', 'connect OD_A on OD_A']);
});

test('a fast write that failed on the previous display does not slow down the next one', async () => {
  for (const late of [false, true]) {
    const { ble, b, bluetooth } = await connected();
    let fail;
    // Chrome gives this name to a passing failure too.
    ble.characteristic.writeValueWithoutResponse = () => new Promise((resolve, reject) => {
      fail = () => reject(Object.assign(new Error('GATT operation failed for unknown reason.'), { name: 'NotSupportedError' }));
    });
    const ask = () => ble.writeCommandValue(Uint8Array.of(0x00, 0x43));
    const write = ask();
    if (!late) { fail(); await write; }
    await ble.disconnect();
    bluetooth.choose = () => b;
    await ble.connect('OD');
    if (late) { fail(); await write; }
    let fast = 0;
    ble.characteristic.writeValueWithoutResponse = async () => { fast++; };
    await ask();
    assert.equal(fast, 1, late ? 'failed late' : 'failed at once');
  }
});

test('disconnect() also ends an attempt in flight, and the device can be connected again', async () => {
  const { ble, a, seen } = await connected();
  a.away = true;
  a.drop();
  await wait(4000);
  await ble.disconnect();
  a.answer();
  await wait(20000);
  assert.deepEqual(seen.splice(0), ['disconnect', 'disconnect']);
  assert.equal(a.gatt.connected, false);
  await ble.connect('OD', { useCachedDevice: true });
  assert.deepEqual(seen.splice(0), ['connect OD_A on OD_A']);
  await ble.disconnect();
  assert.equal(await ble.connectToGATT(), true);
  // The login after the connection is part of the attempt.
  await ble.disconnect();
  seen.length = 0;
  ble.constructor.secureOnConnect = () => wait(3000);
  const login = ble.connect('OD', { useCachedDevice: true });
  await wait(2500);
  assert.equal(ble.isConnected, true);
  await ble.disconnect();
  await login;
  assert.deepEqual(seen, ['disconnect']);
});

test('a previous display stuck in the stale-cache retry does not hide that the new one dropped', async () => {
  const { ble, a, b, seen, bluetooth } = await connected();
  a.stale = true;
  a.drop();
  await wait(2700);
  a.away = true;   // its service is not found, and it is gone for the retry
  await wait(2000);
  bluetooth.choose = () => b;
  await Promise.race([ble.connect('OD'), wait(6000)]);
  b.drop();
  assert.deepEqual(seen, ['disconnect', 'connect OD_B on OD_B', 'disconnect']);
  assert.equal(ble.isConnected, false);
});

test('a claim of another display does not wait for the previous one', async () => {
  const { ble, a, b, seen } = await connected();
  a.away = true;
  a.drop();
  await wait(4000);
  ble.device = b;
  const selection = { check() {}, cancel() {} };
  const claim = ble.connectToGATT(selection);
  a.answer();
  await wait(500);
  // One attempt per display: the late answer did not end this one.
  await assert.rejects(ble.connectToGATT(selection), /Connection in progress/);
  assert.equal(await claim, true);
  await wait(9000);
  assert.deepEqual(seen, ['disconnect']);
  assert.equal(ble.isConnected, true);
  assert.equal(ble.characteristic.owner, 'OD_B');
  assert.equal(a.gatt.connected, false);
});

/** The Toolbox page's connection functions around the real library, on the screen after a finished setup. */
async function toolbox() {
  const { ctx, bluetooth } = browser();
  const el = () => ({ value: 'OD', dataset: {}, style: {}, classList: { toggle() {} }, getBoundingClientRect: () => ({ top: 0 }) });
  const elements = {};
  Object.assign(ctx, {
    document: { getElementById: id => elements[id] ||= el(), querySelector: () => null, querySelectorAll: () => [], body: { dataset: {} } },
    bleLib: null, bleConnectResolve: null, bleConnectReject: null, tbBluetoothProblem: '', tbBluetoothOff: false,
    tbMode: 'setup', tbScreen: 'start', tbPath: 'usb', tbFirmwareVersion: '', tbSharedConfig: null, tbLinkDeviceKnown: false,
    tbHistoryIdx: 0, tbNameWait: 0, configureRunning: false, tbDeviceFromLink: false, instances: { packets: [] }, editorBaseline: null,
    TB_MODE_TEXT: { setup: {}, update: {} },
    OpenDisplayV3: { firmwareGeneration: () => 'v3' }, OpenDisplaySlideshow: { isTable: () => false },
    ensureWebBluetoothAvailable: async () => true, tbReadFirmwareVersion: async () => '3.5.0', tbScreenOrder: () => []
  });
  ctx.window.history = { replaceState() {}, pushState() {} };
  ctx.window.location = {};
  for (const name of ['addLog', 'setStatus', 'handleNotification', 'tbAskForKey', 'ensureAuthenticatedOnConnect', 'tbRefreshInstallFlow',
    'tbReadSlideshowInfo', 'updateEditorDeviceBar', 'tbRenderSlideshowResult', 'tbInstalledNameFilter', 'updateStartScreen', 'placeSetupOptions',
    'updateBackButton', 'updateDeviceContext', 'updatePartsContinue', 'tbHistoryState', 'resetInstallState', 'updateProgressBar',
    'updateSimpleConfigStatus', 'tbForgetDisplay']) ctx[name] = () => {};
  vm.runInContext(['ensureToolboxBleLib', 'connectToBleDevice', 'showScreen', 'resetSetupFlow'].map(cut).join('\n'), ctx);
  const a = display('OD_A'), b = display('OD_B');
  bluetooth.choose = () => a;
  await ctx.connectToBleDevice();
  ctx.showScreen('done');
  return { ctx, bluetooth, a, b };
}

test('setting up another display lets go of the one that is still restarting', async () => {
  for (const [mode, screen, restarting] of [['setup', 'start', 1000], ['setup', 'start', 4000], ['update', 'device', 4000]]) {
    const { ctx, bluetooth, a, b } = await toolbox();
    ctx.tbMode = mode;
    a.away = true;
    a.drop();
    await wait(restarting);
    ctx.resetSetupFlow();
    assert.equal(ctx.tbScreen, screen);
    a.answer();
    await wait(20000);
    assert.equal(ctx.bleLib.isConnected, false);
    assert.equal(a.gatt.connected, false);
    // The next connection asks which display, instead of answering "Already connected".
    bluetooth.choose = () => b;
    await ctx.connectToBleDevice();
    assert.equal(bluetooth.picks, 2);
    assert.equal(ctx.bleLib.device, b);
    assert.equal(ctx.bleLib.characteristic.owner, 'OD_B');
  }
});

test('the start screen does not go on reconnecting', async () => {
  const lostOnHome = await toolbox();
  lostOnHome.ctx.tbScreen = 'home';
  lostOnHome.a.drop();
  const returned = await toolbox();
  returned.a.away = true;
  returned.a.drop();
  await wait(4000);
  returned.ctx.showScreen('start');
  returned.a.answer();
  await wait(20000);
  for (const { ctx, a } of [lostOnHome, returned]) {
    assert.equal(ctx.tbScreen, 'start');
    assert.equal(ctx.bleLib.isConnected, false);
    assert.equal(a.gatt.connected, false);
  }
  assert.match(lostOnHome.ctx.document.getElementById('tbStartStatus').textContent, /Connect again/);
});

test('installing over USB after a failed Bluetooth attempt does not set up the display from that attempt', async () => {
  for (const later of [1000, 9000]) {
    const { ctx, bluetooth, a, b } = await toolbox();
    ctx.tbScreen = 'start';
    a.drop();
    await wait(later);
    const from = PAGE.indexOf("document.getElementById('tbStartUsbBtn').onclick");
    vm.runInContext(PAGE.slice(from, PAGE.indexOf("document.getElementById('tbHomeEditBtn').onclick", from)), ctx);
    ctx.document.getElementById('tbStartUsbBtn').onclick();
    assert.equal(ctx.tbScreen, 'device');
    await wait(20000);
    assert.equal(a.gatt.connected, false);
    bluetooth.choose = () => b;
    await ctx.connectToBleDevice();
    assert.equal(ctx.bleLib.characteristic.owner, 'OD_B');
  }
});

test('the done screen and the editor keep the display through its restart', async () => {
  for (const [mode, screen] of [['setup', 'done'], ['edit', 'start']]) {
    const { ctx, a } = await toolbox();
    Object.assign(ctx, { tbMode: mode, tbScreen: screen, editorChangeSummary: () => ({ count: 1 }) });
    a.drop();
    await wait(9000);
    assert.equal(ctx.bleLib.isConnected, true, mode);
    assert.equal(ctx.bleLib.device, a, mode);
  }
});

/** The designer or the battery page, connected to display A with its own button. */
async function page(file, buttonId, statusId) {
  const a = display('OD_A'), b = display('OD_B');
  const bluetooth = { requestDevice: async () => bluetooth.choose(), choose: () => a };
  const p = await loadPage(file, { globals: {
    setTimeout: (fn, ms) => setTimeout(fn, ms / SPEED), clearTimeout, navigator: { userAgent: 'node', bluetooth }
  } });
  const button = p.$('#' + buttonId);
  const press = async (label, next) => {
    assert.equal(button.textContent, label);
    button.click();
    for (let i = 0; i < 400 && button.textContent !== next; i++) await wait(100);
    assert.equal(button.textContent, next);
  };
  await press('Connect', 'Disconnect');
  return { a, b, bluetooth, press, button, status: () => p.$('#' + statusId).textContent, connected: () => p.run('bleLib.isConnected') };
}

for (const [name, ...where] of [
  ['designer', 'designer/index.html', 'bleConnectButton', 'bleStatusText'], ['battery page', 'firmware/battery/index.html', 'connectbutton', 'statusText']
]) {
  test(`${name}: Disconnect frees the display that was chosen again while it reconnected`, async () => {
    for (const restarting of [1000, 4000]) {
      const { a, press, button, status, connected } = await page(...where);
      a.away = true;
      a.drop();
      await wait(restarting);
      setTimeout(() => a.answer(), 1000 / SPEED);
      await press('Connect', 'Disconnect');
      assert.equal(connected(), true);
      await wait(6000);
      await press('Disconnect', 'Connect');
      await wait(20000);
      assert.equal(a.gatt.connected, false);
      assert.deepEqual([button.textContent, status()], ['Connect', 'Disconnected']);
    }
  });

  test(`${name}: Connect pressed just before the display is back leaves the page connected`, async () => {
    const { a, bluetooth, press, button, connected } = await page(...where);
    let available;
    bluetooth.getAvailability = () => new Promise(resolve => { available = resolve; });
    bluetooth.choose = () => assert.fail('no list for a page that is connected');
    a.drop();
    await press('Connect', 'Disconnect');   // the display is back before the browser says that it has Bluetooth
    available(true);
    await wait(1000);
    assert.deepEqual([connected(), button.textContent, button.disabled], [true, 'Disconnect', false]);
    await press('Disconnect', 'Connect');
    assert.equal(a.gatt.connected, false);
  });

  test(`${name}: a display that answers only after Connect was pressed again stays connected`, async () => {
    const { a, press, button, connected } = await page(...where);
    await press('Disconnect', 'Connect');
    a.away = true;
    button.click();
    await wait(50000);   // longer than a page may wait for a link
    setTimeout(() => a.answer(), 1000 / SPEED);
    await press(button.textContent, 'Disconnect');
    await wait(20000);
    assert.deepEqual([connected(), a.gatt.connected, button.textContent], [true, true, 'Disconnect']);
    await press('Disconnect', 'Connect');
    await wait(20000);
    assert.equal(a.gatt.connected, false);
  });

  test(`${name}: another display chosen meanwhile is the only one connected`, async () => {
    const { a, b, bluetooth, press, connected } = await page(...where);
    a.drop();
    await wait(1000);
    bluetooth.choose = () => b;
    await press('Connect', 'Disconnect');
    await wait(20000);
    assert.deepEqual([a.gatt.connected, b.gatt.connected, connected()], [false, true, true]);
    await press('Disconnect', 'Connect');
    await wait(20000);
    assert.deepEqual([a.gatt.connected, b.gatt.connected], [false, false]);
  });
}
