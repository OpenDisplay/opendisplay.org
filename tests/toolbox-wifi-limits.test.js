// The name and the password of the Wi-Fi: the display has 32 bytes for each. A longer one gives a
// message, nothing is cut without a word.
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
  t.enter('HomeNet', 'p'.repeat(33));
  assert.equal(t.page.run(build), 'true This password is too long. The display takes up to 32 characters.');
  t.enter('n'.repeat(33), 'secret');
  assert.equal(t.page.run(build), 'true This network name is too long. The display takes up to 32 characters.');
  t.enter('HomeNet', 'secret');
  assert.equal(t.page.run(build), 'built');
});
