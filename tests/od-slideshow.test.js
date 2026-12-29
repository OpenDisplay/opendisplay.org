'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const V3 = require('../httpdocs/js/od-v3.js');
const S = require('../httpdocs/js/od-slideshow.js');
const { cut, schemaOf } = require('./helpers/toolbox-compose.js');

// py-opendisplay/tests/unit/test_actions.py: BOOT, BUTTON, NFC, HOST, LONG, TIMER,
// test_unknown_values_and_zero_steps_round_trip and test_replace_and_remove_only_canonical_slideshow_entries.
const BOOT = '0e01000001020111040a02000000';
const BUTTON = '0a020000010101210800';
const NFC = '0a040000010104020000';
const HOST = '0a053412010103070000';
const LONG = '0a03c800010103090000';
const TIMER = '0a080100010105000000';
const UNKNOWN_AND_EMPTY = '0aa53412e70140030405060500008000';
const NEXT_PREV_SHUFFLE = '0a0201000101060000000a0202000101070000000a083c00010106000000';
const WAKE_SHUFFLE = '0a090000010106000000';
const parse = body => S.parseActionTable(V3.hexToBytes(body));
const encode = entries => V3.bytesToHex(S.serializeActionTable(entries));

test('action codec shares the firmware and Python vectors, including unknown bytes and zero steps', () => {
  const body = BOOT + BUTTON + NFC + HOST + LONG + TIMER + UNKNOWN_AND_EMPTY;
  const entries = parse(body);
  assert.equal(encode(entries), body);
  assert.deepEqual(entries[0], { trigger: 1, arg: 0, flags: 1, steps: [
    { effect: 1, arg0: 17, arg1: 4, delay: 10 }, { effect: 2, arg0: 0, arg1: 0, delay: 0 }
  ] });
  assert.deepEqual(entries[3], { trigger: 5, arg: 0x1234, flags: 1, steps: [{ effect: 3, arg0: 7, arg1: 0, delay: 0 }] });
  assert.deepEqual(entries.at(-2), { trigger: 0xa5, arg: 0x1234, flags: 0xe7, steps: [{ effect: 0x40, arg0: 3, arg1: 4, delay: 5 }] });
  assert.deepEqual(entries.at(-1), { trigger: 5, arg: 0, flags: 0x80, steps: [] });
  assert.equal(encode(parse('')), '');
  assert.equal(encode(S.applySlideshow([], { timerMinutes: 65535 })), '0a08ffff010105000000');
});

test('action codec refuses trailing bytes, invalid lengths, mismatched counts and too many steps', () => {
  for (const length of ['00', '05', 'c8']) assert.throws(() => parse(length + HOST.slice(2) + NFC), /invalid length/);
  assert.throws(() => parse(HOST + '0000'), /extra bytes/);
  assert.throws(() => parse('0a0534120102' + HOST.slice(12) + NFC), /does not match/);
  assert.throws(() => parse('2a0500000109' + '00'.repeat(36) + NFC), /more than eight/);
  const [entry] = parse(HOST);
  assert.throws(() => encode([{ ...entry, trigger: 256 }]), /out of range/);
  assert.throws(() => encode([{ ...entry, arg: -1 }]), /out of range/);
  assert.throws(() => encode([{ ...entry, steps: Array(9).fill(entry.steps[0]) }]), /at most eight/);
  assert.throws(() => encode([{ ...entry, steps: [{ ...entry.steps[0], delay: 256 }] }]), /out of range/);
});

test('slideshow replaces only exact, enabled single-step entries and can remove all of its entries', () => {
  const preserved = BOOT + NFC + HOST + UNKNOWN_AND_EMPTY + [
    '0a020100810105000000', '0a020100000105000000', '0a020100010105000001',
    '0a020100010105010000', '0a020100010105000100', '0a020300010105000000',
    '0a080000010105000000', '0a080100010107000000', '0a090000010107000000',
    '0a090100010105000000', '0e09000001020500000004020000'
  ].join('');
  const all = parse(preserved + TIMER + NEXT_PREV_SHUFFLE + WAKE_SHUFFLE);
  assert.equal(encode(S.applySlideshow(all, null)), preserved);
  const existing = parse(BOOT + TIMER + NFC + HOST + UNKNOWN_AND_EMPTY + '0602000001000a020000000101210800');
  const settings = { nextButton: 0, prevButton: 1, timerMinutes: 60, shuffle: true };
  const updated = S.applySlideshow(existing, settings);
  const kept = BOOT + NFC + HOST + UNKNOWN_AND_EMPTY + '0602000001000a020000000101210800';
  assert.equal(encode(updated), kept + NEXT_PREV_SHUFFLE);
  assert.deepEqual(S.applySlideshow(updated, settings), updated);
  assert.equal(encode(S.applySlideshow(updated, null)), kept);
  assert.equal(encode(S.applySlideshow([], { onWake: true, shuffle: true })), WAKE_SHUFFLE);
  assert.deepEqual(S.applySlideshow(parse(TIMER), null), []);
});

