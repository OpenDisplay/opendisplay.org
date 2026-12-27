// A display with READ_IDENT level 11 does not give out its Wi-Fi password and its FindMy keys. Settings
// read from it only say that it has them. Written back like that, it keeps them.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const S = require('../httpdocs/js/od-sec2.js');
const P = require('../httpdocs/js/od-sec2-policy.js');
const V3 = require('../httpdocs/js/od-v3.js');
const { loadPage } = require('./helpers/page-dom.js');

const JS = path.join(__dirname, '..', 'httpdocs', 'js');
const TOOLBOX = path.join(__dirname, '..', 'httpdocs', 'firmware', 'toolbox');
const LONG = 'p'.repeat(32) + 'q'.repeat(29);

function packet(type, fields = {}) {
  const body = new Uint8Array(P.LEGACY_SIZES[type]);
  for (const [at, value] of Object.entries(fields)) body.set(typeof value === 'string' ? Buffer.from(value) : value, Number(at));
  return { number: 0, type, body };
}
const system = packet(0x01, { 0: [2] });
const network = (name, fields) => packet(0x26, { 0: name, 64: [3], ...fields });
const stored = name => network(name, { 131: [1] });          // what a display returns that has a password
const tracker = fields => packet(0x2D, { 0: [1], ...fields });
const KEYS = { 8: Array(32).fill(7), 40: Array(28).fill(8), 76: Array(20).fill(9) };
const same = (written, back) => V3.compareConfigs(P.buildBlob([system, ...written]), P.buildBlob([system, ...back]), t => P.LEGACY_SIZES[t]).equal;

test('a secret that the display stores without returning it counts as written', () => {
  assert.equal(same([network('Home', { 32: 'secret' })], [stored('Home')]), true);
  assert.equal(same([network('Home', { 32: LONG.slice(0, 32), 131: LONG.slice(32) })], [stored('Home')]), true);
  assert.equal(same([network('Home')], [stored('Home')]), true, 'an empty one keeps it');
  assert.equal(same([tracker(KEYS)], [tracker({ 3: [7] })]), true);
  assert.equal(same([tracker({ 3: [7] })], [tracker()]), true, 'only the display says what it has');
});

test('a secret that the display does not have, or another network, does not', () => {
  assert.equal(same([network('Home', { 32: 'secret' })], [network('Home')]), false);
  assert.equal(same([network('Home', { 32: 'secret' })], [stored('Guest')]), false);
  assert.equal(same([network('Home', { 32: 'secret' })], [network('Home', { 32: 'secreT' })]), false, 'older firmware returns it');
  assert.equal(same([tracker(KEYS)], [tracker({ 3: [6] })]), false);
  assert.equal(same([tracker(KEYS)], [tracker({ 3: [7], 0: [0] })]), false);
});

