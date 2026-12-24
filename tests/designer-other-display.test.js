// A design made for another display (a preset or a size picked by hand while connected) does not go
// out: the designer names both sizes and offers to change the design to those of the display.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { loadPage } = require('./helpers/page-dom');

/** A drive mode of the display: its packet with number, name and color scheme. */
function mode(number, name, scheme) {
  const data = new Array(37).fill(0);
  data.splice(1, 1 + name.length, number, ...Buffer.from(name));
  data.splice(14, 2, scheme, 1);
  data.fill(0xff, 19, 27);   // no waveforms
  return { id: 0xae, data };
}

/** The designer with a 400x300 black and white display, `answer` given to its questions. */
async function connected({ answer = true, modes = [], rotation = 0, readError = null } = {}) {
  const asked = [], sent = [];
  const page = await loadPage('designer/index.html', { globals: { confirm: text => { asked.push(text); return answer; } } });
  page.run(`bleLib = Object.assign(Object.create(OpenDisplayBLE.prototype), {
    isConnected: true, readFirmwareVersion: async done => done('3.4', null),
    parseConfigBytes: () => ({ packets: [{ id: 0x20, data: [], displayConfig: { instanceNumber: 0,
      pixelWidth: 400, pixelHeight: 300, colorScheme: 0, rotation: ${rotation} } }, ...${JSON.stringify(modes)}] })
  })`);
  page.run('bleLib').readConfig = done => done(readError ? null : [0], readError);
  page.run('bleLib').sendCanvasToDisplay = (canvas, scheme) => { sent.push([canvas.width, canvas.height, scheme]); };
  page.run('loadConfigFromBLE()');
  return { page, asked, sent, send: () => page.run('sendCanvasToDisplay()'),
    set: values => {
      for (const [id, value] of Object.entries(values)) page.$(id).value = value;
      page.$('#colorSchemeSelect').fire('change');
    },
    design: () => ['#displayWidth', '#displayHeight', '#colorSchemeSelect'].map(id => Number(page.$(id).value)) };
}

test('a design in another size is changed to that of the display and goes out with the next click', async () => {
  for (const [rotation, width, height] of [[0, 400, 300], [1, 300, 400]]) {
    for (const other of [[800, 480], [600, 200], [width, 200], [200, height]]) {
      const { asked, sent, send, set, design } = await connected({ rotation });
      set({ '#displayWidth': other[0], '#displayHeight': other[1] });
      await send();
      assert.equal(asked.length, 1);
      assert.ok(asked[0].includes(`${other[0]} × ${other[1]} pixels, the display has ${width} × ${height}.`), asked[0]);
      assert.match(asked[0], /outside the new size is cut off/);
      assert.doesNotMatch(asked[0], /Colors/);
      assert.deepEqual(sent, [], 'first a look at the changed design');
      assert.deepEqual(design(), [width, height, 0]);
      await send();
      assert.deepEqual([asked.length, sent], [1, [[width, height, 0]]]);
    }
  }
});

test('a design in the size of the panel itself goes out without a question', async () => {
  const { asked, sent, send, set } = await connected({ rotation: 1 });
  set({ '#displayWidth': 400, '#displayHeight': 300 });
  await send();
  assert.deepEqual([asked, sent], [[], [[400, 300, 0]]]);
});

test('other colors are asked about in the same way', async () => {
  for (const modes of [[], [mode(0, 'full', 0xFF)], [mode(0, 'full', 0)]]) {   // a mode may name the colors of the display
    const { asked, sent, send, set, design } = await connected({ modes });
    set({ '#colorSchemeSelect': 1 });
    await send();
    assert.match(asked[0], /B\/W \+ Red, the display has Monochrome \(B\/W\)/);
    assert.doesNotMatch(asked[0], /pixels|cut off/);
    assert.deepEqual([sent, design()], [[], [400, 300, 0]]);
  }
});

test('without a yes the design stays as it is and nothing is sent', async () => {
  const { page, asked, sent, send, set, design } = await connected({ answer: false });
  set({ '#displayWidth': 200, '#displayHeight': 200, '#colorSchemeSelect': 3 });
  await send();
  assert.equal(asked.length, 1);
  assert.deepEqual([sent, design()], [[], [200, 200, 3]]);
  assert.match(page.$('#bleLog').textContent, /Not sent/);
});