test('slideshow refuses wildcard and overlapping buttons, occupied timer and matching wake', () => {
  assert.throws(() => S.applySlideshow(parse(BUTTON), { nextButton: 7 }), /Button 7 is already used/);
  const masked = '0a020600810104020000', wake = '0a090200010101000000';
  assert.throws(() => S.applySlideshow(parse(masked), { prevButton: 1 }), /Button 1 is already used/);
  assert.throws(() => S.applySlideshow(parse('0a0800000101de000000'), { timerMinutes: 60 }), /awake timer is already used/);
  assert.throws(() => S.applySlideshow(parse('0a090000010101000000'), { onWake: true }), /Deep-sleep wake is already used/);
  const entries = parse(masked + wake);
  assert.deepEqual(S.applySlideshow(entries, { nextButton: 0, onWake: true }).slice(0, 2), entries);
});

test('slideshow validates settings before editing', () => {
  for (const [settings, error] of [
    [{}, /at least one/], [{ timerMinutes: 0 }, /1 to 65535/], [{ timerMinutes: 65536 }, /1 to 65535/],
    [{ timerMinutes: 1.5 }, /whole number/], [{ timerMinutes: 1, onWake: true }, /either/],
    [{ nextButton: 0, prevButton: 0 }, /different buttons/], [{ nextButton: -1 }, /0 to 7/], [{ prevButton: 8 }, /0 to 7/]
  ]) assert.throws(() => S.applySlideshow([], settings), error);
});

function world() {
  const elements = new Map(), writes = [], flashes = [];
  let exported;
  const context = {
    OpenDisplayV3: V3, OpenDisplaySlideshow: S, schema: schemaOf(), instances: { packets: [] },
    Uint8Array, TextEncoder, TextDecoder, Option: function (label, value) { this.label = label; this.value = String(value); },
    document: { body: { appendChild() {}, dataset: {} }, createElement: () => ({ click() {}, remove() {} }), querySelectorAll: () => [], querySelector: () => null,
      getElementById(id) {
      if (!elements.has(id)) elements.set(id, { value: '', style: {}, appendChild(child) { child.parentNode = this; },
        classList: { contains: () => false, toggle() {} }, replaceChildren(...options) { this.options = options; } });
      return elements.get(id);
    } },
    Blob: class { constructor(parts) { exported = JSON.parse(parts.join('')); } },
    URL: { createObjectURL: () => '', revokeObjectURL() {} }, simpleConfigMode: false,
    console: { log() {}, warn() {} }, tbMode: 'edit', tbScreen: 'settings', tbSharedConfig: null, tbSharedSlideshow: null,
    tbSetupSlideshowCheck: null, tbDeviceIdent: null, configureRunning: false,
    gen: 'v3', tbDeviceGeneration: () => context.gen, tbTargetGeneration: () => context.gen, tbConfigTarget: () => 'esp32',
    editorBaseline: null, tbDeviceFromLink: false, showScreen() {}, tbForgetDisplay() {},
    tbStandardPermissions: () => ({ configWrite: true }), getEspDeepSleepSeconds: () => 1800,
    simpleConfigSelections: {}, tbSlideshowInfo: undefined, tbAssertConfigFits() {}, tbAssertStorageConfig() {}, tbStorageConfigError: () => '',
    addLog() {}, tbFlash: message => flashes.push(message), renderBuilderFromInstances() {}, isAuthError: () => false,
    EDITOR_GROUPS: [{ title: 'Power', pids: ['4'] }], scheduleEditorBytesRefresh() {},
    bleLib: { isConnected: true, characteristic: {}, delay: async () => {}, readActionInfo: async () => V3.hexToBytes('004c01010000000000'),
      writeConfig: async bytes => writes.push(V3.bytesToHex(bytes)) }
  };
  vm.createContext(context);
  vm.runInContext([
    'parseRawBytes', 'collectPacketBytes', 'comparePacketInstancesById', 'editorNormalize', 'editorSnapshot', 'parseValueToNumber',
    'parseValueToBytes', 'parseSizeToken', 'numToBytesLE', 'bytesToHex', 'hexPad', 'crc16ccitt', 'crc16ccittOpenDisplayOuter',
    'tbSlideshowFacts', 'tbSlideshowEntries', 'tbSlideshowPackets', 'tbPrepareSlideshowCommit', 'tbCommitSlideshow',
    'tbRenderSlideshow', 'tbChangeSlideshow', 'tbStageSlideshow', 'tbReadSlideshowInfo', 'tbRenderSlideshowResult', 'writeConfig',
    'startSimpleAutoInstall', 'writeConfigToDevice', 'editorIsSdCard', 'editorFlashByte', 'tbPresetFlashPackets', 'importJsonConfig', 'exportJsonConfig',
    'editorMarkClean', 'editorFieldChanged', 'editorChangeSummary', 'updateEditorChanges', 'ensureToolboxBleLib', 'resetSetupFlow', 'showDone', 'setMode',
    'editorOtherDisplay', 'toolboxDeviceName'
  ].map(cut).join('\n'), context);
  return { context, writes, flashes, el: context.document.getElementById, exported: () => exported };
}

