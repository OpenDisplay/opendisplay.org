// SEC2 session driver: one object per connection, on top of a frame transport.
//
//   transport.send(frame)                 write one frame to the device (no sealing here)
//   transport.receive(match, timeoutMs)   the next notification for which match(frame) is
//                                         true, or null on timeout; frames that do not match
//                                         stay queued for other readers
//   transport.connected                   false once the link is gone
//   transport.canWrite                    false when the platform has no write with response
//
// One whole-value login at a time. Claim installation shares ordinary SEC_AUTH,
// with INSTALL authenticated in both directions and the staged key retained on uncertainty.
// UMD: module.exports under node; window.OpenDisplaySec2Session in the browser (needs
// OpenDisplaySec2, OpenDisplaySec2Policy and OpenDisplayKeyStore loaded first).
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./od-sec2.js'), require('./od-sec2-policy.js'), require('./od-keystore.js'));
  } else {
    root.OpenDisplaySec2Session = factory(root.OpenDisplaySec2, root.OpenDisplaySec2Policy, root.OpenDisplayKeyStore);
  }
})(typeof self !== 'undefined' ? self : this, function (S, P, KS) {
  'use strict';

  // The application frame limit is independent of handshake capacity.
  const DEFAULT_MAX_FRAME = 244;
  /** min(MTU - 3, 244); an unknown MTU (null / 0) gives 244. */
  function frameLimit(mtu) {
    const m = Number(mtu);
    if (!Number.isFinite(m) || m <= 0) return DEFAULT_MAX_FRAME;
    return Math.max(0, Math.min(DEFAULT_MAX_FRAME, Math.floor(m) - 3));
  }

  const REPLY_TIMEOUT_MS = 5000;
  const IDENT_TIMEOUT_MS = 2000;
  const HANDSHAKE_TIMEOUT_MS = 8000;
  // BUSY back-off, the same policy as py-opendisplay (sec2/client.py): the device counts
  // ordinary HELLOs (including BUSY) and failed FINISH proofs in a rolling window.
  // Quick retries burned that ring on hardware and turned a brief BUSY into RATE_LIMITED, so
  // retries are spaced 2/4/8/16 s and stop while BUSY_RETRY_RESERVE starts must stay free.
  const BUSY_BACKOFF_MS = [2000, 4000, 8000, 16000];
  const BUSY_RETRIES = BUSY_BACKOFF_MS.length;
  const RATE_RING = 10;
  const RATE_WINDOW_MS = 60000;
  const BUSY_RETRY_RESERVE = 3;   // = MAX_HELLOS_PER_CONNECTION: one full authenticate

  /**
   * This page's view of a device's handshake rate limiter, per uid. Shared by every session
   * object of the page (a reconnect makes a new one; the device's ring persists until reboot).
   */
  class HandshakeBudget {
    constructor(clock = Date.now) { this.clock = clock; this._events = new Map(); }
    _ring(uid) {
      const k = typeof uid === 'string' ? uid : S.bytesToHex(uid);
      if (!this._events.has(k)) this._events.set(k, []);
      const ring = this._events.get(k);
      const now = this.clock();
      while (ring.length && now - ring[0] >= RATE_WINDOW_MS) ring.shift();
      while (ring.length > RATE_RING) ring.shift();
      return ring;
    }
    /** One counted event: a HELLO sent, or an AUTH_FAILED. */
    note(uid) { const r = this._ring(uid); r.push(this.clock()); if (r.length > RATE_RING) r.shift(); }
    /** The device answered RATE_LIMITED: that start was not counted. */
    forgetLast(uid) { const r = this._ring(uid); if (r.length) r.pop(); }
    used(uid) { return this._ring(uid).length; }
    reset(uid) { if (uid == null) this._events.clear(); else this._events.delete(typeof uid === 'string' ? uid : S.bytesToHex(uid)); }
  }
  const HANDSHAKE_BUDGET = new HandshakeBudget();
  const FE_REFUSALS_CLOSE_LINK = 3;   // BG22 closes the link after 3 FE in a row (ESP32 after 10)
  const MAX_GATED_WITHOUT_SESSION = 2; // the device closes the link after 3 FE in a row (BG22)

  class Sec2SessionError extends Error {
    /** textKey names a text in od-texts.js; code is a short machine name. */
    constructor(code, textKey, message, extra) {
      super(message || code);
      this.name = 'Sec2SessionError';
      this.code = code;
      this.textKey = textKey || null;
      Object.assign(this, extra || {});
    }
  }
  const fail = (code, textKey, message, extra) => { throw new Sec2SessionError(code, textKey, message, extra); };

  const isFrom = lo => f => f && f.length >= 2 && f[1] === lo && (f[0] === 0x00 || f[0] === 0xff);

  class Selection {
    constructor(now = () => performance.now()) {
      this.now = now;
      this.end = now() + 180000;
      this.stopped = new Promise(resolve => { this.stop = resolve; });
      this.timer = setTimeout(() => this.cancel('No response before selection expired'), 180000);
      this.suspend = () => this.cancel('Selection interrupted');
      for (const e of ['visibilitychange', 'freeze', 'resume', 'pagehide']) globalThis.addEventListener?.(e, this.suspend, true);
    }
    remaining() { return Math.max(0, this.end - this.now()); }
    check() {
      if (!this.remaining()) this.cancel('Selection expired');
      if (globalThis.document?.hidden) this.cancel('Selection interrupted');
      if (this.reason) fail('cancelled', null, this.reason);
    }
    cancel(reason = 'Cancelled') {
      if (this.reason) return;
      this.reason = reason;
      this.stop();
      this.close?.();
    }
    async wait(work) {
      const value = await Promise.race([work, this.stopped]);
      this.check();
      return value;
    }
    dispose() {
      clearTimeout(this.timer);
      for (const e of ['visibilitychange', 'freeze', 'resume', 'pagehide']) globalThis.removeEventListener?.(e, this.suspend, true);
    }
  }
  const reasons = ['Eligible', 'Checking ownership', 'Locked', 'Claimed', 'Generation exhausted',
    'Busy', 'Configuration required', 'Panel unavailable', 'Rate limited', 'Unsupported'];

  class Sec2Session {
    /**
     * @param {object} o
     * @param {object} o.transport
     * @param {object} o.keyStore      OpenDisplayKeyStore.KeyStore
     * @param {string} o.name          advertised name, e.g. "OD1A2B3C" (the key-store index)
     * @param {number} [o.maxFrame]    largest frame the device accepts (sealed frames count whole);
     *                                 capped at 244, and at mtu - 3 when `mtu` is given
     * @param {number} [o.mtu]         negotiated ATT MTU, when the platform exposes it
     * @param {function} [o.sleep]     async ms => void (tests pass a no-op)
     * @param {function} [o.log]
     */
    constructor({ transport, keyStore, name, maxFrame = DEFAULT_MAX_FRAME, mtu = null,
      sleep = ms => new Promise(r => setTimeout(r, ms)), log = () => {}, now = Date.now, budget = HANDSHAKE_BUDGET } = {}) {
      if (!transport) throw new TypeError('transport required');
      this.t = transport; this.store = keyStore; this.name = name;
      this.maxFrame = Math.min(maxFrame, frameLimit(mtu));
      this.generation = 0;
      this.loginFailures = 0;
      this.sleep = sleep; this.log = log; this.now = now; this.budget = budget;
      this.mode = null;          // 'sec2' | 'v1' after select()
      this.status = null;        // last parsed SEC_STATUS (advisory, unauthenticated)
      this.rl = null;            // ClientRecordLayer while a session is up
      this.key = null;           // hex of the key the session was opened with
      this.keyLegacy = false;
      this.gatedWithoutSession = 0;
      this.feSeen = 0;
      this.ended = false;        // the session is over, the link is still up
      this._inflight = new Set();
    }

    // ---- selection ---------------------------------------------------------------------
    /**
     * Decide how to talk to this device. Pinned (seen on SEC2 before): SEC_STATUS first; no
     * answer = refuse to downgrade. Otherwise FIRMWARE_VERSION decides: major >= 3 -> SEC_STATUS.
     * @returns {Promise<{mode:'sec2'|'v1', status:object|null, fw:object|null}>}
     */
    async select() {
      const pinned = !!(this.store && this.name && this.store.isPinned(this.name));
      let fw = null;
      if (!pinned) {
        fw = await this.readFirmwareVersion();
        if (!fw || fw.major < 3) { this.mode = 'v1'; return { mode: 'v1', status: null, fw }; }
      }
      // A pinned display never falls back to v1: mode 'refused' tells every login path (the
      // on-demand ones included) not to send the v1 login, whatever the probe did.
      // The refusal carries the firmware version the display reports now (fw, or null), so a
      // page can tell a 2.x reinstall apart and let the user release the pin (sec2-downgrade.js).
      const refuse = async why => {
        this.mode = 'refused';
        let now = null;
        try { now = await this.readFirmwareVersion(); } catch (e) { now = null; }
        fail('downgrade_refused', 'seen_on_sec2', 'this display used SEC2 before and ' + why, { fw: now });
      };
      let st;
      try { st = await this.readStatus(); } catch (e) {
        if (pinned) await refuse('its SEC_STATUS failed: ' + (e && e.message));
        throw e;
      }
      if (!st || st.secVer !== S.VERSION) {
        if (pinned) await refuse('did not answer SEC_STATUS now');
        this.mode = 'refused';
        fail('no_status', null, 'No valid SEC_STATUS');
      }
      this.mode = 'sec2';
      const uid = this.store?.deviceUid(this.t.deviceId);
      if (uid && uid !== st.uidHex) fail('wrong_uid', null, 'Display identity changed');
      if (!st.checking && !st.locked && this.store && this.name) await this.store.locked(() => this.store.bind(this.name, st.uidHex));
      return { mode: 'sec2', status: st, fw };
    }
    async readFirmwareVersion() {
      const r = await this._plainRequest(Uint8Array.of(0x00, 0x43), REPLY_TIMEOUT_MS);
      if (!r || r[0] !== 0x00 || r.length < 5) return null;
      // [00][43][major][minor][shaLen][sha…][patch]; the trailing patch is optional (older builds
      // stop after the SHA). Firmware_Unified targets/nordic-zephyr/src/od_cmd_device.c:59-90,
      // efr32bg22-slc/od_cmd_silabs.c:68-75, telink-tlsr/src/od_tlsr_cmd.c:150-156.
      const at = 5 + r[4];
      const patch = r.length > at ? r[at] : 0;
      return { major: r[2], minor: r[3], patch, text: r[2] + '.' + r[3] + '.' + patch };
    }
    async readStatus() {
      const r = await this._plainRequest(Uint8Array.of(0x00, 0x54), REPLY_TIMEOUT_MS);
      const st = r ? S.parseSecStatus(r) : null;
      if (st && this.status && this.status.uidHex !== st.uidHex) fail('wrong_uid', null, 'Display identity changed');
      if (st) this.status = st;
      return st;
    }
    /** READ_MSD (0x0044) is plaintext on every state since rev 4: the 16 advertised bytes. */
    async readMsd() {
      const r = await this._plainRequest(Uint8Array.of(0x00, 0x44), REPLY_TIMEOUT_MS);
      return r && r[0] === 0x00 && r.length >= 18 ? Uint8Array.from(r.subarray(2, 18)) : null;
    }
    /** READ_IDENT (0x0046): old firmware answers FF 46 or nothing; OpenDisplay § 11.2 MUST 4 waits 2 s. */
    async readIdent(timeoutMs = IDENT_TIMEOUT_MS) { return this._plainRequest(Uint8Array.of(0x00, 0x46), timeoutMs); }

    // ---- auth ----------------------------------------------------------------------------
    // Browsers do not report the MTU, so the display decides whether a link is large enough.
    checkWrite() {
      if (this.t.canWrite === false) fail('unsupported', 'secure_browser_unsupported', 'No Bluetooth write with response');
    }

    /** patient: false = do not wait for a display that is drawing. */
    async authenticate({ restart = false, selection = null, patient = true } = {}) {
      const generation = this.generation;
      const check = () => {
        selection?.check();
        if (this.retired || generation !== this.generation || this.t.connected === false) fail('disconnected');
      };
      check();
      this.checkWrite();
      const st = this.status || await this.readStatus();
      if (!st) fail('no_status');
      if (st.checking) fail('checking', null, reasons[1]);
      if (st.locked) fail('locked', 'locked', reasons[2]);
      if (!st.claimed) fail('not_claimed');
      const store = this.store;
      const expectedUid = store.deviceUid(this.t.deviceId);
      if (expectedUid && st.uidHex !== expectedUid) fail('wrong_uid');
      await store.locked(() => { check(); store.bind(this.name, st.uidHex); store.importV1(this.name); });
      for (;;) {
        const ticket = await store.locked(() => { check(); return store.recovery(this.name, st.uidHex, restart); });
        restart = false;
        if (!ticket) fail('no_key', 'not_authorised', 'No saved credential');
        if (ticket.exhausted) fail('exhausted', null, 'Ownership unconfirmed');
        // An explicit recovery can freeze a new pass here, but its first HELLO
        // must wait for a new connection if the last refusal spent the limit.
        if (this.loginFailures >= KS.MAX_TRY) fail('recovery_paused', null, 'Ownership unconfirmed. Reconnect to continue.');
        try {
          const r = await this._authOnce(st.uid, ticket.key, { check, selection, patient });
          await store.locked(() => { check(); store.settle(ticket, 'verified', this.t.deviceId); });
          check();
          return this._activate(r, ticket.key);
        } catch (e) {
          const refusal = e instanceof S.Sec2Error;
          if (!refusal || (e.sub === S.AUTH_SUB.FINISH && e.err !== S.SEC_ERR.AUTH_FAILED)) {
            // Without a correlated refusal the next FINISH on this link is ambiguous.
            this.retired = true;
            this.onDisconnect();
            this.t.close?.();
            throw e;
          }
          check();
          if (e.sub === S.AUTH_SUB.FINISH && e.err === S.SEC_ERR.AUTH_FAILED) {
            this.loginFailures++;
            await store.locked(() => { check(); store.settle(ticket, 'advance'); });
            continue;
          }
          if (e.err === S.SEC_ERR.BUSY) fail('busy', 'busy_retry', 'Display busy');
          if (e.err === S.SEC_ERR.RATE_LIMITED) fail('rate_limited', null, 'Wait and reconnect');
          throw e;
        }
      }
    }
    _activate(r, key) {
      this.mode = 'sec2';
      this.loginFailures = 0;
      this._openRecordLayer(r.keys, r.timeoutS);
      this.key = key; this.keyLegacy = r.keyLegacy;
      this.gatedWithoutSession = this.feSeen = 0;
      this.ended = false;
      return { key, keyLegacy: r.keyLegacy, timeoutS: r.timeoutS, rotationSuggested: !!this.status.rotationSuggested };
    }
    async _authOnce(uid, keyHex, op) {
      const ac = new S.AuthClient({ uid, kDev: S.hexToBytes(keyHex), install: !!op.ticket });
      const hello = await ac.hello();
      const reply = op.ticket ? await this._handshake(0x56, 1, hello, op) :
        await this._handshakeWithBusy(0x56, 1, hello, uid, op);
      // For this HELLO the display dropped the session before it (§ 9.6), whatever comes of the login.
      if (this.hasSession) { this.rl.destroy(); this.ended = true; }
      const finish = await ac.onHelloReply(reply);
      let fin;
      try { fin = await this._handshake(0x56, 2, finish, op); } catch (e) {
        if (e instanceof S.Sec2Error && e.err === S.SEC_ERR.AUTH_FAILED) this.budget.note(uid);
        throw e;
      }
      try { return await ac.onFinishReply(fin); } catch (e) { throw new Sec2SessionError('tag_mismatch', null, e.message); }
    }
    _uidFor() {
      const rec = this.store && this.name ? this.store.get(this.name) : null;
      if (rec && rec.uid && /^[0-9a-f]{16}$/.test(rec.uid)) return S.hexToBytes(rec.uid);
      if (!this.status) fail('no_status', null, 'uid unknown');
      return this.status.uid;
    }
    _openRecordLayer(keys, timeoutS) {
      if (this.rl) this.rl.destroy();
      this.rl = new S.ClientRecordLayer({ kH2d: keys.kH2d, kD2h: keys.kD2h, sid: keys.sid, timeoutS, now: this.now });
    }
    get hasSession() { return !!(this.rl && !this.rl.closed); }
    /** Must a login come before anything new? The session is over, or nearly (§ 9.7 rules 4 and 5). */
    get loginDue() { return this.ended || (this.hasSession && this.rl.renewalDue()); }
    /** The link went away: the session is gone (§ 9.7 rule 1). Keys are kept. */
    onDisconnect() { this.generation++; this.ended = false; this.selection?.cancel('Disconnected'); if (this.rl) this.rl.destroy(); this.rl = null; }
    /** The time of the session is up; the link and the key are still good. Returns the error for what it hit. */
    sessionGone() {
      this.onDisconnect();
      this.ended = true;
      return new Sec2SessionError('session_gone', null, 'the display ended the session');
    }

    async claim(ui, selection) {
      if (!selection || this.selection || this.started) fail('new_selection_required');
      this.selection = selection;
      const op = { selection, check: () => selection.check() };
      selection.close = () => this.t.close?.();
      try {
        return await selection.wait(this._claim(ui, op));
      } catch (e) {
        selection.cancel();
        if (op.sent) fail('claim_unconfirmed', null, 'Ownership unconfirmed');
        if (op.ticket) this.store.locked(() => this.store.settle(op.ticket, 'unsent')).catch(() => {});
        throw e;
      } finally {
        this.selection = null;
        selection.dispose();
      }
    }

    /**
     * Leave the first setup mode of firmware 3.4.x without claiming: EXIT (sub 0x05, one empty
     * last fragment) of the retired SEC_CLAIM 0x0055. The display answers the same four bytes,
     * then restarts unclaimed. Nothing else of 0x0055 is sent by this page.
     */
    async exitClaimMode() {
      const exit = Uint8Array.of(0x00, 0x55, 0x05, 0x80);
      const r = await this._plainRequest(exit, HANDSHAKE_TIMEOUT_MS);
      if (!r) fail(this.t.connected === false ? 'disconnected' : 'timeout', null, 'No response');
      if (r.length !== 4 || r.some((b, i) => b !== exit[i])) fail('exit_refused', null, 'EXIT refused');
    }

    async _claim(ui, op) {
      const store = this.store;
      // The store must take the key. Whether the browser may delete it later (persisted() false, the
      // normal answer on a first visit) is for the page to say, with a key backup.
      if (!store || store.unreadable() || !store.durable()) fail('storage_not_durable', 'storage_not_durable');
      op.check();
      const known = store.get(this.name);
      const expectedUid = store.deviceUid(this.t.deviceId);
      if (expectedUid && this.status && this.status.uidHex !== expectedUid) fail('wrong_uid');
      if (!this.status && (expectedUid || known?.confirmed || known?.candidates.length)) {
        if (!await this.readStatus()) fail('no_status');
      }
      op.check();
      const st = this.status;
      if (expectedUid && st?.uidHex !== expectedUid) fail('wrong_uid');
      if (st?.checking) fail('checking', null, reasons[1]);
      if (st?.locked) fail('locked', 'locked', reasons[2]);
      if (st?.claimed) return this.authenticate({ selection: op.selection });
      // Firmware before the Bluetooth claim (3.4.x): its own claim, SEC_CLAIM 0x0055, is retired here.
      if (st && !st.capable) fail('unsupported', 'claim_needs_update', reasons[9]);
      if (st?.eligibility) fail('refused', null, reasons[st.eligibility] + (st.wait ? ' (' + st.wait + ' s)' : ''));
      this.checkWrite();
      const cc = new S.ClaimClient(st?.uidHex || expectedUid || (!this.t.deviceId && known?.uid), ui.random);
      this.started = true;
      try {
        const ready = await this._exchange(0x5a, 0x10, cc.h, op);
        if (ready[2] === 0x91 && ready.length === 7) {
          const reason = ready[4], wait = S.readU16le(ready, 5);
          if (!reason || reason > 9 || !!wait !== (reason === 8)) fail('malformed');
          fail('refused', { 2: 'locked', 9: 'secure_link_refused' }[reason] || null, reasons[reason] + (wait ? ' (' + wait + ' s)' : ''));
        }
        if (ready[2] !== 0x90) fail('malformed');
        cc.ready(ready.slice(4));
        let invalid = false;
        for (;;) {
          const text = await ui.askCode({ left: 4 - cc.ordinal, invalid });
          op.check();
          if (text == null) fail('cancelled');
          invalid = !S.normalizeTypedCode(text);
          if (invalid) continue;
          const i = cc.ordinal;
          const result = await this._exchange(0x5a, 0x10 + i, cc.submit(text), op);
          if (result[2] === 0xb0 + i) {
            if (!cc.mismatch(result.slice(4))) {
              const wait = S.readU16le(result, 5);
              fail('attempts_exhausted', null, 'No attempts left' + (wait ? '. Wait ' + wait + ' s' : ''));
            }
            continue;
          }
          if (result[2] !== 0xa0 + i) fail('malformed');
          const key = S.bytesToHex(cc.proof(result.slice(4)));
          const uidHex = S.bytesToHex(cc.uid);
          await store.locked(() => {
            op.check();
            op.ticket = store.pending(this.name, uidHex, cc.id, key, this.t.deviceId);
          });
          op.check();
          const r = await this._authOnce(cc.uid, key, op);
          await store.locked(() => { op.check(); store.settle(op.ticket, 'verified', this.t.deviceId); });
          op.check();
          this.status = { ...st, uid: cc.uid, uidHex, claimed: true, unclaimed: false,
            state: S.STATE.CLAIMED, stateName: 'CLAIMED', sessionActive: true, eligibility: 3 };
          return { ...this._activate(r, key), installed: true };
        }
      } finally { cc.clear(); }
    }
    _storageError(e) {
      return e instanceof Sec2SessionError ? e : new Sec2SessionError('storage_not_durable', 'storage_not_durable', e.message);
    }
    // ---- rotation / unclaim ----------------------------------------------------------------
    /** Should this session rotate now? A migrated 2.x key rotates unless the owner opted out. */
    rotationWanted() {
      if (!this.hasSession || !this.keyLegacy || !this.store) return false;
      return !(this.store.noRotateFor ? this.store.noRotateFor(this.name) : this.store.noRotate(this.name));
    }
    /**
     * Replace K_dev (§ 11). The new key is stored and read back before ROTATE_CONFIRM; the
     * device ends the session after its ACK and we authenticate again with the new key.
     */
    async rotate(ui = {}) {
      if (!this.hasSession) fail('no_session', 'not_authorised', 'rotation needs a session');
      if (!this.store || !this.store.durable()) fail('storage_not_durable', 'storage_not_durable', 'this browser cannot store the key');
      const r = await this.request(Uint8Array.of(0x00, 0x57, S.KEY_SUB.ROTATE));
      if (r[0] !== 0x00 || r.length !== 19 || r[2] !== S.KEY_SUB.ROTATE) fail('rotate_refused', null, 'ROTATE refused', { reply: r });
      const kNew = Uint8Array.from(r.subarray(3, 19));
      const keyHex = S.bytesToHex(kNew);
      try { await this.store.locked(() => this.store.stage(this.name, keyHex, 'rotate')); } catch (e) { throw this._storageError(e); }
      if (ui.beforeOnlyKey && !(await ui.beforeOnlyKey({ kind: 'rotate', keyHex, persisted: await this.store.persisted() }))) {
        fail('cancelled', null, 'cancelled before ROTATE_CONFIRM (the old key still works)');
      }
      const { tag } = await S.rotateTag(kNew, this._uidFor(), this.rl.sid);
      let ack;
      try { ack = await this.request(S.concat(Uint8Array.of(0x00, 0x57, S.KEY_SUB.ROTATE_CONFIRM), tag)); } catch (e) {
        throw new Sec2SessionError('rotation_unconfirmed', 'rotation_pending', 'no answer to ROTATE_CONFIRM; both keys are kept', { cause: e });
      }
      if (ack[0] !== 0x00) fail('rotate_refused', null, 'ROTATE_CONFIRM refused (0x' + (ack[3] || 0).toString(16) + '); the old key still works', { reply: ack });
      // Authenticated ACK: the device took the new key. It is preferred now, but the old key is
      // kept as a candidate until the new one has opened a session (authenticate() promotes it).
      await this.store.locked(() => this.store.demote(this.name, keyHex));
      this.onDisconnect();          // the device ends the session after the ACK
      this.status = null;
      return { key: keyHex };
    }
    /** UNCLAIM: the device erases its key and secrets. Keys are dropped only after the sealed ACK. */
    async unclaim() {
      if (!this.hasSession) fail('no_session', 'not_authorised', 'unclaim needs a session');
      const r = await this.request(S.concat(Uint8Array.of(0x00, 0x57, S.KEY_SUB.UNCLAIM), S.UNCLAIM_GUARD));
      if (r[0] !== 0x00) fail('unclaim_refused', null, 'UNCLAIM refused', { reply: r });
      if (this.store) await this.store.locked(() => this.store.unclaimed(this.name));
      this.onDisconnect();
      this.status = null;
      return true;
    }

    // ---- requests ----------------------------------------------------------------------------
    /** Payload bytes after [cmd_hi][cmd_lo] that fit one frame now. */
    payloadBudget() { return this.hasSession ? this.maxFrame - S.H2D_OVERHEAD : this.maxFrame - 2; }
    /**
     * Config chunk sizes: [00][41][total:2][chunk] then [00][42][chunk]. Fixed by the firmware,
     * not by the frame budget: a start payload under 202 B is a single-frame config and every
     * non-final chunk is exactly 200 B (Firmware_Unified shared/core/od_config_asm.c:33-44,
     * :102-106). A budget too small for that fails in request() as frame_too_long.
     */
    configChunkSizes() {
      return { first: 200, next: 200 };
    }
    /**
     * Send one command and return its reply frame (plaintext view). Sealed when a session is up
     * and the opcode is gated. Oversize refusals, either form, throw at once ('frame_too_long').
     */
    async request(frame, { timeoutMs = REPLY_TIMEOUT_MS, idempotent = false, expectReply = true } = {}) {
      const f = S.u8(frame);
      const cmd = (f[0] << 8) | f[1], lo = f[1];
      if (S.isPlaintextOpcode(cmd)) {
        if (f.length > this.maxFrame) fail('frame_too_long', 'frame_too_long', 'frame of ' + f.length + ' B');
        const r = await this._plainRequest(f, timeoutMs);
        if (!r && expectReply) fail('timeout', null, 'no reply to 0x' + cmd.toString(16));
        return r;
      }
      if (!this.hasSession) {
        if (this.status && (this.status.claimed || this.status.locked || this.status.checking)) {
          if (this.gatedWithoutSession >= MAX_GATED_WITHOUT_SESSION) fail('not_authorised', 'not_authorised', 'no session');
          this.gatedWithoutSession++;
        }
        if (f.length > this.maxFrame) fail('frame_too_long', 'frame_too_long', 'frame of ' + f.length + ' B');
        await this._send(f);
        if (!expectReply) return null;
        const r = await this._receive(isFrom(lo), timeoutMs);
        if (!r) fail(this.t.connected === false ? 'not_authorised' : 'timeout', this.t.connected === false ? 'not_authorised' : null, 'no reply');
        if (r.length === 3 && r[0] === 0x00 && r[2] === 0xfe) { this.feSeen++; fail('needs_session', 'not_authorised', 'the display needs a session (FE)'); }
        if (r.length === 3 && r[0] === 0xff && r[2] === 0xfe) fail('frame_too_long', 'frame_too_long', 'oversize refusal');
        if (r.length === 3 && r[0] === 0xff && r[2] === 0xfd) fail('claim_mode_refused', 'claim_mode_refused', 'refused in claim mode');
        if (r.length === 3 && r[0] === 0xff && r[2] === 0xfb) fail('quarantined', 'quarantined', 'refused: a claim failed less than 10 minutes ago');
        return r;
      }
      if (f.length - 2 + S.H2D_OVERHEAD > this.maxFrame) fail('frame_too_long', 'frame_too_long', 'sealed frame of ' + (f.length - 2 + S.H2D_OVERHEAD) + ' B');
      const sealed = await this.rl.seal(f);
      await this._send(sealed);
      if (!expectReply) return null;
      const los = new Set([lo]);
      for (;;) {
        const r = await this._receive(x => {
          const c = S.classifyInbound(x, { cmdLos: los });
          return c === 'sealed' || c === 'session_gone' && x[1] === lo || c === 'oversize' || c === 'hard_nack';
        }, timeoutMs);
        if (!r) fail(this.t.connected === false ? 'disconnected' : 'timeout', null, 'no reply to 0x' + cmd.toString(16));
        const c = S.classifyInbound(r, { cmdLos: los });
        if (c === 'oversize') fail('frame_too_long', 'frame_too_long', 'oversize refusal (plaintext form)');
        if (c === 'hard_nack') fail('hard_nack', null, 'the display refused 0x' + cmd.toString(16) + ' (plaintext NACK: it could not seal its reply)');
        if (c === 'session_gone') {
          const gone = this.sessionGone();
          if (idempotent && this.store) { await this.authenticate(); return this.request(f, { timeoutMs, idempotent: false }); }
          throw gone;
        }
        const o = await this.rl.open(r);
        if (!o.ok) {
          if (o.close) { this.onDisconnect(); fail('integrity', null, 'three bad records: closing'); }
          continue;
        }
        const pt = o.plaintext;
        const ref = S.parseRefusal(pt);
        if (ref && ref.cmdLo === lo) {
          if (ref.code === S.REFUSAL.OVERSIZE) fail('frame_too_long', 'frame_too_long', 'oversize refusal (sealed)');
          if (ref.code === S.REFUSAL.CLAIM_MODE) fail('claim_mode_refused', 'claim_mode_refused', 'refused in claim mode');
          fail('refused_' + ref.name.toLowerCase(), null, 'the display refused the record (' + ref.name + ')');
        }
        if (pt.length >= 2 && pt[1] === lo) return pt;
        // a sealed reply to something else (a late answer): keep waiting
      }
    }

    // ---- the filter for an existing command layer (ble-common.js) ----------------------------
    /**
     * Turn a plaintext command frame into what goes on the wire: sealed inside a session for a
     * gated opcode, as is otherwise. Size limits are enforced here, before anything is sent.
     */
    async sealOutgoing(frame) {
      const f = S.u8(frame);
      if (f.length < 2) return f;
      const cmd = (f[0] << 8) | f[1];
      if (S.isPlaintextOpcode(cmd) || !this.hasSession) {
        if (f.length > this.maxFrame) fail('frame_too_long', 'frame_too_long', 'frame of ' + f.length + ' B');
        if (!S.isPlaintextOpcode(cmd) && this.status && (this.status.claimed || this.status.locked || this.status.checking)) {
          if (this.gatedWithoutSession >= MAX_GATED_WITHOUT_SESSION) fail('not_authorised', 'not_authorised', 'no session');
          this.gatedWithoutSession++;
        }
        this._inflight.add(f[1]);
        return f;
      }
      if (f.length - 2 + S.H2D_OVERHEAD > this.maxFrame) fail('frame_too_long', 'frame_too_long', 'sealed frame of ' + (f.length - 2 + S.H2D_OVERHEAD) + ' B');
      this._inflight.add(f[1]);
      return this.rl.seal(f);
    }
    /**
     * One notification in. Returns {deliver: plaintext frame} for the command layer,
     * {drop: true}, or {error: Sec2SessionError, fatal} (abort what is in flight at once).
     */
    async openIncoming(frame) {
      const b = S.u8(frame);
      const los = this._inflight;
      if (!this.hasSession) {
        if (b.length === 3 && b[0] === 0x00 && b[2] === 0xfe) {
          this.feSeen++;
          return { error: new Sec2SessionError('needs_session', 'not_authorised', 'the display needs a session (FE)'), fatal: false, frame: b };
        }
        if (b.length === 3 && b[0] === 0xff && b[2] === 0xfe) return { error: new Sec2SessionError('frame_too_long', 'frame_too_long', 'oversize refusal'), fatal: true };
        if (b.length >= 1 && b[0] === 0xe5) return { drop: true };  // a sealed frame with no session: never trust it
        return { deliver: b };
      }
      const c = S.classifyInbound(b, { cmdLos: los });
      if (c === 'oversize') return { error: new Sec2SessionError('frame_too_long', 'frame_too_long', 'oversize refusal (plaintext form)'), fatal: true };
      // The frame goes on as well: a waiting command ends as "needs a login", not by its timeout.
      if (c === 'session_gone') return { error: this.sessionGone(), fatal: true, frame: b };
      // A hard NACK goes to the command layer as the NACK it is: it can only fail the command.
      if (c === 'plaintext' || c === 'sec_error' || c === 'hard_nack') return { deliver: b };
      if (c !== 'sealed') return { drop: true };
      const o = await this.rl.open(b);
      if (!o.ok) {
        if (o.close) { this.onDisconnect(); return { error: new Sec2SessionError('integrity', null, 'three bad records'), fatal: true, close: true }; }
        return { drop: true };
      }
      const ref = S.parseRefusal(o.plaintext);
      if (ref) {
        // STORE correlates dispatcher refusals separately from its application NACKs.
        if (ref.cmdLo === 0x58 && los.has(0x58)) return { deliver: o.plaintext };
        if (ref.code === S.REFUSAL.OVERSIZE) return { error: new Sec2SessionError('frame_too_long', 'frame_too_long', 'oversize refusal (sealed)'), fatal: true };
        if (ref.code === S.REFUSAL.CLAIM_MODE) return { error: new Sec2SessionError('claim_mode_refused', 'claim_mode_refused', 'refused in claim mode'), fatal: true };
        return { error: new Sec2SessionError('refused_' + ref.name.toLowerCase(), null, 'record refused (' + ref.name + ')'), fatal: true };
      }
      return { deliver: o.plaintext };
    }

    /** Full config read inside the session (or plaintext on an unclaimed device). */
    async readConfig({ timeoutMs = REPLY_TIMEOUT_MS } = {}) {
      const first = await this.request(Uint8Array.of(0x00, 0x40), { timeoutMs, idempotent: true });
      if (first[0] !== 0x00 || first.length < 6) fail('config_read_failed', null, 'config read refused');
      const total = first[4] | (first[5] << 8);
      const parts = [first.subarray(6)];
      let got = parts[0].length;
      while (got < total) {
        const r = await this._nextConfigChunk(timeoutMs);
        if (!r) fail('timeout', null, 'config read stalled at ' + got + '/' + total);
        parts.push(r.subarray(4)); got += r.length - 4;
      }
      return S.concat(...parts).subarray(0, total);
    }
    async _nextConfigChunk(timeoutMs) {
      for (;;) {
        const r = await this._receive(x => (this.hasSession ? x[0] === 0xe5 : isFrom(0x40)(x)), timeoutMs);
        if (!r) return null;
        if (!this.hasSession) return r;
        const o = await this.rl.open(r);
        if (o.ok && o.plaintext[1] === 0x40) return o.plaintext;
        if (!o.ok && o.close) { this.onDisconnect(); fail('integrity', null, 'three bad records'); }
      }
    }
    /**
     * Write a config. The client-side checks run first (secrets need a claimed device; a claimed
     * device takes only its own key or a zero key; the walk must end at the CRC).
     */
    async writeConfig(blob, { onProgress = null } = {}) {
      const b = S.u8(blob);
      const st = this.status;
      const chk = P.clientWriteCheck(b, { sec2: true, claimed: !!(st && st.claimed),
        kDev: this.key ? S.hexToBytes(this.key) : null, legacySecrets: !!(st && st.legacySecretsOpen) });
      if (!chk.ok) fail('refused_client_side', chk.textKey, 'not sent: ' + chk.textKey, { err: chk.err });
      const { first, next } = this.configChunkSizes();
      let r;
      if (b.length <= first) {
        r = await this.request(S.concat(Uint8Array.of(0x00, 0x41), b));
      } else {
        r = await this.request(S.concat(Uint8Array.of(0x00, 0x41), S.u16le(b.length), b.subarray(0, first)));
        let off = first;
        while (r[0] === 0x00 && off < b.length) {
          if (onProgress) onProgress(off, b.length);
          r = await this.request(S.concat(Uint8Array.of(0x00, 0x42), b.subarray(off, off + next)));
          off += next;
        }
      }
      if (r[0] !== 0x00) {
        const why = P.explainConfigNack(r) || { textKey: 'config_write_failed' };
        fail('config_nack', why.textKey, 'the display refused the config', { reply: r, busy: !!why.busy });
      }
      if (onProgress) onProgress(b.length, b.length);
      return true;
    }

    // ---- handshake plumbing ------------------------------------------------------------------
    /** HELLO: retry on BUSY with the spaced, budget-aware back-off (see HandshakeBudget). */
    async _handshakeWithBusy(cmdLo, sub, body, uid, op) {
      const b = this.budget;
      for (let i = 0; ; i++) {
        b.note(uid);
        try { return await this._handshake(cmdLo, sub, body, op); } catch (e) {
          const se = e instanceof S.Sec2Error ? e.err : null;
          if (se === S.SEC_ERR.RATE_LIMITED) b.forgetLast(uid);
          if (se !== S.SEC_ERR.BUSY || i >= BUSY_RETRIES || op.patient === false) throw e;
          if (b.used(uid) + 1 > RATE_RING - BUSY_RETRY_RESERVE) {
            this.log('display busy; not retrying, ' + b.used(uid) + ' of ' + RATE_RING + ' handshake starts used in the last 60 s', 'info');
            throw e;
          }
          const delay = BUSY_BACKOFF_MS[i];
          this.log('display busy (display pass); retrying in ' + delay / 1000 + ' s', 'info');
          await this.sleep(delay);
        }
      }
    }
    async _exchange(cmd, sub, body, op) {
      if (cmd === S.OP.AUTH && sub === S.AUTH_SUB.HELLO) await this.t.drain?.();
      const send = () => {
        op.check();
        if (this.t.connected === false) fail('disconnected');
        if (op.ticket && sub === 2) op.sent = true;
        return this._send(S.concat(0, cmd, sub, 0x80, body));
      };
      if (op.ticket && sub === 2) {
        // No await between the final eligibility check and the platform write.
        const { write } = await this.store.locked(() => {
          this.store.check(op.ticket);
          return { write: send() };
        });
        await write;
      } else await send();
      op.check();
      const remaining = op.selection?.remaining() ?? Infinity;
      const from = isFrom(cmd);
      const match = cmd === S.OP.AUTH ? f => from(f) && f[2] === sub : from;
      const fr = await this._receive(match, cmd === 0x5a ? remaining : Math.min(remaining, HANDSHAKE_TIMEOUT_MS));
      op.check();
      if (!fr) fail(this.t.connected === false ? 'disconnected' : 'timeout', null, 'No response');
      if (cmd === S.OP.CLAIM && sub === S.CLAIM_SUB.START && fr[0] === 0xff && fr.length === 2)
        fail('unsupported', 'claim_needs_update', 'Unsupported Bluetooth operation');
      if (fr[0] === 0xff && fr.length === 4 && fr[2] === sub) {
        // A verdict on the link or firmware, not on the key: never a Sec2Error, so no caller advances.
        if (fr[3] === S.SEC_ERR.UNSUPPORTED) fail('unsupported', 'secure_link_refused', 'Secure session refused');
        throw new S.Sec2Error(fr[3], sub);
      }
      if (fr[0] !== 0 || fr[3] !== 0x80) fail('handshake_malformed');
      if (cmd === 0x5a && fr[2] === 0x9f && fr.length === 6 && fr[4] === sub) throw new S.Sec2Error(fr[5], sub);
      return fr;
    }
    async _handshake(cmd, sub, body, op) {
      const fr = await this._exchange(cmd, sub, body, op);
      if (fr[2] !== sub || fr.length !== 4 + S.BODY_LEN.d2h[cmd][sub]) fail('handshake_malformed');
      return fr.slice(4);
    }
    async _plainRequest(frame, timeoutMs) {
      await this._send(frame);
      return this._receive(isFrom(frame[1]), timeoutMs);
    }
    /**
     * Did the device refuse us away? After FE_REFUSALS_CLOSE_LINK refusals the firmware closes the
     * link (BG22: 3 in a row), and the write error can arrive BEFORE the disconnect event (seen
     * with py-opendisplay on hardware, about 44 ms early). So any link error after 3 refusals
     * means "not authorised" even while the link still looks up; with fewer refusals the
     * disconnect must already be visible.
     */
    refusedAway() { return this.feSeen >= FE_REFUSALS_CLOSE_LINK || (this.feSeen > 0 && this.t.connected === false); }
    notAuthorisedError(cause) {
      return new Sec2SessionError('not_authorised', 'not_authorised', 'the display closed the link after refusing commands that need a key', { cause });
    }
    async _send(frame) {
      try { await this.t.send(frame); } catch (e) {
        const away = this.refusedAway();
        this.onDisconnect();
        if (away) throw this.notAuthorisedError(e);
        throw new Sec2SessionError('disconnected', null, 'link lost', { cause: e });
      }
    }
    async _receive(match, timeoutMs) { return this.t.receive(match, timeoutMs); }
  }

  /** "Secrets need a key": refuse a config with WiFi/FindMy secrets for an unclaimed SEC2 device before sending. */
  function secretsNeedKey(blob, { sec2, claimed }) {
    const c = P.clientWriteCheck(S.u8(blob), { sec2, claimed });
    return !c.ok && c.textKey === 'secrets_need_key';
  }

  return { Selection, FE_REFUSALS_CLOSE_LINK, HandshakeBudget, HANDSHAKE_BUDGET, BUSY_BACKOFF_MS, RATE_RING, RATE_WINDOW_MS, BUSY_RETRY_RESERVE, Sec2Session, Sec2SessionError, secretsNeedKey, frameLimit, DEFAULT_MAX_FRAME, MAX_GATED_WITHOUT_SESSION, BUSY_RETRIES };
});
