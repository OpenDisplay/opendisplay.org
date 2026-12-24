// Browser key store for SEC2 devices (SECURITY_V2 § 8.8 key retention, § 10.5 rotation).
//
// Per device (by advertised name, e.g. "OD1A2B3C"; the uid is recorded once known):
//   confirmed   the key that last completed an authenticated handshake (or null)
//   candidates  keys that might work: typed by the user, from a ?key= link, from the 2.x key
//               store, a new key staged before FINISH / ROTATE_CONFIRM
//   sec2        pinned: this device was seen speaking SEC2; never talk v1 to it again
//   displaySeen the device reported a working panel once (a later "no panel" claim is suspicious)
//   noRotate    the owner's opt-out for rotating a migrated 2.x key, for this device
// and, for every device, the persistent setting "Do not replace keys carried over from firmware
// 2.x" (noRotateAll, its own storage entry; settable before any device was connected).
//
// Rules:
//   - A key is removed ONLY by an explicit user action (forget) or after another key has
//     completed an authenticated handshake for the same device (promote). A refusal, silence
//     or any unauthenticated reply never removes a key.
//   - stage() writes a new key and reads it back BEFORE the caller lets it become the device's
//     only key. If the store cannot hold it, stage() throws Sec2StorageError and the caller
//     must not send FINISH / ROTATE_CONFIRM.
//   - The pass cursor survives the per-connection HELLO limit.
//
// The storage backend is injectable (localStorage in the browser, a Map in tests).
// UMD: module.exports under node, window.OpenDisplayKeyStore in the browser.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.OpenDisplayKeyStore = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const STORE_KEY = 'opendisplay.sec2.devices';
  const NO_ROTATE_KEY = 'opendisplay.sec2.noRotateLegacy';   // the global opt-out ('1' = on)
  const V1_STORE_KEY = 'opendisplay.deviceKeys';   // the toolbox's 2.x key store (name -> hex)
  const FORMAT = 1;
  const MAX_TRY = 3;
  const RE_KEY = /^[0-9a-f]{32}$/;

  class Sec2StorageError extends Error {
    constructor(message) { super(message); this.name = 'Sec2StorageError'; this.textKey = 'storage_not_durable'; }
  }

  function normKey(k) {
    if (k instanceof Uint8Array) k = Array.from(k, b => b.toString(16).padStart(2, '0')).join('');
    const s = String(k == null ? '' : k).replace(/[\s:-]/g, '').toLowerCase();
    return RE_KEY.test(s) ? s : null;
  }
  const afterLabel = text => String(text || '').replace(/^.*key:/is, '');   // 'Key: ab12' -> ' ab12'
  /** The key in a text somebody typed or pasted: the key alone, or a longer text with it (a key backup: its first key). Else null. */
  function keyFromText(text) {
    const m = /(?:^|[^0-9a-z])(?:0x)?((?:[0-9a-f]{2}[\s:-]*){15}[0-9a-f]{2})(?![0-9a-z])/i.exec(String(text || ''));
    return normKey(m && m[1]) || normKey(afterLabel(text));
  }
  /** What to tell the user about a text without a key; '' when it has one. */
  function keyProblem(text) {
    if (keyFromText(text)) return '';
    const typed = afterLabel(text).replace(/[\s:-]/g, '').replace(/^0x/i, '');
    const wrong = /[^0-9a-f]/iu.exec(typed);
    return 'A key has 32 characters (0-9, a-f).' + (wrong ? ' “' + wrong[0] + '” is not one of them.' : typed ? ' This one has ' + typed.length + '.' : '');
  }
  function normName(n) { const s = String(n == null ? '' : n).trim(); return s || null; }

  /** A Map-backed storage with the localStorage interface (tests, and the fallback when localStorage throws). */
  function memoryStorage() {
    const m = new Map();
    return { getItem: k => (m.has(k) ? m.get(k) : null), setItem: (k, v) => { m.set(k, String(v)); },
      removeItem: k => { m.delete(k); }, _map: m };
  }

  class KeyStore {
    /**
     * @param {{storage?:object, now?:function, persisted?:function}} o
     *   storage    localStorage-like; omitted -> globalThis.localStorage
     *   persisted  async () => boolean, navigator.storage.persisted() in the browser
     */
    constructor({ storage = null, now = () => Date.now(), persisted = null, persist = null } = {}) {
      this.alias = new Map();
      this.storage = storage || (typeof localStorage !== 'undefined' ? localStorage : null);
      this.now = now;
      this._persisted = persisted;
      this._persist = persist;
    }

    /**
     * The stored document, and whether a stored value exists that this code cannot read
     * (corrupt JSON, or another `format`, e.g. written by a newer version of the site).
     */
    _load() {
      let raw = null;
      try { raw = this.storage ? this.storage.getItem(STORE_KEY) : null; } catch (e) { return { d: { devices: {} }, unreadable: true }; }
      if (raw == null || raw === '') return { d: { format: FORMAT, devices: {} }, unreadable: false };
      try {
        const d = JSON.parse(raw);
        if (d && d.format === FORMAT && d.devices && typeof d.devices === 'object') return { d, unreadable: false };
      } catch (e) { /* fall through */ }
      return { d: { format: FORMAT, devices: {} }, unreadable: true };
    }
    /** Reads see an unreadable store as empty; writes refuse it (see _writable()). */
    _read() { return this._load().d; }
    /**
     * The document to modify. An unreadable store is NEVER replaced: it may hold the only copy
     * of other displays' keys. The caller gets Sec2StorageError and nothing is written.
     */
    _writable() {
      const { d, unreadable } = this._load();
      if (unreadable) throw new Sec2StorageError('the stored keys cannot be read (damaged, or saved by a newer version of this site); nothing was overwritten');
      return d;
    }
    /** True when a stored key document exists that this version cannot read. */
    unreadable() { return this._load().unreadable; }
    /**
     * Explicit user action only: keep the unreadable document under a backup entry (read back
     * first), then start an empty store. Returns the raw text (for a download), or null when
     * there was nothing unreadable. Throws Sec2StorageError when the copy cannot be stored.
     */
    quarantine() {
      if (!this.unreadable()) return null;
      const raw = this.storage.getItem(STORE_KEY);
      const backup = STORE_KEY + '.unreadable.' + this.now();
      this.storage.setItem(backup, raw);
      if (this.storage.getItem(backup) !== raw) throw new Sec2StorageError('the backup copy did not read back');
      this.storage.removeItem(STORE_KEY);
      return raw;
    }
    _write(d) {
      if (!this.storage) throw new Sec2StorageError('no storage');
      const s = JSON.stringify(d);
      this.storage.setItem(STORE_KEY, s);
      if (this.storage.getItem(STORE_KEY) !== s) throw new Sec2StorageError('read-back mismatch');
    }
    _update(name, fn) {
      const n = this.alias.get(name) || normName(name);
      if (!n) throw new TypeError('device name required');
      const d = this._writable();
      const rec = Object.hasOwn(d.devices, n) ? d.devices[n] : { name: n, uid: null, confirmed: null, candidates: [], sec2: false, displaySeen: false, noRotate: false };
      const out = fn(rec) || rec;
      out.revision = (rec.revision || 0) + 1;
      Object.defineProperty(d.devices, n, { value: out, enumerable: true, writable: true, configurable: true });
      this._write(d);
      return out;
    }

    /** Can this browser keep a key? Writes, reads back and removes a probe. */
    durable() {
      try {
        if (!this.storage) return false;
        const probe = STORE_KEY + '.probe';
        const v = 'p' + this.now();
        this.storage.setItem(probe, v);
        const ok = this.storage.getItem(probe) === v;
        this.storage.removeItem(probe);
        return ok;
      } catch (e) { return false; }
    }
    /** navigator.storage.persisted(): false means the browser may evict the store; offer a key download first. */
    async persisted() {
      try { return this._persisted ? !!(await this._persisted()) : false; } catch (e) { return false; }
    }

    /** navigator.storage.persist(): ask the browser to keep the store. True when it now is persistent. */
    async requestPersist() {
      try { return this._persist ? !!(await this._persist()) : false; } catch (e) { return false; }
    }
    /**
     * May a one-way key step run WITHOUT asking (the automatic rotation)? Only when the store is
     * writable AND the browser keeps it (persisted, or persistence granted now). A private window
     * or a store the browser may evict gives false: the rotation is then skipped and reported.
     */
    async keepsKeys() {
      if (!this.durable()) return false;
      return (await this.persisted()) || (await this.requestPersist());
    }

    // One localStorage document covers every UID. Serialize the entire read/modify/write.
    async locked(fn) {
      if (typeof window === 'undefined') return fn();
      if (!navigator.locks) throw new Sec2StorageError('Cross-tab locking unavailable');
      return navigator.locks.request(STORE_KEY, fn);
    }

    // Keep the original format-1 entries. A name collision gets a separate index.
    bind(name, uid) {
      if (!/^[0-9a-f]{16}$/.test(uid)) throw new Sec2StorageError('Invalid display identity');
      const { devices } = this._writable();
      const existing = Object.keys(devices).find(k => devices[k].uid === uid);
      const index = existing || (devices[name]?.uid && devices[name].uid !== uid ? '@' + uid : name);
      this.alias.set(name, index);
      if (!devices[index]?.sec2 || devices[index].uid !== uid) this.pin(name, uid);
    }

    // Called under locked(). IDs, unlike array offsets, survive newer arrivals.
    pending(name, uid, id, key, deviceId) {
      const expected = this.deviceUid(deviceId);
      if (expected && expected !== uid) throw new Sec2StorageError('Display identity changed');
      this.bind(name, uid);
      const r = this._update(name, rec => {
        if (!/^[0-9a-f]{56}$/.test(id) || rec.candidates.some(c => c.id === id)) throw new Sec2StorageError('Invalid challenge identity');
        if (deviceId) rec.deviceIds = [...new Set([...(rec.deviceIds || []), deviceId])];
        rec.candidates.unshift({ key, id, source: 'pending-claim', added: this.now() });
      });
      return { name, uid, id, key, revision: r.revision };
    }

    recovery(name, uid, restart = false) {
      this.bind(name, uid);
      let r = this.get(name);
      if (!r.confirmed && !r.candidates.length) return null;
      if (!r.pass || (restart && r.pass.cursor === r.pass.ids.length)) {
        r = this._update(name, rec => {
          for (const c of rec.candidates) c.id ||= c.transaction || crypto.randomUUID();
          if (new Set(rec.candidates.map(c => c.id)).size !== rec.candidates.length)
            throw new Sec2StorageError('Duplicate credential identity');
          rec.pass = { ids: [...(rec.confirmed ? ['active'] : []), ...rec.candidates.map(c => c.id)], cursor: 0 };
        });
      }
      const id = r.pass.ids[r.pass.cursor];
      if (!id) return { exhausted: true };
      const key = id === 'active' ? r.confirmed : r.candidates.find(c => c.id === id)?.key;
      if (!normKey(key)) throw new Sec2StorageError('Saved credential missing');
      return { name, uid, id, key, revision: r.revision };
    }

    check(ticket) {
      const { name, uid, id, key, revision } = ticket;
      const r = this.get(name);
      if (r?.uid !== uid || r.revision !== revision ||
          (id === 'active' ? r.confirmed : r.candidates.find(c => c.id === id)?.key) !== key)
        throw new Sec2StorageError('Saved credentials changed');
    }

    deviceUid(deviceId) {
      if (!deviceId) return null;
      return Object.values(this._writable().devices).find(r => r.deviceIds?.includes(deviceId))?.uid;
    }

    settle(ticket, action, deviceId) {
      this.check(ticket);
      const { name, id, key } = ticket;
      this._update(name, r => {
        if (action === 'advance') {
          if (r.pass?.ids[r.pass.cursor] !== id) throw new Sec2StorageError('Recovery changed');
          r.pass.cursor++;
        } else {
          if (action === 'verified') {
            if (deviceId) {
              const uid = this.deviceUid(deviceId);
              if (uid && uid !== ticket.uid) throw new Sec2StorageError('Display identity changed');
              r.deviceIds = [...new Set([...(r.deviceIds || []), deviceId])];
            }
            r.confirmed = key;
            r.confirmedAt = this.now();
            delete r.pass;
          } else if (action !== 'unsent' || id === 'active' || r.pass?.ids.includes(id)) {
            throw new Sec2StorageError('Credential in use');
          }
          r.candidates = r.candidates.filter(c => c.id !== id);
        }
      });
    }

    get(name) {
      const n = this.alias.get(name) || normName(name);
      const devices = this._read().devices;
      const rec = n && Object.hasOwn(devices, n) ? devices[n] : null;
      return rec ? JSON.parse(JSON.stringify(rec)) : null;
    }
    names() { return Object.keys(this._read().devices); }

    /**
     * Add a key that might work. Returns false (and stores nothing) for an invalid key.
     * A key the user just typed or opened a link with ('user', 'link') goes to the FRONT, and
     * moves there when it is already a candidate: keysToTry() tries at most three, so a fresh
     * key appended behind older wrong ones would never be sent. Other sources are appended.
     */
    addCandidate(name, key, source = 'user') {
      const k = normKey(key);
      if (!k) return false;
      const src = String(source);
      const front = src === 'user' || src === 'link';
      this._update(name, rec => {
        if (rec.confirmed === k) return rec;
        const i = rec.candidates.findIndex(c => c.key === k);
        if (i >= 0 && !front) return rec;
        const entry = i >= 0 ? rec.candidates.splice(i, 1)[0] : { key: k, source: src, added: this.now() };
        if (front) rec.candidates.unshift(entry); else rec.candidates.push(entry);
        return rec;
      });
      return true;
    }
    /**
     * Store a key that is about to become the device's only key (claim, rotation), and prove it
     * is stored. Throws Sec2StorageError when it is not: the caller must then abort.
     */
    stage(name, key, kind) {
      const k = normKey(key);
      if (!k) throw new TypeError('invalid key');
      if (!this.durable()) throw new Sec2StorageError('storage is not writable');
      this._update(name, rec => {
        rec.candidates = rec.candidates.filter(c => c.key !== k);
        rec.candidates.unshift({ key: k, source: 'pending-' + (kind || 'key'), added: this.now() });
        return rec;
      });
      const back = this.get(name);
      if (!back || !back.candidates.some(c => c.key === k)) throw new Sec2StorageError('the staged key did not read back');
      return true;
    }
    /** Import an already verified credential. Live handshakes use settle with a revision. */
    promote(name, key, { uid = null } = {}) {
      const k = normKey(key);
      if (!k) throw new TypeError('invalid key');
      return this._update(name, rec => {
        if (rec.uid && uid && rec.uid !== uid) throw new Sec2StorageError('Display identity changed');
        rec.confirmed = k;
        rec.candidates = rec.candidates.filter(c => c.id || c.key !== k);
        delete rec.pass;
        rec.sec2 = true;
        if (uid) rec.uid = String(uid);
        rec.confirmedAt = this.now();
        return rec;
      });
    }
    /** All keys, in backup order. Recovery freezes IDs separately. */
    keysToTry(name) {
      const rec = this.get(name);
      if (!rec) return [];
      const out = [];
      if (rec.confirmed) out.push(rec.confirmed);
      for (const c of rec.candidates) if (!out.includes(c.key)) out.push(c.key);
      return out;
    }
    hasAnyKey(name) { return this.keysToTry(name).length > 0; }

    pin(name, uid) {
      return this._update(name, rec => {
        if (rec.uid && uid && rec.uid !== uid) throw new Sec2StorageError('Display identity changed');
        rec.sec2 = true;
        if (uid) rec.uid = String(uid);
      });
    }
    isPinned(name) { const r = this.get(name); return !!(r && r.sec2); }
    /**
     * Explicit user action only: the user confirmed that this display runs firmware 2.x now
     * (sec2-downgrade.js). It is no longer held to SEC2; its stored keys stay. A later SEC2
     * session pins it again.
     */
    unpin(name) {
      if (!this.isPinned(name)) return false;
      return this._update(name, rec => { rec.sec2 = false; return rec; });
    }
    setDisplaySeen(name) { return this._update(name, rec => { rec.displaySeen = true; return rec; }); }
    displaySeen(name) { const r = this.get(name); return !!(r && r.displaySeen); }
    setNoRotate(name, on) { return this._update(name, rec => { rec.noRotate = !!on; return rec; }); }
    noRotate(name) { const r = this.get(name); return !!(r && r.noRotate); }
    /** The persistent setting for every device. Throws Sec2StorageError when it cannot be stored. */
    setNoRotateAll(on) {
      if (!this.storage) throw new Sec2StorageError('no storage');
      if (on) this.storage.setItem(NO_ROTATE_KEY, '1'); else this.storage.removeItem(NO_ROTATE_KEY);
      if (this.noRotateAll() !== !!on) throw new Sec2StorageError('read-back mismatch');
    }
    noRotateAll() { try { return !!(this.storage && this.storage.getItem(NO_ROTATE_KEY) === '1'); } catch (e) { return false; } }
    /** The effective opt-out for this device: the global setting or the per-device choice. */
    noRotateFor(name) { return this.noRotateAll() || this.noRotate(name); }

    /**
     * ROTATE_CONFIRM's sealed ACK arrived: `newKey` is the device's key now but has not opened a
     * session yet. The old confirmed key becomes a candidate ('pre-rotation') AFTER the new one;
     * nothing is dropped until the new key authenticates (promote()).
     */
    demote(name, newKey) {
      const k = normKey(newKey);
      if (!k) throw new TypeError('invalid key');
      return this._update(name, rec => {
        const staged = rec.candidates.find(c => c.key === k) || { key: k, source: 'pending-rotate', added: this.now() };
        const others = rec.candidates.filter(c => c !== staged);
        const old = rec.confirmed && rec.confirmed !== k
          ? [{ key: rec.confirmed, source: 'pre-rotation', added: this.now(), id: crypto.randomUUID() }] : [];
        // Another tab can freeze a pass between staging and the sealed ACK.
        // Preserve its order and cursor as the active credential moves.
        if (rec.pass && rec.pass.ids.includes('active')) {
          const moved = old[0] || staged;
          moved.id ||= crypto.randomUUID();
          rec.pass.ids = rec.pass.ids.map(id => id === 'active' ? moved.id : id);
        }
        rec.confirmed = null;
        rec.candidates = [staged, ...old, ...others];
        return rec;
      });
    }

    /**
     * Explicit user action only. Keeps the SEC2 pin unless `unpin` (a pinned device must not be
     * spoken to with v1 just because its key was forgotten).
     */
    forget(name, { unpin = false } = {}) {
      const n = this.alias.get(name) || normName(name);
      if (!n) return;
      const d = this._writable();
      if (!Object.hasOwn(d.devices, n)) return;
      const rec = d.devices[n];
      if (!rec) return;
      if (unpin) delete d.devices[n];
      else { rec.confirmed = null; rec.candidates = []; delete rec.pass; }
      this._write(d);
    }
    /** After an authenticated UNCLAIM: the keys are dead, the device stays pinned. */
    unclaimed(name) { this.forget(name); }

    /**
     * The 2.x store's key for this name, as a candidate (a migrated 2.x device keeps its v1 key
     * as K_dev until it rotates, § 10.5). The 2.x store is left untouched.
     */
    importV1(name) {
      try {
        const raw = this.storage && this.storage.getItem(V1_STORE_KEY);
        const map = raw ? JSON.parse(raw) : {};
        const k = map && normKey(map[normName(name)]);
        return k ? this.addCandidate(name, k, 'v1-store') : false;
      } catch (e) { return false; }
    }

    /** A text file the user can keep (the download offered when persisted() is false). */
    exportText(name) {
      const rec = this.get(name);
      if (!rec) return null;
      const keys = this.keysToTry(name);
      return ['OpenDisplay key backup', 'Device: ' + rec.name, ...(rec.uid ? ['Device id: ' + rec.uid] : []),
        ...keys.map((k, i) => (i === 0 && rec.confirmed ? 'Key: ' : 'Possible key: ') + k),
        'Anyone with this key can control the display and read its WiFi password.', ''].join('\n');
    }
  }

  /**
   * The display that the key in a link is for: the one that the link names (?filter=, ?device= or ?prefix=; the
   * default filter OD is no name), else the first one connected. It is kept by its Bluetooth id: the browser may
   * not know a name. `name` is null when the link names several.
   */
  function linkDisplay(search) {
    const q = new URLSearchParams(search || '');
    const named = (q.get('filter') || q.get('device') || q.get('prefix') || '').trim().replace(/^OD$/i, '');
    const name = named.includes(',') ? null : named;
    let id = null;
    return { name, is(device) {
      if (!device) return false;
      if (id === null && name !== null && (device.name || '').startsWith(name)) id = device.id;
      return device.id === id;
    } };
  }

  return { KeyStore, Sec2StorageError, linkDisplay, memoryStorage, normKey, keyFromText, keyProblem, STORE_KEY, V1_STORE_KEY, NO_ROTATE_KEY, MAX_TRY };
});
