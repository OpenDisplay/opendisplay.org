// od-slideshow-plan.js: which storage the slideshow page fills, what it sends for the wanted order,
// and the slideshow settings in the display's configuration.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const Plan = require('../httpdocs/js/od-slideshow-plan.js');
const Policy = require('../httpdocs/js/od-sec2-policy.js');
const Slideshow = require('../httpdocs/js/od-slideshow.js');
const { FLAG, STATE, BACKEND, LOCATION, SLOT_STATE: S } = require('../httpdocs/js/od-stores.js');

const READY = FLAG.ADOPTED | FLAG.WRITE_DIRECT | FLAG.WRITE_PIPE | FLAG.SLOT_LIST | FLAG.DISPLAY | FLAG.ERASE;
const store = o => ({ id: 0, backend: BACKEND.RAW, location: LOCATION.INTERNAL, state: STATE.AVAILABLE, flags: READY,
  slots: 18, frameBytes: 192000, strideBytes: 0, regionBytes: 0, eraseBytes: 0, ...o });
/** Slots of a storage: '.' free, a letter a picture, 'x' damaged, '+' the rest of a picture with several parts. */
const slotsOf = text => [...text].map((c, slot) => ({ slot, digest: c.charCodeAt(0),
  state: { '.': S.FREE, x: S.BAD, '+': S.MEMBER }[c] ?? S.VALID }));

/** The wanted order as letters: capitals can only stay where they are, a digit is a new picture. */
function wanted(slots, order) {
  return [...order].map(c => {
    const at = slots.find(s => s.digest === c.toLowerCase().charCodeAt(0) && s.state === S.VALID);
    return { slot: at ? at.slot : null, fixed: c !== c.toLowerCase() };
  });
}
function arranged(before, order) {
  const slots = slotsOf(before);
  const plan = Plan.arrange(slots, wanted(slots, order));
  if (!plan.ok) return plan.reason;
  const after = [...before];
  for (const { item, slot } of plan.writes) after[slot] = order[item].toLowerCase();
  for (const slot of plan.erases) after[slot] = '.';
  return { after: after.join(''), sent: plan.writes.length, plan };
}

test('new pictures go after the others, and only they are sent', () => {
  const { after, sent } = arranged('abc...', 'abc12');
  assert.equal(after, 'abc12.');
  assert.equal(sent, 2);
});

test('with much room every second slot stays free, so that a picture can go in between later', () => {
  assert.equal(arranged('..................', '123456').after, '.1.2.3.4.5.6......');
  assert.equal(arranged('.a.b.c.d.e.f......', 'a1bcdef').after, '.a1b.c.d.e.f......');
  assert.equal(arranged('.a.b.c.d.e.f......', 'fabcde').sent, 1);
  assert.equal(arranged('..................', '12345678').after, '12345678..........');
  assert.equal(arranged('...', '12').after, '12.');
});

test('a moved picture is sent again, the others stay', () => {
  const { after, sent } = arranged('.a.b.c.', 'bca');
  assert.equal(after, '...b.ca');
  assert.equal(sent, 1);
});

test('without gaps the pictures behind a new one move up', () => {
  assert.deepEqual([arranged('abc.', '1abc').after, arranged('abc.', '1abc').sent], ['1abc', 4]);
  assert.deepEqual([arranged('a.bc', 'a1bc').after, arranged('a.bc', 'a1bc').sent], ['a1bc', 1]);
});

test('the slot of a removed picture is used again before a free one is', () => {
  const { after, plan } = arranged('abc...', 'a1c');
  assert.equal(after, 'a1c...');
  assert.deepEqual(plan.erases, []);
});

test('pictures for free slots are sent first, then those that overwrite one', () => {
  const { plan } = arranged('ab.c.', '1ac2');
  assert.deepEqual(plan.writes.map(w => plan.slots[w.item] === w.slot), plan.writes.map(() => true));
  const used = plan.writes.map(({ slot }) => slotsOf('ab.c.')[slot].state === S.VALID);
  assert.deepEqual(used, [...used].sort());
});

