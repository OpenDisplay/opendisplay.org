// Replay logical H0 events through the chooser wrapper with a synthetic Web Bluetooth boundary.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { KeyStore, memoryStorage } = require('../httpdocs/js/od-keystore.js');
const scenarios = require('./fixtures/claim_events.json');

const { createHash, createHmac } = require('node:crypto');
const { Sec2Session } = require('../httpdocs/js/od-sec2-session.js');
const { RefDevice, RefTransport } = require('./helpers/sec2-refdevice.js');
const { AUTH_SUB, hexToBytes } = require('../httpdocs/js/od-sec2.js');
const { wire, success, corrections } = require('./fixtures/ble_claim_vectors.json');

// Git blobs from opendisplay-protocol 01e1d2352916ddcffdaf36534ca78a5de60f6407
// and the shared logical transcript from py-opendisplay 02106b2.
test('claim fixtures match the pinned bytes', () => {
  for (const [name, blob] of Object.entries({
    ble_claim_vectors: 'f5edc06155f2e6fcf58f6923c1a2bd2b78fd5d85',
    ble_claim_credentials: '950c9103a40dbd0709c63a0808dba49413a97fca',
    claim_events: '0456d0bdfa64b290a3fd1f1b6e5ca5d414249ed0'
  })) {
    const data = fs.readFileSync(path.join(__dirname, 'fixtures', name + '.json'));
    assert.equal(createHash('sha1').update('blob ' + data.length + '\0').update(data).digest('hex'), blob);
  }
});

test('claim preflight rejects an evictable profile', async () => {
  const store = new KeyStore({ storage: memoryStorage(), persisted: async () => false, persist: async () => false });
  assert.equal(store.durable(), true);
  assert.equal(await store.keepsKeys(), false);
});

// Each wire example is independent. In particular the refused Start and
// accepted Start are alternatives, not a serial to reuse on reselection.
function body(name, kind, input = success[0].input, submission = 0) {
  const { frames, payload } = wire[name];
  const data = Buffer.concat(frames.map((hex, i) => {
    const frame = Buffer.from(hex, 'hex');
    assert.equal(frame.readUInt16BE(), 0x0059);
    assert.equal(frame[2], kind);
    assert.equal(frame[3], i | (i === frames.length - 1 ? 0x80 : 0));
    assert.equal(frame.readUInt32LE(4), input.T);
    assert.equal(frame.readUInt16LE(8), submission);
    assert.ok(frame.length <= 20);
    return frame.subarray(10);
  }));
  assert.equal(data.toString('hex'), payload);
  return data;
}

function mac(key, message) {
  return createHmac('sha256', Buffer.from(key, 'hex')).update(Buffer.from(message, 'hex')).digest('hex');
}

const outcomes = {
  success: 'receipt', 'two-typos': 'receipt', exhausted: 'failed', reselect: 'receipt',
  'lost-receipt': 'ready-to-verify', reconnect: 'reconnect',
  proxy: 'unsupported', unknown: 'unsupported', locked: 'unsupported'
};

function expectedEvents(scenario, outcome) {
  if (outcome === 'unsupported') return ['select', 'unsupported'];
  const events = ['select', 'start'];
  if (scenario === 'reselect') events.push('refused', 'eligible', 'reselect', 'start');
  events.push('draw', 'ready');
  if (['two-typos', 'exhausted', 'reselect'].includes(scenario)) {
    events.push('enter', 'claim', 'retry-2', 'enter', 'claim', 'retry-1');
  }
  events.push('enter', 'claim');
  if (outcome === 'failed') events.push('failed');
  else events.push('proved', 'staged', 'commit', outcome, 'verified');
  return events;
}