const packet = (number, type, body) => number + type + (body.length / 2).toString(16).padStart(2, '0') + '00' + body;
const table = (body, number = '00') => packet(number, 'b2', body);
function config(body) {
  const bytes = V3.hexToBytes('000001' + body + '0000');
  const crc = V3.outerCrc(bytes);
  bytes.set([bytes.length & 255, bytes.length >> 8], 0);
  bytes.set([crc & 255, crc >> 8], bytes.length - 2);
  return bytes;
}
const output = context => V3.bytesToHex(context.collectPacketBytes());

test('normal write keeps the first non-empty table number and sorts all drive and action data before the panel candidates', async () => {
  for (const [first, second] of [['b4', 'b5'], ['b5', 'b4']]) {
    const { context, writes } = world();
    const candidate = packet('03', first, '20'), alternate = packet('04', second, '01');
    const controller = packet('0c', 'b3', '01');
    context.parseRawBytes(config(table('', '09') + candidate + alternate + table(HOST + TIMER, '05') + table(BUTTON, '08') + controller));
    // New drive data are appended to the editor model when the panel changes.
    context.instances.packets.push({ pid: '177', raw: '13', fields: {} }, { pid: '174', raw: '17', fields: {} });
    context.tbStageSlideshow({ onWake: true, shuffle: true });
    assert.equal(writes.length, 0);
    assert.equal(await context.writeConfig(), true);
    const drive = packet('00', 'ae', '17') + packet('01', 'b1', '13');
    assert.deepEqual(writes, [V3.bytesToHex(config(drive + table(HOST + WAKE_SHUFFLE, '05') + packet('03', 'b3', '01') + candidate + alternate))]);
    assert.equal(context.instances.slideshow, undefined);
    assert.equal(output(context), writes[0]);
    context.parseRawBytes(config(candidate + alternate));
    context.tbStageSlideshow({ timerMinutes: 1 });
    assert.equal(output(context), V3.bytesToHex(config(table(TIMER) + candidate + alternate)));
    context.parseRawBytes(config(table(TIMER, '05') + candidate + alternate));
    context.tbStageSlideshow({});
    assert.equal(output(context), V3.bytesToHex(config(candidate + alternate)));
  }
});

test('malformed or unwalkable tables lock the controls without changing how the editor treats tails', () => {
  for (const [body, expected, reason] of [
    [table(TIMER + '00') + table(TIMER, '04'), table(TIMER + '00') + table(TIMER, '04'), /extra bytes/],
    [table(TIMER) + '0037fa', table(TIMER) + '0137fa', /could not be read/],
    [table(TIMER) + '09b2aa00ff', table(TIMER), /could not be read/],
    [table(TIMER) + '0a', table(TIMER), /could not be read/]
  ]) {
    const { context, el } = world();
    const raw = config(body);
    context.parseRawBytes(raw);
    context.tbRenderSlideshow();
    assert.equal(el('tbSlideshowControls').disabled, true);
    assert.match(el('tbSlideshowNotes').textContent, reason);
    assert.equal(output(context), V3.bytesToHex(config(expected)));
    context.instances.slideshow = { onWake: true };
    assert.throws(() => output(context), reason);
  }
});

