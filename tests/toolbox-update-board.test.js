// "Only update the firmware": the board is picked by hand, and the installer cannot tell the ESP32-S3 boards
// apart. So the page compares the pick with the settings of the connected display, and asks before it offers
// the firmware of another board. Runs the complete page; the Bluetooth library is a stand-in.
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
/** The Bluetooth library. `radio.next` is the display that the user takes from the list; its `taken` runs right then, `reading` when its settings are read. */
const LIBRARY = `OpenDisplayBLE = class {
  static isAuthError() { return false; }
  constructor(handlers) { Object.assign(this, handlers, { isConnected: false, device: null }); }
  async connect() { radio.lists++; this.device = radio.next; this.device.taken?.(); this.isConnected = true; this.onConnect(); }
  async disconnect() { if (this.isConnected) await null; this.isConnected = false; this.onDisconnect(); }
  async untilAnswering() {}
  async readIdent() {
    const build = [...(this.device.build || '')].map(c => c.charCodeAt());
    return Uint8Array.of(0, 0x46, 9, 1, 0, 1, 0, 16, 0, 2, 0, build.length, ...build);
  }
  async readActionInfo() { return Uint8Array.of(0xFF, 0x4C); }
  async readFirmwareVersion(done) { const [major, minor, patch] = this.device.version || [3, 4, 0]; done({ major, minor, patch }); }
  readConfig(done) { this.device.reading?.(); if (this.device.settings) done(this.device.settings, null); else done(null, new Error('Config read timed out')); }
}; ensureAuthenticatedOnConnect = async () => {};
tbAskMigration = async question => { asked.push(JSON.parse(JSON.stringify(question))); answer.meanwhile?.(); return { ok: answer.now === 'ok', alt: answer.now === 'alt' }; };`;

/** The Toolbox on its start page. `answer.now`: what the user says to the questions, which are kept in `asked`. */
async function toolbox() {
  const radio = { next: null, lists: 0 }, asked = [], answer = { now: 'ok' };
  const page = await loadPage('firmware/toolbox/index.html', { globals: { fetch, radio, asked, answer, scrollTo() {},
    Blob: class { constructor(parts) { this.text = parts.join(''); } },
    navigator: { userAgent: 'node', serial: {}, usb: {}, bluetooth: { getAvailability: async () => true, addEventListener() {}, requestDevice() {} } },
    MutationObserver: class { observe() {} }, history: { replaceState() {}, pushState() {} } } });
  const settled = async () => { for (let i = 0; i < 20; i++) await page.settled(); };
  await settled();
  // What these screens need beyond the stand-in DOM: prepend, and a selector with several steps.
  page.$('#tbStartOptions').prepend = () => {};
  page.run("document.querySelector = steps => steps.split(' ').reduce((at, step) => at && at.querySelector(step), document.body)");
  page.run(LIBRARY);
  const t = {
    page, radio, asked, answer,
    async press(id) { assert.equal(page.$('#' + id).disabled, false, id); page.$('#' + id).click(); await settled(); },
    async tick(id, on) { assert.equal(page.$('#' + id).disabled, false, id); page.$('#' + id).checked = on; page.$('#' + id).fire('change'); await settled(); },
    screen: () => page.run('tbScreen'),
    board: () => page.run('simpleConfigSelections.driverBoard && simpleConfigSelections.driverBoard.id'),
    parts: () => page.run("['display', 'power'].map(k => simpleConfigSelections[k] && simpleConfigSelections[k].id).join()"),
    /** The settings of a display that was set up as `board`; `named` false: without the presets it was made from. */
    settings: (board, named = true) => page.run(`applySimpleSelection({ driverBoardId: '${board}', displayId: 'ep75-800x480', powerId: 'battery-2000' });
      mergeSimpleConfigToFull(); instances.packets.find(p => p.pid == 44).fields.friendly_name = 'Kitchen';
      if (!${named}) for (const k of ['driver', 'display', 'power']) instances.packets.find(p => p.pid == 2).fields['simple_config_' + k + '_index'] = '0';
      var made = Uint8Array.from(collectPacketBytes()); clearBuilder(); instances = { packets: [] }; applySimpleSelection({}); made`),
    async pick(board) {
      page.$('#driverBoardSelect').value = board; page.$('#driverBoardSelect').fire('change'); await settled();
      await t.press('tbPartsContinueBtn');
      assert.equal(t.screen(), 'firmware');
    },
    /** "Only update the firmware", a board picked by hand, then "Connect and save the settings" with this display. */
    async update(board, display) {
      await t.press('tbGoUpdateBtn');
      await t.pick(board);
      radio.next = { id: 'OD111111', name: 'OD111111', ...display };
      await t.press('tbUpdateBackupBtn');
    },
    /** Whether "Install without saving" is ticked, and whether an nRF board could be installed now. */
    allowed: () => [page.$('#tbUpdateSkipBackup').checked, ['Nrf', 'Nrf54'].some(chip => { const button = page.$('#install' + chip + 'Btn'); return button.style.display === 'block' && !button.disabled; })],
    /** The build that the install button would install now, or null. */
    offered() {
      const url = page.$('#firmwareInstallButton').getAttribute('manifest');
      if (!url || page.$('#installFirmwareBtn').disabled || page.$('#installButtonContainer').style.display === 'none') return null;
      const manifest = url === 'blob:' ? page.downloads.map(file => file.text).filter(text => text.includes('"builds"')).at(-1) : url;
      return /opendisplay-(\w+-\w+(?:-extuart)?)-/.exec(manifest)[1];
    }
  };
  return t;
}
/** The build that the presets name for a board. A firmware release may give a board another one. */
const PRESETS = JSON.parse(fs.readFileSync(path.join(TOOLBOX, 'simple_config_presets.json'), 'utf8'));
const buildOf = id => PRESETS.boards.find(board => board.id === id).install.board;
const STICKY = buildOf('reterminal-sticky');
const NAME = { ee04: 'Seeed EE04 (ESP32-S3)', 'reterminal-sticky': 'Seeed reTerminal Sticky (ESP32-S3)', 'tlsr-tag-20-bwry': 'Telink TLSR825x tag, 2.0" BWRY' };

