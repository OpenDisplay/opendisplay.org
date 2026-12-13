// Toolbox glue for SEC2 (firmware 3.0 security) and the one setup wizard. Loaded after
// toolbox-v3.js; needs od-sec2.js, od-sec2-policy.js, od-keystore.js, od-sec2-session.js,
// ble-sec2.js, od-texts.js, od-wizard.js and od-setup-url.js.
//
// What it changes on the page:
//   - every connect: READ the version, probe SEC_STATUS, pin SEC2 devices, open a session with a
//     stored key (asking for one if none works), rotate a migrated 2.x key AUTOMATICALLY unless
//     the setting "Do not replace keys carried over from firmware 2.x" (next to the scan
//     filter, usable before connecting) or the device's own opt-out is on. No prompt; one
//     non-blocking notice afterwards with "Back up this key". Without a store the browser keeps
//     (private window, eviction allowed) the rotation is skipped and reported, never attempted;
//   - unclaimed devices: the wizard (claim with the typed code, or use without a key). A device
//     in claim mode is claimed only when the page wants a key (the "Protect with an encryption
//     key" switch, or WiFi; tbWantsKey()); the claimed key is handed to the page (tbOnClaimed)
//     for the done screen. The key is never taken from 0x27: a key typed into 0x27 on an
//     unclaimed device is left out of the write, the claim makes the real one;
//   - config writes: secrets refused client-side on an unclaimed device (or written after the
//     claim), confirmations for SHOW_KEY_ON_SCREEN and "no recovery", NACKs explained;
//   - ?key= in the address bar is taken and removed; no generated link carries a key;
//   - a Security dialog: claim, rotate, unclaim, forget, show the key (as text, with Copy and
//     Download: iOS browsers such as Bluefy ignore file downloads), the rotation opt-out.
// Texts come from od-texts.js only.
/* global bleLib, addLog, tbFlash, toolboxDeviceName, ensureAuthenticatedOnConnect:writable,
   ensureAuthenticatedOnDemand:writable, getEncryptionKeyFromUrl:writable, tbSavedKey, tbAskForKey,
   tbWantsKey, tbOnClaimed */
'use strict';