test('the colors of a drive mode with a color scheme of its own need no question', async () => {
  const { asked, sent, send, set } = await connected({ modes: [mode(1, 'gray4', 5)] });
  set({ '#colorSchemeSelect': 5 });
  await send();
  assert.deepEqual([asked, sent], [[], [[400, 300, 5]]]);
});

test('no question when the settings of the display could not be read', async () => {
  const readError = new Error('no answer'), first = await connected({ readError }), later = await connected();
  later.page.run('bleLib').readConfig = done => done(null, readError);   // after a new connection
  later.page.run('loadConfigFromBLE()');
  for (const { asked, sent, send, set } of [first, later]) {
    set({ '#displayWidth': 200, '#displayHeight': 200 });
    await send();
    assert.deepEqual([asked, sent], [[], [[200, 200, 0]]]);
  }
});

test('after a lost link nothing is sent before the settings are read again', async () => {
  const { page, sent, send } = await connected();
  let settings;
  const { isConnected, readFirmwareVersion, parseConfigBytes, sendCanvasToDisplay } = page.run('bleLib');
  page.run('window').OpenDisplayBrowser = { ensureWebBluetoothAvailable: async () => true };
  page.run('bleLib = null; OpenDisplayBLE.prototype.connect = async () => {}; connectBLE()');
  await page.settled();
  const ble = Object.assign(page.run('bleLib'), { isConnected, readFirmwareVersion, parseConfigBytes, sendCanvasToDisplay, readConfig: done => { settings = done; } });
  ble.onConnect();
  settings([0], null);
  ble.onDisconnect();   // and it connects by itself again
  await send();
  ble.onConnect();
  await send();
  assert.deepEqual(sent, []);
  settings([0], null);
  await send();
  assert.equal(sent.length, 1);

  ble.onConnect();
  ble.onDisconnect();
  settings(null, new Error('Not connected'));   // the answer to a read that the lost link ended
  await send();
  assert.equal(sent.length, 1);
});

test('two clicks while the firmware version is still read are one', async () => {
  const { page, asked, sent, send, set } = await connected();
  let version;
  page.run('bleLib').readFirmwareVersion = async done => { version = done; };
  page.run('designerFirmwareVersion = null; readDesignerFirmwareVersion()');
  set({ '#displayWidth': 800, '#displayHeight': 480 });
  const clicks = [send(), send()];
  version({ major: 3, minor: 4 }, null);
  await Promise.all(clicks);
  assert.deepEqual([asked.length, sent], [1, []], 'first a look at the changed design');
  await send();
  assert.equal(sent.length, 1);
});

test('a lost link while the firmware version is read: nothing is sent before both are read again', async () => {
  const { page, sent, send } = await connected(), versions = [];
  page.run('bleLib').readFirmwareVersion = async done => { versions.push(done); };
  page.run('designerFirmwareVersion = null; readDesignerFirmwareVersion()');
  const click = send();
  page.run('settingsPending = true');   // connected again, the settings are still to come
  await Promise.race([send(), page.settled()]);
  assert.match(page.$('#bleStatusText').textContent, /Still reading/);
  page.run('loadConfigFromBLE()');   // here they are, and only then ends the first read of the version
  versions[0]({ major: 3, minor: 4 }, null);
  await click;
  assert.deepEqual(sent, []);
  const next = send();
  versions[1]({ major: 3, minor: 4 }, null);
  await next;
  assert.equal(sent.length, 1);
});

test('nothing is sent before the settings of the display are read', async () => {
  const { page, asked, sent, send, set, design } = await connected(), ble = page.run('bleLib');
  let connect, settings;
  Object.assign(ble, { isConnected: false, connect: () => new Promise(done => { connect = done; }), readConfig: done => { settings = done; } });
  page.run('window').OpenDisplayBrowser = { ensureWebBluetoothAvailable: async () => true };
  page.run('connectBLE()');
  await page.settled();
  set({ '#displayWidth': 800, '#displayHeight': 480 });
  ble.isConnected = true;   // the page opens a session first, then it reads
  await send();
  connect();
  page.run('loadConfigFromBLE()');
  await send();
  assert.deepEqual([asked, sent], [[], []]);
  assert.match(page.$('#bleStatusText').textContent, /Still reading/);
  settings([0], null);
  assert.deepEqual(design(), [400, 300, 0]);
  await send();
  assert.deepEqual([asked, sent], [[], [[400, 300, 0]]]);
});
