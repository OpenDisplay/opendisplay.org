// The slot commands 0x0047 to 0x004B of displays without CMD_STORE (EFR32BG22, OM6626), through the real Bluetooth library.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const stores = require('../httpdocs/js/od-stores.js');
const { SlotClient } = require('../httpdocs/js/od-slots.js');

const context = vm.createContext({ OpenDisplayStores: stores, Uint8Array, console, setTimeout, clearTimeout });
vm.runInContext(fs.readFileSync(path.join(__dirname, '../httpdocs/js/ble-common.js'), 'utf8') + ';this.OD = OpenDisplayBLE;', context);
context.OD.prototype.loadYAMLConfig = async () => {};

const { STATE, SLOT_STATE, GUARD } = stores;
const FRAME = [1, 2, 3, 4], DIGEST = [0xcd, 0xfb, 0x3c, 0xb6];
const later = () => new Promise(resolve => setTimeout(resolve, 20));

/** A display with ten slots of 8 KB, and what it was sent. `answers` replaces its answer to a command. */
async function display(answers = {}) {
  const ble = new context.OD({}), sent = [], drawn = [], slots = Array.from({ length: 10 }, () => [0xff, 0, 0, 0, 0]);
  let armed = null, target = null, data = [];
  const usual = {
    0x46: () => [[0, 0x46, 15, 3, 0, 0x18]],
    0x47: () => [[0, 0x47, 1, slots.length, 0, 0x20, 0, 0, 0, 0, 8, 0]],
    0x48: ([start]) => { const some = slots.slice(start, start + 8); return [[0, 0x48, some.length, ...some.flatMap((s, i) => [start + i, ...s])]]; },
    0x49: ([slot]) => { slots[slot] = [0xff, 0, 0, 0, 0]; return [[0, 0x49, slot]]; },
    0x4a: ([slot]) => { armed = slot; return [[0, 0x4a, slot]]; },
    0x4b: ([slot]) => { drawn.push(slot); return [[0, 0x4b, slot]]; },
    0x70: () => { target = armed; armed = null; data = []; return [[0, 0x70]]; },
    0x71: chunk => { data.push(...chunk); return [[0, 0x71]]; },
    0x72: () => { if (target == null) drawn.push(data); else slots[target] = [0xfc, ...DIGEST]; return [[0, 0x72], [0, 0x73]]; }
  };
  Object.assign(ble, { log() {}, setStatus() {}, isConnected: true, encodeCanvasToByteData: () => FRAME, characteristic: {
    async writeValueWithoutResponse(request) {
      const [, command, ...body] = request;
      sent.push([command, ...body]);
      await null;   // no answer comes before the write has left
      for (const reply of (answers[command] || usual[command])(body)) {
        await ble.handleNotification({ target: { value: new DataView(Uint8Array.from(reply).buffer) } });
      }
    } } });
  let left = 0;
  ble.disconnect = async () => { left++; ble.isConnected = false; };
  ble.stores = new SlotClient(ble, { frameBytes: FRAME.length, timeoutMs: 60 });
  await ble.stores.discover();
  const info = await ble.stores.info(0);
  sent.length = 0;
  return { ble, info, sent, drawn, slots, left: () => left,
    async save(slot) {
      const free = await ble.stores.inspectSlot(info, slot);
      sent.length = 0;
      return new Promise(resolve => {
        ble.sendCanvasToDisplay({ width: 8, height: 4 }, 0, { storeTarget: { info, slot: free, guard: GUARD.EMPTY }, transmissionModes: 0x10,
          onComplete: (ok, error) => resolve(error || ok) }).catch(() => {});
      });
    } };
}

test('the memory is one storage, and all slots are read in several answers', async () => {
  const { ble, info, sent } = await display();
  assert.equal(ble.stores.canChange, true);
  assert.deepEqual([info.state, info.slots, info.strideBytes, info.frameBytes], [STATE.AVAILABLE, 10, 8192, 4]);
  assert.deepEqual((await ble.stores.listSlots(info)).map(s => s.slot), [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
  assert.deepEqual(sent, [[0x48, 0], [0x48, 8]]);
});

test('a display without a memory has nothing to offer', async () => {
  const { info } = await display({ 0x47: () => [[0, 0x47, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]] });
  assert.equal(info.state, STATE.ABSENT);
  assert.equal(info.flags, stores.FLAG.LEGACY);
});

test('a picture goes into its slot, and the slot can be shown and emptied', async () => {
  const { ble, info, sent, drawn, save } = await display();
  assert.equal(await save(9), true);
  assert.deepEqual(sent, [[0x4a, 9], [0x70], [0x71, ...FRAME], [0x72, 0]]);
  assert.deepEqual(drawn, []);
  let slot = await ble.stores.inspectSlot(info, 9);
  assert.deepEqual([slot.state, slot.digest], [SLOT_STATE.VALID, 0xb63cfbcd]);
  await ble.stores.display(info, slot);
  assert.deepEqual(drawn, [9]);
  slot = await ble.stores.inspectSlot(info, 9);
  await ble.stores.erase(info, slot);
  assert.equal((await ble.stores.inspectSlot(info, 9)).state, SLOT_STATE.FREE);
});

test('nothing is sent to the screen when the slot is refused', async () => {
  for (const command of [0x4a, 0x70]) {
    const { sent, drawn, save, left } = await display({ [command]: () => [[0xff, command]] });
    assert.equal((await save(3)).kind, 'refused');
    await later();
    assert.equal(sent.at(-1)[0], command);
    assert.equal(sent.filter(([c]) => c === command).length, 1);
    assert.deepEqual([drawn, left()], [[], 0]);
  }
});

test('without a clear answer it disconnects, which also takes the slot back', async () => {
  for (const reply of [[], [[0, 0x4a, 7]]]) {
    const { sent, save, left } = await display({ 0x4a: () => reply });
    assert.match((await save(3)).message, /Reconnect/);
    assert.deepEqual([sent, left()], [[[0x4a, 3]], 1]);
  }
});

test('a picture that the display could not keep is an error', async () => {
  const { save, left } = await display({ 0x72: () => [[0, 0x72], [0, 0x74]] });
  assert.match((await save(3)).message, /Image verification failed/);
  assert.equal(left(), 1);
});