test('legacy short Wi-Fi stays editable and writes a full record, while a truncated panel body is dropped', () => {
  const { context, el } = world();
  const text = value => Buffer.from(value.padEnd(32, '\0')).toString('hex');
  const wifi = text('Test network') + text('example pass') + '03';
  const legacy = '0726' + wifi;
  for (const suffix of ['09afaa00ff', legacy]) {
    const sys = '0601' + '00'.repeat(22);
    context.parseRawBytes(config(sys + suffix));
    context.tbRenderSlideshow();
    assert.equal(el('tbSlideshowControls').disabled, true);
    const packed = V3.walkConfig(V3.hexToBytes(output(context)), id => id === 1 ? 22 : id === 38 ? 160 : null);
    assert.equal(packed.ok, true);
    if (suffix !== legacy) {
      assert.deepEqual(packed.packets.map(p => p.id), [1]);
      continue;
    }
    const fields = context.instances.packets.find(p => p.pid === '38').fields;
    assert.equal(fields.ssid, 'Test network');
    assert.equal(fields.password, 'example pass');
    assert.match(V3.secretProblems(context.instances.packets).join(), /Wi-Fi password/);
    assert.equal(packed.packets[1].body, wifi + '00'.repeat(95));
  }
});

test('editing a field with an existing table writes the edited field and keeps the table', async () => {
  const { context, writes } = world();
  context.parseRawBytes(config(table(TIMER, '05') + '0726' + '00'.repeat(160)));
  context.instances.packets.find(p => p.pid === '38').fields.ssid = 'New';
  await context.writeConfig();
  assert.deepEqual(writes, [V3.bytesToHex(config('00264e6577' + '00'.repeat(157) + table(TIMER, '05')))]);
});

test('JSON imports and exports the Python length-prefixed packet list with or without alternates', () => {
  for (const alternate of [[], [{ id: '180', number: 2, body: '0x01' }, { id: '181', number: 3, body: '0x0101' }]]) {
    const { context, exported } = world();
    const raw = [{ id: '177', number: 0, body: '0x03' }, { id: '178', number: 5, body: '0x' + HOST + TIMER }, ...alternate];
    context.importJsonConfig({ packets: [], length_prefixed_packets: raw });
    assert.equal(S.readTable(context.instances.packets).entries.length, 2);
    context.tbStageSlideshow({ onWake: true, shuffle: true });
    context.exportJsonConfig();
    assert.deepEqual(exported().packets, []);
    raw[1].body = '0x' + HOST + WAKE_SHUFFLE;
    assert.deepEqual(exported().length_prefixed_packets, raw);
    context.importJsonConfig(exported());
    assert.equal(context.instances.slideshow, undefined);
    assert.equal(context.instances.packets.find(S.isTable).raw, HOST + WAKE_SHUFFLE);
  }
});

test('raw backup, restore and a change of panel keep the slideshow body', () => {
  const raw = config(packet('02', 'b1', '18') + table(BOOT + TIMER, '05'));
  const backup = V3.makeBackup(raw, { name: 'test' });
  const { context, el } = world();
  context.tbMode = 'setup';
  context.tbSharedConfig = V3.parseBackup(backup).bytes;
  context.parseRawBytes(context.tbSharedConfig);
  context.tbRenderSlideshow();
  assert.equal(el('tbSlideAutomatic').value, 'timer');
  assert.equal(el('tbSlideMinutes').value, 1);
  assert.match(el('tbSlideshowCurrent').textContent, /Other actions \(1\)/);
  context.instances.packets = V3.syncDrivePackets(context.instances.packets, null, 'v3');
  assert.equal(output(context), V3.bytesToHex(config(table(BOOT + TIMER, '05'))));
});

function sharedSetup() {
  const w = world();
  const { context, flashes } = w;
  const readyMade = config(table(HOST + TIMER, '05'));
  Object.assign(context, {
    tbMode: 'setup', tbSharedConfig: readyMade, tbDriveDb: null, simpleConfigPresets: null, tbTargetClass: () => 'default',
    OpenDisplayV3: { ...V3, planMigration: () => ({ needed: false }) },
    configKeyHex: () => '', tbConnectTarget: null, connectToBleDevice: async () => {}, toolboxDeviceName: () => 'test',
    updateBackButton() {}, setSimpleConfigStatus: (message, kind) => { if (kind === 'error') flashes.push(message); },
    tbSetBusy() {}, tbClearBusy() {}, updateStepStates() {}, tbSyncKeyAfterWrite() {}, reboot: async () => {},
    updateProgressBar() {}, toolboxDeviceConfigured: false, updateLeaveWarning() {}, showDone() {}, TOOLBOX_CONFIGURE_BTN_LABEL: ''
  });
  context.parseRawBytes(readyMade);
  return w;
}