test('a picture without a copy here stays where it is, or the order is refused', () => {
  assert.equal(arranged('ab....', 'AB1').after, 'ab.1..');
  assert.equal(arranged('ab....', 'BA'), 'order');
  assert.equal(arranged('ab....', '1AB'), 'order');
  assert.equal(arranged('.a.b..', '1AB').after, '1a.b..');
  assert.equal(arranged('ab....', 'Ba').after, '.b.a..');
  assert.equal(arranged('ab', 'ab1'), 'room');
});

test('damaged slots are used last, parts of a larger picture never', () => {
  assert.equal(arranged('xa..', '1a').after, '1a..');
  assert.equal(arranged('ax.', 'a1').after, 'ax1');
  assert.equal(arranged('ax', 'a1').after, 'a1');
  assert.equal(arranged('a+b', 'ab1'), 'room');
});

test('a new picture gets the last place that works', () => {
  const place = (before, order) => { const slots = slotsOf(before); return Plan.placeForOne(slots, wanted(slots, order)); };
  assert.equal(place('ab..', 'ab'), 2);
  assert.equal(place('..AB'.toLowerCase(), 'AB'), 0);
  assert.equal(place('a.b', 'AB'), 1);
  assert.equal(place('ab', 'AB'), -1);
});

test('random orders: right order, nothing lost, and never more sent than needed', () => {
  let seed = 7;
  const random = n => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };
  /** The most pictures that can stay, by trying every selection. */
  const mostStaying = (slots, items) => {
    let most = -1;
    for (let pick = 0; pick < 1 << items.length; pick++) {
      const stay = items.map((item, i) => (pick >> i) & 1);
      if (items.some((item, i) => (item.fixed && !stay[i]) || (stay[i] && item.slot == null))) continue;
      let next = 0, fits = true;
      items.forEach((item, i) => {
        if (stay[i]) { fits &&= item.slot >= next; next = item.slot + 1; } else next++;
      });
      if (fits && next <= slots.length) most = Math.max(most, stay.reduce((a, b) => a + b, 0));
    }
    return most;
  };
  for (let round = 0; round < 1500; round++) {
    const size = 2 + random(7);
    const before = Array.from({ length: size }, (_, i) => (random(3) ? String.fromCharCode(97 + i) : '.')).join('');
    const letters = [...before].filter(c => c !== '.' && random(5));
    for (let k = random(3); k > 0; k--) letters.push(String(k));
    for (let k = random(4); k > 0; k--) { const [c] = letters.splice(random(letters.length || 1), 1); if (c) letters.splice(random(letters.length + 1), 0, c); }
    const order = letters.map(c => (random(4) ? c : c.toUpperCase())).join('');
    const slots = slotsOf(before), items = wanted(slots, order);
    const most = items.length > size ? -1 : mostStaying(slots, items);
    const result = arranged(before, order);
    const what = `${before} -> ${order}`;
    if (most < 0) { assert.equal(typeof result, 'string', what); continue; }
    assert.equal(result.after?.replace(/\./g, ''), order.toLowerCase(), what);
    assert.equal(result.sent, order.length - most, what);
  }
});

test('240 slots are arranged in no time', () => {
  const slots = Array.from({ length: 240 }, (_, slot) => ({ slot, state: S.VALID, digest: slot }));
  const items = slots.map(({ slot }) => ({ slot: 239 - slot, fixed: false }));
  const started = Date.now();
  assert.equal(Plan.arrange(slots, items).writes.length, 240);
  assert.ok(Date.now() - started < 200);
});

test('only the pictures outside the longest run in the old order count as moved', () => {
  const moved = was => [...Plan.movedItems(was)];
  assert.deepEqual(moved([0, 1, 2, null]), []);
  assert.deepEqual(moved([5, 0, 1, 2]), [0]);
  assert.deepEqual(moved([0, null, 2, 1, 3]).length, 1);
  assert.deepEqual(moved([]), []);
});

