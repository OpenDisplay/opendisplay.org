// The name and the password of the Wi-Fi: a display takes 32 bytes for each, newer firmware 61 for the
// password. A longer one gives a message, nothing is cut without a word.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const P = require('../httpdocs/js/od-sec2-policy.js');
const V3 = require('../httpdocs/js/od-v3.js');
const { loadPage } = require('./helpers/page-dom.js');

const TOOLBOX = path.join(__dirname, '..', 'httpdocs', 'firmware', 'toolbox');
const fetch = async file => {
  const text = fs.readFileSync(path.join(TOOLBOX, file), 'utf8');
  return { ok: true, text: async () => text, json: async () => JSON.parse(text) };
};

async function toolbox() {
  const page = await loadPage('firmware/toolbox/index.html', { globals: { fetch, MutationObserver: class { observe() {} } } });
  for (let i = 0; i < 10; i++) await page.settled();
  const set = (id, value, event = 'change') => {
    const el = page.$('#' + id);
    if (typeof value === 'boolean') el.checked = value; else el.value = value;
    el.fire(event);
    return el;
  };
  for (const id of ['wifiSsidInput', 'wifiPasswordInput']) page.$('#' + id).focus = () => {};
  set('driverBoardSelect', 'ee04');
  set('wifiEnableSlider', true);
  return {
    page, set,
    enter(name, password) { set('wifiSsidInput', name, 'input'); set('wifiPasswordInput', password, 'input'); },
    accepted: () => page.run('validateWifiUi()'),
    text: id => page.$('#' + id).textContent
  };
}

test('a name and a password of 32 characters are taken whole', async () => {
  const t = await toolbox();
  const name = 'n'.repeat(31) + 'N', password = 'p'.repeat(31) + 'P';
  t.enter(name, password);
  assert.equal(t.accepted(), true);
  assert.equal(t.text('wifiSsidError') + t.text('wifiPasswordError'), '');
  const bytes = Buffer.from(t.page.run('instances = { packets: [] }; mergeSimpleConfigToFull(); collectPacketBytes().join()').split(',').map(Number));
  assert.ok(bytes.includes(name + password), 'both are in the bytes for the display');
});

test('a longer password stays in the field and gives a message', async () => {
  const t = await toolbox();
  assert.equal(t.page.$('#wifiPasswordInput').getAttribute('maxlength'), null, 'the browser cuts nothing');
  assert.equal(t.page.$('#wifiSsidInput').getAttribute('maxlength'), null);
  t.enter('HomeNet', 'p'.repeat(33));
  assert.equal(t.text('wifiPasswordError'), 'This password is too long. The display takes up to 32 characters.');
  assert.equal(t.accepted(), false);
  t.enter('HomeNet', 'p'.repeat(32));
  assert.equal(t.text('wifiPasswordError'), '');
  assert.equal(t.accepted(), true);
});

test('a display with newer firmware takes a password of 61 characters', async () => {
  const t = await toolbox();
  t.page.run('tbDeviceIdent = { protoMinor: 11 }');
  t.enter('HomeNet', 'p'.repeat(61));
  assert.equal(t.accepted(), true);
  t.enter('HomeNet', 'p'.repeat(62));
  assert.equal(t.text('wifiPasswordError'), 'This password is too long. The display takes up to 61 characters.');
  assert.equal(t.accepted(), false);
});

test('accents count with their bytes', async () => {
  const t = await toolbox();
  t.enter('ä'.repeat(16), 'secret');
  assert.equal(t.accepted(), true);
  t.enter('ä'.repeat(17), 'secret');
  assert.match(t.text('wifiSsidError'), /^This network name is too long\. .* 32 characters \(accents and emoji count more than once\)\.$/);
  assert.equal(t.accepted(), false);
});

test('the password can be shown', async () => {
  const t = await toolbox();
  assert.equal(t.page.$('#wifiPasswordInput').type, 'password');
  t.set('wifiPasswordShow', true);
  assert.equal(t.page.$('#wifiPasswordInput').type, 'text');
  t.set('wifiPasswordShow', false);
  assert.equal(t.page.$('#wifiPasswordInput').type, 'password');
});

test('the settings editor writes 32 bytes back as they were read', async () => {
  const { page } = await toolbox();
  const written = page.run(`instances = { packets: [] }; editorAddPacket('38');
    Object.assign(instances.packets[0].fields, { ssid: 'HomeNet', password: '${'p'.repeat(32)}' });
    const first = collectPacketBytes(); parseRawBytes(first);
    [instances.packets[0].fields.password, collectPacketBytes().join() === first.join()].join()`);
  assert.equal(written, 'p'.repeat(32) + ',true');
  const field = page.run("schema.packet_types['38'].fields.find(f => f.name === 'password')");
  assert.equal(page.run('editorValidate')(field, 'p'.repeat(32)), '');
  assert.equal(page.run('editorValidate')(field, 'p'.repeat(33)), 'At most 32 bytes.');
});

