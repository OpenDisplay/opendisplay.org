// A WiFi password and FindMy keys have to wait until the display is claimed. "Write them" then adds
// them to the settings the display has by then: what was changed in the meantime stays.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const S = require('../httpdocs/js/od-sec2.js');
const P = require('../httpdocs/js/od-sec2-policy.js');
const { RefDevice } = require('./helpers/sec2-refdevice.js');
const { cut, schemaOf } = require('./helpers/toolbox-compose.js');

const JS = path.join(__dirname, '..', 'httpdocs', 'js');
const NAME = 'OD1A2B3C', KEY = '42'.repeat(16);

/** One packet; `fields` are bytes or a text by their offset. */
function packet(type, fields = {}, size = P.LEGACY_SIZES[type]) {
  const body = new Uint8Array(size);
  for (const [at, value] of Object.entries(fields)) body.set(typeof value === 'string' ? Buffer.from(value) : value, Number(at));
  return { number: 0, type, body };
}
const system = modes => packet(0x01, { 0: [2], 2: [modes] });   // communication_modes: 1 Bluetooth, 4 WiFi
const named = name => packet(0x2C, { 0: name });
const wifi = packet(0x26, { 0: 'HomeNet', 32: 'secret' });
const security = packet(0x27), claimed = packet(0x27, { 0: [1], 1: S.hexToBytes(KEY) });
const findMy = packet(0x2D, { 8: Array(32).fill(7) });
const drive = packet(0xAE, { 0: [1, 2, 3] }, 3);
const bindings = packet(0xB6, { 0: [0, 1, 3] }, 3);
const list = packets => packets.map(p => p.type.toString(16) + ' ' + S.bytesToHex(p.body));

/**
 * The Toolbox without its page, connected to an unclaimed display that was just set up with WiFi and
 * FindMy. `answers`: the button per dialog title. Only the six-digit code of the claim is left out.
 */