test('reapplying a shared configuration keeps the applied slideshow for that link only', async () => {
  const { context, writes, flashes } = sharedSetup();
  context.tbStageSlideshow({ onWake: true, shuffle: true });
  await context.startSimpleAutoInstall();
  assert.deepEqual(flashes, []);
  assert.deepEqual(writes, [V3.bytesToHex(config(table(HOST + WAKE_SHUFFLE, '05')))]);
  assert.equal(context.instances.slideshow, undefined);
  assert.equal(context.instances.packets.find(S.isTable).raw, HOST + WAKE_SHUFFLE);
  await context.startSimpleAutoInstall();
  assert.equal(writes[1], writes[0]);

  Object.assign(context, {
    TB_MODE_TEXT: { edit: { title: 'Edit', lead: '' } }, tbShowLog: false, URL, window: { location: 'https://example.test/' },
    updateInstallStepForBoard() {}, updateSimpleConfigStatus() {}, renderEditor() {}, updateEditorDeviceBar() {}
  });
  context.setMode('edit', { fromHistory: true });
  assert.equal(context.instances.packets.find(S.isTable).raw.toLowerCase(), HOST + TIMER);

  context.tbMode = 'setup';
  const anotherLink = config(table(BOOT + TIMER, '06'));
  context.tbSharedConfig = anotherLink;
  context.parseRawBytes(anotherLink);
  await context.startSimpleAutoInstall();
  assert.equal(writes[2], V3.bytesToHex(anotherLink));
});

test('Set up another device restores the shared link’s original slideshow', async () => {
  const { context, writes } = sharedSetup();
  context.tbStageSlideshow({});
  await context.startSimpleAutoInstall();
  await context.startSimpleAutoInstall();
  assert.deepEqual(writes, Array(2).fill(V3.bytesToHex(config(table(HOST, '05')))));

  Object.assign(context, { tbInstalledName: 'test', tbNameWait: 0, tbPickAnyDisplay: true, tbPath: 'ble', tbLinkDeviceKnown: true,
    resetInstallState() {}, updateSimpleConfigStatus() {} });
  context.bleLib.disconnect = () => {};
  context.resetSetupFlow();
  await context.startSimpleAutoInstall();
  assert.equal(writes[2], V3.bytesToHex(context.tbSharedConfig));
});

test('a conflict or unavailable button stops the normal write', async () => {
  const { context, writes, flashes } = world();
  context.instances.packets = [{ pid: '37', fields: { input_type: 1, inputpin1: 7, isused: 1 } }, ...S.replaceTable([], parse(BUTTON))];
  context.tbStageSlideshow({ nextButton: 0 });
  assert.equal(await context.writeConfig(), false);
  assert.match(flashes.at(-1), /already used/);
  context.tbStageSlideshow({ nextButton: 1 });
  assert.equal(await context.writeConfig(), false);
  assert.match(flashes.at(-1), /button in this configuration/);
  context.instances.slideshow = { timerMinutes: 1 };
  context.tbSlideshowInfo = null;
  assert.equal(await context.writeConfig(), false);
  assert.match(flashes.at(-1), /no slideshow support/);
  assert.deepEqual(writes, []);
  context.tbStageSlideshow(null);
  assert.equal(await context.writeConfig(), true);
  assert.equal(writes.length, 1);
});

test('an unchecked connection retries once before write and only a refusal blocks the saved slideshow', async () => {
  const refusal = V3.hexToBytes('ff4c');
  const ready = V3.hexToBytes('004c01010000000000');
  for (const [reply, written] of [[null, true], [ready, true], [refusal, false], [V3.hexToBytes('ff4c00'), true]]) {
    const { context, el, writes } = world();
    context.parseRawBytes(config(table(TIMER)));
    let reads = 0;
    context.bleLib.readActionInfo = async () => ++reads === 1 ? null : reply;
    await context.tbReadSlideshowInfo();
    assert.match(el('tbSlideshowNotes').textContent, /Could not check slideshow support/);
    assert.equal(el('tbSlideshowControls').disabled, false);
    context.tbStageSlideshow({ onWake: true });
    assert.equal(await context.writeConfig(), written);
    assert.equal(reads, 2);
    assert.equal(writes.length, Number(written));
    assert.equal(el('tbSlideshowControls').disabled, !written);
  }
});