test('after a new connection each picture is found again by its checksum', () => {
  const p = (slot, digest) => ({ slot, digest });
  const before = [p(0, 10), p(1, 11), p(2, 12)];
  // Picture 11 was taken out on the page; 13 had been sent to slot 3 when the connection broke.
  const items = [p(0, 10), p(null, 13), p(2, 12)];
  assert.deepEqual(Plan.reconcile(items, before, [...before, p(3, 13)]), { slots: [0, 3, 2], added: [] });
  // Somebody else has overwritten slot 2 and put a picture into slot 5.
  assert.deepEqual(Plan.reconcile(items, before, [p(0, 10), p(1, 11), p(2, 99), p(5, 77)]),
    { slots: [0, null, null], added: [{ at: 1, slot: 2, digest: 99 }, { at: 1, slot: 5, digest: 77 }] });
  // The same picture twice is two pictures.
  assert.deepEqual(Plan.reconcile([p(0, 10), p(null, 10)], [p(0, 10)], [p(0, 10)]), { slots: [0, null], added: [] });
  assert.deepEqual(Plan.reconcile([p(4, 0)], [p(4, 0)], [p(6, 0)]), { slots: [6], added: [] });
});

test('room: a storage that was never set up is counted as the firmware will lay it out', () => {
  const blank = o => store({ state: STATE.BLANK, flags: FLAG.LEGACY | FLAG.INITIALIZE, slots: 0, eraseBytes: 4096, ...o });
  assert.equal(Plan.capacity(store({ slots: 7 }), 192000, 1), 7);
  assert.equal(Plan.capacity(blank({ regionBytes: 0x360000 }), 192000, 1), 18);      // 7.3" Spectra 6 on the E1002
  assert.equal(Plan.capacity(blank({ regionBytes: 0x200000 }), 192000, 5), 10);      // the same panel on the EN04's module
  assert.equal(Plan.capacity(blank({ regionBytes: 0x400000 }), 192000, 5), 21);      // and on its second chip
  assert.equal(Plan.capacity(blank({ regionBytes: 0x1000000 }), 48000, 1), 240);
  assert.equal(Plan.capacity(blank({ regionBytes: 0x10000 }), 192000, 1), 0);
});

test('the storage the slideshow plays from is filled; without a card another one takes over where that can be set', () => {
  const inner = store({ id: 0, slots: 71 }), room = info => info.slots;
  const card = store({ id: 1, backend: BACKEND.SD, location: LOCATION.REMOVABLE, flags: READY | FLAG.LEGACY, slots: 240 });
  const noCard = { ...card, state: STATE.ABSENT, flags: FLAG.LEGACY, slots: 0 };
  const legacy = { mode: 0, ids: [] };
  assert.equal(Plan.pickStore([inner, card], legacy, room).info, card);
  assert.deepEqual(Plan.pickStore([inner, noCard], legacy, room), { info: inner, sources: [0], alsoPlaying: [], choices: [inner], elsewhere: noCard, apart: false });
  // The card is out, and the slideshow shall stay on it.
  assert.deepEqual(Plan.pickStore([inner, noCard], legacy, room, null, false), { info: inner, sources: null, alsoPlaying: [], choices: [inner], elsewhere: noCard, apart: true });
  assert.deepEqual(Plan.pickStore([inner, noCard], null, room), { info: noCard, sources: null, alsoPlaying: [], choices: [inner], elsewhere: null, apart: false });
  assert.equal(Plan.storeStatus(noCard), 'no-card');
  assert.deepEqual(Plan.pickStore([inner, card], { mode: 1, ids: [0, 1] }, room), { info: inner, sources: null, alsoPlaying: [card], choices: [inner, card], elsewhere: null, apart: false });
  // It is set to a storage that the display no longer lists: that changes only when somebody wants it to.
  for (const wanted of [null, 0]) {
    assert.deepEqual(Plan.pickStore([inner], { mode: 1, ids: [9] }, room, wanted, false), { info: inner, sources: null, alsoPlaying: [], choices: [inner], elsewhere: null, apart: true });
    assert.deepEqual(Plan.pickStore([inner], { mode: 1, ids: [9] }, room, wanted), { info: inner, sources: [0], alsoPlaying: [], choices: [inner], elsewhere: null, apart: false });
  }
  // Both play: the chosen one is shown, and nothing moves.
  for (const play of [true, false]) {
    assert.deepEqual(Plan.pickStore([inner, card], { mode: 1, ids: [0, 1] }, room, 1, play), { info: card, sources: null, alsoPlaying: [inner], choices: [inner, card], elsewhere: null, apart: false });
  }
  // Somebody chose the other one: it has to be set, and then plays alone.
  assert.deepEqual(Plan.pickStore([inner, card], legacy, room, 0), { info: inner, sources: [0], alsoPlaying: [], choices: [inner, card], elsewhere: card, apart: false });
  assert.deepEqual(Plan.pickStore([inner, card], { mode: 1, ids: [0] }, room, 0), { info: inner, sources: null, alsoPlaying: [], choices: [inner, card], elsewhere: null, apart: false });
  // Or only its pictures are managed: when the slideshow shall stay, and always when the display cannot move it.
  const aside = { info: inner, sources: null, alsoPlaying: [], choices: [inner, card], elsewhere: card, apart: true };
  assert.deepEqual(Plan.pickStore([inner, card], legacy, room, 0, false), aside);
  assert.deepEqual(Plan.pickStore([inner, card], null, room, 0), aside);
  assert.deepEqual(Plan.pickStore([inner, noCard], null, room, 0), { ...aside, choices: [inner], elsewhere: noCard });
  assert.equal(Plan.pickStore([inner, noCard], { mode: 1, ids: [0] }, room, 1).info, inner);
  assert.equal(Plan.pickStore([], null, room).info, null);
  assert.deepEqual([inner, card, store({ location: LOCATION.CARRIER })].map(Plan.storeName),
    ['the built-in memory', 'the SD card', 'the second memory chip']);
});

