// The section "Factory reset" of the upgrade page has the steps. In the Toolbox every text that names a
// factory reset leads there, and a display whose key record is damaged gets this advice at once: no key
// opens it. Runs the complete page with the real library and a simulated display.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const S = require('../httpdocs/js/od-sec2.js');
const Texts = require('../httpdocs/js/od-texts.js');
const { RefDevice } = require('./helpers/sec2-refdevice.js');
const { loadPage } = require('./helpers/page-dom.js');

const TOOLBOX = path.join(__dirname, '..', 'httpdocs', 'firmware', 'toolbox');
const fetch = async file => {
  const text = fs.readFileSync(path.join(TOOLBOX, path.basename(file)), 'utf8');
  return { ok: true, text: async () => text, json: async () => JSON.parse(text) };
};
const SPEED = 50;   // the fixed waits of the page and its library, divided by this
const UID = S.hexToBytes('0102030405060708');

const claimed = () => new RefDevice({ uid: UID, kDev: S.hexToBytes('a1'.repeat(16)) });
/** Its key record is damaged: it says so and refuses whatever a key would open. */
function locked() {
  const ref = new RefDevice({ uid: UID }), status = ref.status(), receive = ref.receive.bind(ref);
  status[3] = S.STATE.LOCKED;
  return Object.assign(ref, { status: () => status,
    receive: async f => ([0x43, 0x46, 0x54].includes(f[1]) ? receive(f) : f[1] === 0x5a ? [S.u8('005a9180020000')] : [[0x00, f[1], 0xfe]]) });
}

/** The page with one display in the Bluetooth list. */
async function open(firmware) {
  const on = {}, tell = (type, event) => [...on[type] || []].forEach(handler => handler(event));
  const send = async data => {
    for (const reply of await firmware.receive(Uint8Array.from(data))) {
      characteristic.value = new DataView(Uint8Array.from(reply).buffer);
      tell('characteristicvaluechanged', { target: characteristic });
    }
  };
  const events = { addEventListener(type, handler) { (on[type] ||= new Set()).add(handler); },
    removeEventListener(type, handler) { on[type]?.delete(handler); } };
  const characteristic = { properties: { writeWithoutResponse: true }, writeValueWithResponse: send, writeValueWithoutResponse: send,
    startNotifications: async () => {}, ...events };
  const gatt = { connected: false, async connect() { gatt.connected = true; return gatt; },
    disconnect() { gatt.connected = false; tell('gattserverdisconnected'); },
    getPrimaryService: async () => ({ getCharacteristic: async () => characteristic }) };
  const p = await loadPage('firmware/toolbox/index.html', { globals: {
    fetch, performance, setTimeout: (done, ms) => setTimeout(done, ms / SPEED), clearTimeout, scrollTo() {},
    history: { state: null, replaceState() {}, pushState() {} }, MutationObserver: class { observe() {} },
    navigator: { userAgent: 'node', locks: { request: (_, use) => use() }, storage: { persisted: async () => true },
      bluetooth: { getAvailability: async () => true, addEventListener() {}, requestDevice: async () => ({ id: 'a', name: 'OD111111', gatt, ...events }) } } } });
  // The stand-in page has no storage panel and cannot open dialogs.
  p.run('globalThis.OpenDisplayStoreManager = class { connect() {} disconnect() {} onBusyChange() {} }');
  p.questions = [];
  const make = p.run('document').createElement;
  p.run('document').createElement = tag => {
    const e = make(tag);
    return tag === 'dialog' ? Object.assign(e, { showModal() { p.questions.push(e); }, close() {} }) : e;
  };
  p.connected = () => gatt.connected;
  p.drop = () => gatt.disconnect();
  p.until = async done => {
    for (let i = 0; i < 600 && !done(); i++) await new Promise(next => setTimeout(next, 5));
    assert.ok(done(), 'log:\n' + p.$('#logDisplay').children.slice(-15).map(e => e.textContent).join('\n'));
  };
  return p;
}
/** What an element says, and where the words "factory reset" in it lead: into a new tab, so that the page keeps the display. */
const says = e => ({ text: e.textContent, link: e.querySelector('a')?.href, tab: e.querySelector('a')?.target });
const steps = text => ({ text, link: '../upgrade-3.html#factory-reset', tab: '_blank' });