async function setUp(answers = {}) {
  answers = { 'Claim this device first': 'strip', Secrets: 'ok', ...answers };
  const dev = new RefDevice({ uid: S.hexToBytes('0102030405060708') });
  // Settings over 200 bytes come in parts: 0x0041 with the length and the first one, then 0x0042.
  const execute = dev._execute.bind(dev);
  let parts, length;
  dev._execute = async (cmd, data) => {
    if (cmd === 0x0041 && data.length === 202) { length = S.readU16le(data, 0); parts = data.slice(2); return Uint8Array.of(0, 0x41); }
    if (cmd !== 0x0042) return execute(cmd, data);
    parts = S.concat(parts, data);
    const reply = parts.length < length ? Uint8Array.of(0, 0) : await execute(0x0041, parts);
    reply[1] = 0x42;
    return reply;
  };
  const asked = [], flashes = [], stored = new Map();
  function element() {
    const e = { children: [], dataset: {}, style: {}, setAttribute() {}, remove() {}, close() {}, focus() {},
      appendChild(c) { e.children.push(c); },
      all: () => [e].concat(...e.children.map(c => c.all())),
      showModal() {
        const title = e.all().find(x => x.textContent).textContent;
        asked.push(title);
        for (const x of e.all()) if (x.type === 'text' || x.type === 'password') x.value = answers.typed ?? '';
        if (answers[title]) setImmediate(e.all().find(x => x.dataset.id === answers[title]).onclick);
      } };
    return e;
  }
  const ctx = { console, performance, crypto: globalThis.crypto, TextEncoder, TextDecoder, URL, URLSearchParams, setTimeout, clearTimeout, setInterval, clearInterval,
    document: { readyState: 'loading', addEventListener() {}, body: element(), createElement: element, getElementById: () => null },
    localStorage: { getItem: k => stored.get(k) ?? null, setItem: (k, v) => stored.set(k, v), removeItem: k => stored.delete(k) },
    navigator: { locks: { request: (_, fn) => fn() }, bluetooth: {}, storage: { persisted: async () => true } } };
  ctx.window = ctx.self = ctx;
  vm.createContext(ctx);
  const run = files => files.forEach(f => vm.runInContext(fs.readFileSync(path.join(JS, f), 'utf8'), ctx, { filename: f }));
  run(['ble-common.js']);
  vm.runInContext(`
    var bleLib = new OpenDisplayBLE({}), instances = { packets: [] }, schema = { packet_types: {} }, simpleConfigSelections = {}, tbFirmwareVersion = '3.5.0';
    bleLib.log = bleLib.setStatus = () => {}; bleLib.delay = async () => {}; bleLib.untilAnswering = async () => {};
    function ensureToolboxBleLib() { return bleLib; } function isAuthError(e) { return OpenDisplayBLE.isAuthError(e); }
    function addLog() {} function toolboxDeviceName() { return '${NAME}'; } function tbSavedKey() { return ''; }`, ctx);
  ctx.tbFlash = text => flashes.push(text);
  run(['od-v3.js', 'od-stores.js', 'od-sec2.js', 'od-sec2-policy.js', 'od-store-bindings.js', 'od-keystore.js', 'od-sec2-session.js', 'ble-sec2.js',
    'od-texts.js', 'od-setup-url.js', 'toolbox-v3.js', 'toolbox-sec2.js']);
  ctx.OpenDisplaySec2Session.Sec2Session.prototype.claim = async function (ui, selection) {
    Object.assign(dev, { kDev: S.hexToBytes(KEY), origin: 'CLAIMED' });
    this.store.stage(this.name, KEY, 'claim');
    this.status = null;
    const result = await this.authenticate({ selection });
    selection.dispose();
    return { ...result, installed: true, key: KEY };
  };
  const ble = vm.runInContext('bleLib', ctx);
  const send = async data => {
    for (const r of await dev.receive(Uint8Array.from(data))) await ble.handleNotification({ target: { value: new DataView(Uint8Array.from(r).buffer) } });
  };
  const device = { id: 'synthetic', name: NAME, addEventListener() {}, removeEventListener() {},
    gatt: { disconnect() { this.connected = false; dev.disconnect(); } } };
  ble.connectToGATT = async () => {
    device.gatt.connected = true;
    Object.assign(ble, { isConnected: true, device,
      characteristic: { properties: { writeWithoutResponse: true }, writeValueWithResponse: send, writeValueWithoutResponse: send, removeEventListener() {} } });
  };
  await ble.connectToGATT();
  await vm.runInContext('ensureAuthenticatedOnConnect()', ctx);
  const write = (...packets) => ble.writeConfig(P.buildBlob(packets));
  const setup = [system(5), wifi, security, named('Setup'), findMy, drive];
  await write(...setup);
  assert.deepEqual(list(P.walk(dev.config).packets), list([system(5), security, named('Setup'), drive]), 'stored without the secrets');
  return { ctx, dev, ble, flashes, write, setup, stored: () => list(P.walk(dev.config).packets),
    async claim() { asked.length = dev.writes = 0; assert.equal(await ctx.TbSec2.claim(device), true, flashes.join(' ')); return asked.filter(title => title === 'Secrets').length; } };
}

test('what was changed between the setup and the claim stays', async () => {
  const w = await setUp();
  await w.write(system(1), security, named('Kitchen'), drive);
  assert.equal(await w.claim(), 1);
  assert.deepEqual(w.stored(), list([system(5), wifi, claimed, named('Kitchen'), findMy, drive]));
  assert.deepEqual([S.readU16le(w.dev.config, 0), P.crcOk(w.dev.config)], [w.dev.config.length, true]);
  assert.equal(await w.claim(), 0, 'asked once');
});

test('settings from elsewhere stay as well, the storage bindings at the end', async () => {
  const w = await setUp();
  w.dev.config = P.buildBlob([system(3), packet(0x26, { 0: 'Guest' }), named('Office'), drive, bindings]);
  await w.claim();
  assert.deepEqual(w.stored(), list([system(7), wifi, named('Office'), findMy, drive, bindings]));
});

test('nothing is written when the settings of the display cannot be read', async () => {
  for (const fault of [w => { w.dev.handlers[0x0040] = () => Uint8Array.of(0xff, 0x40, 0x01); },   // refused
    w => { w.dev.config = P.buildBlob([system(1), packet(0x3F, {}, 4)]); },   // with a packet this page does not know
    w => { w.ble.untilAnswering = async () => { w.ble.isConnected = false; }; }]) {   // the link was lost
    const w = await setUp();
    fault(w);
    await w.claim();
    assert.equal(w.dev.writes, 0);
    assert.match(w.flashes.at(-1), /WiFi password and FindMy keys were not written/);
  }
});

