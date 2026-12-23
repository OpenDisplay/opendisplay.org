// A page left open that nobody uses. A display ends a quiet link so that others can reach it and it
// can sleep (ESP32 and SlideTag after two minutes): such a page must not take it back at once, a page
// in use must. The real pages with the real ble-common.js, a simulated display and simulated time.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { loadPage } = require('./helpers/page-dom');
const { cut } = require('./helpers/toolbox-compose.js');
const { RefDevice } = require('./helpers/sec2-refdevice.js');

const SECOND = 1000, MINUTE = 60 * SECOND, HOUR = 60 * MINUTE;
const settle = () => new Promise(done => setImmediate(done));

/** Simulated time for a page: pass(ms) runs what is due meanwhile, in order. */
function clock() {
  let now = Date.UTC(2026, 11, 1), last = 0;
  const timers = new Map();
  const start = (fn, ms, every) => { timers.set(++last, { fn, at: now + (ms || 0), every }); return last; };
  const stop = id => { timers.delete(id); };
  return {
    now: () => now,
    globals: { Date: class extends Date { constructor(...a) { super(...(a.length ? a : [now])); } static now() { return now; } },
      setTimeout: (fn, ms) => start(fn, ms), clearTimeout: stop, setInterval: (fn, ms) => start(fn, ms, ms), clearInterval: stop },
    async pass(ms) {
      for (const end = now + ms; ;) {
        await settle();
        const [id, due] = [...timers].filter(([, t]) => t.at <= end).sort(([a, s], [b, t]) => s.at - t.at || a - b)[0] || [];
        if (!due) { now = end; return; }
        now = due.at;
        if (due.every) due.at += due.every; else timers.delete(id);
        due.fn();
      }
    }
  };
}

/** Firmware without security. */
const open = {
  answers: { 0x40: [0xff, 0x40], 0x43: [0x00, 0x43, 2, 7, 0], 0x44: [0x00, 0x44, ...new Array(16).fill(0)], 0x46: [0xff, 0x46] },
  async receive(frame) { return [this.answers[frame[1]] || [0x00, frame[1]]]; },
  disconnect() {}
};

/** A display that ends a link which was quiet for two minutes. */
function display(name, time, firmware = open) {
  const lost = new Set(), listeners = new Set();
  let used = 0;
  const characteristic = {
    properties: { writeWithoutResponse: true }, async startNotifications() {},
    addEventListener: (type, fn) => listeners.add(fn), removeEventListener: (type, fn) => listeners.delete(fn),
    async writeValueWithoutResponse(data) {
      const frame = Uint8Array.from(data);
      d.sent.push(frame[1]);
      // Questions that need no login do not count as use (firmware shared/core/od_dispatch.c).
      if (![0x43, 0x44, 0x46].includes(frame[1])) used = time.now();
      for (const reply of d.silent ? [] : await firmware.receive(frame)) {
        characteristic.value = new DataView(Uint8Array.from(reply).buffer);
        for (const fn of [...listeners]) fn({ target: characteristic });
      }
      if (firmware.closed) d.drop();
    }
  };
  const d = {
    id: name, name, sent: [], links: 0, silent: false,
    addEventListener: (type, fn) => lost.add(fn), removeEventListener: (type, fn) => lost.delete(fn),
    gatt: {
      connected: false,
      async connect() { if (!this.connected) { this.connected = true; d.links++; used = time.now(); } return this; },
      disconnect() { if (this.connected) d.drop(); },
      async getPrimaryService() { return { getCharacteristic: async () => characteristic }; }
    },
    drop() { d.gatt.connected = false; firmware.disconnect(); for (const fn of [...lost]) fn(); },
    endQuietLink() { if (d.gatt.connected && time.now() - used >= 2 * MINUTE) d.drop(); }
  };
  time.globals.setInterval(() => d.endQuietLink(), SECOND);
  return d;
}

const PAGES = {
  'the Designer': ['designer/index.html', '#bleConnectButton', '#bleStatusText'],
  'the BLE Tester': ['firmware/display/index.html', '#connectbutton', '#statusText'],
  'the battery page': ['firmware/battery/index.html', '#connectbutton', '#statusText']
};
const LEFT = /not in use/;

/** One of the pages, connected to display A by a press on Connect. use() is a click somewhere on the page. */
async function connected(name, firmware) {
  const [file, button, status] = PAGES[name];
  const time = clock(), a = display('OD_A', time, firmware), b = display('OD_B', time);
  const events = {}, asked = [];
  const bluetooth = { next: a, async requestDevice() { return this.next; } };
  const page = await loadPage(file, { globals: { ...time.globals,
    navigator: { userAgent: 'node', bluetooth, locks: { request: (_, fn) => fn() } },
    prompt: text => { asked.push(text); return null; },
    addEventListener: (type, fn) => { (events[type] ||= []).push(fn); } } });
  // The stand-in page has no storage panel, and this is not about it.
  page.run('globalThis.OpenDisplayStoreManager = class { connect() {} disconnect() {} onBusyChange() {} }');
  const use = (type = 'pointerdown') => { for (const fn of events[type] || []) fn({ type }); };
  const press = async () => { use(); page.$(button).click(); await time.pass(10 * SECOND); };
  const seen = { ...time, a, b, bluetooth, page, asked, use, press, status: () => page.$(status).textContent, ble: () => page.run('bleLib') };
  await press();
  assert.equal(a.gatt.connected, true);
  return seen;
}