test('a lost link during the retry leaves the draft available for the next connection', async () => {
  const { context, el, writes, flashes } = world();
  context.parseRawBytes(config(table(TIMER)));
  context.bleLib.readActionInfo = async () => { throw new Error('Disconnected'); };
  await context.tbReadSlideshowInfo();
  assert.equal(el('tbSlideshowControls').disabled, false);
  assert.match(el('tbSlideshowNotes').textContent, /Could not check/);
  context.tbStageSlideshow({ onWake: true });
  context.bleLib.readActionInfo = async () => { context.bleLib.isConnected = false; return null; };
  assert.equal(await context.writeConfig(), false);
  assert.deepEqual(writes, []);
  assert.match(flashes.at(-1), /disconnected/);
  assert.equal(context.instances.slideshow.onWake, true);
  context.gen = 'unknown';
  context.updateEditorChanges();
  assert.equal(el('tbSlideshow').hidden, false);
  assert.equal(el('tbSlideshowControls').disabled, false);
  assert.equal(el('editorWriteBtn').disabled, true);
});

test('Done shows an unchecked slideshow only for a tag whose support was never confirmed in this setup', async () => {
  const { context, el } = world();
  const calls = [];
  const linked = context.bleLib;
  context.parseRawBytes(config(table(TIMER)));
  Object.assign(context, {
    bleLib: null, OpenDisplayBLE: function (handlers) { Object.assign(this, linked, handlers); },
    ensureAuthenticatedOnConnect: async () => {}, setStatus() {}, tbRefreshInstallFlow() {}, updateEditorDeviceBar() {}, handleNotification() {},
    tbReadFirmwareVersion: async () => '3.4.0', tbFirmwareVersion: '', tbMode: 'setup', tbRefreshIdent: async () => calls.push('identify'),
    bleConnectResolve: null, tbAskForKey() {}, tbInstallBurned: false, tbDeviceSec2: () => false, tbClaimedName: '',
    tbRenderDoneKey() {}, displayTesterUrlForDevice: () => '', renderDoneName() {}, showScreen: screen => { context.tbScreen = screen; }
  });
  linked.device = { id: 'first-tag' };
  linked.readActionInfo = async () => { calls.push('actions'); return V3.hexToBytes('004c01000100000000'); };
  const ble = context.ensureToolboxBleLib('OD');
  await ble.onConnect();
  assert.deepEqual(calls, ['identify', 'actions']);
  assert.match(el('tbDoneSlideshow').textContent, /1 inactive/);
  ble.isConnected = false;
  ble.onDisconnect();
  el('tbDoneSlideshow').hidden = false;
  context.showDone('setup');
  assert.equal(context.tbSlideshowInfo, false);
  assert.equal(context.tbScreen, 'done');
  assert.equal(el('tbDoneSlideshow').hidden, true);

  ble.isConnected = true;
  ble.device = { id: 'first-tag' };
  ble.readActionInfo = async () => null;
  await ble.onConnect();
  assert.equal(el('tbDoneSlideshow').hidden, true);

  ble.device = { id: 'second-tag' };
  await ble.onConnect();
  context.showDone('setup');
  assert.match(el('tbDoneSlideshow').textContent, /Could not check/);
  assert.equal(el('tbDoneSlideshow').hidden, false);
});

test('slideshow drafts count as an editor change, invalid choices block Write, and the timer keeps its minutes', () => {
  const { context, el } = world();
  context.parseRawBytes(config(table(TIMER)));
  context.editorMarkClean();
  assert.equal(el('editorWriteBtn').disabled, true);
  assert.match(el('tbSlideshowNotes').textContent, /timer counts only/);
  el('tbSlideMinutes').value = '27';
  context.tbChangeSlideshow();
  assert.equal(el('editorWriteBtn').disabled, false);
  assert.equal(el('editorChanges').textContent, '1 change in Slideshow');
  el('tbSlideAutomatic').value = 'wake';
  context.tbChangeSlideshow();
  assert.doesNotMatch(el('tbSlideshowNotes').textContent, /timer counts only/);
  el('tbSlideAutomatic').value = 'timer';
  context.tbChangeSlideshow();
  assert.equal(el('tbSlideMinutes').value, '27');
  el('tbSlideMinutes').value = '0';
  context.tbChangeSlideshow();
  assert.equal(el('editorWriteBtn').disabled, true);
  context.tbStageSlideshow(null);
  assert.equal(el('editorChanges').textContent, '');
});

test('setting up another device discards the slideshow draft and the previous device table', () => {
  const { context } = world();
  context.parseRawBytes(config(table(TIMER)));
  context.tbStageSlideshow({ onWake: true });
  Object.assign(context, { tbInstalledName: 'test', tbNameWait: 0, tbPickAnyDisplay: true, tbPath: 'ble', tbLinkDeviceKnown: false,
    resetInstallState() {}, updateProgressBar() {}, updateSimpleConfigStatus() {} });
  context.bleLib.disconnect = () => {};
  context.resetSetupFlow();
  assert.equal(context.instances.slideshow, undefined);
  assert.equal(context.instances.packets.some(S.isTable), false);
});