test('the browser also lists the display that a link names, when it was renamed', () => {
  const { linkDisplay } = require('../httpdocs/js/od-keystore.js');
  assert.deepEqual(['', '?device=OD11111A', '?device=OD11111A,XY22222B', '?device=XY33333C'].map(link => Plan.namesToList(linkDisplay(link).name)),
    ['OD', 'OD', 'OD', 'OD,XY33333C']);
});

// ---- settings ---------------------------------------------------------------------------------

const legacy = (type, size, bytes = {}) => { const body = new Uint8Array(size); for (const at in bytes) body[at] = bytes[at]; return { number: type, type, body }; };
const system = legacy(0x01, 22, { 0: 2 }), maker = legacy(0x02, 22, { 0: 1 });
const power = (mode, seconds) => legacy(0x04, 30, { 0: mode, 11: 1, 18: seconds & 255, 19: seconds >> 8, 23: 90 });
const buttons = pins => legacy(0x25, 30, { 1: 1, 11: 0x07, ...Object.fromEntries(Array.from({ length: 8 }, (_, i) => [3 + i, pins[i] ?? 255])) });
const actions = entries => ({ number: 9, type: 0xb2, body: Slideshow.serializeActionTable(entries) });
const unknown = { number: 40, type: 0xbf, body: Uint8Array.of(1, 2, 3) };
const blob = (...packets) => { const b = Policy.buildBlob([system, maker, ...packets], { version: 1 }); b[0] = b.length & 255; b[1] = b.length >> 8; return b; };
const DOOR = { trigger: 2, arg: 0b100, flags: 1, steps: [{ effect: 1, arg0: 33, arg1: 8, delay: 0 }] };
const ESP32 = 1, NRF52840 = 5;

test('settings survive writing and reading, and nothing else in the configuration changes', () => {
  const before = blob(power(2, 0), buttons([1, 2, 3]), actions([DOOR]), unknown);
  const read = Plan.readSettings(before, ESP32);
  assert.equal(read.now, null);
  assert.equal(read.sleeps, false);
  assert.deepEqual(read.buttons, [{ id: 0, taken: false }, { id: 1, taken: false }, { id: 2, taken: true }]);
  const settings = Plan.firstSettings(read);
  assert.deepEqual(settings, { minutes: 60, shuffle: false, next: 0, prev: 1, sleep: false });

  const after = Plan.writeSettings(before, settings, ESP32);
  assert.equal(after[0] | (after[1] << 8), after.length);
  assert.ok(Policy.crcOk(after));
  assert.deepEqual(Plan.readSettings(after, ESP32).now, settings);
  const packets = b => Policy.walk(b).packets.filter(p => p.type !== 0xb2).map(p => [p.number, p.type, ...p.body]);
  assert.deepEqual(packets(after), packets(before));
  const table = Policy.walk(after).packets.find(p => p.type === 0xb2);
  assert.equal(table.number, 9);
  assert.deepEqual(Slideshow.parseActionTable(table.body)[0], DOOR);
  assert.deepEqual(Plan.writeSettings(after, settings, ESP32), after);
});