test('the page asks when the settings of the display are for another board', async () => {
  for (const version of [[3, 4, 0], [2, 27, 1]]) for (const now of ['ok', 'alt', 'no']) {
    const t = await toolbox(), settings = t.settings('ee04');
    t.answer.now = now;
    await t.update('reterminal-sticky', { version, settings });
    assert.equal(t.asked.length, 1, now);
    const [question] = t.asked;
    assert.match(question.title, /OD111111/);
    assert.ok(question.text.includes(NAME['reterminal-sticky']));
    for (const known of ['Kitchen', NAME.ee04]) assert.ok(question.lines.includes(known), known);
    assert.ok(question.okLabel.includes(NAME.ee04) && question.altLabel.includes(NAME['reterminal-sticky']));
    assert.deepEqual([t.board(), t.offered()], { ok: ['ee04', 's3-n16r8'], alt: ['reterminal-sticky', STICKY], no: ['reterminal-sticky', null] }[now], now);
    if (now === 'ok') assert.equal(t.parts(), (version[0] > 2 ? 'ep75-800x480' : '') + ',battery-2000');   // no panel is offered for 2.x
    if (now === 'alt') {
      await t.tick('tbUpdateSkipBackup', true);
      assert.deepEqual([t.asked.length, t.offered()], [1, STICKY], 'the same question does not come again');
    }
    if (now !== 'no') continue;
    assert.match(t.page.$('#tbToast').textContent, /^Nothing was installed\./);
    assert.equal(t.page.run('bleLib.isConnected'), false, 'the next press opens the list again');
    t.answer.now = 'ok';
    await t.press('tbUpdateBackupBtn');
    assert.deepEqual([t.radio.lists, t.asked.length, t.board(), t.offered()], [2, 2, 'ee04', 's3-n16r8']);
  }
});

test('no question for the right board, nor for one that gets the same firmware', async () => {
  for (const [set, picked, offered] of [
    ['ee04', 'ee04', 's3-n16r8'],
    ['ee04', 'ee05', 's3-n16r8'],
    ['reterminal-e1002', 'reterminal-e1001', 's3-n16r8'],
    ['reterminal-e1001', 'reterminal-e1002', null]   // the E1001 has no update over USB
  ]) {
    const t = await toolbox(), settings = t.settings(set);
    await t.update(picked, { settings });
    assert.deepEqual([t.asked.length, t.board(), t.offered()], [0, set, offered && buildOf(set)], set + ' ' + picked);
  }
});

