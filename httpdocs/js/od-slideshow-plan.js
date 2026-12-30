// The thinking part of the slideshow page (firmware/slideshow/index.html), without DOM and Bluetooth:
// which storage of the display is filled and what fits in it, which pictures have to be sent for the
// wanted order, and the slideshow settings inside the display's configuration.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./od-stores.js'), require('./od-slideshow.js'), require('./od-sec2-policy.js'));
  } else {
    root.OpenDisplaySlideshowPlan = factory(root.OpenDisplayStores, root.OpenDisplaySlideshow, root.OpenDisplaySec2Policy);
  }
})(typeof self !== 'undefined' ? self : this, function (Stores, Slideshow, Policy) {
  'use strict';

  const { FLAG, STATE, BACKEND, LOCATION, SLOT_STATE, SLIDESHOW_MODE } = Stores;
  const TARGET = Object.freeze({ ESP32: 1, SILABS: 3, NRF52840: 5, OM6626: 7 });
  const PACKET = Object.freeze({ POWER: 0x04, INPUTS: 0x25, ACTIONS: 0xb2 });
  const POWER_MODE = 0, SLEEP_FLAGS = 7, SLEEP_SECONDS = 18, AWAKE_SECONDS = 23;
  const BUTTON = 2, ENABLED = 1, NO_BUTTON_WAKE = 1;
  const MAX_SLEEP_MINUTES = Math.floor(65535 / 60), MAX_TIMER_MINUTES = 65535;

  /** Which names the browser lists: those that begin with OD, and the one of a link, because people can rename their display. */
  const namesToList = linkName => (linkName && !linkName.startsWith('OD') ? `OD,${linkName}` : 'OD');

  // ---- the storage ----------------------------------------------------------------------------

  /** What this page can do with a storage: 'ready', 'setup' and 'adopt' (possible once somebody agreed), 'no-card' or 'unusable'. */
  function storeStatus(info) {
    if (info.state === STATE.AVAILABLE && (info.flags & FLAG.ADOPTED) && (info.flags & (FLAG.WRITE_DIRECT | FLAG.WRITE_PIPE))) return 'ready';
    if (info.flags & FLAG.INITIALIZE) return 'setup';
    if (info.flags & FLAG.ADOPT) return 'adopt';
    return info.backend === BACKEND.SD && info.state === STATE.ABSENT ? 'no-card' : 'unusable';
  }

  /**
   * How many pictures fit. A storage that was never set up reports no slots, so they are counted as
   * the firmware will lay them out: a sector for the store, then whole sectors for a header and a frame.
   */
  function capacity(info, frameBytes, target) {
    if (storeStatus(info) !== 'setup') return info.slots;
    const sector = info.eraseBytes || 4096;
    const each = Math.ceil((frameBytes + (target === TARGET.NRF52840 ? 256 : 32)) / sector);
    return Math.max(0, Math.min(240, Math.floor((info.regionBytes / sector - 1) / each)));
  }

  /**
   * The storage to fill: the one the slideshow plays from. When that one cannot take pictures (no card
   * inserted) another one takes over, if the display lets us choose: `status` is its slideshowInfo()
   * or null, and `sources` in the answer is what has to be set then. `choices` are the storages to choose
   * from, and `wanted` is the id of the one somebody chose. The slideshow moves there if `play` is set and
   * the display can do that; otherwise the answer says `apart`: only the pictures in it are managed.
   * `elsewhere` is the storage that the slideshow is set to when that is not this one,
   * or null, also when the display no longer lists that one.
   */
  function pickStore(infos, status, roomIn, wanted = null, play = true) {
    const usable = info => ['ready', 'setup', 'adopt'].includes(storeStatus(info)) && roomIn(info) > 0;
    const playing = status && status.mode === SLIDESHOW_MODE.ORDERED
      ? status.ids.map(id => infos.find(info => info.id === id)).filter(Boolean)
      : infos.filter(info => info.flags & FLAG.LEGACY);
    const choices = infos.filter(usable);
    const other = choices.find(({ id }) => id === wanted), info = other ? playing.find(one => one === other) : playing.find(usable);
    if (info) return { info, sources: null, alsoPlaying: playing.filter(one => one !== info), choices, elsewhere: null, apart: false };
    const next = other || (status ? [...choices] : []).sort((a, b) => roomIn(b) - roomIn(a))[0];
    if (next) {
      const elsewhere = playing.find(usable) || playing[0] || null, apart = !status || !play;
      return { info: next, sources: apart ? null : [next.id], alsoPlaying: [], choices, elsewhere, apart };
    }
    return { info: playing[0] || infos[0] || null, sources: null, alsoPlaying: [], choices, elsewhere: null, apart: false };
  }

  /** "the SD card", as part of a sentence. */
  function storeName(info) {
    if (info.backend === BACKEND.SD) return 'the SD card';
    return info.location === LOCATION.CARRIER ? 'the second memory chip' : 'the built-in memory';
  }

  // ---- the order ------------------------------------------------------------------------------

  const isPicture = slot => slot.state === SLOT_STATE.VALID;
  /** The slots that hold a picture, in the order the display plays them. */
  const pictures = slots => slots.filter(isPicture);

  /** The checksum by which a display tells its pictures apart: the CRC-32 of the whole frame. */
  function crc32(bytes) {
    let crc = 0xffffffff;
    for (const byte of bytes) {
      crc ^= byte;
      for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
    return (crc ^ 0xffffffff) >>> 0;
  }

  /** `count` places out of a list, evenly spread. */
  const spread = (places, count) => Array.from({ length: count },
    (_, k) => places[Math.floor((k + 1) * (places.length + 1) / (count + 1)) - 1]);

  /**
   * Slots for the wanted pictures. A display plays its slots in ascending order and cannot move a
   * picture, so one that is in the wrong place has to be sent again. As many as possible stay.
   * @param {{slot:number, state:number}[]} slots every slot of the storage
   * @param {{slot:?number, fixed:boolean}[]} items the wanted pictures in order. slot: where one is that is on
   *   the display just as wanted; fixed: this browser has no copy, so it can only stay where it is
   * @returns {{ok:true, slots:number[], writes:{item:number, slot:number}[], erases:number[]}|{ok:false, reason:'room'|'order'}}
   *   the slot of each picture; what to send, free slots first; and the slots to empty afterwards
   */
  function arrange(slots, items) {
    const state = new Map(slots.map(s => [s.slot, s.state]));
    const open = slots.filter(s => s.state !== SLOT_STATE.MEMBER).map(s => s.slot);
    const rank = new Map(open.map((slot, i) => [slot, i]));
    const spare = open.length - items.length;
    if (spare < 0) return { ok: false, reason: 'room' };

    // Two pictures can both stay if there is a slot for everything between them: if the first has no
    // more unused slots before it than the second. The best chain of such pictures stays.
    const ends = [];
    let best = null;
    items.forEach((item, i) => {
      const before = rank.has(item.slot) ? rank.get(item.slot) - i : -1;
      if (before < 0 || before > spare) return;
      let prior = null;
      for (const end of ends) if (end.before <= before && (!prior || end.worth > prior.worth)) prior = end;
      const end = { i, before, prior, worth: (item.fixed ? items.length + 1 : 1) + (prior ? prior.worth : 0) };
      ends.push(end);
      if (!best || end.worth > best.worth) best = end;
    });
    const stays = new Set();
    for (let end = best; end; end = end.prior) stays.add(end.i);
    if (items.some((item, i) => item.fixed && !stays.has(i))) return { ok: false, reason: 'order' };

    // A slot to empty is used again first, one that holds no readable picture last.
    const kinds = [isPicture, s => s.state === SLOT_STATE.FREE || s.state === SLOT_STATE.WRITING, () => true];
    const take = (places, count, last) => {
      const taken = [];
      let left = places.map(slot => ({ slot, state: state.get(slot) }));
      for (const kind of kinds) {
        const list = left.filter(kind).map(s => s.slot);
        left = left.filter(s => !kind(s));
        const wanted = Math.min(count - taken.length, list.length);
        // At the end of the list every second slot stays free, so that a picture can go between two others
        // later without sending the rest again; but not when more pictures at the end would soon need them.
        const gaps = last && kind === kinds[1] && list.length - 2 * wanted >= open.length / 3;
        taken.push(...(gaps ? list.filter((_, k) => k % 2).slice(0, wanted) : last ? list.slice(0, wanted) : spread(list, wanted)));
      }
      return taken.sort((a, b) => a - b);
    };
    const chosen = [];
    let from = 0;
    for (let i = 0; i <= items.length; i++) {
      if (i < items.length && !stays.has(i)) continue;
      const to = i < items.length ? rank.get(items[i].slot) : open.length;
      chosen.push(...take(open.slice(from, to), i - chosen.length, i === items.length));
      if (i < items.length) chosen.push(items[i].slot);
      from = to + 1;
    }
    const writes = chosen.map((slot, item) => ({ item, slot })).filter(({ item }) => !stays.has(item));
    const overwrites = ({ slot }) => Number(state.get(slot) === SLOT_STATE.VALID);
    return { ok: true, slots: chosen, writes: writes.sort((a, b) => overwrites(a) - overwrites(b)),
      erases: pictures(slots).map(s => s.slot).filter(slot => !chosen.includes(slot)) };
  }

  /** The last place in the list where one more picture fits, or -1. */
  function placeForOne(slots, items) {
    for (let at = items.length; at >= 0; at--) {
      if (arrange(slots, [...items.slice(0, at), { slot: null, fixed: false }, ...items.slice(at)]).ok) return at;
    }
    return -1;
  }

  /** The pictures somebody has moved: those outside the longest run that is still in the display's order. `was`: the slot of each, null for a new one. */
  function movedItems(was) {
    const ends = [];
    let best = null;
    was.forEach((slot, i) => {
      if (slot == null) return;
      let prior = null;
      for (const end of ends) if (was[end.i] < slot && (!prior || end.length > prior.length)) prior = end;
      const end = { i, prior, length: 1 + (prior ? prior.length : 0) };
      ends.push(end);
      if (!best || end.length > best.length) best = end;
    });
    const still = new Set();
    for (let end = best; end; end = end.prior) still.add(end.i);
    return new Set(ends.map(end => end.i).filter(i => !still.has(i)));
  }

  /**
   * The list of the page after the display was read again: after a lost connection, or when somebody
   * else changed its pictures.
   * @param {{slot:?number, digest:?number}[]} items the wanted pictures; digest: also of one that was being sent
   * @param {{slot:number, digest:number}[]} before the display's pictures when it was read last
   * @param {{slot:number, digest:number}[]} now
   * @returns {{slots:(number|null)[], added:{at:number, slot:number, digest:number}[]}} where each wanted
   *   picture is now (null: it has to be sent), and the pictures that came from elsewhere, each with its place in `items`
   */
  function reconcile(items, before, now) {
    const left = new Map(now.map(p => [p.slot, p]));
    const slots = items.map(({ slot, digest }) => (slot != null && left.get(slot)?.digest === digest && left.delete(slot) ? slot : null));
    items.forEach(({ digest }, i) => {
      if (slots[i] != null || digest == null) return;
      const same = [...left.values()].find(p => p.digest === digest);
      if (same) { slots[i] = same.slot; left.delete(same.slot); }
    });
    // What was there before and is not wanted any more has been taken out on the page.
    const takenOut = p => before.some(b => b.slot === p.slot && b.digest === p.digest);
    const added = [...left.values()].filter(p => !takenOut(p))
      .map(p => ({ at: 1 + slots.findLastIndex(slot => slot != null && slot < p.slot), slot: p.slot, digest: p.digest }));
    return { slots, added };
  }

  // ---- the settings ---------------------------------------------------------------------------

  const word = (body, at) => (body[at] || 0) | ((body[at + 1] || 0) << 8);

  function readPackets(blob) {
    const { ok, packets } = Policy.walk(blob);
    if (!ok) throw new Error('Part of the display\u2019s configuration could not be read.');
    return packets;
  }
  const bodyOf = (packets, type) => packets.find(p => p.type === type)?.body || null;

  /** How long the display goes into deep sleep, where only its wake timer can change the picture. 0: it stays awake. */
  function sleepSeconds(packets, target) {
    return deepSleep(packets, target)?.possible ? word(bodyOf(packets, PACKET.POWER), SLEEP_SECONDS) : 0;
  }
  /** Null for a display without deep sleep. `possible`: the firmware uses it only on battery or solar power. */
  function deepSleep(packets, target) {
    const power = bodyOf(packets, PACKET.POWER);
    return power && target === TARGET.ESP32 ? { possible: [1, 3].includes(power[POWER_MODE]), buttonsWake: !(power[SLEEP_FLAGS] & NO_BUTTON_WAKE) } : null;
  }
  /** The longest time between two pictures. */
  const maxMinutes = sleep => (sleep ? MAX_SLEEP_MINUTES : MAX_TIMER_MINUTES);

  function buttonsOf(packets, target) {
    return Slideshow.configuredButtons(packets.filter(p => p.type === PACKET.INPUTS).map(({ body }) => {
      const fields = { input_type: body[1], isused: body[11], button_data_byte_index: body[15],
        reserved: Array.from(body.slice(18, 30), b => b.toString(16).padStart(2, '0')).join('') };
      for (let i = 1; i <= 8; i++) fields['inputpin' + i] = body[2 + i];
      return fields;
    }), target === TARGET.SILABS ? 'bg22' : undefined);
  }

  /**
   * The slideshow settings in a configuration as it was read from the display.
   * `now` is { minutes, shuffle, next, prev, sleep }, null without a slideshow: minutes null means that only
   * the buttons change the picture; next and prev are button ids from 0, or null; sleep: deep sleep in between.
   * `works` is false when deep sleep stops the timer, and
   * when the pictures should change on waking up from a deep sleep that the display never has.
   */
  function readSettings(blob, target) {
    const packets = readPackets(blob);
    const actions = bodyOf(packets, PACKET.ACTIONS);
    let entries;
    try { entries = actions ? Slideshow.parseActionTable(actions) : []; } catch (e) {
      throw new Error('This display has actions that this page cannot read. Change them in the Toolbox.');
    }
    const { settings, descriptions, custom } = Slideshow.slideshowState(entries);
    const sleep = sleepSeconds(packets, target);
    const others = Slideshow.applySlideshow(entries, null)
      .filter(({ trigger, flags, steps }) => trigger === BUTTON && (flags & ENABLED) && steps.length);
    const buttons = buttonsOf(packets, target).map(id => ({ id, taken: others.some(({ arg }) => arg === 0 || (arg & (1 << id))) }));
    return {
      now: descriptions.length ? { minutes: settings.onWake ? (sleep ? sleep / 60 : null) : settings.timerMinutes,
        shuffle: settings.shuffle, next: settings.nextButton, prev: settings.prevButton, sleep: sleep > 0 } : null,
      works: !(sleep ? settings.timerMinutes != null : settings.onWake), custom, buttons, sleeps: sleep > 0, deepSleep: deepSleep(packets, target),
      awakeSeconds: (bodyOf(packets, PACKET.POWER) && word(bodyOf(packets, PACKET.POWER), AWAKE_SECONDS)) || 120
    };
  }

  /** What the page offers first: the display's own settings, with a time in place of one that cannot come. */
  function firstSettings({ now, works, buttons, sleeps }) {
    if (now) return { ...now, minutes: works ? now.minutes : now.minutes ?? 60 };
    const [next = null, prev = null] = buttons.filter(b => !b.taken).map(b => b.id);
    return { minutes: 60, shuffle: false, next, prev, sleep: sleeps };
  }

  const sameSettings = (a, b) => !!a && !!b && ['minutes', 'shuffle', 'next', 'prev', 'sleep'].every(k => a[k] === b[k]);

  /** The configuration with these slideshow settings; everything else in it stays as it is. */
  function writeSettings(blob, { minutes, shuffle, next, prev, sleep }, target) {
    const packets = readPackets(blob);
    const actions = bodyOf(packets, PACKET.ACTIONS);
    const canSleep = !!deepSleep(packets, target)?.possible, sleeps = !!sleep && canSleep;
    const entries = Slideshow.applySlideshow(actions ? Slideshow.parseActionTable(actions) : [], {
      nextButton: next, prevButton: prev, shuffle, timerMinutes: sleeps ? null : minutes, onWake: sleeps && minutes != null });
    const table = { number: 0, type: PACKET.ACTIONS, body: Slideshow.serializeActionTable(entries) };
    const first = packets.findIndex(p => p.type === PACKET.ACTIONS);
    const changed = first < 0 ? [...packets, table]
      : packets.flatMap((p, i) => (p.type !== PACKET.ACTIONS ? [p] : i === first ? [{ ...table, number: p.number }] : []));
    if (canSleep) {
      const power = changed.find(p => p.type === PACKET.POWER).body;
      // Without a time only a button wakes it; the longest sleep there is comes closest to that.
      const seconds = !sleeps ? 0 : minutes != null ? Math.round(minutes * 60) : word(power, SLEEP_SECONDS) || 65535;
      if (sleeps && !(seconds >= 1 && seconds <= 65535)) throw new Error('This display sleeps in between, for 18 hours at most.');
      power[SLEEP_SECONDS] = seconds & 255;
      power[SLEEP_SECONDS + 1] = seconds >> 8;
    }
    const out = Policy.buildBlob(changed, { version: blob[2] });
    out[0] = out.length & 255;
    out[1] = out.length >> 8;
    return out;
  }

  // ---- in words -------------------------------------------------------------------------------

  const count = (n, one, many = one + 's') => `${n} ${n === 1 ? one : many}`;

  function duration(minutes) {
    const [value, unit] = minutes < 60 ? [minutes, 'minute'] : minutes < 2880 ? [minutes / 60, 'hour'] : [minutes / 1440, 'day'];
    return count(Math.round(value * 10) / 10, unit);
  }

  /** What an interval means for `pictures` pictures. */
  function intervalHint(minutes, pictures) {
    if (pictures === 1) return 'One picture stays as it is. Add another one to see them change.';
    if (minutes == null) return 'Only the buttons change the picture.';
    const round = pictures ? ` ${pictures === 2 ? 'Both' : `All ${pictures}`} pictures take ${duration(pictures * minutes)}.` : '';
    if (minutes >= 1440) return `One change ${minutes === 1440 ? 'a day' : 'every ' + duration(minutes)}.${round}`;
    return `${count(Math.round(1440 / minutes), 'change')} a day.${round}`;
  }

  /** What is not on the display yet, as a list for a sentence. */
  function changeList({ added = 0, changed = 0, removed = 0, moved = false, settings = false }) {
    return [added && count(added, 'new picture'), changed && count(changed, 'changed picture'), removed && `${removed} removed`,
      moved && 'new order', settings && 'new settings'].filter(Boolean);
  }

  return { TARGET, namesToList, storeStatus, capacity, pickStore, storeName, pictures, crc32, arrange, placeForOne, movedItems, reconcile,
    maxMinutes, readSettings, firstSettings, sameSettings, writeSettings, count, duration, intervalHint, changeList };
});
