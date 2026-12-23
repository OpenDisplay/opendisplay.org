// "Send images over Wi-Fi" is offered for exactly the boards whose firmware has Wi-Fi in it. The network
// needs extra memory, so many ESP32 builds are made without it: they store the network's name and
// password and never join it.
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
/** Does the published firmware of this build have the service in it that a display offers in the network? */
const hasNetwork = build => fs.readFileSync(path.join(TOOLBOX, 'v3', `opendisplay-${build}-app.bin`)).includes('_opendisplay');

async function toolbox() {
  const page = await loadPage('firmware/toolbox/index.html', { globals: { fetch, MutationObserver: class { observe() {} } } });
  for (let i = 0; i < 10; i++) await page.settled();
  const set = (id, value) => { const el = page.$('#' + id); if (typeof value === 'boolean') el.checked = value; else el.value = value; el.fire('change'); return el; };
  return {
    page, set,
    pick(board) { assert.equal(set('driverBoardSelect', board).value, board); },
    offersWifi: () => page.$('#wifiConfigGroup').style.display !== 'none'
  };
}

test('Wi-Fi is offered for exactly the boards whose firmware has it', async () => {
  const t = await toolbox();
  assert.equal(t.offersWifi(), false, 'no board picked');
  const offered = [], has = [];
  for (const { id, installConfig } of t.page.run('simpleConfigPresets.driverBoards')) {
    t.pick(id);
    if (t.offersWifi()) offered.push(id);
    if (installConfig?.type === 'esp32' && hasNetwork(installConfig.board)) has.push(id);
  }
  assert.ok(has.includes('ee04') && !has.includes('esp32c3-xiao'), 'the firmware files could be read');
  assert.deepEqual(offered, has);
});

test('Wi-Fi chosen for another board before is neither written nor asks for a key', async () => {
  const t = await toolbox();
  t.pick('ee04');
  t.set('wifiEnableSlider', true);
  t.set('wifiSsidInput', 'HomeNet');
  const written = () => t.page.run(`instances = { packets: [] }; mergeSimpleConfigToFull();
    [Number(instances.packets.find(p => p.pid === '1').fields.communication_modes), instances.packets.some(p => p.pid === '38'), $('initRandomEncryptionSlider').checked].join()`
    .replace(/\$\(/g, 'document.getElementById('));
  assert.equal(written(), '5,true,true');
  t.pick('esp32c3-xiao');
  assert.equal(written(), '1,false,false');
});

test('the settings editor says which boards can use Wi-Fi', async () => {
  const { page } = await toolbox();
  page.run("setMode('edit'); instances = { packets: [] }; editorAddPacket('38')");
  assert.match(page.$('#builderUI').textContent, /The network the device joins\. Only .*ESP32-S3/);
});