test('no question for a display that runs the firmware of the picked board, also with the settings of another one', async () => {
  const t = await toolbox(), settings = t.settings('ee04');
  await t.update('reterminal-sticky', { build: STICKY, settings });
  assert.deepEqual([t.asked.length, t.board(), t.offered()], [0, 'reterminal-sticky', STICKY]);
});

test('settings that name no board: the page asks if the picked one is right', async () => {
  for (const [picked, build, questions] of [['ee04', '', 1], ['reterminal-sticky', 's3-n16r8', 1], ['ee04', 's3-n16r8', 0], ['tlsr-tag-20-bwry', '', 1]]) for (const now of ['ok', 'no']) {
    const t = await toolbox(), settings = t.settings('ee04', false);
    t.answer.now = now;
    await t.update(picked, { build, settings });
    assert.equal(t.asked.length, questions, build);   // a display that runs this firmware already needs no question
    for (const question of t.asked) {
      assert.ok(question.title.includes(NAME[picked]) && !question.altLabel);
      assert.match(question.text, build ? /^The firmware for this board is not the one OD111111 runs now\. / : /^The Toolbox can’t tell which board OD111111 has\. /);
    }
    assert.equal(t.board(), picked);
    assert.equal(t.offered(), questions && now === 'no' ? null : { ee04: 's3-n16r8', 'reterminal-sticky': STICKY }[picked] || null, now);
  }
});

test('damaged settings name no board either', async () => {
  const secured = [9, 0x27, 1, ...new Array(16).fill(0xAA), ...new Array(47).fill(0)];
  for (const [what, change, questions] of [
    ['next to nothing', () => [2, 0], 1],
    ['a wrong checksum', all => [...all.slice(0, -1), all.at(-1) ^ 1], 1],
    ['the end is missing', (all, checksum) => checksum(all.slice(0, -7)), 1],
    ['a claimed display, which puts its key in when it is read', all => [...all.slice(0, -2), ...secured, 0, 0], 0]
  ]) {
    const t = await toolbox();
    const checksum = body => { const sum = t.page.run('crc16ccittOpenDisplayOuter')(Uint8Array.from(body)); return [...body, sum & 255, sum >> 8]; };
    await t.update('ee04', { settings: Uint8Array.from(change([...t.settings('ee04')], checksum)) });
    assert.equal(t.asked.length, questions, what);

    const home = await toolbox();
    home.radio.next = { id: 'OD111111', name: 'OD111111', settings: t.radio.next.settings };
    await home.press('tbStartBleBtn');
    if (home.screen() !== 'home') continue;
    await home.press('tbHomeUpdateBtn');
    if (home.screen() === 'device') await home.pick('ee04');
    await home.tick('tbUpdateSkipBackup', true);
    assert.equal(home.asked.filter(question => /board/.test(question.title)).length, questions, what + ', from the page of the display');
  }
});

test('another board that is picked after that is compared as well', async () => {
  const t = await toolbox(), settings = t.settings('ee04');
  await t.update('ee04', { settings });
  assert.deepEqual([t.asked.length, t.offered()], [0, 's3-n16r8']);
  t.page.run("showScreen('device')");
  await t.pick('reterminal-sticky');
  assert.equal(t.offered(), null);
  await t.press('tbUpdateBackupBtn');
  assert.deepEqual([t.asked.length, t.board(), t.offered()], [1, 'ee04', 's3-n16r8']);
});

test('settings that cannot be read: the page asks before an install without saving', async () => {
  for (const [build, questions] of [['', 1], [STICKY, 0]]) {
    const t = await toolbox();
    await t.update('reterminal-sticky', { build });
    assert.deepEqual([t.asked.length, t.offered()], [0, null]);
    t.answer.now = 'no';
    await t.tick('tbUpdateSkipBackup', true);
    assert.equal(t.asked.length, questions, build);
    assert.equal(t.page.$('#tbUpdateSkipBackup').checked, !questions);
    assert.equal(t.offered(), questions ? null : STICKY);
    t.answer.now = 'ok';
    await t.tick('tbUpdateSkipBackup', true);
    assert.deepEqual([t.asked.length, t.offered()], [questions * 2, STICKY]);
  }
});

