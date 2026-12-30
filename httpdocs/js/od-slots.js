// The picture slots of displays without the storage commands (CMD_STORE 0x0058): EFR32BG22 and OM6626 have the
// commands 0x0047 to 0x004B instead (opendisplay_protocol.h). A SlotClient takes the place of the StoreClient in
// OpenDisplayBLE.stores and shows their memory as its only storage. For firmware 3.5.0 and newer.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('./od-stores.js'), require('./od-v3.js'));
  else root.OpenDisplaySlots = factory(root.OpenDisplayStores, root.OpenDisplayV3);
})(typeof self !== 'undefined' ? self : this, function (Stores, V3) {
  'use strict';

  const { StoreClient, StoreError, SUB, FLAG, STATE, BACKEND, LOCATION, SLOT_STATE } = Stores;
  const CMD = Object.freeze({ INFO: 0x47, LIST: 0x48, ERASE: 0x49, PRELOAD: 0x4a, DISPLAY: 0x4b, START: 0x70 });
  const FLAGS = FLAG.LEGACY | FLAG.SLOT_LIST | FLAG.WRITE_DIRECT | FLAG.DISPLAY | FLAG.ERASE | FLAG.ADOPTED;
  const REFUSED = {
    [CMD.LIST]: 'The display could not read its picture memory.',
    [CMD.ERASE]: 'The display could not remove the picture.',
    [CMD.PRELOAD]: 'The display does not take a picture for this place.',
    [CMD.DISPLAY]: 'The display could not show the picture.',
    [CMD.START]: 'The display did not take the picture.'
  };
  const u32 = (b, o) => (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0;
  const valid = condition => { if (!condition) throw new Error('The display sent an unusable storage reply.'); };
  const echo = slot => b => valid(b.length === 3 && b[2] === slot);
  const eraseMs = info => 20000 + 400 * Math.ceil(info.strideBytes / 4096);

  class SlotClient extends StoreClient {
    /** @param {{frameBytes:number}} options the size of a picture, which these commands do not tell */
    constructor(ble, { frameBytes, ...options }) {
      super(ble, options);
      this.frameBytes = frameBytes;
    }

    answers(bytes) {
      return (bytes[0] === 0 || bytes[0] === 0xff) && bytes[1] === this.pending?.command;
    }

    receive(bytes) {
      if (!this.answers(bytes)) return false;
      if (this.sameContext(this.pending.context)) this.pending.finish(null, bytes);
      return true;
    }

    async exchange(command, body, decode, timeoutMs = this.timeoutMs) {
      const { context } = this;
      this.requireDiscovery();
      if (this.pending) throw new StoreError('local', 'Another storage request is in progress.');
      let pending, timer;
      try {
        const answer = new Promise((resolve, reject) => {
          pending = this.pending = { context, command, finish: (error, bytes) => (error ? reject(error) : resolve(bytes)) };
          timer = setTimeout(reject, timeoutMs, new Error('Storage reply timed out.'));
        });
        const [, bytes] = await Promise.all([this.ble.sendStoreCommand(Uint8Array.of(0, command, ...body), context), answer]);
        if (bytes[0] === 0xff) throw new StoreError('refused', REFUSED[command] || 'The display refused the request.');
        return decode(bytes);
      } catch (error) {
        if (error.kind === 'refused') throw error;
        // Without a clear answer the next picture for the screen could land in a slot, or the other way round.
        await this.disconnectOriginal(context);
        throw new StoreError('ambiguous', 'The display gave no clear answer. Connect again and look at its pictures.');
      } finally {
        clearTimeout(timer);
        if (this.pending === pending) this.pending = null;
      }
    }

    async discoverCurrent() {
      if (!this.ble.isConnected) return null;
      this.invalidate();
      if (this.ble._loginDue?.()) await this.ble.sec2Link.renew();
      const context = this.sessionContext(), raw = await this.ble.readIdent(), ident = raw && V3.parseReadIdent(raw);
      if (!ident || ident.protoMinor < 10 || !this.sameContext(context)) return null;
      // Whoever may send commands may also change the pictures.
      Object.assign(this, { context, ident, openAccess: true });
      this.cached = Object.freeze({ protoMinor: ident.protoMinor, capabilities: 0, ids: Object.freeze([0]) });
      return this.cached;
    }

    async info(id) {
      const info = await this.exchange(CMD.INFO, [], b => {
        valid(b.length >= 12);
        const there = b[2] === 1;
        return Object.freeze({ id, backend: BACKEND.RAW, location: LOCATION.INTERNAL, state: there ? STATE.AVAILABLE : STATE.ABSENT,
          flags: there ? FLAGS : FLAG.LEGACY, slots: b[3], frameBytes: this.frameBytes, strideBytes: u32(b, 4),
          regionBytes: u32(b, 8), eraseBytes: 4096, binding: Object.freeze([1]) });
      });
      this.infos.set(id, info);
      return info;
    }

    async slotListPage(info, start = 0) {
      this.requireInfo(info, FLAG.SLOT_LIST);
      return this.exchange(CMD.LIST, [start], b => {
        const count = b[2];
        valid(count > 0 && b.length === 3 + count * 6 && start + count <= info.slots);
        return Array.from({ length: count }, (_, i) => {
          const at = 3 + i * 6, state = b[at + 1];
          valid(b[at] === start + i);
          return Object.freeze({ slot: start + i, state, digest: state === SLOT_STATE.VALID ? u32(b, at + 2) : 0 });
        });
      });
    }

    guardedSlot(sub, info, slot) {
      this.slots.delete(slot);
      return sub === SUB.ERASE ? this.exchange(CMD.ERASE, [slot.slot], echo(slot.slot), eraseMs(info))
        : this.exchange(CMD.DISPLAY, [slot.slot], echo(slot.slot));
    }

    /** PRELOAD sends the next upload into the slot instead of to the screen. It counts for one START, even a refused one. */
    async writeStart(info, slot, { startCmd, startBody = [] }) {
      this.requireInfo(info, FLAG.WRITE_DIRECT, true, true);
      this.requireSlot(info, slot);
      if (startCmd !== CMD.START) throw new StoreError('local', 'This display takes pictures for its memory only in the standard mode.');
      this.slots.delete(slot);
      await this.exchange(CMD.PRELOAD, [slot.slot], echo(slot.slot));
      return this.exchange(CMD.START, startBody, b => { valid(b.length === 2); return b.slice(2); }, eraseMs(info));
    }
  }

  return { SlotClient };
});
