// Bridge between OpenDisplayBLE (ble-common.js) and the SEC2 session driver.
//
// ble-common.js calls three hooks when `ble.sec2Link` is set:
//   outgoing(cmd)    from sendCommand(): returns the frame to write (sealed inside a session)
//   incoming(bytes)  from handleNotification(): returns the plaintext frame for the existing
//                    handler chain, or null when the frame was consumed or must be dropped
//   onDisconnect()   from handleDisconnect()/resetState(): the session is gone
// and handshakes run over `transport` (raw writes + a notification tap), never through the
// v1 encryption path. A SEC2 device is never spoken to with v1 (§ 13.6 pinning): attach() turns
// the v1 layer off for this connection.
// Browser only in production; tests drive it with a fake ble object.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./od-sec2.js'), require('./od-sec2-session.js'));
  } else {
    root.OpenDisplaySec2Link = factory(root.OpenDisplaySec2, root.OpenDisplaySec2Session);
  }
})(typeof self !== 'undefined' ? self : this, function (S, SS) {
  'use strict';

  class Sec2Link {
    /**
     * @param {object} ble  OpenDisplayBLE (needs writeCommandValue, isConnected, log)
     * @param {{keyStore, name, maxFrame?, mtu?, onError?}} o
     *   maxFrame / mtu: the frame limit is min(mtu - 3, 244) (244 when the MTU is unknown)
     *   onError(err, {fatal}) is told about refusals that abort what is in flight
     */
    constructor(ble, { keyStore, name, maxFrame = SS.DEFAULT_MAX_FRAME, mtu = null, onError = null, sleep } = {}) {
      this.ble = ble;
      this.onError = onError;
      this.waiters = [];
      this.queue = [];
      const self = this;
      const characteristic = ble.characteristic;
      const connection = ble._storeConnection;
      const current = () => ble.isConnected && ble.characteristic === characteristic && connection === ble._storeConnection;
      this.transport = {
        deviceId: ble.device?.id,
        canWrite: typeof characteristic?.writeValueWithResponse === 'function',
        async drain() {
          await ble._rxChain;
          self.queue = [];
        },
        close() { if (current()) return ble.disconnect(); },
        get connected() { return current(); },
        async send(frame) {
          if (!current()) throw new Error('Not connected');
          if (frame[1] === S.OP.CLAIM || frame[1] === S.OP.AUTH) {
            if (frame[1] === S.OP.AUTH) {
              self.authSub = frame[2];
              self.queue = self.queue.filter(f => f[1] !== S.OP.AUTH);
            } else if (self.queue.some(f => f[1] === frame[1])) throw new Error('Unexpected handshake reply');
            return characteristic.writeValueWithResponse(S.u8(frame));
          }
          await ble.writeCommandValue(S.u8(frame));
        },
        receive(match, timeoutMs) { return self._wait(match, timeoutMs); }
      };
      this.session = new SS.Sec2Session({ transport: this.transport, keyStore, name, maxFrame, mtu,
        log: (m, l) => ble.log && ble.log(m, l || 'info'), ...(sleep ? { sleep } : {}) });
      this.tapActive = 0;   // > 0 while a handshake or a session-driver request owns the replies
    }
    get mode() { return this.session.mode; }

    _wait(match, timeoutMs = 5000) {
      const i = this.queue.findIndex(match);
      if (i >= 0) return Promise.resolve(this.queue.splice(i, 1)[0]);
      return new Promise(resolve => {
        const w = { match, resolve, timer: null };
        w.timer = setTimeout(() => { this.waiters = this.waiters.filter(x => x !== w); resolve(null); }, timeoutMs);
        this.waiters.push(w);
      });
    }
    /** Hand a raw frame to a waiting handshake reader. True when it was taken. */
    _feedWaiters(bytes) {
      const w = this.waiters.find(x => x.match(bytes));
      if (!w) return false;
      clearTimeout(w.timer);
      this.waiters = this.waiters.filter(x => x !== w);
      w.resolve(Uint8Array.from(bytes));
      return true;
    }

    /** Run fn while the driver reads replies itself (select/auth/claim/rotate/unclaim). */
    async own(fn) {
      if (this.tapActive) throw new Error('Secure operation already in progress');
      this.tapActive++;
      try { return await fn(this.session); } finally { this.tapActive--; this.authSub = null; this.queue = []; }
    }

    /** Must a login come before `cmd`, or before anything new? Not for a command that is never sealed. */
    loginDue(cmd = null) {
      return this.session.loginDue && !(cmd && S.isPlaintextOpcode((cmd[0] << 8) | cmd[1]));
    }
    /**
     * Log in again on this connection, with the stored key. Calls at the same time share one login.
     * As long as the old session runs, a login that does not work out (the display is drawing) is no
     * failure: the old session goes on. Without one, a display that stays busy may be waiting for the
     * rest of an image whose session is over, and it gives that up only with the connection. So close
     * it: the page connects and logs in again by itself.
     * patient: wait for a busy display; by default only if there is no session to go on with.
     */
    renew({ patient } = {}) {
      if (this.renewing) return this.renewing;
      const s = this.session;
      if (this.sealed && s.rl.expired()) s.sessionGone();
      this.renewing = this.own(() => s.authenticate({ patient: patient ?? !this.sealed }))
        .then(() => { s.log('Secure session renewed', 'info'); })
        .catch(e => {
          if (this.sealed) return;
          if (e.code === 'busy') {
            s.log('The display takes no login on this connection: connecting again', 'warning');
            this.ble.device?.gatt?.disconnect?.();
          }
          throw e;
        })
        .finally(() => { this.renewing = null; });
      return this.renewing;
    }

    async outgoing(cmd) {
      if (this.tapActive) throw new Error('Secure operation already in progress');
      return this.session.sealOutgoing(cmd);
    }

    async incoming(bytes) {
      const b = S.u8(bytes);
      if (this.tapActive > 0) {
        if ((b[0] === 0 || b[0] === 0xff) && b[1] === S.OP.AUTH && b[2] !== this.authSub) return null;
        if (this._feedWaiters(b)) return null;
        // The page asked for the version, the ident or the sensor values just before this login, which
        // itself waits for other answers only.
        if (this.renewing && (b[0] === 0 || b[0] === 0xff) && [0x43, 0x44, 0x46].includes(b[1])) return b;
        // Not for a waiter yet: keep raw frames briefly for the next receive() call.
        this.queue.push(Uint8Array.from(b));
        if (this.queue.length > 64) this.queue.shift();
        return null;
      }
      const r = await this.session.openIncoming(b);
      if (r.deliver) return r.deliver;
      if (r.error) {
        if (this.onError) this.onError(r.error, { fatal: !!r.fatal });
        // An FE answer is also passed on so the old "needs a key" detection still fires.
        return r.frame || null;
      }
      return null;
    }

    onDisconnect() {
      this.session.onDisconnect();
      for (const w of this.waiters) { clearTimeout(w.timer); w.resolve(null); }
      this.waiters = []; this.queue = [];
    }

    // ---- framing for ble-common's bulk paths ---------------------------------------------
    get sealed() { return this.session.hasSession; }
    /** Data bytes per direct-write frame ([00][71][data]). */
    directChunk(unsealedMax) { return this.sealed ? Math.min(unsealedMax, this.session.payloadBudget()) : unsealedMax; }
    /** Largest PIPE frame this client offers. */
    pipeClientMaxFrame(unsealed) { return this.sealed ? this.session.maxFrame : unsealed; }
    /** PIPE data bytes per frame ([00][81][seq][data]). */
    pipeDataSize(frameEff) { return this.sealed ? frameEff - S.H2D_OVERHEAD - 1 : frameEff - 3; }
  }

  return { Sec2Link };
});