test('a yes to a question that is older than the step allows nothing', async () => {
  const t = await toolbox();
  await t.update('reterminal-sticky', {});
  t.answer.meanwhile = () => t.page.run("showScreen('device')");   // Back while the question is open
  await t.tick('tbUpdateSkipBackup', true);
  assert.equal(t.asked.length, 1);
  await t.pick('ee04');
  assert.deepEqual([t.page.$('#tbUpdateSkipBackup').checked, t.offered()], [false, null]);
});

test('settings that are still on the page from another display do not count', async () => {
  const t = await toolbox(), settings = t.settings('ee04');
  t.radio.next = { id: 'OD222222', name: 'OD222222', settings };
  await t.press('tbStartBleBtn');
  await t.press('tbHomeUpdateBtn');
  await t.page.run('bleLib.disconnect()');
  t.radio.next = { id: 'OD111111', name: 'OD111111' };
  await t.press('tbUpdateBackupBtn');
  await t.tick('tbUpdateSkipBackup', true);
  assert.deepEqual(t.asked.map(question => question.title + question.lines), ['Is ' + NAME.ee04 + ' the right board?']);
});

test('from the page of a display: its own board without a question, and never the board of another display', async () => {
  const t = await toolbox(), known = t.settings('reterminal-sticky'), unknown = t.settings('ee04', false);
  t.radio.next = { id: 'OD111111', name: 'OD111111', settings: known };
  await t.press('tbStartBleBtn');
  await t.press('tbHomeUpdateBtn');
  await t.tick('tbUpdateSkipBackup', true);
  assert.deepEqual([t.screen(), t.asked.length, t.board(), t.offered()], ['firmware', 0, 'reterminal-sticky', STICKY]);
  t.page.run("setMode('setup'); showScreen('start')");
  t.radio.next = { id: 'OD222222', name: 'OD222222', settings: unknown };
  await t.press('tbStartBleBtn');
  await t.press('tbHomeBackupBtn');
  await t.press('tbHomeUpdateBtn');
  assert.equal(t.screen(), 'device', 'the user says which board it is');
  await t.pick('ee04');
  assert.deepEqual([t.asked.length, t.offered()], [0, null], 'nor does the tick for the first display count');
  await t.press('tbUpdateBackupBtn');
  assert.deepEqual([t.asked.length, t.offered()], [1, 's3-n16r8']);
});

test('settings saved on the page of a display count for its update', async () => {
  // Without the presets the pins still tell the board of a Sticky; the user picks it on the next page.
  for (const [board, named, build] of [['ee04', true, 's3-n16r8'], ['reterminal-sticky', false, STICKY]]) {
    const t = await toolbox(), settings = t.settings(board, named);
    t.radio.next = { id: 'OD111111', name: 'OD111111', settings };
    await t.press('tbStartBleBtn');
    await t.press('tbHomeBackupBtn');
    await t.press('tbHomeUpdateBtn');
    if (!named) await t.pick(board);
    assert.match(t.page.$('#tbUpdateBackupStatus').textContent, /^Saved \d+ bytes from OD111111\.$/);
    assert.deepEqual([t.asked.length, t.offered()], [0, build]);
  }
});