/** toolbox-sec2.js with a display that has `config`. `answer`: what is typed into its dialog, null for Cancel. */
function world(config, { level = 11, answer = null } = {}) {
  const sent = [], asked = [], shown = [];
  function element() {
    const e = { children: [], dataset: {}, style: {}, setAttribute() {}, remove() {}, close() {}, focus() {},
      appendChild(c) { e.children.push(c); },
      all: () => [e].concat(...e.children.map(c => c.all())),
      showModal() {
        const parts = e.all();
        asked.push(parts.map(x => x.textContent).filter(Boolean).join('\n')); shown.push(...parts);
        for (const x of parts) if (x.type === 'password') x.value = answer;
        const press = id => parts.find(x => x.dataset.id === id).onclick();
        setImmediate(() => { press(answer === null ? 'cancel' : 'ok'); if (parts.some(x => x.className === 'tb-field__error' && x.textContent)) press('cancel'); });
      } };
    return e;
  }
  const none = Object.assign(new Error('no settings'), { noConfig: true });
  const ctx = { console, performance, crypto: globalThis.crypto, URL, URLSearchParams, setTimeout, clearTimeout, setInterval, clearInterval, TextEncoder, TextDecoder,
    document: { readyState: 'loading', addEventListener() {}, body: element(), createElement: element, getElementById: () => null },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    navigator: { locks: { request: (_, fn) => fn() }, bluetooth: {}, storage: { persisted: async () => true } },
    bleLib: { isConnected: true, writeConfig: async blob => { sent.push(P.walk(blob).packets); }, readConfig: async cb => (config ? cb(P.buildBlob(config)) : cb(null, none)) },
    tbDeviceIdent: { protoMinor: level }, addLog() {}, tbFlash() {}, toolboxDeviceName: () => 'OD1A2B3C', tbSavedKey: () => '' };
  ctx.window = ctx.self = ctx;
  vm.createContext(ctx);
  for (const f of ['od-v3.js', 'od-sec2.js', 'od-sec2-policy.js', 'od-keystore.js', 'od-sec2-session.js', 'ble-sec2.js', 'od-texts.js', 'od-setup-url.js', 'toolbox-sec2.js']) {
    vm.runInContext(fs.readFileSync(path.join(JS, f), 'utf8'), ctx, { filename: f });
  }
  ctx.ensureAuthenticatedOnConnect().catch(() => {});   // it wraps the writes first
  return { sent, asked, shown, write: (...packets) => ctx.bleLib.writeConfig(P.buildBlob([system, ...packets])) };
}
const wifiOf = packets => packets.find(p => p.type === 0x26).body;
const text = (body, at, size) => Buffer.from(body.subarray(at, at + size)).toString().replace(/\0+$/, '');

test('settings that go back to the same display are written without a question', async () => {
  const w = world([system, stored('Home'), tracker({ 3: [7] })]);
  await w.write(stored('Home'), tracker({ 3: [7] }));
  assert.deepEqual(w.asked, []);
  assert.equal(wifiOf(w.sent[0])[131], 0, 'only a display says that it has a password');
});

test('the page asks for the password when the display does not have it', async () => {
  for (const config of [null, [system], [system, stored('Guest')], [system, packet(0x26, { 0: 'Home', 64: [4], 131: [1] })], [system, network('Home')]]) {
    const w = world(config, { answer: 'typed again' });
    await w.write(stored('Home'));
    assert.equal(w.asked.length, 1);
    assert.match(w.asked[0], /do not hold the password of “Home”/);
    assert.deepEqual([text(wifiOf(w.sent[0]), 32, 32), wifiOf(w.sent[0])[131]], ['typed again', 0]);
  }
});

test('the password is hidden while it is typed, and a switch shows it', async () => {
  const w = world([system], { answer: 'typed again' });
  await w.write(stored('Home'));
  const [input, show] = ['password', 'checkbox'].map(type => w.shown.find(x => x.type === type));
  for (const on of [true, false]) {
    show.checked = on; show.onchange();
    assert.equal(input.type, on ? 'text' : 'password');
  }
});

test('a name of 32 bytes and the same name cut to 31 are one network', async () => {
  const name = 'n'.repeat(32);
  for (const [there, asks] of [[name, 0], [name.slice(1), 0], [name.slice(1) + 'm', 1]]) {
    for (const [config, write] of [[there, name], [name, there]]) {
      const w = world([system, stored(config)], { answer: 'typed again' });
      await w.write(stored(write));
      assert.equal(w.asked.length, asks, there);
    }
  }
});

test('it says when the FindMy keys are missing, also when the display has only one of them', async () => {
  for (const config of [[system], [system, tracker({ 3: [2] })]]) {
    const w = world(config, { answer: '' });
    await w.write(tracker({ 3: [7] }));
    assert.match(w.asked[0], /FindMy keys are not in these settings/);
    assert.doesNotMatch(w.asked[0], /password/);
    assert.equal(w.sent.length, 1);
  }
  const half = world([system, tracker({ 3: [7] })], { answer: '' });
  await half.write(tracker({ 3: [7], 8: Array(32).fill(5) }));
  assert.match(half.asked[0], /FindMy keys are not in these settings/, 'a new EIK also replaces the advertisement key');
  const has = world([system, tracker({ 3: [7] })]);
  await has.write(tracker({ 3: [2] }));
  assert.equal(has.asked.length, 0);
  assert.equal(has.sent[0].find(p => p.type === 0x2D).body[3], 0, 'only the display says what it has');
});

