// The editor's "Copy link": what is in the link and what the page keeps.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { cut, schemaOf, storageSource, compositionSource } = require('./helpers/toolbox-compose.js');
const P = require('../httpdocs/js/od-sec2-policy.js');

const KEY = 'aa'.repeat(16), EIK = 'bb'.repeat(32), NET_A = 'cc'.repeat(28), ADV = 'dd'.repeat(20);

function world() {
  const calls = { flashes: [], copied: [] };
  const ctx = {
    TextEncoder, URL, btoa, schema: schemaOf(), bleLib: null, setTimeout() {},
    OpenDisplayV3: require('../httpdocs/js/od-v3.js'), OpenDisplaySlideshow: require('../httpdocs/js/od-slideshow.js'),
    instances: { packets: [
      { uid: 'a', pid: '1', fields: { ic_type: '1', communication_modes: '0x5' } },
      { uid: 'b', pid: '38', fields: { ssid: 'HomeNet', password: 'hunter2secret', encryption_type: '3' } },
      { uid: 'c', pid: '39', fields: { encryption_enabled: '1', encryption_key: KEY, flags: '0x2' } },
      { uid: 'd', pid: '44', fields: { friendly_name: 'Kitchen' } },
      { uid: 'e', pid: '45', fields: { flags: '1', eik: EIK, net_a_adv_key: NET_A, advertisement_key: ADV } }
    ] },
    document: { getElementById: () => ({}) }, tbFlash: m => calls.flashes.push(m),
    window: { location: 'https://example.test/firmware/toolbox/?mode=edit&key=' + KEY, history: { state: null, replaceState(s, t, url) { calls.address = String(url); } } },
    navigator: { clipboard: { writeText: async text => { calls.copied.push(text); } } }
  };
  vm.createContext(ctx);
  vm.runInContext([storageSource(), compositionSource()].concat(['shareEditorConfig', 'tbRemoveDisplayParams', 'base64urlEncode'].map(cut)).join('\n'), ctx);
  return { ctx, calls, link() {
    ctx.shareEditorConfig();
    return Buffer.from(new URL(calls.copied.at(-1)).searchParams.get('config'), 'base64url');
  } };
}
const plain = value => JSON.parse(JSON.stringify(value));

test('Copy link: no Wi-Fi password, encryption key or Find My key in the link or the address bar', () => {
  const { calls, link } = world();
  const config = link();
  assert.equal(calls.address, calls.copied[0]);
  assert.deepEqual([...new URL(calls.address).searchParams.keys()], ['config']);
  for (const [name, secret] of Object.entries({
    'Wi-Fi password': Buffer.from('hunter2secret'), 'encryption key': Buffer.from(KEY, 'hex'), 'identity key': Buffer.from(EIK, 'hex'),
    'network A key': Buffer.from(NET_A, 'hex'), 'advertisement key': Buffer.from(ADV, 'hex')
  })) assert.equal(config.includes(secret), false, name);
});

test('Copy link: the rest of the settings is there, encryption stays on', () => {
  const config = world().link();
  const walked = P.walk(config);
  assert.equal(walked.ok, true);
  assert.deepEqual(walked.packets.map(p => p.type), [0x01, 0x27, 0x2C]);
  assert.deepEqual(P.scanSecrets(config).secretPackets, []);
  assert.equal(P.sec27Of(config).enabled, 1, 'each display gets its own key');
  assert.ok(config.includes('Kitchen'));
});

test('Copy link: the page keeps its own settings, also when the link can’t be built', () => {
  const { ctx, calls, link } = world();
  const packets = ctx.instances.packets, before = plain(packets);
  link();
  assert.equal(ctx.instances.packets, packets);
  assert.deepEqual(plain(packets), before);
  ctx.collectPacketBytes = () => { throw new Error('Two SD cards'); };
  ctx.shareEditorConfig();
  assert.deepEqual(calls.flashes, ['Two SD cards']);
  assert.equal(ctx.instances.packets, packets);
  assert.deepEqual(plain(packets), before);
});