test('a password that is too long is not cut either when setup hands it to the editor', async () => {
  const t = await toolbox();
  const build = 'instances = { packets: [] }; mergeSimpleConfigToFull(); try { collectPacketBytes(); "built" } catch (e) { e.tbFriendly + " " + e.message }';
  t.enter('HomeNet', 'p'.repeat(62));
  assert.equal(t.page.run(build), 'true This password is too long. The display takes up to 61 characters.');
  t.enter('n'.repeat(33), 'secret');
  assert.equal(t.page.run(build), 'true This network name is too long. The display takes up to 32 characters.');
  t.enter('HomeNet', 'secret');
  assert.equal(t.page.run(build), 'built');
});

const LONG = 'p'.repeat(32) + 'q'.repeat(29);
const packets = config => P.walk(config).packets;
/** Settings with this Wi-Fi password as a display stores them: what follows its first 32 bytes is at the end of the packet. */
function settings(password) {
  const wifi = Buffer.alloc(P.LEGACY_SIZES[0x26]);
  wifi.write('HomeNet'); wifi.write(password.slice(0, 32), 32); wifi[64] = 3; wifi.write(password.slice(32), 131);
  return P.buildBlob([{ number: 0, type: 0x01, body: new Uint8Array(P.LEGACY_SIZES[0x01]) }, { number: 1, type: 0x26, body: wifi }]);
}
/** The settings editor, connected to a display of READ_IDENT level `level` that has the settings `config`. */
async function editor(level, config) {
  const { page } = await toolbox(), display = { config };
  const library = { isConnected: true, device: { id: 'OD111111', name: 'OD111111' }, delay: async () => {}, untilAnswering: async () => {},
    readIdent: async () => Uint8Array.of(0, 0x46, level, 1, 0, 1), readConfig: async done => done(display.config),
    writeConfig: async bytes => { display.config = Uint8Array.from(bytes); } };
  page.run("library => { bleLib = library; tbFirmwareVersion = '3.5.0'; tbAskMigration = async () => ({ ok: true }); setMode('edit'); }")(library);
  page.run('ensureAuthenticatedOnConnect()').catch(() => {});   // it wraps the writes first
  await page.run('tbRefreshIdent().then(editorReadConfig)');
  const field = () => page.$$('input').find(i => i.id.endsWith('-password'));
  return { page, library, field,
    /** Types a password. Returns what is wrong with it. */
    type(text) { field().value = text; field().fire('input'); return field().parentNode.querySelector('.tb-field__error').textContent; },
    write: () => page.run('writeConfig()'),
    restore(file) {
      page.run('file => { tbPickFile = async () => ({ arrayBuffer: async () => file }); }')(new TextEncoder().encode(V3.makeBackup(file)));
      return page.run('tbRestoreConfig(null)');
    },
    stored: () => packets(display.config) };
}

test('the editor takes a password as long as the display reads it', async () => {
  for (const [level, max] of [[11, 61], [10, 32]]) {
    const e = await editor(level, settings(''));
    assert.equal(e.field().placeholder, `Text, up to ${max} bytes`);
    assert.equal(e.type('p'.repeat(max)), '');
    assert.equal(e.type('p'.repeat(max + 1)), `At most ${max} bytes.`);
  }
});

test('a long password is shown and written whole, and a shorter one leaves nothing of it', async () => {
  const e = await editor(11, settings(LONG));
  assert.equal(e.field().value, LONG);
  for (const password of [LONG.slice(0, 32), LONG, '']) {
    e.type(password);
    assert.equal(await e.write(), true);
    assert.deepEqual(e.stored(), packets(settings(password)));
  }
});

test('the check after a write compares every byte of a long password', () => {
  // A claimed display returns its security settings as well.
  const back = password => P.buildBlob([...packets(settings(password)), { number: 2, type: 0x27, body: new Uint8Array(P.LEGACY_SIZES[0x27]) }]);
  const kept = password => V3.compareConfigs(settings(LONG), back(password), type => P.LEGACY_SIZES[type]).equal;
  assert.equal(kept(LONG), true);
  for (const other of [LONG.slice(0, 60), LONG.slice(0, 32), '', '\0'.repeat(32) + '\x01']) assert.equal(kept(other), false);
});

test('a long password only goes to a display that reads all of it, also from a settings file', async () => {
  const problem = 'This display takes a WiFi password of up to 32 characters. Update its firmware for a longer one. Nothing was written.';
  const old = await editor(10, settings('old'));
  await assert.rejects(old.library.writeConfig(settings(LONG)), { message: problem });
  assert.equal(await old.restore(settings(LONG)), 'failed');
  assert.equal(old.page.$('#tbToast').textContent, 'Restoring failed: ' + problem);
  assert.deepEqual(old.stored(), packets(settings('old')));
  assert.equal(await old.restore(settings(LONG.slice(0, 32))), 'done');
  // A change of the storage bindings writes back what the display has.
  old.page.run('tbGuardStorageBindings = async bytes => bytes');
  await old.library.writeConfig(settings(LONG), undefined, {});

  const now = await editor(11, settings('old'));
  assert.equal(await now.restore(settings(LONG)), 'done');
  assert.deepEqual(now.stored(), packets(settings(LONG)));
});
