// Replay logical H0 events through the chooser wrapper with a synthetic Web Bluetooth boundary.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { KeyStore, memoryStorage } = require('../httpdocs/js/od-keystore.js');
const scenarios = require('./fixtures/claim_events.json');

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
    const key = '42'.repeat(16);
    const uid = '01'.repeat(8);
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
        case 'eligible':
          assert.equal(starts, 1);
          break;
        case 'reselect':
          assert.equal(selected, display);
          actions++;
          break;
        case 'start':
          assert.equal(selected, display);
          assert.ok(['select', 'reselect'].includes(events[index - 1]));
          starts++;
          break;
        case 'staged':
          store.stage(selected.name, key, 'claim');
          break;
        case 'commit':
          assert.deepEqual(store.keysToTry(selected.name), [key]);
          break;
        case 'reconnect':
          store = new KeyStore({ storage });
          break;
        case 'verified':
          assert.deepEqual(store.keysToTry(selected.name), [key]);
          store.promote(selected.name, key, { uid });
          assert.equal(store.get(selected.name).uid, uid);
          break;
        case 'ready':
        case 'retry-2':
        case 'retry-1':
          ready = true;
          break;
        case 'enter':
          assert.ok(ready);
          entered = true;
          actions++;
          break;
        case 'claim':
          assert.ok(entered);
          entered = ready = false;
          actions++;
          break;
      }
    }
    assert.equal(chooserCalls, 1);
    const unsupported = ['proxy', 'unknown', 'locked'].includes(scenario);
    assert.equal(starts, unsupported ? 0 : scenario === 'reselect' ? 2 : 1);
    assert.equal(actions, unsupported ? 1 : ({ reselect: 8, 'two-typos': 7, exhausted: 7 })[scenario] || 3);
  });
}