for (const [scenario, outcome] of Object.entries(outcomes)) {
  test('claim chooser and actions: ' + scenario, async () => {
    const events = scenarios[scenario];
    assert.deepEqual(events, expectedEvents(scenario, outcome));
    let chooserCalls = 0;
    const display = { name: 'OD123456' };
    const bluetooth = {
      async requestDevice(options) {
        chooserCalls++;
        assert.ok(options.filters.length);
        return display;
      }
    };
    const ctx = vm.createContext({ window: {}, navigator: { bluetooth }, console, document: {}, setTimeout, clearTimeout });
    vm.runInContext(fs.readFileSync(path.join(__dirname, '../httpdocs/js/ble-common.js'), 'utf8')
      + ';this.OD = OpenDisplayBLE;', ctx);
    const ble = new ctx.OD({});
    ble.log = () => {};
    const storage = memoryStorage();
    let store = new KeyStore({ storage });
    const { uid, D, H, remaining_ms } = success[0].input;
    let eligible = true;
    let attempt = 0;
    let proof;
    let key;
    let canVerify = false;
    let expiry;
    let previousS = 0;
    let deviceExpiry = corrections.completion + 120000;
    let confirmed;
    let selected;
    let starts = 0;
    let ready = false;
    let entered = false;
    let actions = 0;
    for (const [index, event] of events.entries()) {
      switch (event) {
        case 'select':
          selected = await ble.requestBleDevice('OD');
          actions++;
          break;
        case 'refused': {
          const refusal = body('Refused', 0x83);
          assert.equal(refusal[0], 7);
          assert.equal(refusal.readUInt16LE(1), 600);
          eligible = false;
          break;
        }
        case 'eligible': {
          assert.equal(eligible, false);
          const status = body('Status', 0x81, wire.Discover);
          assert.equal(status.subarray(2, 10).toString('hex'), uid);
          eligible = status[10] === 0 && status.readUInt16LE(11) === 0;
          assert.equal(starts, 1);
          break;
        }
        case 'reselect':
          assert.ok(eligible);
          assert.equal(selected, display);
          actions++;
          break;
        case 'start':
          assert.equal(selected, display);
          assert.ok(['select', 'reselect'].includes(events[index - 1]));
          assert.ok(eligible);
          assert.equal(body('Start', 0x02).toString('hex'), '0101' + H);
          starts++;
          break;
        case 'draw':
          assert.equal(body('Accepted', 0x82).readUInt16LE(), success[0].input.draw_ms);
          break;
        case 'proved':
          assert.ok(confirmed);
          assert.equal(mac(proof.KcB, proof.TT), proof.cB);
          if (attempt === 1) assert.equal(body('ConfirmB', 0x86, success[0].input, previousS).toString('hex'), '01' + proof.cB);
          key = proof.owner;
          break;
        case 'staged':
          store.stage(selected.name, key, 'claim');
          break;
        case 'commit':
          assert.deepEqual(store.keysToTry(selected.name), [key]);
          assert.equal(mac(proof.kc, proof.commit_input), proof.U);
          if (attempt === 1) assert.equal(body('Commit', 0x06, success[0].input, previousS).toString('hex'), '0101' + proof.U);
          break;
        case 'receipt':
          assert.equal(mac(proof.kr, proof.receipt_input), proof.V);
          if (attempt === 1) assert.equal(body('Receipt', 0x88, success[0].input, previousS).toString('hex'), '0101' + proof.V);
          canVerify = true;
          break;
        case 'ready-to-verify':
          assert.equal(body('ReadinessQuery', 0x07).length, 0);
          canVerify = body('Readiness', 0x89)[0] === 3;
          break;
        case 'reconnect':
          canVerify = true;
          store = new KeyStore({ storage });
          break;
        case 'verified': {
          assert.ok(canVerify);
          assert.notEqual(store.get(selected.name).confirmed, key);
          assert.deepEqual(store.keysToTry(selected.name), [key]);
          const device = new RefDevice({ uid: hexToBytes(uid), kDev: hexToBytes(proof.owner) });
          const transport = new RefTransport(device);
          const session = new Sec2Session({ transport, keyStore: store, name: selected.name });
          const [pending] = store.keysToTry(selected.name);
          await session._authOnce(hexToBytes(uid), pending);
          assert.equal(transport.sent.filter(f => f[1] === 0x56 && f[2] === AUTH_SUB.HELLO && !(f[3] & 127)).length, 1);
          store.promote(selected.name, pending, { uid });
          const promoted = store.get(selected.name);
          assert.equal(promoted.uid, uid);
          assert.equal(promoted.confirmed, proof.owner);
          assert.deepEqual(promoted.candidates, []);
          break;
        }
        case 'ready': {
          const data = body('Ready', 0x84);
          assert.equal(data.subarray(0, 16).toString('hex'), D);
          assert.equal(data.readUInt32LE(16), remaining_ms);
          expiry = corrections.first_ready + remaining_ms - 2000;
          ready = true;
          break;
        }
        case 'retry-2':
        case 'retry-1': {
          assert.equal(confirmed, false);
          if (attempt === 1) assert.deepEqual(body('Mismatch', 0x87, success[0].input, previousS), Buffer.from([1, 2]));
          assert.equal(event, 'retry-' + (3 - attempt));
          const timing = corrections.mismatches[attempt - 1];
          assert.ok(timing.click < expiry && timing.arrival < deviceExpiry);
          assert.ok(timing.handoff - timing.click <= 8000);
          assert.ok(timing.editable - timing.handoff <= 1000);
          assert.ok(timing.editable - timing.received <= 250);
          expiry = Math.max(expiry, timing.editable + 30000);
          deviceExpiry = Math.max(deviceExpiry, timing.handoff + 32000);
          assert.deepEqual([expiry, deviceExpiry], timing.expiry);
          ready = true;
          break;
        }
        case 'failed':
          assert.equal(confirmed, false);
          assert.equal(attempt, 3);
          assert.equal(store.hasAnyKey(selected.name), false);
          break;
        case 'enter':
          assert.ok(ready);
          entered = true;
          actions++;
          break;
        case 'claim': {
          assert.ok(entered);
          // P2 supplies independent successful proofs for each attempt.
          // A typo is a scripted mismatch, never a successful peer proof.
          const { input, expected } = success[attempt++];
          assert.equal(input.a, attempt);
          assert.ok(input.S > previousS);
          assert.equal(expected.transaction, success[0].expected.transaction);
          if (attempt === 3) assert.ok(corrections.third_click < expiry);
          previousS = input.S;
          proof = expected;
          const confirmation = attempt === 1
            ? body('ConfirmA', 0x04, input, input.S) : Buffer.from(proof.cA, 'hex');
          if (outcome === 'failed' || (['two-typos', 'reselect'].includes(scenario) && attempt < 3)) {
            confirmation[0] ^= 1;
          }
          confirmed = confirmation.toString('hex') === mac(proof.KcA, proof.TT);
          entered = ready = false;
          actions++;
          break;
        }
      }
    }
    assert.equal(chooserCalls, 1);
    const unsupported = ['proxy', 'unknown', 'locked'].includes(scenario);
    assert.equal(starts, unsupported ? 0 : scenario === 'reselect' ? 2 : 1);
    assert.equal(actions, unsupported ? 1 : ({ reselect: 8, 'two-typos': 7, exhausted: 7 })[scenario] || 3);
  });
}