test('a display in deep sleep changes its picture when it wakes, and its wake time is set', () => {
  const before = blob(power(1, 600), buttons([1]));
  const read = Plan.readSettings(before, ESP32);
  assert.deepEqual([read.sleeps, Plan.maxMinutes(true), read.awakeSeconds], [true, 1092, 90]);
  assert.deepEqual(Plan.firstSettings(read), { minutes: 60, shuffle: false, next: 0, prev: null, sleep: true });
  const after = Plan.writeSettings(before, { minutes: 720, shuffle: true, next: 0, prev: null, sleep: true }, ESP32);
  const [, , p04] = Policy.walk(after).packets;
  assert.equal(p04.body[18] | (p04.body[19] << 8), 43200);
  assert.deepEqual(Plan.readSettings(after, ESP32).now, { minutes: 720, shuffle: true, next: 0, prev: null, sleep: true });
  assert.deepEqual(Slideshow.parseActionTable(Policy.walk(after).packets.at(-1).body).map(e => e.trigger), [2, 9]);
  assert.throws(() => Plan.writeSettings(before, { minutes: 1440, shuffle: false, next: 0, prev: null, sleep: true }, ESP32), /18 hours/);
  // Only the buttons: the display goes on waking as before.
  const never = Plan.writeSettings(before, { minutes: null, shuffle: false, next: 0, prev: null, sleep: true }, ESP32);
  assert.deepEqual(Policy.walk(never).packets[2].body, power(1, 600).body);
  // The same settings on another chip run on its timer.
  assert.deepEqual(Plan.readSettings(before, NRF52840).sleeps, false);
});

test('deep sleep can be switched on and off, on battery and solar power', () => {
  const settings = { minutes: 60, shuffle: false, next: 0, prev: null, sleep: true };
  const seconds = b => { const { body } = Policy.walk(b).packets.find(p => p.type === 0x04); return body[18] | (body[19] << 8); };
  const triggers = b => Slideshow.parseActionTable(Policy.walk(b).packets.at(-1).body).map(e => e.trigger);
  for (const mode of [1, 3]) {
    const awake = blob(power(mode, 0), buttons([1])), read = Plan.readSettings(awake, ESP32);
    assert.deepEqual([read.sleeps, read.deepSleep], [false, { possible: true, buttonsWake: true }]);
    const on = Plan.writeSettings(awake, settings, ESP32);
    assert.deepEqual([seconds(on), triggers(on), Plan.readSettings(on, ESP32).now], [3600, [2, 9], settings]);
    const off = Plan.writeSettings(on, { ...settings, minutes: 1440, sleep: false }, ESP32);
    assert.deepEqual([seconds(off), triggers(off), Plan.readSettings(off, ESP32).now], [0, [2, 8], { ...settings, minutes: 1440, sleep: false }]);
    assert.equal(seconds(Plan.writeSettings(awake, { ...settings, minutes: null }, ESP32)), 65535);
  }
  // On USB power the firmware never sleeps: the timer has to run while awake.
  const usb = blob(power(2, 3600), buttons([1]));
  assert.equal(Plan.readSettings(usb, ESP32).deepSleep.possible, false);
  assert.deepEqual([seconds(Plan.writeSettings(usb, settings, ESP32)), triggers(Plan.writeSettings(usb, settings, ESP32))], [3600, [2, 8]]);
  assert.equal(Plan.readSettings(usb, NRF52840).deepSleep, null);
  assert.equal(Plan.readSettings(blob(legacy(0x04, 30, { 0: 1, 7: 1 })), ESP32).deepSleep.buttonsWake, false);
});

test('a timer that deep sleep stops is reported, and saving repairs it', () => {
  const entries = Slideshow.applySlideshow([], { timerMinutes: 30, shuffle: false });
  const read = Plan.readSettings(blob(power(1, 600), actions(entries)), ESP32);
  assert.deepEqual([read.now.minutes, read.works], [30, false]);
  const after = Plan.writeSettings(blob(power(1, 600), actions(entries)), read.now, ESP32);
  assert.deepEqual([Plan.readSettings(after, ESP32).now.minutes, Plan.readSettings(after, ESP32).works], [30, true]);
});