test('an update without Bluetooth: the page asks if it has not read the settings, and again for the next update', async () => {
  const t = await toolbox(), settings = t.settings('nrf54l15-xiao');
  t.radio.next = { id: 'OD111111', name: 'OD111111', settings };
  await t.press('tbStartBleBtn');
  await t.press('tbHomeUpdateBtn');
  await t.page.run('bleLib.disconnect()');
  await t.tick('tbUpdateSkipBackup', true);
  assert.deepEqual([t.asked.length, ...t.allowed()], [0, true, true]);
  t.page.run("showScreen('device')");   // Back, and a board with another chip
  await t.pick('en04');
  t.answer.now = 'no';
  await t.tick('tbUpdateSkipBackup', true);
  assert.deepEqual([t.asked.at(-1).title, ...t.allowed()], ['Which board does OD111111 have?', false, false], 'the page has read what it is');

  t.page.run("setMode('setup'); showScreen('start')");
  await t.press('tbGoUpdateBtn');
  await t.pick('nrf54l15-xiao');
  for (const now of ['no', 'ok']) {
    t.answer.now = now;
    await t.tick('tbUpdateSkipBackup', true);
    assert.match(t.asked.at(-1).text, /^The Toolbox can’t tell which board this display has\. /);
    assert.deepEqual(t.allowed(), [now === 'ok', now === 'ok']);
  }
  t.page.run("setMode('setup'); showScreen('start')");
  await t.press('tbGoUpdateBtn');
  await t.press('tbPartsContinueBtn');   // the same board is still picked
  assert.deepEqual([t.screen(), t.asked.length, ...t.allowed()], ['firmware', 3, false, false]);

  t.page.run("setMode('setup'); showScreen('start')");
  await t.press('tbGoUpdateBtn');
  await t.pick('en04');
  await t.tick('tbUpdateSkipBackup', true);
  assert.deepEqual([t.asked.length, ...t.allowed()], [3, true, true], 'no question: all nRF52840 boards get the same firmware');
  await t.press('tbUpdateBackupBtn');   // but the settings of this display are for an nRF54
  assert.deepEqual([t.asked.at(-1).title, t.board()], ['Which board does OD111111 have?', 'nrf54l15-xiao']);
});

test('what was allowed for one display does not count for the next one', async () => {
  for (const next of ['cannot be read', 'has another board']) for (const board of ['nrf54l15-xiao', 'reterminal-sticky']) {
    const t = await toolbox(), own = t.settings(board), other = t.settings('nrf54lm20-xiao');
    await t.update(board, { settings: own });
    await t.tick('tbUpdateSkipBackup', true);
    assert.deepEqual([t.asked.length, t.allowed()[1], t.offered()], [0, board === 'nrf54l15-xiao', board === 'nrf54l15-xiao' ? null : STICKY]);
    await t.page.run('bleLib.disconnect()');
    const meanwhile = [], look = () => { meanwhile.push([...t.allowed(), t.offered(), ...['tbUpdateSkipBackup', 'tbUpdateBackupBtn'].map(id => t.page.$('#' + id).disabled)]); };
    t.radio.next = { id: 'OD222222', name: 'OD222222', settings: next === 'cannot be read' ? null : other, taken: look, reading: look };
    t.answer.now = 'no';
    await t.press('tbUpdateBackupBtn');
    assert.deepEqual([t.asked.length, ...t.allowed(), t.offered()], [next === 'cannot be read' ? 0 : 1, false, false, null], next + ' ' + board);
    assert.ok(meanwhile.length > 1);
    for (const then of meanwhile) assert.deepEqual(then, [false, false, null, true, true], 'closed until it is read and compared');
    assert.equal(t.page.$('#tbUpdateBackupBtn').disabled, false);
    assert.deepEqual([t.page.$('#tbUpdateBackupStatus').textContent, t.page.run('tbBackupForConnected()')], ['', null]);
  }
});

test('a board that was only chosen in the editor is not the one of the display', async () => {
  for (const saved of [true, false]) {
    const t = await toolbox(), settings = t.settings('ee04');
    t.radio.next = { id: 'OD111111', name: 'OD111111', settings };
    await t.press('tbStartBleBtn');
    if (saved) await t.press('tbHomeBackupBtn');
    await t.press('tbHomeEditBtn');
    t.page.$('#editorPresetSelect').value = 'reterminal-sticky';
    t.page.$('#editorPresetSelect').fire('change');
    t.page.run("setMode('setup', { fromHistory: true }); renderDeviceHome(); showScreen('home', { fromHistory: true })");   // Back
    await t.press('tbHomeUpdateBtn');
    assert.deepEqual([t.screen(), t.board(), t.offered()], ['firmware', 'reterminal-sticky', null]);
    if (saved) await t.press('tbUpdateBackupBtn'); else await t.tick('tbUpdateSkipBackup', true);
    assert.deepEqual([t.asked.map(question => question.title).join(), t.board(), t.offered()], ['Which board does OD111111 have?', 'ee04', 's3-n16r8']);
  }
});