for (const name of Object.keys(PAGES)) {
  test(`${name}, left open and not used, leaves the display alone, and takes it back when somebody returns`, async () => {
    const p = await connected(name);
    await p.pass(8 * HOUR);
    assert.equal(p.a.gatt.connected, false);
    assert.ok(p.a.links <= 3, p.a.links + ' connections in eight hours without a touch');
    assert.match(p.status(), LEFT);

    p.use('keydown');
    await p.pass(10 * SECOND);
    assert.equal(p.a.gatt.connected, true);
    assert.equal(p.ble().isConnected, true);
    assert.doesNotMatch(p.status(), LEFT);
  });

  test(`${name} in use connects again each time the display ends the link`, async () => {
    const p = await connected(name);
    for (let minutes = 0; minutes < 60; minutes += 4) { await p.pass(4 * MINUTE); p.use('wheel'); }
    await p.pass(10 * SECOND);
    assert.equal(p.a.gatt.connected, true);
    assert.ok(p.a.links >= 25, p.a.links + ' connections in an hour');
  });

  test(`${name}: Connect after the pause opens the list, and only the chosen display is connected`, async () => {
    const p = await connected(name);
    await p.pass(HOUR);
    const before = p.a.links;
    p.bluetooth.requestDevice = async function () { await new Promise(done => p.globals.setTimeout(done, 20 * SECOND)); return p.b; };
    await p.press();
    assert.equal(p.a.links, before, 'the previous display is left alone while the list is open');
    await p.pass(30 * SECOND);
    p.use();
    await p.pass(30 * SECOND);
    assert.equal(p.b.gatt.connected, true);
    assert.equal(p.a.links, before);
    assert.equal(p.ble().device, p.b);
  });

  test(`${name}: after Disconnect a click does not connect again`, async () => {
    const p = await connected(name);
    p.ble().disconnect();
    p.use();
    await p.pass(10 * MINUTE);
    p.use();
    await p.pass(MINUTE);
    assert.equal(p.a.gatt.connected, false);
    assert.equal(p.a.links, 1);
  });
}

test('an upload that the display breaks off is followed by a reconnect, also when nobody touches the page', async () => {
  const p = await connected('the Designer');
  for (let minutes = 0; minutes < 20; minutes++) { await p.ble().sendHexCommand('0040'); await p.pass(MINUTE); }
  assert.equal(p.a.links, 1);
  p.a.silent = true;
  const written = p.ble().writeConfig(new Uint8Array(300)).catch(error => error);
  await p.pass(5 * SECOND);
  p.a.silent = false;
  p.a.drop();
  await p.pass(20 * SECOND);
  assert.ok((await written).message, 'the upload failed');
  assert.equal(p.a.gatt.connected, true);
});

test('a link that drops every few seconds is given up, too, once nobody uses the page', async () => {
  const p = await connected('the Designer');
  for (let seconds = 0; seconds < 3600; seconds += 20) { if (p.a.gatt.connected) p.a.drop(); await p.pass(20 * SECOND); }
  assert.equal(p.a.gatt.connected, false);
  assert.match(p.status(), LEFT);
});

test('the sensor query of the BLE Tester is no use of the page', async () => {
  const p = await connected('the BLE Tester');
  p.page.run('lastDeviceParsedConfigForMsd = {}; setupSensorCard()');
  await p.pass(5 * MINUTE);
  assert.ok(p.a.sent.filter(cmd => cmd === 0x44).length > 2, 'it asks');
  await p.pass(HOUR);
  assert.equal(p.a.gatt.connected, false);
});

test('the settings editor of the Toolbox shows it as well', async () => {
  const p = await connected('the Designer');
  await p.pass(HOUR);
  assert.match(p.status(), LEFT);
  const bar = { textContent: 'Connect to read the configuration.' };
  const setStatus = vm.runInNewContext(cut('setStatus') + ';setStatus', { document: { getElementById: () => bar }, tbFollowConnection() {} });
  setStatus(p.status());
  assert.equal(bar.textContent, p.status());
});

for (const name of Object.keys(PAGES)) {
  test(`${name}: a claimed display is left alone when the user closed the question for its key`, async () => {
    const p = await connected(name, new RefDevice({ uid: new Uint8Array(8).fill(1), kDev: new Uint8Array(16).fill(0x42) }));
    const asked = p.asked.length;
    assert.ok(asked > 0);
    for (let minutes = 0; minutes < 20; minutes++) { p.use(); await p.pass(MINUTE); }
    assert.equal(p.asked.length, asked, 'not asked again');
    assert.equal(p.a.links, 1);
    assert.equal(p.a.gatt.connected, false);
    await p.press();
    assert.equal(p.a.gatt.connected, true);
    assert.ok(p.asked.length > asked, 'asked after a press on Connect');
  });
}