(function (root) {
  const S = root.OpenDisplaySec2, P = root.OpenDisplaySec2Policy, KS = root.OpenDisplayKeyStore;
  const T = root.OpenDisplayTexts, W = root.OpenDisplayWizard, U = root.OpenDisplaySetupUrl;
  const L = root.OpenDisplaySec2Link;
  if (!S || !P || !KS || !T || !W || !L) return;
  const txt = (k, v) => T.text(k, v);

  // ---- key store ------------------------------------------------------------------------
  let store = null;
  function keyStore() {
    if (store) return store;
    let storage = null;
    try { storage = root.localStorage; storage.getItem('x'); } catch (e) { storage = null; }
    const ns = root.navigator && root.navigator.storage;
    store = new KS.KeyStore({ storage,
      persisted: () => (ns && ns.persisted ? ns.persisted() : Promise.resolve(false)),
      persist: () => (ns && ns.persist ? ns.persist() : Promise.resolve(false)) });
    return store;
  }

  // ---- ?key= : accept it, then remove it from the address bar -----------------------------
  const KEY_PARAMS = ['key', 'k', 'enc', 'encryption_key', 'encryptionKey', 'password', 'pw'];
  /**
   * Take a key from the query (the names getEncryptionKeyFromUrl() accepts) and return the URL
   * without it. `k` is ignored when the query is a setup URL (f=…): there it is the kind.
   * @returns {{key:string|null, url:string|null}} url = the cleaned href, or null when unchanged
   */
  function takeKeyFromUrl(href) {
    let u;
    try { u = new URL(href); } catch (e) { return { key: null, url: null }; }
    const isSetup = u.searchParams.has('f');
    let key = null, changed = false;
    for (const name of KEY_PARAMS) {
      if (name === 'k' && isSetup) continue;
      if (!u.searchParams.has(name)) continue;
      const v = KS.normKey(u.searchParams.get(name));
      if (v && !key) key = v;
      if (v) { u.searchParams.delete(name); changed = true; }
    }
    return { key, url: changed ? u.toString() : null };
  }
  let linkKey = null;
  function captureUrlKey() {
    if (!root.location || !root.history) return;
    const r = takeKeyFromUrl(root.location.href);
    if (r.key) {
      linkKey = r.key;
      try { root.history.replaceState(root.history.state, '', r.url); } catch (e) { /* file:// */ }
      if (typeof addLog === 'function') addLog(txt('key_from_link'), 'info');
    }
  }
  // The old reader looked at the address bar on every connect; it now gets the captured key.
  const origUrlKey = typeof getEncryptionKeyFromUrl === 'function' ? getEncryptionKeyFromUrl : () => null;
  root.getEncryptionKeyFromUrl = function () { return linkKey || origUrlKey(); };

  // ---- setup entry (from /l/ or after the flasher) ---------------------------------------
  /** ?setup=OD1A2B3C&kind=reset (written by /l/; never a key). */
  function setupParams(search) {
    const q = new URLSearchParams(search || '');
    const name = q.get('setup');
    if (!name || !/^OD[0-9A-F]{6}$/.test(name)) return null;
    return { name, kind: q.get('kind') === 'reset' ? 'reset' : 'setup', newer: q.get('newer') === '1' };
  }

  // ---- dialog ------------------------------------------------------------------------------
  /**
   * One modal, built with textContent only. Resolves the id of the button pressed (or the
   * typed value for `input`), null on cancel.
   */
  function ask({ title, lines = [], input = null, buttons = [{ id: 'ok', label: 'OK', primary: true }], checkbox = null, code = null }) {
    const doc = root.document;
    const dlg = doc.createElement('dialog');
    dlg.className = 'tb-dialog';
    const form = doc.createElement('form');
    form.method = 'dialog';
    const head = doc.createElement('div'); head.className = 'bt-card__head';
    const h = doc.createElement('h2'); h.textContent = title; head.appendChild(h);
    for (const l of [].concat(lines)) { const p = doc.createElement('p'); p.textContent = l; head.appendChild(p); }
    form.appendChild(head);
    if (code != null) {
      // Selectable text: the one way to get a key out on browsers that ignore downloads.
      const pre = doc.createElement('pre'); pre.className = 'tb-mono tb-dialog__code'; pre.textContent = code;
      form.appendChild(pre);
    }
    let inp = null, cb = null;
    if (input) {
      const lab = doc.createElement('label'); lab.className = 'tb-dialog__field'; lab.textContent = input.label || '';
      inp = doc.createElement('input'); inp.type = 'text'; inp.autocomplete = 'off'; inp.className = 'tb-mono';
      if (input.inputmode) inp.setAttribute('inputmode', input.inputmode);
      if (input.placeholder) inp.placeholder = input.placeholder;
      lab.appendChild(inp); form.appendChild(lab);
    }
    if (checkbox) {
      const lab = doc.createElement('label'); lab.className = 'tb-switch';
      cb = doc.createElement('input'); cb.type = 'checkbox'; cb.checked = !!checkbox.checked;
      const sp = doc.createElement('span'); sp.textContent = checkbox.label;
      lab.appendChild(cb); lab.appendChild(sp); form.appendChild(lab);
    }
    const acts = doc.createElement('div'); acts.className = 'tb-actions';
    form.appendChild(acts);
    dlg.appendChild(form);
    (doc.body || doc.documentElement).appendChild(dlg);
    return new Promise(resolve => {
      const done = v => { try { dlg.close(); } catch (e) { /* closed */ } dlg.remove(); resolve(v); };
      for (const b of buttons) {
        const el = doc.createElement('button');
        el.type = 'button';
        el.className = 'bt-btn ' + (b.primary ? 'bt-btn--primary' : 'bt-btn--outline');
        el.textContent = b.label;
        el.dataset.id = b.id;
        // A button with run() acts and keeps the dialog open (Copy, Download).
        if (b.run) { el.onclick = () => b.run(el); acts.appendChild(el); continue; }
        el.onclick = () => done(b.id === 'cancel' ? null : (inp && b.primary ? { id: b.id, value: inp.value, checked: cb ? cb.checked : null } : (cb ? { id: b.id, checked: cb.checked } : b.id)));
        acts.appendChild(el);
      }
      dlg.oncancel = e => { if (e && e.preventDefault) e.preventDefault(); done(null); };
      dlg.showModal();
      if (inp && inp.focus) inp.focus();
    });
  }
  const CANCEL = { id: 'cancel', label: 'Cancel' };

  // ---- the link per connection -------------------------------------------------------------
  let link = null;
  let lastStored = null;   // the config last read or written on this device (for the confirmations)
  let pendingSecrets = null;
  // The user is holding this display's button: claim it when it reconnects in claim mode.
  // {name, until}; the display restarts within seconds, so a stale one is ignored.
  let holdClaim = null;
  const HOLD_CLAIM_MS = 120000;
  function holdClaimFor(name) { return !!(holdClaim && holdClaim.name === name && Date.now() < holdClaim.until); }
  function deviceName() { return typeof toolboxDeviceName === 'function' ? toolboxDeviceName() : ''; }
  function attachLink() {
    const name = deviceName();
    if (link && link.session.name === name && bleLib.sec2Link === link) return link;
    link = new L.Sec2Link(bleLib, { keyStore: keyStore(), name,
      onError: (e, o) => { bleLib._onSec2Error(e, o); if (e.textKey) tbFlash(txt(e.textKey)); } });
    bleLib.attachSec2(link);
    return link;
  }
  function detachLink() { if (bleLib && bleLib.sec2Link) bleLib.attachSec2(null); link = null; }

  /** Ask for a key and add it as a candidate. False on cancel. */
  async function askForKey(again) {
    const name = deviceName();
    const v = await ask({ title: 'This display is claimed', lines: [again ? txt('not_authorised') : 'Enter its key to continue.'],
      input: { label: 'Key', placeholder: '32 hex characters' }, buttons: [CANCEL, { id: 'ok', label: 'Unlock', primary: true }] });
    if (!v || !KS.normKey(v.value)) return false;
    keyStore().addCandidate(name, v.value, 'user');
    return true;
  }

  /** Offer a key download when the browser may evict the store. True = go on. */
  async function beforeOnlyKey({ kind, keyHex, persisted }) {
    if (persisted) return true;
    const a = await ask({ title: kind === 'rotate' ? 'Replace the key' : 'Claim this display', lines: [txt('storage_not_persisted')],
      buttons: [CANCEL, { id: 'skip', label: 'Continue without' }, { id: 'dl', label: 'Back up the key', primary: true }] });
    if (!a) return false;
    if (a === 'dl') await showKey(deviceName(), keyHex);
    return true;
  }
  /** The backup text for one key, or the store's export for `name` when keyHex is null. */
  function keyText(name, keyHex) {
    return keyHex ? ['OpenDisplay key backup', 'Device: ' + name, 'Key: ' + keyHex,
      'Anyone with this key can control the display and read its WiFi password.', ''].join('\n') : keyStore().exportText(name);
  }
  /**
   * The key as text with Copy and Download. Text first: iOS browsers (Bluefy) silently ignore a
   * file download, so a download-only button left no way to get the key out there.
   */
  async function showKey(name, keyHex) {
    const text = keyText(name, keyHex);
    if (!text) return;
    const flashBtn = (el, label, back) => { el.textContent = label; setTimeout(() => { el.textContent = back; }, 2000); };
    await ask({ title: 'Back up the key', code: text,
      lines: ['Keep a copy somewhere safe: you need the key to connect from another browser or device.'],
      buttons: [
        { id: 'copy', label: 'Copy', run: el => {
          const c = root.navigator && root.navigator.clipboard;
          if (!c || !c.writeText) { flashBtn(el, 'Select the text to copy it', 'Copy'); return; }
          c.writeText(text).then(() => flashBtn(el, 'Copied', 'Copy'), () => flashBtn(el, 'Select the text to copy it', 'Copy'));
        } },
        { id: 'download', label: 'Download', run: () => downloadKey(name, keyHex) },
        { id: 'ok', label: 'Done', primary: true }] });
  }
  function downloadKey(name, keyHex) {
    const text = keyText(name, keyHex);
    if (!text) return;
    try {
      const blob = new root.Blob([text], { type: 'text/plain' });
      const a = root.document.createElement('a');
      a.href = root.URL.createObjectURL(blob);
      a.download = 'opendisplay-key-' + String(name).replace(/[^A-Za-z0-9_-]/g, '') + '.txt';
      a.click();
      setTimeout(() => root.URL.revokeObjectURL(a.href), 1000);
    } catch (e) { addLog('Key download failed: ' + e.message, 'error'); }
  }

  // ---- connect --------------------------------------------------------------------------
  /**
   * Runs first on every connect. Returns 'sec2' when this module handled security, 'v1' to let
   * the 2.x path run.
   */
  /**
   * M1: the stored keys cannot be read (damaged, or saved by a newer version of this site). The
   * key store refuses to overwrite them; only the owner may set them aside, with a copy kept.
   */
  async function resolveUnreadableStore() {
    const s = keyStore();
    if (!s.unreadable || !s.unreadable()) return true;
    const a = await ask({ title: 'Saved keys can\u2019t be read',
      lines: ['This browser has saved display keys that this page can\u2019t read. They may be damaged, or saved by a newer version of this site (try reloading the page first).',
        'Nothing is changed unless you choose to start a new key list. The old one is kept as a copy and downloaded.'],
      buttons: [CANCEL, { id: 'reset', label: 'Keep a copy and start a new list', primary: true }] });
    if (a !== 'reset') return false;
    try {
      const raw = s.quarantine();
      if (raw) downloadText('opendisplay-keys-unreadable.txt', raw);
      return true;
    } catch (e) { tbFlash(e.message); return false; }
  }
  function downloadText(name, text) {
    const doc = root.document;
    if (!doc || !root.URL || !root.URL.createObjectURL) return;
    const url = root.URL.createObjectURL(new root.Blob([text], { type: 'text/plain' }));
    const a = doc.createElement('a'); a.href = url; a.download = name;
    (doc.body || doc.documentElement).appendChild(a); a.click(); a.remove();
    setTimeout(() => root.URL.revokeObjectURL(url), 5000);
  }

  async function onConnect() {
    if (!bleLib || !bleLib.isConnected) return 'v1';
    if (!(await resolveUnreadableStore())) {
      addLog('Saved keys can\u2019t be read; nothing was changed.', 'warning');
    }
    const l = attachLink();
    let sel;
    try { sel = await l.own(s => s.select()); } catch (e) {
      if (e.code === 'downgrade_refused') {
        const D = root.OpenDisplaySec2Downgrade;
        if (D && D.applies(e) && await D.ask({ doc: root.document, name: deviceName(), fw: e.fw })) {
          keyStore().unpin(deviceName());
          addLog(deviceName() + ' runs firmware ' + e.fw.text + ' now: no longer treated as a secure-session display in this browser', 'warning');
          detachLink(); return 'v1';
        }
        addLog(txt('seen_on_sec2'), 'error'); tbFlash(txt('seen_on_sec2'));
        return 'sec2';   // stay attached: no v1 to a pinned device
      }
      addLog('SEC2 probe failed: ' + e.message, 'warning');
      detachLink(); return 'v1';
    }
    if (sel.mode !== 'sec2') { detachLink(); return 'v1'; }
    const st = sel.status;
    addLog('Security: SEC2, ' + st.stateName + (st.claimMode ? ', claim mode' : ''), 'info');
    if (st.claimed && !st.claimMode) { await openSession(); return 'sec2'; }
    if (st.locked) { tbFlash(txt('locked') + ' ' + txt('factory_reset')); return 'sec2'; }
    let ident = null;
    try { ident = root.OpenDisplayV3 ? root.OpenDisplayV3.parseReadIdent(await l.own(ss => ss.readIdent())) : null; } catch (e) { ident = null; }
    // After the entry hold the display restarted into claim mode; carry on with the claim.
    const asked = holdClaimFor(deviceName()) && st.claimMode && !st.claimed;
    if (asked) holdClaim = null;
    await runWizard({ status: st, ident, asked });
    return 'sec2';
  }

  /** Open a session with the stored keys, asking for one when none works. */
  async function openSession() {
    const s = keyStore(), name = deviceName();
    if (linkKey) s.addCandidate(name, linkKey, 'link');
    const v1 = typeof tbSavedKey === 'function' ? tbSavedKey(name) : '';
    if (v1) s.addCandidate(name, v1, 'v1-store');
    for (let tries = 0; tries < 4; tries++) {
      if (!s.hasAnyKey(name) && !(await askForKey(false))) return false;
      try {
        const a = await link.own(ss => ss.authenticate());
        addLog('Secure session open' + (a.keyLegacy ? ' (key from firmware 2.x)' : ''), 'success');
        await maybeRotate();
        return true;
      } catch (e) {
        if (e.code === 'busy') { addLog(txt('busy_retry'), 'warning'); continue; }
        if (e.code !== 'not_authorised') { addLog('Secure session failed: ' + e.message, 'error'); tbFlash(e.textKey ? txt(e.textKey) : e.message); return false; }
        if (!(await askForKey(true))) { tbFlash(txt('not_authorised') + ' ' + txt('factory_reset')); return false; }
        // Reconnect-free retry: the device keeps the link after AUTH_FAILED.
        link.session.status = null;
      }
    }
    return false;
  }

  /**
   * P7: a key carried over from 2.x is replaced AUTOMATICALLY (maintainer decision 2026-11-11),
   * unless the owner opted out. No prompt. The new key is stored and read back before
   * ROTATE_CONFIRM (stage()); the old key stays a candidate until the new one opened a session.
   * Skipped (and reported) when this browser cannot keep keys. The user is told once afterwards.
   */
  async function maybeRotate() {
    const sess = link.session, name = deviceName();
    if (!sess.keyLegacy || !sess.hasSession) return;
    if (!sess.rotationWanted()) { addLog(txt('rotation_kept'), 'info'); return; }
    if (!(await keyStore().keepsKeys())) {
      addLog(txt('rotation_pending') + ' ' + txt('rotation_needs_storage'), 'warning');
      showNotice({ lines: [txt('rotation_pending'), txt('rotation_needs_storage')] });
      return;
    }
    let res = null;
    try {
      await link.own(async ss => { res = await ss.rotate(); await ss.readStatus(); await ss.authenticate(); });
      addLog('Key replaced (it was carried over from firmware 2.x).', 'success');
    } catch (e) {
      addLog('Key replacement: ' + e.message, res ? 'warning' : 'error');
      if (!res) tbFlash(e.textKey ? txt(e.textKey) : e.message);
    } finally {
      if (res) notifyRotated(name, res.key);
    }
  }
  /** The one notice after the automatic rotation: non-blocking, with a key backup action. */
  function notifyRotated(name, keyHex) {
    const lines = [txt('legacy_key_rotated')];
    if (P.sec27Of && lastStored && (P.sec27Of(lastStored) || {}).flags & P.SEC_FLAG.SHOW_KEY_ON_SCREEN) lines.push(txt('rotation_done_show_key'));
    showNotice({ lines, actions: [{ label: 'Back up this key', run: () => showKey(name, keyHex) }] });
  }
  /** A notice that stays until dismissed and blocks nothing (textContent only). */
  function showNotice({ lines, actions = [] }) {
    const doc = root.document;
    if (!doc || !doc.createElement) return null;
    const box = doc.createElement('div');
    box.className = 'tb-notice';
    box.setAttribute('role', 'status');
    for (const l of lines) { const p = doc.createElement('p'); p.textContent = l; box.appendChild(p); }
    const acts = doc.createElement('div'); acts.className = 'tb-actions';
    for (const a of [...actions, { label: 'Dismiss', run: null }]) {
      const b = doc.createElement('button');
      b.type = 'button'; b.className = 'bt-btn ' + (a.run ? 'bt-btn--primary' : 'bt-btn--outline'); b.textContent = a.label;
      b.onclick = () => { if (a.run) a.run(); else box.remove(); };
      acts.appendChild(b);
    }
    box.appendChild(acts);
    (doc.body || doc.documentElement).appendChild(box);
    return box;
  }

  // ---- the wizard ------------------------------------------------------------------------
  /** Does the page want this display protected by a key? (Its encryption switch, or WiFi.) */
  function wantsKey() { return typeof tbWantsKey === 'function' ? !!tbWantsKey() : true; }
  const CLAIM_STATES = ['virgin', 'fresh', 'gesture'];

  async function runWizard({ status, ident = null, choice = null, asked = false }) {
    const sp = setupParams(root.location ? root.location.search : '');
    const plan = W.planWizard({ trigger: sp ? 'qr' : 'toolbox', status, ident, choice,
      url: sp ? { status: sp.newer ? 'generic' : 'setup', kind: sp.kind, name: sp.name, newerFormat: sp.newer, preset: { b: null, d: null, p: null } } : null,
      noRotate: keyStore().noRotateFor(deviceName()) });
    addLog('Setup: ' + plan.state + (plan.entry ? ', step ' + plan.entry : ''), 'info');
    // Claim mode, but the page was told not to protect this display: leave it unclaimed. The
    // Security dialog can still claim it later (asked = true).
    if (!asked && CLAIM_STATES.includes(plan.state) && !wantsKey()) {
      addLog(txt('use_without_key'), 'info');
      if (plan.entry === 'configure') tbFlash('Choose the board and display, then write the configuration.', 'info');
      return;
    }
    if (plan.offer.length) {
      // A display with a button starts claim mode with a hold, not with power cycles.
      const keys = plan.textKeys.map(k => (k === 'gesture' && status && status.buttonClaim ? 'button_hold' : k));
      const a = await ask({ title: 'Set up security', lines: keys.map(k => txt(k)),
        // No key is the default; Claim is the primary choice only when the page asked for a key.
        buttons: wantsKey()
          ? [{ id: 'no_key', label: 'Use without a key' }, { id: 'claim', label: 'Claim', primary: true }]
          : [{ id: 'claim', label: 'Claim' }, { id: 'no_key', label: 'Use without a key', primary: true }] });
      if (!a) return;
      if (a === 'no_key') { tbFlash(txt('use_without_key'), 'info'); return; }
      if (status && status.buttonClaim) return holdIntoClaimMode();
      const g = await ask({ title: 'Claim mode', lines: [txt('gesture')], buttons: [CANCEL, { id: 'ok', label: 'The display shows SETUP MODE', primary: true }] });
      if (!g) return;
      const st = await link.own(ss => ss.readStatus());
      if (!st || !st.claimMode) { tbFlash(txt('not_in_claim_mode')); return; }
      return runWizard({ status: st, asked: true });
    }
    if (plan.entry === 'configure') {
      tbFlash(txt('awaiting_claim') + ' Choose the board and display, then write the configuration. The claim follows.', 'info');
      return;
    }
    if (plan.entry === 'verify') {
      const id = deviceName();
      const a = await ask({ title: 'Check the display', lines: [txt('verify_panel', { id })],
        buttons: [{ id: 'no', label: 'No' }, { id: 'yes', label: 'Yes', primary: true }] });
      if (a !== 'yes') { tbFlash('Check the display configuration (board and display), write it again, and reconnect.', 'info'); return; }
    }
    if (plan.entry === 'verify' || plan.entry === 'claim') await claim();
  }

  /**
   * A display with a button (kind HOLD): the user holds it on this open link and it restarts into
   * claim mode. The page reconnects by itself (allowed more attempts for the restart), and
   * onConnect carries on with the claim.
   */
  async function holdIntoClaimMode() {
    // Set before the dialog: the display may restart, and the page reconnect, while it is open.
    const name = deviceName();
    holdClaim = { name, until: Date.now() + HOLD_CLAIM_MS };
    bleLib.maxReconnectAttempts = Math.max(bleLib.maxReconnectAttempts || 0, 5);
    const sess = link.session;
    const g = await ask({ title: 'Claim mode', lines: [txt('button_hold')],
      buttons: [CANCEL, { id: 'ok', label: 'I held it and let go', primary: true }] });
    if (!g) { holdClaim = null; return; }
    if (!holdClaimFor(name)) return;   // already reconnected in claim mode: onConnect carries on
    let restarted = false;
    try { restarted = await sess.waitForButtonHold(60000); } catch (e) { restarted = false; }
    // Not cleared on a timeout: a late restart still reconnects into the claim until it expires.
    if (!restarted && holdClaimFor(name)) tbFlash(txt('hold_not_seen'));
  }

  /**
   * No key wanted, and the display is new (FRESH claim mode, unclaimed): end setup mode with
   * SEC_CLAIM EXIT once its config is written. Claim mode refuses every upload, and the reboot
   * that applies a config write keeps it (SECURITY_V2 § 7.3), so without this the display
   * refuses images for up to 10 minutes. EXIT reboots it into normal mode, unclaimed and open
   * (§ 13.2 "Cancel setup"); claiming later takes the power-cycle gesture. A gesture claim mode
   * (the user asked for it) is left alone. Resolves true when EXIT was sent.
   */
  async function leaveSetupModeWithoutKey() {
    // Secrets stripped from the write wait for the claim; EXIT would end the claim mode they need.
    if (!link || link.mode !== 'sec2' || wantsKey() || pendingSecrets) return false;
    let st = null;
    try { st = await link.own(ss => ss.readStatus()); } catch (e) { return false; }
    if (!st || st.claimed || !st.claimMode || !st.claimModeFresh) return false;
    try {
      await link.own(ss => ss.exitClaimMode());
      addLog('Setup mode ended without a key; the display restarts in normal mode.', 'info');
      return true;
    } catch (e) {
      addLog('Could not end setup mode: ' + e.message + '. It ends by itself within 10 minutes.', 'warning');
      return false;
    }
  }

  async function claim() {
    try {
      const res = await link.own(ss => ss.claim({
        askCode: async () => {
          const a = await ask({ title: 'Claim this display', lines: [txt('enter_code')],
            input: { label: 'Code', inputmode: 'numeric', placeholder: '123 456' },
            buttons: [CANCEL, { id: 'blank', label: 'The screen shows nothing' }, { id: 'ok', label: 'Claim', primary: true }] });
          if (a === 'blank') return { blank: true };
          return a && a.value != null ? a.value : '';
        },
        acknowledge: async key => (await ask({ title: 'Claim without the code', lines: [txt(key)],
          buttons: [CANCEL, { id: 'ok', label: 'Continue', primary: true }] })) === 'ok',
        onAcceptPending: () => { addLog(txt('accept_hold'), 'info'); tbFlash(txt('accept_hold'), 'info'); },
        beforeOnlyKey
      }));
      addLog(txt('claimed_ok'), 'success'); tbFlash(txt('claimed_ok'), 'info');
      if (!res.codeChecked) addLog('Claimed without checking the code.', 'warning');
      if (typeof tbOnClaimed === 'function') tbOnClaimed(deviceName(), res.key);
      if (pendingSecrets) await writeSecretsAfterClaim();
      return true;
    } catch (e) {
      addLog('Claim: ' + e.message, 'error');
      tbFlash(e.textKey ? txt(e.textKey) : e.message);
      return false;
    }
  }

  async function writeSecretsAfterClaim() {
    const blob = pendingSecrets;
    const a = await ask({ title: 'Secrets', lines: ['Write the WiFi password and FindMy keys now, encrypted?'],
      buttons: [{ id: 'later', label: 'Later' }, { id: 'ok', label: 'Write them', primary: true }] });
    if (a !== 'ok') return;
    try { await bleLib.writeConfig(blob); pendingSecrets = null; lastStored = blob; addLog('Secrets written.', 'success'); } catch (e) {
      tbFlash(e.textKey ? txt(e.textKey) : e.message);
    }
  }

  // ---- config writes ---------------------------------------------------------------------
  /** The config without WiFi / FindMy packets and with a zero 0x27 key. */
  function stripSecrets(blob) {
    const w = P.walk(blob);
    if (!w.ok) return null;
    const kept = w.packets.filter(p => p.type !== P.PKT_WIFI && p.type !== P.PKT_FINDMY);
    return P.zeroKeyField(P.buildBlob(kept, { version: blob[2], header: blob.subarray(0, 2) }));
  }
  /**
   * Called by the wrapped bleLib.writeConfig before anything is sent. Throws a friendly error
   * (nothing written) or returns the bytes to write.
   */
  async function checkWrite(bytes) {
    if (!link || link.mode !== 'sec2') return bytes;
    const sess = link.session, st = sess.status || {};
    let blob = Uint8Array.from(bytes);
    // On an unclaimed device the key comes from the claim, never from 0x27 (a 2.x-style key
    // there is refused, and would not be the key the device ends up with). Leave it out.
    const s27in = !st.claimed && P.sec27Of ? P.sec27Of(blob) : null;
    if (s27in && s27in.key && Array.from(s27in.key).some(b => b)) {
      blob = P.zeroKeyField(blob);
      addLog('The key field of the security settings is left empty: the claim sets the key.', 'info');
    }
    const chk = P.clientWriteCheck(blob, { sec2: true, claimed: !!st.claimed,
      kDev: sess.key ? S.hexToBytes(sess.key) : null, legacySecrets: !!st.legacySecretsOpen });
    if (!chk.ok && chk.textKey === 'secrets_need_key') {
      const a = await ask({ title: 'Claim this device first', lines: [txt('secrets_need_key')],
        buttons: [CANCEL, { id: 'strip', label: 'Write without them now', primary: true }] });
      const stripped = a === 'strip' ? stripSecrets(blob) : null;
      if (!stripped) { const e = new Error(txt('claim_first')); e.tbFriendly = true; e.textKey = 'claim_first'; throw e; }
      pendingSecrets = blob;
      blob = stripped;
    } else if (!chk.ok) {
      const e = new Error(txt(chk.textKey)); e.tbFriendly = true; e.textKey = chk.textKey; throw e;
    }
    if (P.showKeyRequested(blob, lastStored)) {
      // Rev 5: an unclaimed / LOCKED device stores the bit as 0; say so up front (still confirmed).
      const lines = [txt('show_key')].concat(!st.claimed || st.locked ? [txt('show_key_not_stored')] : []);
      const a = await ask({ title: 'Show the key on the display?', lines,
        buttons: [CANCEL, { id: 'ok', label: 'Show the key', primary: true }] });
      if (a !== 'ok') { const e = new Error('Not written.'); e.tbFriendly = true; throw e; }
    }
    // leavesNoRecovery() takes the 0x27 bodies (parsed), not whole config blobs.
    if (st.claimed && P.leavesNoRecovery(P.sec27Of(blob), lastStored ? P.sec27Of(lastStored) : null)) {
      const a = await ask({ title: 'No way back if the key is lost', lines: [txt('no_recovery')],
        buttons: [CANCEL, { id: 'ok', label: 'Switch it off anyway', primary: true }] });
      if (a !== 'ok') { const e = new Error('Not written.'); e.tbFriendly = true; throw e; }
    }
    return blob;
  }
  function wrapWrites() {
    if (!bleLib || bleLib._sec2Wrapped) return;
    const orig = bleLib.writeConfig.bind(bleLib);
    bleLib.writeConfig = async function (bytes, onComplete) {
      const blob = await checkWrite(bytes);
      try {
        await orig(blob, onComplete);
      } catch (e) {
        const n = root.OpenDisplayV3 && e && e.nackFrame ? root.OpenDisplayV3.explainNack(e.nackFrame) : null;
        if (n && T.ALL[n.kind]) { e.message = txt(n.kind); e.tbFriendly = true; }
        throw e;
      }
      // The bytes actually sent (checkWrite may zero or strip 0x27 fields): what a read-back is compared with.
      bleLib.lastWrittenConfig = blob;
      lastStored = blob;
      const s27 = P.sec27Of ? P.sec27Of(blob) : null;
      const st = link && link.mode === 'sec2' ? (link.session.status || {}) : null;
      if (st && s27 && s27.showKeyOnScreen && (!st.claimed || st.locked)) {
        // Stored as 0 (rev 5 § 10.3): not a failed write. Tell why; the stored state is unknown now.
        addLog(txt('show_key_not_stored'), 'info'); tbFlash(txt('show_key_not_stored'), 'info');
        lastStored = null;
      }
      // reconnect_wait (shared with py-opendisplay) says 3.0 restarts after a config write; Firmware_Unified
      // 5d4a4db reloads the config live instead. Either way, allow at least 30 s for a dropped link.
      if (link && link.mode === 'sec2') {
        bleLib.maxReconnectAttempts = Math.max(bleLib.maxReconnectAttempts || 0, 5);
        addLog(txt('reconnect_wait'), 'info');
      }
    };
    bleLib._sec2Wrapped = true;
  }

  // ---- hooks into the page ----------------------------------------------------------------
  const origOnConnect = typeof ensureAuthenticatedOnConnect === 'function' ? ensureAuthenticatedOnConnect : async () => {};
  root.ensureAuthenticatedOnConnect = async function () {
    wrapWrites();
    const r = await onConnect();
    if (r !== 'sec2') return origOnConnect();
  };
  const origOnDemand = typeof ensureAuthenticatedOnDemand === 'function' ? ensureAuthenticatedOnDemand : async () => {};
  root.ensureAuthenticatedOnDemand = async function () {
    if (link && link.mode === 'sec2' && bleLib && bleLib.sec2Link === link) {
      if (link.session.hasSession) return;
      const st = link.session.status;
      if (st && !st.claimed) return;          // open device: no session needed
      if (!(await openSession())) throw new Error(txt('not_authorised'));
      return;
    }
    if (link && link.mode === 'refused') throw new Error(txt('seen_on_sec2'));
    return origOnDemand();
  };

  // ---- Security dialog --------------------------------------------------------------------
  async function securityMenu() {
    if (!bleLib || !bleLib.isConnected || !link || link.mode !== 'sec2') { tbFlash('Connect a firmware 3 display first.', 'info'); return; }
    const sess = link.session, name = deviceName(), s = keyStore();
    const st = await link.own(ss => ss.readStatus());
    const lines = [name + ': ' + (st ? st.stateName : 'unknown') + (sess.hasSession ? ', secure session open' : '')];
    const buttons = [CANCEL];
    if (st && !st.claimed) buttons.push({ id: 'claim', label: 'Claim', primary: true });
    if (sess.hasSession) buttons.push({ id: 'rotate', label: 'Replace the key' }, { id: 'unclaim', label: 'Unclaim' });
    if (s.hasAnyKey(name)) buttons.push({ id: 'show', label: 'Show the key' }, { id: 'forget', label: 'Forget the key' });
    const a = await ask({ title: 'Security', lines, buttons, checkbox: { label: txt('no_rotate_this_display'), checked: s.noRotate(name) } });
    if (!a) return;
    const id = typeof a === 'string' ? a : a.id;
    if (a && typeof a === 'object') s.setNoRotate(name, !!a.checked);
    if (id === 'claim') return runWizard({ status: st, asked: true });
    if (id === 'rotate') {
      try { await link.own(async ss => { await ss.rotate({ beforeOnlyKey }); await ss.readStatus(); await ss.authenticate(); }); tbFlash('Key replaced.', 'info'); } catch (e) { tbFlash(e.textKey ? txt(e.textKey) : e.message); }
    }
    if (id === 'unclaim') {
      if ((await ask({ title: 'Unclaim', lines: [txt('unclaim_confirm')], buttons: [CANCEL, { id: 'ok', label: 'Unclaim', primary: true }] })) !== 'ok') return;
      try { await link.own(ss => ss.unclaim()); tbFlash('Unclaimed.', 'info'); } catch (e) { tbFlash(e.textKey ? txt(e.textKey) : e.message); }
    }
    if (id === 'show') await showKey(name, null);
    if (id === 'forget') {
      const f = await ask({ title: 'Forget the key', lines: [txt('forget_key_confirm', { name })],
        buttons: [CANCEL, { id: 'show', label: 'Show the key first' }, { id: 'forget', label: 'Forget the key' }] });
      if (f === 'show') await showKey(name, null);
      else if (f === 'forget') { s.forget(name); tbFlash('Key forgotten in this browser.', 'info'); }
    }
  }

  function addSecurityButton() {
    const doc = root.document;
    const bar = doc && doc.getElementById && doc.getElementById('bleConnectionPanel');
    if (!bar || doc.getElementById('tbSecurityBtn')) return;
    const b = doc.createElement('button');
    b.type = 'button'; b.id = 'tbSecurityBtn'; b.className = 'bt-btn bt-btn--outline'; b.textContent = 'Security';
    // A failed status read, claim or key operation is reported, never left as an unhandled rejection.
    b.onclick = () => securityMenu().catch(e => {
      const m = e && e.textKey ? txt(e.textKey) : (e && e.message) || String(e);
      addLog('Security: ' + m, 'error'); tbFlash(m);
    });
    bar.appendChild(b);
  }
  /** The "waiting to be claimed" scan option next to the name filter (degrades to the name filter). */
  function addClaimModeOption() {
    const doc = root.document;
    const np = doc && doc.getElementById && doc.getElementById('namePrefix');
    if (!np || !np.parentNode || doc.getElementById('tbClaimModeScan')) return;
    const lab = doc.createElement('label'); lab.className = 'tb-switch';
    const cb = doc.createElement('input'); cb.type = 'checkbox'; cb.id = 'tbClaimModeScan';
    const sp = doc.createElement('span'); sp.textContent = 'Only displays waiting to be claimed (Chrome / Edge)';
    lab.appendChild(cb); lab.appendChild(sp);
    np.parentNode.appendChild(lab);
    cb.onchange = () => { if (typeof OpenDisplayBLE !== 'undefined') OpenDisplayBLE.prototype.claimModeScan = cb.checked; setClaimModeScan(cb.checked); };
  }
  /** The persistent "Do not replace keys carried over from firmware 2.x" setting, usable before connecting. */
  function addNoRotateOption() {
    const doc = root.document;
    const np = doc && doc.getElementById && doc.getElementById('namePrefix');
    if (!np || !np.parentNode || doc.getElementById('tbNoRotateAll')) return;
    const lab = doc.createElement('label'); lab.className = 'tb-switch';
    lab.title = txt('rotation_one_way');
    const cb = doc.createElement('input'); cb.type = 'checkbox'; cb.id = 'tbNoRotateAll';
    cb.checked = keyStore().noRotateAll();
    const sp = doc.createElement('span'); sp.textContent = txt('no_rotate_migrated');
    lab.appendChild(cb); lab.appendChild(sp);
    np.parentNode.appendChild(lab);
    cb.onchange = () => {
      try { keyStore().setNoRotateAll(cb.checked); } catch (e) { cb.checked = keyStore().noRotateAll(); tbFlash(txt('storage_not_durable')); }
    };
  }
  function applySetupParams() {
    const sp = setupParams(root.location ? root.location.search : '');
    if (!sp) return;
    const np = root.document && root.document.getElementById && root.document.getElementById('namePrefix');
    if (np) np.value = sp.name;   // the chooser lists only this display
    if (sp.kind === 'reset') tbFlash(txt('setup_reset'), 'info');
    if (sp.newer) tbFlash(txt('setup_newer_format'), 'info');
  }
  /** Optional: list only displays waiting to be claimed (Chrome/Edge; others ignore it). */
  function setClaimModeScan(on) { if (typeof bleLib !== 'undefined' && bleLib) bleLib.claimModeScan = !!on; }

  captureUrlKey();
  try { addSecurityButton(); addClaimModeOption(); addNoRotateOption(); applySetupParams(); } catch (e) { /* page without these elements */ }

  root.TbSec2 = { takeKeyFromUrl, setupParams, stripSecrets, checkWrite, onConnect, openSession, runWizard, claim,
    securityMenu, showKey, setClaimModeScan, leaveSetupModeWithoutKey, keyStore, maybeRotate, showNotice, _state: () => ({ link, lastStored, pendingSecrets, linkKey }) };
})(typeof window !== 'undefined' ? window : globalThis);