test('setting up different hardware starts without the previous board’s table or draft', () => {
  const { context, el } = world();
  const handler = cut('initToolboxUi').match(/document\.getElementById\('tbHomeResetupBtn'\)\.onclick = [\s\S]*?\n  };/)[0];
  vm.runInContext(cut('tbPutSettingsAside') + '\n' + handler, context);
  context.parseRawBytes(config(table(TIMER)));
  context.tbStageSlideshow({ onWake: true });
  el('tbHomeResetupBtn').onclick();
  assert.equal(context.instances.packets.length, 0);
  assert.equal(context.instances.slideshow, undefined);
});

test('a slideshow with mixed existing settings is shown without replacing it', () => {
  const { context, el } = world();
  const raw = config(table(TIMER + '0a090000010105000000'));
  context.parseRawBytes(raw);
  context.tbRenderSlideshow();
  assert.match(el('tbSlideshowCurrent').textContent, /awake minutes.*timer wake.*replaces/);
  assert.equal(output(context), V3.bytesToHex(raw));
});

test('an ESP32 display with a card slot asks for the images on the card, in the editor and in the setup', () => {
  const { context, el } = world();
  const images = () => el('tbSlideshowImages').textContent;
  const card = { flash_ic_type: '1' }, chip = { flash_ic_type: '0' };
  for (const [fields, target, expected] of [
    [card, 'esp32', /^Unless you choose other Slideshow sources, .* plays from the SD card, not from the internal storage/], [chip, 'esp32', /on the tag or its SD card/],
    [card, 'nrf52840', /on the tag or its SD card/]
  ]) {
    Object.assign(context, { tbMode: 'edit', tbConfigTarget: () => target });
    context.instances.packets = [{ pid: '43', fields }];
    context.tbRenderSlideshow();
    assert.match(images(), expected);

    Object.assign(context, { tbMode: 'setup', simpleConfigSelections: {
      driverBoard: { flashConfig: fields, systemConfig: { ic_type: target === 'esp32' ? 2 : 1 } } } });
    context.instances.packets = [];
    context.tbRenderSlideshow();
    assert.match(images(), expected);
  }
});

test('settings offer configured buttons and show firmware, awake and deep-sleep messages', async () => {
  const { context, el } = world();
  const fields = { input_type: 1, isused: 5, inputpin1: 12, inputpin3: 255, button_data_byte_index: 10 };
  context.instances.packets = [{ pid: '37', fields }, { pid: '4', fields: { power_mode: 1, deep_sleep_time_seconds: 1800 } }];
  context.instances.packets.push(...S.replaceTable([], parse(NEXT_PREV_SHUFFLE)));
  context.gen = 'v2';
  context.tbRenderSlideshow();
  assert.equal(el('tbSlideshow').hidden, true);
  context.gen = 'v3';
  context.tbRenderSlideshow();
  assert.equal(el('tbSlideshow').hidden, false);
  assert.deepEqual(el('tbSlideNext').options.map(o => o.value), ['', '0']);
  assert.equal(el('tbSlidePrevious').value, '');
  assert.match(el('tbSlideshowNotes').textContent, /Button 1 is missing/);
  assert.match(el('tbSlideshowNotes').textContent, /60 awake minutes/);
  assert.match(el('tbSlideshowNotes').textContent, /starts over after deep sleep/);
  assert.match(el('tbSlideshowNotes').textContent, /built-in light and beep/);
  el('tbSlideAutomatic').value = 'wake';
  context.tbChangeSlideshow();
  assert.match(el('tbSlideshowNotes').textContent, /1800 seconds, the configured deep-sleep time/);
  context.bleLib.readActionInfo = async () => V3.hexToBytes('004c0201010105ffec02'); // test_action_info_reads_by_length
  await context.tbReadSlideshowInfo();
  assert.match(el('tbDoneSlideshow').textContent, /1 inactive.*may be affected/);
  context.bleLib.readActionInfo = async () => null;
  await context.tbReadSlideshowInfo();
  assert.match(el('tbDoneSlideshow').textContent, /Could not check slideshow support/);
  context.bleLib.readActionInfo = async () => V3.hexToBytes('ff4c');
  await context.tbReadSlideshowInfo();
  assert.match(el('tbDoneSlideshow').textContent, /has no slideshow support/);
  let unexpectedReads = 0;
  context.bleLib.readActionInfo = () => { unexpectedReads++; return null; };
  context.gen = 'v2';
  await context.tbReadSlideshowInfo();
  context.gen = 'v3';
  context.tbDeviceIdent = { protoMinor: 3 };
  await context.tbReadSlideshowInfo();
  assert.equal(el('tbSlideshowControls').disabled, true);
  assert.equal(unexpectedReads, 0);
});

