(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('./od-v3.js'));
  else root.OpenDisplaySlideshow = factory(root.OpenDisplayV3);
})(typeof self !== 'undefined' ? self : this, function (V3) {
  'use strict';

  const BUTTON = 2, TIMER = 8, WAKE = 9;
  const NEXT = 5, SHUFFLE = 6, PREVIOUS = 7;
  const ENABLED = 1, HEAD = 6, STEP = 4, MAX_STEPS = 8;
  const BUTTON_MASKS = Array.from({ length: 8 }, (_, id) => 1 << id);
  const isTable = p => V3.normalizePid(p.pid) === V3.PID.ACTION_TABLE && p.rawTail == null;

  function parseActionTable(body) {
    const entries = [];
    for (let offset = 0; offset < body.length;) {
      const remaining = body.length - offset;
      if (remaining < HEAD) throw new Error('There are extra bytes at the end.');
      const [length, trigger, lo, hi, flags, count] = body.slice(offset, offset + HEAD);
      if (length < HEAD || length > remaining) throw new Error('An action has an invalid length.');
      if (count > MAX_STEPS) throw new Error('An action has more than eight steps.');
      if (length !== HEAD + STEP * count) throw new Error('An action length does not match its steps.');
      const steps = [];
      for (let pos = offset + HEAD; pos < offset + length; pos += STEP) {
        const [effect, arg0, arg1, delay] = body.slice(pos, pos + STEP);
        steps.push({ effect, arg0, arg1, delay });
      }
      entries.push({ trigger, arg: lo | (hi << 8), flags, steps });
      offset += length;
    }
    return entries;
  }

  function inRange(value, min, max) {
    return Number.isInteger(value) && value >= min && value <= max;
  }

  function serializeActionTable(entries) {
    const body = [];
    const byte = value => {
      if (!inRange(value, 0, 255)) throw new Error('An action field is out of range.');
      return value;
    };
    for (const { trigger, arg, flags, steps } of entries) {
      if (steps.length > MAX_STEPS) throw new Error('An action can have at most eight steps.');
      if (!inRange(arg, 0, 65535)) throw new Error('An action field is out of range.');
      body.push(HEAD + STEP * steps.length, byte(trigger), arg & 255, arg >> 8, byte(flags), steps.length);
      for (const { effect, arg0, arg1, delay } of steps) body.push(byte(effect), byte(arg0), byte(arg1), byte(delay));
    }
    return Uint8Array.from(body);
  }

  // There is no ownership marker. Only the exact one-step slideshow shape belongs to this editor.
  function isSlideshowEntry({ trigger, arg, flags, steps }) {
    if (flags !== ENABLED || steps.length !== 1) return false;
    const { effect, arg0, arg1, delay } = steps[0];
    if (arg0 || arg1 || delay) return false;
    const forward = effect === NEXT || effect === SHUFFLE;
    if (trigger === BUTTON) return BUTTON_MASKS.includes(arg) && (forward || effect === PREVIOUS);
    return forward && ((trigger === TIMER && inRange(arg, 1, 65535)) || (trigger === WAKE && arg === 0));
  }

  function applySlideshow(entries, settings) {
    const kept = entries.filter(entry => !isSlideshowEntry(entry));
    if (settings == null) return kept;
    const { nextButton, prevButton, timerMinutes, onWake, shuffle } = settings;
    for (const button of [nextButton, prevButton]) {
      if (button != null && !inRange(button, 0, 7)) throw new Error('Choose a button from 0 to 7.');
    }
    if (nextButton != null && nextButton === prevButton) throw new Error('Next and previous must use different buttons.');
    if (timerMinutes != null && onWake) throw new Error('Choose either an awake timer or deep-sleep wake.');
    if (timerMinutes != null && !inRange(timerMinutes, 1, 65535)) throw new Error('Enter a whole number from 1 to 65535 minutes.');
    const requested = [];
    const advance = shuffle ? SHUFFLE : NEXT;
    const add = (trigger, arg, effect) => requested.push({ trigger, arg, flags: ENABLED, steps: [{ effect, arg0: 0, arg1: 0, delay: 0 }] });
    if (nextButton != null) add(BUTTON, BUTTON_MASKS[nextButton], advance);
    if (prevButton != null) add(BUTTON, BUTTON_MASKS[prevButton], PREVIOUS);
    if (timerMinutes != null) add(TIMER, timerMinutes, advance);
    if (onWake) add(WAKE, 0, advance);
    if (!requested.length) throw new Error('Choose at least one slideshow trigger.');
    for (const { trigger, arg, flags, steps } of kept) {
      if (!(flags & ENABLED) || !steps.length) continue;
      for (const entry of requested) {
        if (trigger !== entry.trigger) continue;
        const conflict = trigger === BUTTON ? arg === 0 || (arg & entry.arg) : trigger === TIMER || arg === 0;
        if (!conflict) continue;
        const name = trigger === BUTTON ? `Button ${BUTTON_MASKS.indexOf(entry.arg)}` : trigger === TIMER ? 'The awake timer' : 'Deep-sleep wake';
        throw new Error(`${name} is already used by another action. Change that action before setting the slideshow.`);
      }
    }
    return kept.concat(requested);
  }

  function readTable(packets, truncated) {
    const table = packets.find(p => isTable(p) && p.raw);
    try {
      if (truncated || V3.hasUnreadableTail(packets)) throw new Error('Part of the configuration could not be read.');
      return { entries: table ? parseActionTable(V3.hexToBytes(table.raw)) : [], error: '' };
    } catch (e) {
      return { entries: [], error: e.message };
    }
  }

  function replaceTable(packets, entries) {
    const first = packets.find(p => isTable(p) && p.raw);
    const other = packets.filter(p => !isTable(p));
    if (entries.length) {
      other.push({ ...first, pid: V3.PID.ACTION_TABLE, number: first?.number ?? 0,
        raw: V3.bytesToHex(serializeActionTable(entries)), fields: {} });
    }
    return other;
  }

  function configuredButtons(inputs, target) {
    const buttons = new Set();
    for (const fields of inputs) {
      if ((V3.num(fields.button_data_byte_index) ?? 0) > 10) continue;
      const type = V3.num(fields.input_type);
      if (type === 1) {
        const mask = V3.num(fields.isused) || (target === 'bg22' ? 0 : 255);
        BUTTON_MASKS.forEach((bit, id) => {
          if ((V3.num(fields['inputpin' + (id + 1)]) ?? 0) !== 255 && (mask & bit)) buttons.add(id);
        });
      } else if (type === 3 && target !== 'bg22' && V3.num(fields.inputpin1) !== 255) {
        const [count = 0, base = 0] = V3.hexToBytes(fields.reserved);
        if (count >= 1 && count <= 4 && base + count <= 8) {
          for (let id = base; id < base + count; id++) buttons.add(id);
        }
      }
    }
    return [...buttons].sort((a, b) => a - b);
  }

  function slideshowState(entries) {
    const slides = entries.filter(isSlideshowEntry);
    const settings = { nextButton: null, prevButton: null, timerMinutes: null, onWake: false, shuffle: false };
    const descriptions = [];
    const forward = new Set();
    let custom = false;
    for (const { trigger, arg, steps: [{ effect }] } of slides) {
      const order = effect === SHUFFLE ? 'shuffle' : 'in order';
      if (effect !== PREVIOUS) forward.add(effect);
      if (trigger === BUTTON) {
        const id = BUTTON_MASKS.indexOf(arg);
        const field = effect === PREVIOUS ? 'prevButton' : 'nextButton';
        if (settings[field] != null) custom = true;
        settings[field] ??= id;
        descriptions.push(`Button ${id} goes ${effect === PREVIOUS ? 'back' : 'next (' + order + ')'}.`);
      } else if (trigger === TIMER) {
        if (settings.timerMinutes != null) custom = true;
        settings.timerMinutes ??= arg;
        descriptions.push(`Every ${arg} awake minutes (${order}).`);
      } else {
        if (settings.onWake) custom = true;
        settings.onWake = true;
        descriptions.push(`At each deep-sleep timer wake (${order}).`);
      }
    }
    settings.shuffle = forward.has(SHUFFLE);
    custom ||= forward.size > 1 || (settings.onWake && settings.timerMinutes != null)
      || (settings.nextButton != null && settings.nextButton === settings.prevButton);
    return { settings, descriptions, custom, other: entries.length - slides.length };
  }

  /** Where the images have to be. Without chosen sources an ESP32 with a card slot plays from the card, also when none is inserted. */
  function imagesHint({ target, cardSlot }) {
    return target === 'esp32' && cardSlot
      ? 'Unless you choose other Slideshow sources, the slideshow plays from the SD card, not from the internal storage. First, put images on a card formatted as FAT32 (MBR).'
      : 'First, put images on the tag or its SD card. Use an SD card formatted as FAT32 (MBR).';
  }

  function slideshowMessages(entries, { buttons, power, target }) {
    const seconds = V3.num(power?.deep_sleep_time_seconds) || 0;
    const solar = V3.num(power?.power_mode) === 3;
    const deepSleep = power && (solar || V3.num(power.power_mode) === 1) && seconds > 0;
    const messages = new Set();
    for (const { trigger, arg } of entries.filter(isSlideshowEntry)) {
      if (trigger === WAKE) {
        if (['bg22', 'nrf54', 'nrf52811', 'nrf52840', 'telink', 'om6626'].includes(target)) {
          messages.add('This firmware cannot advance the slideshow on wake from deep sleep.');
        } else if (deepSleep === false) {
          messages.add('Deep sleep is off. The slideshow cannot advance on wake.');
        } else if (target === 'esp32' && power) {
          messages.add(`The slideshow advances about every ${seconds} seconds, the configured deep-sleep time, when no host connects on wake.${solar ? ' On solar power this needs firmware 3.5 or later.' : ''}`);
        } else {
          messages.add('The deep-sleep wake interval could not be confirmed.');
        }
      } else if (trigger === TIMER) {
        messages.add(`The slideshow advances every ${arg} awake ${arg === 1 ? 'minute' : 'minutes'}.`);
        if (target === 'esp32' && deepSleep) messages.add('The timer starts over after deep sleep and may never advance. Choose At each wake instead.');
      } else {
        const id = BUTTON_MASKS.indexOf(arg);
        if (!buttons.includes(id)) messages.add(`Button ${id} is missing from this configuration. That slideshow action cannot run.`);
      }
    }
    return [...messages];
  }

  function firmwareMessage(info, hasSlides) {
    if (info === null) return 'This firmware has no slideshow support.';
    if (info === false) return 'Could not check slideshow support.';
    if (info?.inactive) return `Some actions cannot run on this firmware (${info.inactive} inactive).${hasSlides ? ' The slideshow may be affected.' : ''}`;
    return '';
  }

  return { parseActionTable, serializeActionTable, applySlideshow, isTable, readTable, replaceTable,
    configuredButtons, slideshowState, imagesHint, slideshowMessages, firmwareMessage };
});