test('a locked display is left at once, with the way to recover it, and nobody asks for a key', async () => {
  for (const [start, connect, status] of [['setup', '#tbStartBleBtn', '#tbStartStatus'], ['edit', '#connectbutton', '#statusText']]) {
    const p = await open(locked());
    p.run(`setMode('${start}')`);
    p.$(connect).click();
    await p.until(() => /locked/.test(p.$(status).textContent));
    await p.until(() => !p.connected());
    assert.deepEqual(says(p.$(status)), steps(Texts.text('locked')), start);
    assert.match(p.$(status).className, /error/);
    assert.equal(p.questions.length, 0);
  }
});

test('a display that comes back locked during the setup says so where it is seen', async () => {
  const firmware = claimed(), p = await open(firmware);
  firmware.handlers[0x40] = () => Uint8Array.of(0xff, 0x40, 0, 0);   // no settings yet
  p.run('TbSec2').keyStore().addCandidate('OD111111', 'a1'.repeat(16));
  p.$('#tbStartBleBtn').click();
  await p.until(() => p.run('tbScreen') === 'device');   // the choice of the board
  Object.assign(firmware, locked());
  p.drop();   // and the page connects again by itself
  await p.until(() => /locked/.test(p.$('#tbToast')?.textContent));
  assert.deepEqual(says(p.$('#tbToast')), steps(Texts.text('locked')));
  await p.until(() => !p.connected());
});

test('a display that is not locked stays connected', async () => {
  const p = await open(claimed()), status = p.$('#statusText');
  p.run('TbSec2').keyStore().addCandidate('OD111111', 'a1'.repeat(16));
  p.run("setMode('edit')");
  p.$('#connectbutton').click();
  await p.until(() => /locked|Couldn.t read/.test(status.textContent));   // the simulated display has no settings
  assert.doesNotMatch(status.textContent, /locked/);
  assert.ok(p.connected());
});

test('"Claim a display" gives the same advice for a locked display', async () => {
  for (const saved of [false, true]) {   // with a saved key the page reads the state of the display first
    const p = await open(locked());
    if (saved) p.run('TbSec2').keyStore().addCandidate('OD111111', 'a1'.repeat(16));
    p.$('#tbStartClaim').click();
    await p.until(() => /locked/i.test(p.$('#tbToast')?.textContent));
    assert.deepEqual(says(p.$('#tbToast')), steps(Texts.text('locked')));
  }
});

test('the question for the key says what to do when it is lost', async () => {
  const p = await open(claimed());
  p.$('#tbStartBleBtn').click();
  await p.until(() => p.questions.length);
  assert.deepEqual(says(p.questions[0].querySelectorAll('p')[1]), steps('If the key is lost, only a factory reset helps.'));
});

test('every shared text that names a factory reset leads to the steps, wherever the Toolbox shows it', async () => {
  const p = await open(claimed()), named = Object.values(Texts.ALL).filter(text => /factory[- ]reset/i.test(text));
  assert.ok(named.length > 5);
  for (const text of named) {
    assert.deepEqual(says(p.run('TbSec2').showNotice({ lines: [text] }).querySelector('p')), steps(text));
    p.run('tbFlash')(text);
    assert.deepEqual(says(p.$('#tbToast')), steps(text));
    p.run('setSimpleConfigStatus')(text);
    assert.deepEqual(says(p.$('#simpleConfigStatus')), steps(text));
  }
  p.run('tbFlash')('Key replaced.');
  assert.deepEqual(says(p.$('#tbToast')), { text: 'Key replaced.', link: undefined, tab: undefined });
});

test('a short message with a link stays longer, and once hidden nobody gets to the link with the keyboard', async () => {
  const p = await open(claimed());
  let hide, after;
  p.run('globalThis').setTimeout = (done, ms) => { hide = done; after = ms; };
  for (const [text, ms] of [['Key replaced.', 5000], [Texts.text('not_authorised'), 15000]]) {
    p.run('tbFlash')(text);
    assert.equal(after, ms, text);
    assert.equal(p.$('#tbToast').inert, false);
    hide();
    assert.equal(p.$('#tbToast').inert, true);
  }
});
