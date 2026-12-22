// Byte fields of the editor (keys, Find My): what is typed is what is written.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { cut, schemaOf, storageSource, compositionSource } = require('./helpers/toolbox-compose.js');
const P = require('../httpdocs/js/od-sec2-policy.js');

const KEY = '00112233445566778899aabbccddeeff';
const EIK = 'f0e1d2c3b4a5968778695a4b3c2d1e0f'.repeat(2);
const hex = bytes => Buffer.from(bytes).toString('hex');

function world(packets = []) {
  const ctx = {
    TextEncoder, schema: schemaOf(), bleLib: null, instances: { packets }, document: { getElementById: () => ({}) },
    OpenDisplayV3: require('../httpdocs/js/od-v3.js'), OpenDisplaySlideshow: require('../httpdocs/js/od-slideshow.js')
  };
  vm.createContext(ctx);
  vm.runInContext([storageSource(), compositionSource()].concat(['configKeyHex', 'editorValidate'].map(cut)).join('\n'), ctx);
  return ctx;
}

test('a key typed with 0x is written as typed, as the editor accepts it and the browser remembers it', () => {
  for (const type of [h => h, h => '0x' + h, h => '0X' + h.toUpperCase(), h => ' 0x' + h.slice(0, 16) + ' ' + h.slice(16) + ' ']) {
    const ctx = world([
      { pid: '39', fields: { encryption_enabled: '1', encryption_key: type(KEY) } },
      { pid: '45', fields: { flags: '1', eik: type(EIK) } }
    ]);
    assert.equal(ctx.editorValidate(ctx.schema.packet_types[39].fields.find(f => f.name === 'encryption_key'), type(KEY)), '', type(KEY));
    const config = Uint8Array.from(ctx.collectPacketBytes());
    assert.equal(hex(P.sec27Of(config).key), KEY, type(KEY));
    assert.equal(ctx.configKeyHex().toLowerCase(), KEY, type(KEY));
    assert.equal(hex(P.walk(config).packets.find(p => p.type === P.PKT_FINDMY).body.subarray(8, 40)), EIK, type(EIK));
  }
});

test('lists and single values: 0x belongs to its value, everything else reads as before', () => {
  const { parseValueToBytes } = world();
  for (const [typed, bytes] of [
    ['0x12, 0x34', '1234'], ['0x12 0x34', '1234'],
    ['0x1, 0x2', '0102'], ['0x0', '00'], ['0x123', '0123'], ['12 34', '1234'], ['12:34', '1234'], ['aabb', 'aabb'], ['7', '07'], ['abc', 'ab0c']
  ]) assert.equal(hex(parseValueToBytes(typed)), bytes, typed);
});