test('a slideshow that waits for a deep sleep the display never has is offered a time', () => {
  const entries = Slideshow.applySlideshow([], { onWake: true, shuffle: true });
  for (const [mode, seconds, target] of [[1, 600, NRF52840], [1, 600, Plan.TARGET.SILABS], [1, 0, ESP32], [2, 600, ESP32]]) {
    const before = blob(power(mode, seconds), actions(entries)), read = Plan.readSettings(before, target);
    assert.deepEqual([read.now.minutes, read.works], [null, false]);
    const settings = Plan.firstSettings(read);
    assert.deepEqual(settings, { minutes: 60, shuffle: true, next: null, prev: null, sleep: false });
    const after = Plan.readSettings(Plan.writeSettings(before, settings, target), target);
    assert.deepEqual([after.now, after.works], [settings, true]);
  }
  assert.equal(Plan.readSettings(blob(power(1, 600), actions(entries)), ESP32).works, true);
});

test('only buttons that the firmware of the display knows are offered', () => {
  const input = bytes => legacy(0x25, 30, { 3: 1, 4: 255, 5: 255, 6: 255, 7: 255, 8: 255, 9: 255, 10: 255, ...bytes });
  const unmasked = input({ 1: 1 }), ladder = input({ 1: 3, 18: 2, 19: 4 });
  const ids = target => Plan.readSettings(blob(power(1, 0), unmasked, { ...ladder, number: 0x26 }), target).buttons.map(b => b.id);
  assert.deepEqual([ids(ESP32), ids(NRF52840), ids(Plan.TARGET.SILABS)], [[0, 4, 5], [0, 4, 5], []]);
});

test('conflicts and unreadable configurations are refused with a reason', () => {
  const settings = { minutes: 10, shuffle: false, next: 2, prev: null };
  assert.throws(() => Plan.writeSettings(blob(power(2, 0), actions([DOOR])), settings, ESP32), /Button 2 is already used/);
  assert.throws(() => Plan.writeSettings(blob(power(2, 0)), { minutes: null, shuffle: false, next: null, prev: null }, ESP32), /at least one/);
  assert.throws(() => Plan.readSettings(blob(legacy(0x7a, 4)), ESP32), /could not be read/);
  assert.throws(() => Plan.readSettings(blob({ number: 0, type: 0xb2, body: Uint8Array.of(3, 1) }), ESP32), /Toolbox/);
});

test('settings are compared as a whole', () => {
  const a = { minutes: 60, shuffle: false, next: 0, prev: null, sleep: false };
  assert.equal(Plan.sameSettings(a, { ...a }), true);
  for (const other of [{ minutes: null }, { shuffle: true }, { next: 1 }, { prev: 1 }, { sleep: true }]) assert.equal(Plan.sameSettings(a, { ...a, ...other }), false);
  assert.equal(Plan.sameSettings(null, a), false);
});

test('intervals and changes in words', () => {
  assert.equal(Plan.intervalHint(30, 8), '48 changes a day. All 8 pictures take 4 hours.');
  assert.equal(Plan.intervalHint(60, 0), '24 changes a day.');
  assert.equal(Plan.intervalHint(1440, 3), 'One change a day. All 3 pictures take 3 days.');
  assert.equal(Plan.intervalHint(1440, 0), 'One change a day.');
  assert.equal(Plan.intervalHint(4320, 0), 'One change every 3 days.');
  assert.equal(Plan.intervalHint(720, 2), '2 changes a day. Both pictures take 24 hours.');
  assert.equal(Plan.intervalHint(null, 5), 'Only the buttons change the picture.');
  // The firmware leaves a single picture on the glass alone.
  for (const minutes of [60, null]) assert.equal(Plan.intervalHint(minutes, 1), 'One picture stays as it is. Add another one to see them change.');
  assert.deepEqual(Plan.changeList({ added: 2, removed: 1, moved: true, settings: true }), ['2 new pictures', '1 removed', 'new order', 'new settings']);
  assert.deepEqual(Plan.changeList({ added: 1, changed: 1 }), ['1 new picture', '1 changed picture']);
  assert.deepEqual(Plan.changeList({}), []);
});

test('the checksum is the CRC-32 the displays use', () => {
  assert.equal(Plan.crc32(Buffer.from('123456789')), 0xcbf43926);
  assert.equal(Plan.crc32(new Uint8Array(0)), 0);
});
