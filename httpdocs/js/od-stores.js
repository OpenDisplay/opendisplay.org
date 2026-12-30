(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('./od-v3.js'));
  else root.OpenDisplayStores = factory(root.OpenDisplayV3);
})(typeof self !== 'undefined' ? self : this, function (V3) {
  'use strict';

  const SUB = Object.freeze({ LIST: 1, INFO: 2, SLOT_LIST: 3, SLOT_DETAIL: 4, ADOPT: 5,
    INITIALIZE: 6, WRITE_START: 8, DISPLAY: 9, ERASE: 10,
    ERASE_ALL: 11, SLIDESHOW_INFO: 15,
    SLIDESHOW_CONFIG: 16 });
  const CAP = Object.freeze({ SLIDESHOW: 8, BINDINGS: 16, ACTION: 32 });
  const SLIDESHOW_MODE = Object.freeze({ LEGACY: 0, ORDERED: 1 });
  const SLIDESHOW_SOURCE_MAX = 8;
  const CURSOR = 1, GLASS = 2;
  const FLAG = Object.freeze({ LEGACY: 1, SLOT_LIST: 2, SLOT_DETAIL: 4, ADOPT: 8,
    INITIALIZE: 16, WRITE_DIRECT: 32, WRITE_PIPE: 64, WRITE_NAMED: 128, DISPLAY: 256,
    ERASE: 512, ERASE_ALL: 1024, ADOPTED: 2048 });
  const STATE = Object.freeze({ ABSENT: 0, BLANK: 1, FOREIGN: 2, INCOMPATIBLE: 3,
    AVAILABLE: 4, READ_ONLY: 5, UNKNOWN: 7 });
  const BACKEND = Object.freeze({ RAW: 1, SD: 2 });
  const LOCATION = Object.freeze({ UNKNOWN: 0, INTERNAL: 1, MODULE: 2, CARRIER: 3, REMOVABLE: 4 });
  const GUARD = Object.freeze({ EMPTY: 0, EXACT: 1, RESTART: 2 });
  const SLOT_STATE = Object.freeze({ FREE: 0xff, WRITING: 0xfe, VALID: 0xfc, BAD: 0, MEMBER: 0xf8 });
  const ERROR = Object.freeze({ MALFORMED: 1, UNSUPPORTED: 2, UNKNOWN_STORE: 3, UNAVAILABLE: 4,
    STALE: 5, FORBIDDEN: 6, BUSY: 7, CONFLICT: 8, CAPACITY: 9, IO: 10,
    RECOVERY: 11, CONFIRMATION: 12, MTU: 13 });
  const GATE_REPLAY = 0xf2;
  const GATE_INTEGRITY = 0xf3;
  const GATE_QUARANTINED = 0xfb;
  const writeFlags = FLAG.WRITE_DIRECT | FLAG.WRITE_PIPE | FLAG.WRITE_NAMED | FLAG.ERASE | FLAG.ERASE_ALL;
  const reasons = {
    1: 'The device rejected the request format.',
    2: 'The device does not support this storage operation.',
    3: 'The storage location is no longer configured.',
    4: 'The storage operation is currently unavailable.',
    5: 'The storage selection changed. Inspect it again before taking action.',
    6: 'The device refused this storage operation for the current owner or medium.',
    7: 'The device is busy with another operation.',
    8: 'The storage contents no longer match the requested operation.',
    9: 'There is insufficient image or device record capacity.',
    10: 'The device could not read, write, or verify the operation.',
    11: 'The device refused this operation because storage recovery is required.',
    12: 'Inspect storage again before confirming initialization.',
    13: 'The Bluetooth frame budget is too small for this operation.'
  };

  class StoreError extends Error {
    constructor(kind, message, code = null) {
      super(message);
      this.name = 'StoreError';
      this.kind = kind;
      this.code = code;
    }
  }
  const local = message => new StoreError('local', message);
  const invalid = () => new StoreError('invalid', 'The device sent an unusable storage reply.');
  const valid = condition => { if (!condition) throw invalid(); };
  const u16 = (b, o) => b[o] | (b[o + 1] << 8);
  const u32 = (b, o) => (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0;
  const le32 = x => [x & 255, (x >>> 8) & 255, (x >>> 16) & 255, x >>> 24];
  const equal = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);
  const inRange = (value, min, max) => Number.isInteger(value) && value >= min && value <= max;
  const nonzero = bytes => bytes.some(Boolean);
  const frozenBytes = bytes => Object.freeze(Array.from(bytes));
  const range = (value, min, max) => {
    if (!inRange(value, min, max)) throw local('A storage field is out of range.');
    return value;
  };
  const ref = info => [info.id, ...info.binding];
  const matches = (b, o, bytes) => equal(b.subarray(o, o + bytes.length), bytes);

  function readInfo(b, id) {
    valid(b.length === 34 && b[3] === id && b[9] <= 240);
    const backend = b[4], state = b[6], flags = u16(b, 7) & 0x0fff;
    const binding = frozenBytes(b.subarray(26, 34));
    const strideBytes = u32(b, 14), regionBytes = u32(b, 18), eraseBytes = u32(b, 22);
    if (!nonzero(binding)) valid(!(flags & ~FLAG.LEGACY));
    if (state === STATE.ABSENT || state === 6 || state === STATE.UNKNOWN) {
      valid(!(flags & ~FLAG.LEGACY));
    }
    if (state === STATE.BLANK || state === STATE.FOREIGN || state === STATE.INCOMPATIBLE) {
      valid(!(flags & ~(FLAG.LEGACY | FLAG.INITIALIZE)));
    }
    if (flags & FLAG.ADOPT) valid(state === STATE.READ_ONLY && !(flags & FLAG.ADOPTED));
    if (flags & FLAG.INITIALIZE) {
      valid(backend === BACKEND.RAW && [STATE.BLANK, STATE.FOREIGN, STATE.INCOMPATIBLE].includes(state));
      valid(regionBytes && eraseBytes && regionBytes % eraseBytes === 0);
    }
    if (state === STATE.READ_ONLY) valid(!(flags & writeFlags));
    if (state === STATE.AVAILABLE) valid(flags & FLAG.ADOPTED);
    if (!(flags & FLAG.ADOPTED)) valid(!(flags & (writeFlags | FLAG.DISPLAY)));
    if (backend === BACKEND.SD) valid(!strideBytes && !regionBytes && !eraseBytes);
    if (state === STATE.ABSENT) valid(!b[9] && !u32(b, 10) && !strideBytes && !regionBytes && !eraseBytes && !nonzero(binding));
    const known = (backend === BACKEND.RAW || backend === BACKEND.SD) && state <= STATE.UNKNOWN;
    return Object.freeze({ id, backend, location: b[5], state, flags: known ? flags : flags & FLAG.LEGACY,
      slots: b[9], frameBytes: u32(b, 10), strideBytes, regionBytes, eraseBytes, binding });
  }

  function listPage(b, start, limit) {
    valid(b.length >= 7);
    const capabilities = u16(b, 3) & 0x0038, next = b[5], count = b[6];
    const ids = Array.from(b.subarray(7));
    valid(count === ids.length && count <= limit);
    valid(ids.every((id, i) => id < 255 && id >= start && (!i || ids[i - 1] < id)));
    valid(next === 255 || (count > 0 && next === ids[count - 1] + 1));
    return { capabilities, next, ids };
  }

  function validSources(mode, ids) {
    if (mode === SLIDESHOW_MODE.LEGACY) return ids.length === 0;
    return mode === SLIDESHOW_MODE.ORDERED && inRange(ids.length, 1, SLIDESHOW_SOURCE_MAX) &&
      ids.every(id => inRange(id, 0, 254)) && new Set(ids).size === ids.length;
  }

  function readSlideshowIdentity(b, offset) {
    const id = b[offset], binding = frozenBytes(b.subarray(offset + 1, offset + 9));
    const slot = b[offset + 9];
    valid(id < 255 && nonzero(binding) && slot < 240);
    return { id, binding, slot };
  }

  function readSlideshowStatus(b) {
    const mode = b[3], count = b[4], flagsOffset = 5 + count;
    valid(b.length > flagsOffset);
    const ids = frozenBytes(b.subarray(5, flagsOffset));
    const flags = b[flagsOffset], cursorSize = flags & CURSOR ? 10 : 0;
    valid(validSources(mode, ids) && !(flags & ~(CURSOR | GLASS)) &&
      b.length === flagsOffset + 1 + cursorSize + (flags & GLASS ? 18 : 0));
    const cursor = cursorSize ? Object.freeze(readSlideshowIdentity(b, flagsOffset + 1)) : null;
    const glassOffset = flagsOffset + 1 + cursorSize;
    const glass = flags & GLASS ? Object.freeze({ ...readSlideshowIdentity(b, glassOffset),
      digest: u32(b, glassOffset + 10), fingerprint: u32(b, glassOffset + 14) }) : null;
    return Object.freeze({ mode, ids, cursor, glass });
  }

  function slotPage(b, info, start, limit) {
    valid(b.length >= 14 && matches(b, 3, ref(info)) && b[12] === start);
    const count = b[13], remaining = Math.max(0, info.slots - start);
    valid(b.length === 14 + count * 6 && count <= Math.min(limit, remaining) && (!!count === !!remaining));
    const records = [];
    for (let i = 0; i < count; i++) {
      const o = 14 + i * 6, slot = b[o], state = b[o + 1];
      valid(slot === start + i);
      const digest = state === SLOT_STATE.VALID ? u32(b, o + 2) : state === SLOT_STATE.WRITING ? 0xffffffff : 0;
      records.push(Object.freeze({ slot, state, digest }));
    }
    return records;
  }

  function slotDetail(b, info, slot) {
    valid(b.length === 30 && matches(b, 3, ref(info)) && b[12] === slot);
    const roleByte = b[14], role = roleByte & 3, head = b[15], availability = b[19];
    const min = (b[28] << 24) >> 24, max = (b[29] << 24) >> 24;
    valid(!(roleByte & 0x3c) && role < 3 && head < info.slots && (role === 2 ? head < slot : head === slot));
    valid(availability <= 8 && (min === 127 ? max === 127 : max < 127 && min <= max));
    return Object.freeze({ slot, state: b[13], role, temperatureSource: roleByte >> 6, head,
      mode: b[16], passes: b[17], scheme: b[18], availability,
      digest: u32(b, 20), fingerprint: u32(b, 24), minTemperature: min, maxTemperature: max });
  }

  function gateOrAck(bytes, sub, sealed, expectSealed) {
    valid(bytes.length >= 2 && bytes[1] === 0x58);
    if (bytes[0] === 0xff && bytes.length === 2 && sub === SUB.LIST) {
      throw new StoreError('unsupported', 'The device does not advertise qualified storage.');
    }
    if (bytes.length === 2 && bytes[0] === 0xfe) throw new StoreError('auth', 'Storage requires authentication.');
    if (bytes.length === 3) {
      if (bytes[0] === 0 && bytes[2] === 0xfe) throw new StoreError('auth', 'Storage requires authentication.');
      const code = bytes[2];
      if (bytes[0] === 0xff && [0, 0xf1, GATE_REPLAY, GATE_INTEGRITY, GATE_QUARANTINED, 0xfd, 0xfe].includes(code)) {
        valid(code === 0xfe || sealed === expectSealed);
        const message = code === GATE_INTEGRITY ?
          'The storage request failed the security check. Reconnect before taking further action.' :
          code === GATE_QUARANTINED ?
            'The display refuses storage requests for 10 minutes after setup mode. Wait or switch it off and on once.' :
            'The security session refused the storage request.';
        throw new StoreError('gate', message, code);
      }
    }
    valid(sealed === expectSealed && bytes.length >= 3);
    if (bytes[0] === 0xff) {
      valid(bytes.length === 4 && bytes[3] === sub && Object.values(ERROR).includes(bytes[2]));
      if (sub === SUB.INITIALIZE && bytes[2] === ERROR.IO) {
        throw new StoreError('refused', 'Initialization may be incomplete. Refresh storage before taking further action.', ERROR.IO);
      }
      throw new StoreError('refused', reasons[bytes[2]], bytes[2]);
    }
    valid(bytes[0] === 0 && bytes[2] === sub);
  }

  function encodeStart(info, slot, guard, cmd, body) {
    switch (cmd) {
      case 0x70:
        if (![0, 4].includes(body.length)) throw local('Qualified Direct START requires a size only.');
        break;
      case 0x80:
        if (body.length !== 10 || body[0] !== 1 || (body[1] & ~1)) {
          throw local('Qualified PIPE START requires a full-frame request.');
        }
        break;
      case 0x85:
        if (![9, 13].includes(body.length) || body[1] !== 0 || (body[2] & ~0x21) ||
            !(body[2] & 0x20) || body[3] !== slot.slot || body.length !== ((body[2] & 1) ? 13 : 9)) {
          throw local('Qualified named START requires a marked storage request for the selected slot.');
        }
        break;
      default:
        throw local('Unsupported qualified START family.');
    }
    const empty = slot.role === 0 && (slot.state === SLOT_STATE.FREE || slot.state === SLOT_STATE.WRITING) &&
      slot.availability !== 8;
    const exact = cmd !== 0x85 && slot.state === SLOT_STATE.VALID && slot.role === 0 &&
      slot.fingerprint === 0 && slot.availability !== 8;
    const restart = cmd === 0x85 && info.backend === BACKEND.SD && slot.role === 0 &&
      slot.availability === 7 && slot.state === SLOT_STATE.BAD && slot.mode === body[0] && slot.passes === body[4];
    if (!(guard === GUARD.EMPTY && empty || guard === GUARD.EXACT && exact || guard === GUARD.RESTART && restart)) {
      throw local('The inspected slot does not allow the requested write guard.');
    }
    if (cmd === 0x85 && (slot.availability === null || slot.availability === 8)) {
      throw local('Named storage requires indexed slot detail on this medium.');
    }
    return [...ref(info), slot.slot, guard, ...le32(guard === GUARD.EXACT ? slot.digest : 0),
      ...le32(guard === GUARD.RESTART ? slot.fingerprint : 0), 0, cmd, ...body];
  }

  function readStart(b, info, slot, cmd, body) {
    valid(b.length >= 15 && matches(b, 3, ref(info)) && b[12] === slot.slot && b[13] === 0 && b[14] === cmd);
    const ack = b.slice(15);
    if (cmd === 0x70) valid(ack.length === 0);
    if (cmd === 0x85) valid(ack.length === 3 && ack[0] === body[0] && ack[1] === body[4] && ack[2] === 0x7f);
    if (cmd === 0x80) {
      valid(ack.length === 6 && ack[0] === 1 && inRange(ack[1], 1, body[2]) &&
        inRange(ack[2], 1, body[3]) && inRange(u16(ack, 3), 20, u16(body, 4)) &&
        !(ack[5] & ~1));
    }
    return ack;
  }

  class StoreClient {
    constructor(ble, { timeoutMs = 6000, eraseTimeoutMs = 180000 } = {}) {
      this.ble = ble;
      this.timeoutMs = timeoutMs;
      this.eraseTimeoutMs = eraseTimeoutMs;
      this.pending = null;
      this.probe = null;
      this.invalidate();
    }

    invalidate() {
      this.probe = null;
      this.cached = null;
      this.ident = null;
      this.context = null;
      this.openAccess = false;
      this.infos = new Map();
      this.slots = new WeakMap();
      this.initializeOffer = null;
      this.slideshowStatus = null;
      this.serial = {};
      this.abort(new Error('The storage context changed.'));
    }

    sessionContext() {
      const { ble } = this;
      const link = ble.sec2Link;
      return {
        serial: this.serial,
        connection: ble._storeConnection,
        characteristic: ble.characteristic,
        link,
        record: link?.sealed ? link.session.rl : null,
        legacyKey: ble.encryptionSession?.authenticated ? ble.encryptionSession.sessionKey : null
      };
    }

    sameContext(c) {
      if (!c || c.connection.storeBlocked || !this.ble.isConnected) return false;
      const now = this.sessionContext();
      return c.serial === now.serial && c.connection === now.connection && c.characteristic === now.characteristic &&
        c.link === now.link && c.record === now.record && c.legacyKey === now.legacyKey;
    }

    get discovery() { return this.sameContext(this.context) ? this.cached : null; }
    get owner() {
      return !!(this.discovery && this.ident?.sec2 && this.ident.claimed && !this.ident.claimMode &&
        this.context.record && !this.context.link.session.status?.claimMode);
    }

    /** Whether this connection may change stores: as the owner, or on an unclaimed display that accepts anyone. */
    get canChange() { return this.owner || !!(this.discovery && this.openAccess); }

    abort(error) { this.pending?.finish(error); }

    /** Whether a notification is for this client. */
    answers(bytes) { return bytes[1] === 0x58; }

    receive(bytes, sealed) {
      if (!this.answers(bytes)) return false;
      const pending = this.pending;
      if (pending && this.sameContext(pending.context)) pending.finish(null, { bytes, sealed });
      return true;
    }

    async disconnectOriginal(context) {
      // A late failure must never close a new connection opened by the caller.
      if (this.ble.isConnected && this.ble._storeConnection === context.connection &&
          this.ble.characteristic === context.characteristic) {
        this.invalidate();
        await this.ble.disconnect();
      }
    }

    async exchange(sub, body, decode, context = this.context, timeoutMs) {
      if (!this.sameContext(context)) throw local('Connect and discover storage on this display first.');
      if (this.pending) throw local('Another storage request is in progress.');
      const request = Uint8Array.of(0, 0x58, sub, ...body);
      const sealed = !!(context.record || context.legacyKey);
      const maxFrame = context.link?.session.maxFrame ?? Infinity;
      const responseOverhead = context.record ? 17 : 0;
      if (request.length + (context.record ? 16 : 0) > maxFrame ||
          (sub === SUB.SLIDESHOW_CONFIG && request.length + responseOverhead > maxFrame)) {
        throw new StoreError('local', reasons[ERROR.MTU], ERROR.MTU);
      }
      let pending, timer;
      const response = new Promise((resolve, reject) => {
        pending = { context, finish: (error, value) => error ? reject(error) : resolve(value) };
        this.pending = pending;
      });
      const longErase = [SUB.ERASE, SUB.ERASE_ALL].includes(sub);
      const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('Storage reply timed out.')),
          timeoutMs ?? (longErase ? this.eraseTimeoutMs : this.timeoutMs));
      });
      try {
        const [, result] = await Promise.race([
          Promise.all([this.ble.sendStoreCommand(request, context), response]),
          timeout
        ]);
        if (!this.sameContext(context)) throw invalid();
        gateOrAck(result.bytes, sub, result.sealed, sealed);
        if (sub === SUB.SLIDESHOW_INFO || sub === SUB.SLIDESHOW_CONFIG) {
          valid(result.bytes.length + responseOverhead <= maxFrame);
        }
        return decode(result.bytes);
      } catch (error) {
        // REPLAY can follow execution of the original command and loss of its ACK.
        const replay = error.kind === 'gate' && error.code === GATE_REPLAY;
        if (error instanceof StoreError && !replay && ['unsupported', 'gate', 'auth', 'refused'].includes(error.kind)) {
          if (error.kind === 'gate' && error.code === GATE_INTEGRITY) {
            // The device can seal its final integrity refusal just before tearing down SEC2.
            await this.disconnectOriginal(context);
          } else if (error.kind === 'gate' || error.kind === 'auth') {
            this.invalidate();
          } else if (error.kind === 'refused' && [ERROR.STALE, ERROR.UNKNOWN_STORE].includes(error.code)) {
            if (sub === SUB.SLIDESHOW_INFO || sub === SUB.SLIDESHOW_CONFIG) this.invalidate();
            else if (sub !== SUB.LIST) this.infos.delete(body[0]);
          }
          throw error;
        }
        if (sub === SUB.LIST || (sub === SUB.ADOPT && !body.length)) {
          // Keep ordinary commands available, but a late discovery reply cannot be
          // distinguished from a fresh one until the BLE connection changes.
          context.connection.storeBlocked = true;
          if (this.ble._storeConnection === context.connection) this.invalidate();
        } else {
          await this.disconnectOriginal(context);
        }
        throw new StoreError('ambiguous',
          'The storage result is uncertain. Reconnect and inspect the same location before taking further action.');
      } finally {
        clearTimeout(timer);
        pending.finish(new Error('Storage request ended.'));
        if (this.pending === pending) this.pending = null;
      }
    }

    async discover() {
      if (this.discovery) return this.discovery;
      if (this.probe) return this.probe;
      const probe = this.discoverCurrent();
      this.probe = probe;
      try { return await probe; } finally { if (this.probe === probe) this.probe = null; }
    }

    async discoverCurrent() {
      if (!this.ble.isConnected || this.ble._storeConnection.storeBlocked) return null;
      this.invalidate();
      const serial = this.serial;
      // What is found here belongs to one session: a login that is due comes first.
      if (this.ble._loginDue?.()) await this.ble.sec2Link.renew();
      const context = this.sessionContext();
      const raw = await this.ble.readIdent();
      if (!raw || raw.length < 5 || !this.sameContext(context) || this.serial !== serial ||
          raw.length < 5 + raw[4] * 7) return null;
      const ident = V3.parseReadIdent(raw);
      if (!ident || ident.protoMinor < 10) return null;
      const boardLengthOffset = 5 + raw[4] * 7 + 6;
      if (raw[boardLengthOffset] > 0 && !ident.board) return null;
      try {
        const ids = [];
        let next = 0, capabilities;
        do {
          const start = next;
          const page = await this.exchange(SUB.LIST, [start, 32], b => {
            const page = listPage(b, start, 32);
            valid(capabilities == null || page.capabilities === capabilities);
            return page;
          }, context);
          if (this.serial !== serial || !this.sameContext(context)) return null;
          capabilities = page.capabilities;
          ids.push(...page.ids);
          next = page.next;
        } while (next !== 255);
        const openAccess = ident.sec2 && !ident.claimed && !ident.claimMode && !context.record &&
          await this.probeOpenAccess(context);
        if (this.serial !== serial || !this.sameContext(context)) return null;
        this.context = context;
        this.ident = ident;
        this.openAccess = openAccess;
        this.cached = Object.freeze({ protoMinor: ident.protoMinor, capabilities, ids: Object.freeze(ids) });
        return this.cached;
      } catch (error) {
        if (error instanceof StoreError) return null;
        throw error;
      }
    }

    /**
     * Whether an unclaimed display accepts store changes (protocol 4.1). Authorization is checked
     * before the body, so an empty ADOPT changes nothing and tells. No version or INFO flag does.
     */
    async probeOpenAccess(context) {
      try {
        await this.exchange(SUB.ADOPT, [], () => valid(false), context);
      } catch (error) {
        if (error.kind !== 'refused') throw error;
        return error.code === ERROR.MALFORMED || error.code === ERROR.UNSUPPORTED;
      }
    }

    requireDiscovery() {
      if (!this.discovery) throw local('Discover storage on this display first.');
    }

    requireChange() {
      this.requireDiscovery();
      if (!this.canChange) throw local('A live secure owner session outside claim mode is required.');
    }

    requireInfo(info, flag, change = false, adopted = false) {
      if (change) this.requireChange();
      else this.requireDiscovery();
      if (!info || this.infos.get(info.id) !== info || !nonzero(info.binding)) {
        throw new StoreError('local', reasons[ERROR.STALE], ERROR.STALE);
      }
      if (!(info.flags & flag) || (adopted && !(info.flags & FLAG.ADOPTED))) {
        throw local('The selected storage location does not offer this operation.');
      }
    }

    requireSlot(info, slot) {
      if (this.slots.get(slot) !== info) throw local('Inspect the selected slot before taking action.');
    }

    async info(id) {
      this.requireDiscovery();
      range(id, 0, 254);
      if (!this.discovery.ids.includes(id)) throw local('The location was not in storage inventory.');
      const context = this.context;
      // Each INFO request replaces the session's sole offer, even on refusal.
      this.initializeOffer = null;
      const result = await this.exchange(SUB.INFO, [id], b => readInfo(b, id), context);
      if (!this.sameContext(context)) throw new StoreError('local', reasons[ERROR.STALE], ERROR.STALE);
      this.infos.set(id, result);
      if (result.flags & FLAG.INITIALIZE) this.initializeOffer = result;
      return result;
    }

    async slideshowInfo() {
      this.requireDiscovery();
      if (!(this.discovery.capabilities & CAP.SLIDESHOW)) {
        throw local('The device does not offer slideshow sources.');
      }
      const context = this.context;
      const status = await this.exchange(SUB.SLIDESHOW_INFO, [], readSlideshowStatus, context);
      if (!this.sameContext(context)) throw new StoreError('local', reasons[ERROR.STALE], ERROR.STALE);
      this.slideshowStatus = status;
      return status;
    }

    async configureSlideshow(status, mode, ids) {
      this.requireChange();
      if (!(this.discovery.capabilities & CAP.SLIDESHOW)) {
        throw local('The device does not offer slideshow sources.');
      }
      if (!status || status !== this.slideshowStatus) {
        throw new StoreError('local', reasons[ERROR.STALE], ERROR.STALE);
      }
      const selected = Array.isArray(ids) ? frozenBytes(ids) : null;
      if (!selected || !validSources(mode, selected)) {
        throw local('Choose a valid slideshow mode and source order.');
      }
      if (selected.some(id => !this.discovery.ids.includes(id))) {
        throw local('Remove locations that are no longer configured before saving slideshow sources.');
      }
      const body = [mode, selected.length, ...selected];
      const context = this.context;
      const preference = await this.exchange(SUB.SLIDESHOW_CONFIG, body, b => {
        valid(b.length === 3 + body.length && matches(b, 3, body));
        return Object.freeze({ mode, ids: selected });
      }, context);
      if (!this.sameContext(context)) throw new StoreError('local', reasons[ERROR.STALE], ERROR.STALE);
      if (this.slideshowStatus === status) this.slideshowStatus = null;
      return preference;
    }

    async slotListPage(info, start = 0, limit = 32) {
      this.requireInfo(info, FLAG.SLOT_LIST);
      return this.exchange(SUB.SLOT_LIST, [...ref(info), range(start, 0, 255), range(limit, 1, 32)],
        b => slotPage(b, info, start, limit));
    }

    async listSlots(info) {
      this.requireInfo(info, FLAG.SLOT_LIST);
      const slots = [];
      while (slots.length < info.slots) slots.push(...await this.slotListPage(info, slots.length));
      return slots;
    }

    async inspectSlot(info, slot) {
      this.requireInfo(info, FLAG.SLOT_DETAIL | FLAG.SLOT_LIST);
      range(slot, 0, info.slots - 1);
      let record;
      if (info.flags & FLAG.SLOT_DETAIL) {
        record = await this.exchange(SUB.SLOT_DETAIL, [...ref(info), slot], b => slotDetail(b, info, slot));
      } else {
        const [entry] = await this.slotListPage(info, slot, 1);
        record = Object.freeze({ ...entry, fingerprint: 0, availability: null,
          role: entry.state === SLOT_STATE.MEMBER ? 2 : 0, head: null });
      }
      this.slots.set(record, info);
      return record;
    }

    async changeBinding(sub, info, extra = [], timeoutMs) {
      const now = await this.exchange(sub, [...ref(info), ...extra], b => {
        valid(b.length === 12 && b[3] === info.id);
        const binding = frozenBytes(b.subarray(4));
        valid(nonzero(binding) && !equal(binding, info.binding));
        return { id: info.id, binding };
      }, this.context, timeoutMs);
      this.infos.delete(info.id);
      return now;
    }

    adopt(info) {
      this.requireInfo(info, FLAG.ADOPT, true);
      if (info.flags & FLAG.ADOPTED || info.state !== STATE.READ_ONLY) throw local('The medium is not available for adoption.');
      return this.changeBinding(SUB.ADOPT, info);
    }

    initialize(info, { confirmed, scrub = false } = {}) {
      this.requireInfo(info, FLAG.INITIALIZE, true);
      if (confirmed !== true || typeof scrub !== 'boolean') throw local('Confirm initialization and the scrub choice first.');
      if (info !== this.initializeOffer) throw new StoreError('local', reasons[ERROR.STALE], ERROR.STALE);
      this.initializeOffer = null;
      const timeout = 20000 + 400 * (info.regionBytes / info.eraseBytes) +
        (scrub ? 2000 * info.regionBytes / 1048576 : 0);
      // Keep large erase budgets within the browser's signed 32-bit timer range.
      const budget = Math.min(0x7fffffff, Math.max(this.eraseTimeoutMs, Math.ceil(timeout)));
      return this.changeBinding(SUB.INITIALIZE, info, [info.state, Number(scrub)], budget);
    }

    guardedSlot(sub, info, slot, state = []) {
      const target = [...ref(info), slot.slot];
      this.slots.delete(slot);
      return this.exchange(sub, [...target, ...state, ...le32(slot.digest), ...le32(slot.fingerprint)], b => {
        valid(b.length === 13 && matches(b, 3, target));
      });
    }

    display(info, slot) {
      this.requireInfo(info, FLAG.DISPLAY, true, true);
      this.requireSlot(info, slot);
      if (slot.role === 2 || slot.state !== SLOT_STATE.VALID ||
          (slot.availability != null && slot.availability !== 0 && slot.availability !== 8)) {
        throw local('The selected slot is currently unavailable for display.');
      }
      return this.guardedSlot(SUB.DISPLAY, info, slot);
    }

    erase(info, slot) {
      this.requireInfo(info, FLAG.ERASE, true, true);
      this.requireSlot(info, slot);
      if (slot.role === 2 || ![SLOT_STATE.VALID, SLOT_STATE.BAD, SLOT_STATE.WRITING].includes(slot.state)) {
        throw local('The selected slot is unavailable for deletion.');
      }
      return this.guardedSlot(SUB.ERASE, info, slot, [slot.state]);
    }

    async eraseAll(info) {
      this.requireInfo(info, FLAG.ERASE_ALL, true, true);
      await this.exchange(SUB.ERASE_ALL, ref(info), b => {
        valid(b.length === 12 && matches(b, 3, ref(info)));
      });
      this.infos.delete(info.id);
    }

    writeStart(info, slot, { guard, startCmd, startBody = [] }) {
      const flag = { 0x70: FLAG.WRITE_DIRECT, 0x80: FLAG.WRITE_PIPE, 0x85: FLAG.WRITE_NAMED }[startCmd];
      this.requireInfo(info, flag, true, true);
      this.requireSlot(info, slot);
      const body = Array.from(startBody, value => range(value, 0, 255));
      const request = encodeStart(info, slot, guard, startCmd, body);
      this.slots.delete(slot);
      // The display answers only after it has cleared the whole slot (protocol: 0.4 s per 4 KiB + 20 s).
      return this.exchange(SUB.WRITE_START, request, b => readStart(b, info, slot, startCmd, body),
        this.context, 20000 + 400 * Math.ceil(info.strideBytes / 4096));
    }
  }

  return { StoreClient, StoreError, SUB, CAP, FLAG, STATE, BACKEND, LOCATION,
    GUARD, SLOT_STATE, ERROR, SLIDESHOW_MODE, SLIDESHOW_SOURCE_MAX };
});