test('a display without settings gets the complete ones', async () => {
  for (const empty of [w => { w.dev.handlers[0x0040] = () => Uint8Array.of(0xff, 0x40, 0, 0); }, w => { w.dev.config = P.buildBlob([security]); }]) {
    const w = await setUp();
    empty(w);
    await w.claim();
    assert.deepEqual(w.stored(), list(w.setup));
  }
});

test('settings that a display gave out without its password: the page asks for it, and writes it after the claim', async () => {
  const w = await setUp({ 'WiFi password': 'ok', typed: 'typed again' });
  w.dev.config = P.buildBlob([system(1)]);   // after a reset
  await w.write(system(5), packet(0x26, { 0: 'HomeNet', 131: [1] }), security, named('Kitchen'), drive);
  assert.deepEqual(w.stored(), list([system(5), security, named('Kitchen'), drive]));
  assert.equal(await w.claim(), 1);
  assert.deepEqual(w.stored(), list([system(5), packet(0x26, { 0: 'HomeNet', 32: 'typed again' }), claimed, named('Kitchen'), drive]));
});

test('"Later" writes nothing', async () => {
  const w = await setUp({ Secrets: 'later' });
  assert.equal(await w.claim(), 1);
  assert.equal(w.dev.writes, 0);
});

/** The page's own setup over Bluetooth, with the same settings again: they are in its editor afterwards. */
async function setUpFromPage({ ctx, setup }) {
  const nothing = () => {}, yes = () => true;
  const element = { classList: { toggle: nothing }, style: { setProperty: nothing } };
  Object.assign(ctx, { schema: schemaOf(), console: { log: nothing, warn: nothing }, TextEncoder, TextDecoder,
    OpenDisplaySlideshow: require('../httpdocs/js/od-slideshow.js'), EDITOR_GROUPS: [], TOOLBOX_CONFIGURE_BTN_LABEL: '',
    editorBaseline: null, tbSharedConfig: null, tbSlideshowInfo: undefined, tbConnectTarget: null, tbScreen: 'settings', configureRunning: false,
    simpleConfigSelections: { driverBoard: {}, display: {}, power: {} }, tbDisplayAvailability: () => ({ selectable: true }),
    validateWifiUi: yes, validateFindMyUi: yes, mergeSimpleConfigToFull: () => ctx.parseRawBytes(P.buildBlob(setup)),
    setSimpleConfigStatus: (text, kind) => assert.notEqual(kind, 'error', text) });
  ctx.document.getElementById = () => element;
  for (const name of ['connectToBleDevice', 'newSetupKey', 'reboot', 'showDone', 'renderBuilderFromInstances', 'renderEditor', 'tbAssertConfigFits',
    'tbAssertStorageConfig', 'tbClearBusy', 'tbRenderSlideshow', 'tbSetBusy', 'tbSyncKeyAfterWrite', 'updateBackButton', 'updateEditorChanges',
    'updateLeaveWarning', 'updateProgressBar', 'updateStepStates']) ctx[name] = nothing;
  vm.runInContext(['startSimpleAutoInstall', 'writeConfigToDevice', 'tbCommitSlideshow', 'tbSlideshowPackets', 'parseRawBytes', 'collectPacketBytes',
    'comparePacketInstancesById', 'parseValueToNumber', 'parseValueToBytes', 'parseSizeToken', 'numToBytesLE', 'bytesToHex', 'hexPad', 'crc16ccitt',
    'crc16ccittOpenDisplayOuter', 'editorMarkClean', 'editorSnapshot', 'editorNormalize', 'editorFieldChanged', 'editorChangeSummary'].map(cut).join('\n'), ctx);
  await ctx.startSimpleAutoInstall();
}

test('the page goes on with the settings of the display: its next write would undo the changes or remove the data again', async () => {
  for (const page of ['as after the setup', 'read before the claim', 'edited']) {
    const w = await setUp(), { ctx } = w;
    await setUpFromPage(w);
    await w.write(system(1), security, named('Kitchen'), drive);
    if (page === 'read before the claim') { ctx.parseRawBytes(w.dev.config); ctx.editorMarkClean(); }
    const names = () => ctx.instances.packets.find(p => p.pid === '44').fields, before = names();
    if (page === 'edited') before.friendly_name = 'Office';
    assert.equal(await w.claim(), 1);
    if (page === 'edited') assert.equal(names(), before, 'a change that is not written yet stays');
    else assert.deepEqual(list(P.walk(Uint8Array.from(ctx.collectPacketBytes())).packets), w.stored(), page);
  }
});