test('Cancel writes nothing, an empty password goes on without one', async () => {
  const cancelled = world([system]);
  await assert.rejects(cancelled.write(stored('Home')), /Not written/);
  assert.equal(cancelled.sent.length, 0);
  const without = world([system], { answer: '' });
  await without.write(stored('Home'));
  assert.ok(wifiOf(without.sent[0]).subarray(32, 64).every(v => !v) && wifiOf(without.sent[0])[131] === 0);
});

test('a password of more than 32 characters only goes to a display that takes it', async () => {
  const long = network('Home', { 32: LONG.slice(0, 32), 131: LONG.slice(32) });
  const old = world([system], { level: 10 });
  await assert.rejects(old.write(long), /up to 32 characters.*Update its firmware/);
  assert.equal(old.sent.length, 0);
  const now = world([system]);
  await now.write(long);
  assert.deepEqual([text(wifiOf(now.sent[0]), 32, 32), text(wifiOf(now.sent[0]), 131, 29)], [LONG.slice(0, 32), LONG.slice(32)]);
  const asked = world([system], { answer: LONG });
  await asked.write(stored('Home'));
  assert.equal(text(wifiOf(asked.sent[0]), 131, 29), LONG.slice(32));
  await assert.rejects(world([system], { answer: LONG + '!' }).write(stored('Home')), /Not written/, 'the dialog does not take it');
});

const fetch = async file => {
  const content = fs.readFileSync(path.join(TOOLBOX, file), 'utf8');
  return { ok: true, text: async () => content, json: async () => JSON.parse(content) };
};
async function editor(level, ...packets) {
  const page = await loadPage('firmware/toolbox/index.html', { globals: { fetch, MutationObserver: class { observe() {} } } });
  for (let i = 0; i < 10; i++) await page.settled();
  page.run(`tbDeviceIdent = { protoMinor: ${level} }`);
  page.run('parseRawBytes')(P.buildBlob([system, ...packets]));
  const wifi = page.run("instances.packets.find(p => p.pid === '38')");
  return { page, wifi, bytes: () => P.walk(Uint8Array.from(page.run('collectPacketBytes()'))).packets.find(p => p.type === 0x26).body,
    max: () => page.run('editorValidate')(page.run("schema.packet_types['38'].fields.find(f => f.name === 'password')"), LONG) };
}

test('the editor shows a long password whole and writes it back', async () => {
  const long = network('Home', { 32: LONG.slice(0, 32), 131: LONG.slice(32) });
  const { wifi, bytes } = await editor(11, long);
  assert.equal(wifi.fields.password, LONG);
  assert.deepEqual(bytes(), long.body);
  wifi.fields.password = 'short';
  assert.deepEqual(bytes(), network('Home', { 32: 'short' }).body);
  wifi.fields.password = '';
  assert.deepEqual(bytes(), network('Home').body);
});

test('the editor keeps the sign of a stored password until one is typed', async () => {
  const { page, wifi, bytes } = await editor(11, stored('Home'), tracker({ 3: [5] }));
  assert.deepEqual(bytes(), stored('Home').body);
  page.run("setMode('edit'); renderEditor()");
  const hints = Array.from(page.$('#builderUI').querySelectorAll('input')).filter(x => /^Stored on the display/.test(x.placeholder || ''));
  assert.deepEqual(hints.map(x => x.value), ['', '', ''], 'the password and two keys');
  assert.equal(V3.secretStored(wifi, 'password'), true);
  const findMy = page.run("instances.packets.find(p => p.pid === '45')");
  assert.deepEqual(['eik', 'net_a_adv_key', 'advertisement_key'].map(name => V3.secretStored(findMy, name)), [true, false, true]);
  wifi.fields.password = 'new';
  assert.deepEqual(bytes(), network('Home', { 32: 'new' }).body);
  assert.equal(V3.secretStored(wifi, 'password'), false);
});

test('the editor takes what the display takes', async () => {
  assert.equal((await editor(11, network('Home'))).max(), '');
  assert.equal((await editor(10, network('Home'))).max(), 'At most 32 bytes.');
});