test('configured buttons follow published digital masks, valid ADC ladders and BG22 rules', () => {
  const pins = Object.fromEntries(Array.from({ length: 8 }, (_, i) => ['inputpin' + (i + 1), i === 1 ? 14 : 255]));
  const digital = { ...pins, input_type: 1, isused: 0, button_data_byte_index: 0 };
  const ladder = { input_type: 3, inputpin1: 8, reserved: '0305', button_data_byte_index: 10 };
  const hidden = { ...pins, input_type: 1, isused: 2, button_data_byte_index: 11 };
  assert.deepEqual(S.configuredButtons([digital, ladder], 'esp32'), [1, 5, 6, 7]);
  assert.deepEqual(S.configuredButtons([digital, ladder, hidden], 'bg22'), []);
  assert.deepEqual(S.configuredButtons([{ ...digital, isused: 2 }, { ...ladder, reserved: '0405' },
    { ...ladder, reserved: '0500' }, { ...ladder, inputpin1: 255 }], 'bg22'), [1]);
  assert.deepEqual(S.configuredButtons([hidden, { ...ladder, reserved: '0405' }, { ...ladder, inputpin1: 255 }], 'esp32'), []);
  const wake = parse(WAKE_SHUFFLE);
  assert.match(S.slideshowMessages(wake, { target: 'bg22', buttons: [] })[0], /cannot advance.*deep sleep/);
  assert.match(S.slideshowMessages(wake, { target: 'esp32', buttons: [], power: { power_mode: 2 } })[0], /Deep sleep is off/);
  assert.match(S.slideshowMessages(wake, { target: 'esp32', buttons: [], power: { power_mode: 3, deep_sleep_time_seconds: 600 } })[0], /every 600 seconds.*needs firmware 3\.5 or later\./);
  assert.doesNotMatch(S.slideshowMessages(wake, { target: 'esp32', buttons: [], power: { power_mode: 1, deep_sleep_time_seconds: 600 } })[0], /firmware/);
  assert.match(S.slideshowMessages(wake, { target: 'unknown', buttons: [] })[0], /could not be confirmed/);
});

test('BLE action info uses the command reply, distinguishes refusal and silence, and cleans up on failure', async () => {
  const context = vm.createContext({ Uint8Array, setTimeout, clearTimeout, console: { ...console, log() {} } });
  vm.runInContext(fs.readFileSync(require.resolve('../httpdocs/js/ble-common.js'), 'utf8') + '\nthis.BLE = OpenDisplayBLE;', context);
  const ble = new context.BLE({});
  ble.isConnected = true;
  const active = V3.hexToBytes('004c0202000100000001'); // test_firmware_action_info_vector
  const notify = bytes => ble.handleNotification({ target: { value: new DataView(bytes.buffer) } });
  const answer = bytes => async command => {
    assert.equal(command.toLowerCase(), '004c');
    if (bytes) await notify(bytes);
  };
  ble.sendHexCommand = answer(active);
  assert.deepEqual(await ble.readActionInfo(20), active);
  ble.sendHexCommand = answer(V3.hexToBytes('ff4c'));
  const refused = ble.readActionInfo(100);
  assert.equal(ble.actionInfoRead, null);
  assert.deepEqual(await refused, V3.hexToBytes('ff4c'));
  ble.sendHexCommand = answer(V3.hexToBytes('004cfe'));
  assert.equal(V3.parseActionInfo(await ble.readActionInfo(20)), null);
  ble.sendHexCommand = answer(null);
  assert.equal(await ble.readActionInfo(5), null);
  const pending = ble.readActionInfo(100);
  assert.equal(ble.readActionInfo(100), pending);
  await notify(active);
  assert.deepEqual(await pending, active);
  const dropped = ble.readActionInfo(100);
  ble.abortInFlightOperations(new Error('Disconnected'));
  assert.equal(ble.actionInfoRead, null);
  assert.equal(await dropped, null);
  ble.sendHexCommand = async () => { throw new Error('Disconnected'); };
  assert.equal(await ble.readActionInfo(20), null);
  assert.equal(ble.actionInfoRead, null);
});
