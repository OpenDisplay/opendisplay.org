// Toolbox glue for SEC2 (firmware 3.0 security) and the one setup wizard. Loaded after
// toolbox-v3.js; needs od-sec2.js, od-sec2-policy.js, od-keystore.js, od-sec2-session.js,
// ble-sec2.js, od-texts.js and od-setup-url.js.
//
// What it changes on the page:
//   - every connect: READ the version, probe SEC_STATUS, pin SEC2 devices, open a session with a
//     stored key (asking for one if none works), rotate a migrated 2.x key AUTOMATICALLY unless
//     the setting "Do not replace keys carried over from firmware 2.x" (next to the scan
//     filter, usable before connecting) or the device's own opt-out is on. No prompt; one
//     non-blocking notice afterwards with "Back up this key". Without a store the browser keeps
//     (private window, eviction allowed) the rotation is skipped and reported, never attempted;
//   - direct claim selection, six-digit entry and recovery of unresolved credentials;
//   - config writes: secrets refused client-side on an unclaimed device (or written after the
//     claim), confirmations for SHOW_KEY_ON_SCREEN and "no recovery", NACKs explained;
//   - ?key= in the address bar is taken and removed; no generated link carries a key;
//   - a Security dialog: claim, rotate, unclaim, forget, show the key (as text, with Copy and
//     Download: iOS browsers such as Bluefy ignore file downloads), the rotation opt-out.
// Texts come from od-texts.js only.
/* global bleLib, addLog, tbFlash, toolboxDeviceName, ensureAuthenticatedOnConnect:writable,
   ensureAuthenticatedOnDemand:writable, getEncryptionKeyFromUrl:writable, tbSavedKey, tbAskForKey,
   ensureToolboxBleLib, tbOnClaimed, tbAfterClaim, tbScreen */
'use strict';

(function (root) {
  const S = root.OpenDisplaySec2, P = root.OpenDisplaySec2Policy, KS = root.OpenDisplayKeyStore;
  const T = root.OpenDisplayTexts, U = root.OpenDisplaySetupUrl;
  const L = root.OpenDisplaySec2Link;
  if (!S || !P || !KS || !T || !L) return;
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
  const keyDisplay = KS.linkDisplay(root.location?.search);
  /** The key of the link, if it is for the connected display. */
  function keyFromLink() { return keyDisplay.is(bleLib?.device) ? linkKey : null; }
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
  root.getEncryptionKeyFromUrl = keyFromLink;

  // ---- setup entry (from /l/ or after the flasher) ---------------------------------------
  /** ?setup=OD1A2B3C&kind=reset (written by /l/; never a key). */
  function setupParams(search) {
    const q = new URLSearchParams(search || '');
    const name = q.get('setup');
    if (!name || !/^OD[0-9A-F]{6}$/.test(name)) return null;
    return { name, kind: q.get('kind') === 'reset' ? 'reset' : 'setup', newer: q.get('newer') === '1' };
  }

  // ---- dialog ------------------------------------------------------------------------------
  /** A line of text; the page adds the link to the steps of a factory reset. */
  const showText = (el, text) => { if (typeof tbShowText === 'function') tbShowText(el, text); else el.textContent = text; };
  /**
   * One modal, built with textContent only. Resolves the id of the button pressed (or the
   * typed value for `input`), null on cancel. input.check(value) names what is wrong with the
   * value ('' = nothing); the dialog then stays open. input.secret hides the value, with a switch to show it.
   */
  function ask({ title, lines = [], input = null, buttons = [{ id: 'ok', label: 'OK', primary: true }], checkbox = null, code = null }) {
    const doc = root.document;
    const dlg = doc.createElement('dialog');
    dlg.className = 'tb-dialog';
    const form = doc.createElement('form');
    form.method = 'dialog';
    const head = doc.createElement('div'); head.className = 'bt-card__head';
    const h = doc.createElement('h2'); h.textContent = title; head.appendChild(h);
    for (const l of [].concat(lines)) { const p = doc.createElement('p'); showText(p, l); head.appendChild(p); }
    form.appendChild(head);
    if (code != null) {
      // Selectable text: the one way to get a key out on browsers that ignore downloads.
      const pre = doc.createElement('pre'); pre.className = 'tb-mono tb-dialog__code'; pre.textContent = code;
      form.appendChild(pre);
    }
    let inp = null, cb = null, err = null;
    const addSwitch = label => {
      const lab = doc.createElement('label'); lab.className = 'tb-switch tb-dialog__remember';
      const box = doc.createElement('input'); box.type = 'checkbox';
      const sp = doc.createElement('span'); sp.textContent = label;
      lab.appendChild(box); lab.appendChild(sp); form.appendChild(lab);
      return box;
    };
    if (input) {
      const lab = doc.createElement('label'); lab.className = 'tb-dialog__field'; lab.textContent = input.label || '';
      inp = doc.createElement('input'); inp.type = 'text'; inp.autocomplete = 'off'; inp.className = 'tb-mono';
      if (input.inputmode) inp.setAttribute('inputmode', input.inputmode);
      if (input.placeholder) inp.placeholder = input.placeholder;
      lab.appendChild(inp); form.appendChild(lab);
      err = doc.createElement('p'); err.className = 'tb-field__error'; err.setAttribute('role', 'alert'); form.appendChild(err);
      if (input.secret) {
        inp.type = 'password'; inp.autocomplete = 'new-password';
        const show = addSwitch('Show password');
        show.onchange = () => { inp.type = show.checked ? 'text' : 'password'; };
      }
    }
    if (checkbox) { cb = addSwitch(checkbox.label); cb.checked = !!checkbox.checked; }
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
        el.onclick = () => {
          if (inp && b.primary && (err.textContent = input.check(inp.value))) { inp.focus(); return; }
          done(b.id === 'cancel' ? null : (inp && b.primary ? { id: b.id, value: inp.value, checked: cb ? cb.checked : null } : (cb ? { id: b.id, checked: cb.checked } : b.id)));
        };
        acts.appendChild(el);
      }
      // Enter in the field is the main button. Left alone, the browser closes the dialog without an answer.
      const main = acts.children[buttons.findIndex(b => b.primary)];
      form.onsubmit = e => { e.preventDefault(); if (inp) main.onclick(); };
      dlg.oncancel = e => { if (e && e.preventDefault) e.preventDefault(); done(null); };
      dlg.showModal();
      // The browser would start with a link in the text.
      (inp || cb || acts.children[0]).focus?.();
    });
  }
  const CANCEL = { id: 'cancel', label: 'Cancel' };

  // ---- the link per connection -------------------------------------------------------------
  let link = null;
  let lastStored = null;   // the config last read or written on this device (for the confirmations)
  let pendingSecrets = null, pendingUid = null;
  function deviceName() { return typeof toolboxDeviceName === 'function' ? toolboxDeviceName() : ''; }
  function attachLink() {
    const name = deviceName();
    if (link && link.transport.connected && link.session.name === name && bleLib.sec2Link === link) return link;
    if (!link || link.session.name !== name) lastStored = null;
    link = new L.Sec2Link(bleLib, { keyStore: keyStore(), name,
      onError: (e, o) => { bleLib._onSec2Error(e, o); if (e.textKey) tbFlash(txt(e.textKey)); } });
    bleLib.attachSec2(link);
    return link;
  }
  function detachLink() { if (bleLib && bleLib.sec2Link) bleLib.attachSec2(null); link = null; }

  /** Ask for a key and add it as a candidate. False on cancel. */
  async function askForKey(again) {
    const name = deviceName();
    const v = await ask({ title: again ? 'Ownership unconfirmed' : 'This display is claimed',
      lines: [again ? 'Enter a replacement key or leave it blank to retry saved credentials.' : 'Enter its key to continue.',
        'If the key is lost, only a factory reset helps.'],
      input: { label: 'Key', placeholder: '32 hex characters', check: text => (again && !text.trim() ? '' : KS.keyProblem(text)) },
      buttons: [CANCEL, { id: 'ok', label: again ? 'Recover ownership' : 'Unlock', primary: true }] });
    if (!v) return false;
    const key = KS.keyFromText(v.value);
    if (key) await keyStore().locked(() => keyStore().addCandidate(name, key, 'user'));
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
      const raw = await keyStore().locked(() => s.quarantine());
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
    keyFromLink();   // on every connection: the first display that fits is the one the key is for
    if (!(await resolveUnreadableStore())) {
      addLog('Saved keys can\u2019t be read; nothing was changed.', 'warning');
    }
    const l = attachLink();
    let sel;
    try { sel = await l.own(s => s.select()); } catch (e) {
      if (e.code === 'downgrade_refused') {
        const D = root.OpenDisplaySec2Downgrade;
        if (D && D.applies(e) && await D.ask({ doc: root.document, name: deviceName(), fw: e.fw })) {
          await keyStore().locked(() => keyStore().unpin(deviceName()));
          addLog(deviceName() + ' runs firmware ' + e.fw.text + ' now: no longer treated as a secure-session display in this browser', 'warning');
          detachLink(); return 'v1';
        }
        addLog(txt('seen_on_sec2'), 'error'); tbFlash(txt('seen_on_sec2'));
        return 'sec2';   // stay attached: no v1 to a pinned device
      }
      addLog('SEC2 probe failed: ' + e.message, 'warning');
      l.session.mode = 'refused'; return 'sec2';
    }
    if (sel.mode !== 'sec2') { detachLink(); return 'v1'; }
    const st = sel.status;
    addLog('Security: SEC2, ' + st.stateName + (st.claimMode ? ', claim mode' : ''), 'info');
    if (st.checking) tbFlash('Checking ownership', 'info');
    else if (st.claimed) await openSession();
    return 'sec2';
  }

  /** Open a session with the stored keys, asking for one when none works. */
  async function openSession(restart = false) {
    const s = keyStore(), name = deviceName();
    if (keyFromLink()) await keyStore().locked(() => s.addCandidate(name, linkKey, 'link'));
    const v1 = typeof tbSavedKey === 'function' ? tbSavedKey(name) : '';
    if (v1) await keyStore().locked(() => s.addCandidate(name, v1, 'v1-store'));
    const pass = s.get(name)?.pass;
    if ((restart && pass && pass.cursor === pass.ids.length && !(await askForKey(true)))
      || (!s.hasAnyKey(name) && !(await askForKey(false)))) { bleLib.keyDeclined = true; return false; }
    try {
      const a = await link.own(ss => ss.authenticate({ restart }));
      bleLib.keyDeclined = false;
      addLog('Secure session open' + (a.keyLegacy ? ' (key from firmware 2.x)' : ''), 'success');
      await maybeRotate();
      return true;
    } catch (e) {
      link.session.unsupportedKey = e.code === 'unsupported' ? e.textKey : null;
      if (e.code === 'busy') { addLog(txt('busy_retry'), 'warning'); return false; }
      addLog('Secure session failed: ' + e.message, 'error');
      if (e.code === 'exhausted' && !restart) return openSession(true);
      tbFlash(e.textKey ? txt(e.textKey) : e.message);
      return false;
    }
  }

  /**
   * Replaces the key of the display, and the old one in what the page holds: the notices that offer
   * a backup, its settings, which the display takes only with its present key, and the key shown
   * after a claim.
   */
  async function replaceKey(ss, ui) {
    const old = ss.key, offered = offers.filter(o => o.uid === ss.status.uidHex);
    let res;
    try { res = await ss.rotate(ui); } catch (e) {
      // Without an answer only the next connection shows which of the two keys it has.
      if (e.code === 'rotation_unconfirmed') offered.forEach(o => o.box?.remove());
      throw e;
    }
    offered.forEach(o => { o.key = res.key; });
    if (typeof editorOtherDisplay !== 'function') return res;
    for (const { uid, pid, fields } of editorOtherDisplay() ? [] : [...(editorBaseline ? editorBaseline.values() : []), ...(instances.packets || [])]) {
      if (String(pid) !== '39' || KS.keyFromText(fields.encryption_key) !== old) continue;
      fields.encryption_key = res.key;
      const input = uid && root.document.getElementById('f-' + uid + '-encryption_key');
      if (input) { input.value = res.key; input.oninput(); }
    }
    if (tbClaimedKeyHex === old && tbClaimedId === bleLib.device.id) tbOnClaimed(deviceName(), res.key);
    return res;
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
    const uid = sess.status.uidHex;
    let res = null;
    try {
      await link.own(async ss => { res = await replaceKey(ss); await ss.readStatus(); await ss.authenticate(); });
      addLog('Key replaced (it was carried over from firmware 2.x).', 'success');
    } catch (e) {
      addLog('Key replacement: ' + e.message, res ? 'warning' : 'error');
      if (!res) tbFlash(e.textKey ? txt(e.textKey) : e.message);
    } finally {
      if (res) notifyRotated(name, uid, res.key);
    }
  }
  /** The one notice after the automatic rotation: non-blocking, with a key backup action. */
  function notifyRotated(name, uid, keyHex) {
    const lines = [txt('legacy_key_rotated')];
    if (P.sec27Of && lastStored && (P.sec27Of(lastStored) || {}).flags & P.SEC_FLAG.SHOW_KEY_ON_SCREEN) lines.push(txt('rotation_done_show_key'));
    offerBackup(lines, name, uid, keyHex);
  }
  /**
   * After a claim in a browser that may delete the key store: say so, with a key backup action.
   * A private window looks the same to the page as a first visit, so the notice names both.
   */
  function notifyNotKept(name, uid, keyHex) {
    offerBackup([txt('storage_not_persisted'), 'In a private window the key is lost when you close the window.'], name, uid, keyHex);
  }
  const offers = [];
  /** A notice with a key backup action. The key of the display can be replaced while it is on the page. */
  function offerBackup(lines, name, uid, key) {
    const offer = { uid, key };
    offer.box = showNotice({ lines, actions: [{ label: 'Back up this key', run: () => showKey(name, offer.key) }] });
    offers.push(offer);
  }
  /** A notice that stays until dismissed and blocks nothing (textContent only). */
  function showNotice({ lines, actions = [] }) {
    const doc = root.document;
    if (!doc || !doc.createElement) return null;
    const box = doc.createElement('div');
    box.className = 'tb-notice';
    box.setAttribute('role', 'status');
    for (const l of lines) { const p = doc.createElement('p'); showText(p, l); box.appendChild(p); }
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

  function entry(selection) {
    const doc = root.document, dialog = doc.createElement('dialog');
    dialog.className = 'tb-dialog';
    function add(tag, text) {
      const el = doc.createElement(tag);
      el.textContent = text;
      dialog.appendChild(el);
      return el;
    }
    const title = add('h2', 'Preparing');
    const time = add('p', '');
    add('p', 'Use only a newly refreshed code. Cancel if the screen did not refresh.');
    const input = add('input', '');
    input.type = 'password'; input.inputMode = 'numeric'; input.autocomplete = 'off';
    input.setAttribute('aria-label', 'Six-digit code');
    const send = add('button', 'Claim');
    const cancel = add('button', 'Cancel');
    let accept;
    cancel.onclick = dialog.oncancel = () => selection.cancel();
    input.disabled = send.disabled = true;
    send.onclick = () => {
      if (!accept || selection.reason) return;
      const digits = S.normalizeTypedCode(input.value);
      if (!digits) { title.textContent = 'Enter six digits'; input.focus(); return; }
      const resolve = accept;
      accept = null;
      input.disabled = send.disabled = true;
      input.value = '';
      title.textContent = 'Confirming';
      resolve(digits);
    };
    input.onkeydown = e => { if (e.key === 'Enter' && !e.repeat) { e.preventDefault(); send.onclick(); } };
    const tick = () => { time.textContent = Math.ceil(selection.remaining() / 1000) + ' s remaining'; };
    tick();
    const timer = setInterval(tick, 250);
    doc.body.appendChild(dialog);
    dialog.showModal();
    return {
      askCode({ left }) {
        selection.check();
        title.textContent = left === 3 ? 'Enter the new six-digit code' : 'Try again. Attempts left ' + left;
        input.disabled = send.disabled = false;
        input.value = ''; input.focus();
        return new Promise(resolve => { accept = resolve; });
      },
      close() {
        clearInterval(timer);
        input.value = '';
        accept?.(null);
        dialog.close(); dialog.remove();
      }
    };
  }

  let choosing = false;
  async function claim(device = null) {
    if (choosing) return false;
    choosing = true;
    let selection, ui;
    try {
      const ble = ensureToolboxBleLib('OD');
      if (link?.tapActive) throw new Error('Secure operation already in progress');
      if (!root.navigator.locks || !root.navigator.bluetooth) throw new Error(txt('secure_browser_unsupported'));
      if (!keyStore().durable() || keyStore().unreadable()) throw new Error(txt('storage_not_durable'));
      // Chrome grants permanent storage only to sites it knows well, so a first visit gets a no.
      // The claim goes on; the key backup is offered as soon as there is a key.
      const kept = await keyStore().keepsKeys();
      if (ble._gattConnecting) throw new Error('Connection in progress');
      // No time limit here: the browser chooser stays open until the user picks or cancels.
      if (!device) device = await (ble.choosing = root.navigator.bluetooth.requestDevice(ble.buildRequestDeviceOptionAttempts('OD')[0]));
      if (!device.id) throw new Error('Missing Bluetooth device identity');
      selection = new root.OpenDisplaySec2Session.Selection();
      ui = entry(selection);
      // The disconnect below sends the page from the device's page to the start screen.
      const screen = typeof tbScreen === 'undefined' ? null : tbScreen;
      if (ble.isConnected) await selection.wait(ble.disconnect());
      selection.check();
      ble.device = device;
      // Setup owns disconnects during retries, including cleanup of stale GATT
      // services. Only a fully subscribed link enters normal disconnect handling.
      device.removeEventListener('gattserverdisconnected', ble._onDisconnect);
      const generation = ble._storeConnection;
      selection.close = () => {
        if (ble.device === device && ble._storeConnection === generation) return ble.disconnect();
      };
      for (let attempt = 0; ; attempt++) {
        if (ble.device !== device) selection.cancel('Connection changed');
        selection.check();
        try {
          await selection.wait(ble.connectToGATT(selection));
          if (!device.gatt.connected) throw new Error('Disconnected during setup');
          device.addEventListener('gattserverdisconnected', ble._onDisconnect);
          break;
        } catch (e) {
          selection.check();
          if (e.code === 'browser_stuck' || attempt >= ble.maxReconnectAttempts || !Number.isInteger(ble.maxReconnectAttempts)) throw e;
          await selection.wait(ble.delay(ble.reconnectDelay));
        }
      }
      selection.check();
      wrapConfig();
      const current = attachLink();
      const res = await current.own(ss => ss.claim(ui, selection));
      ui.close(); ui = null;
      selection = null;
      const startStatus = root.document.getElementById('tbStartStatus');
      if (startStatus) startStatus.textContent = '';
      if (!res.installed) {
        addLog('Secure session open', 'success'); tbFlash('Secure session open', 'info');
      } else {
        addLog(txt('claimed_ok'), 'success'); tbFlash(txt('claimed_ok'), 'info');
        if (typeof tbOnClaimed === 'function') tbOnClaimed(deviceName(), res.key);
        if (!kept) notifyNotKept(deviceName(), current.session.status.uidHex, res.key);
        if (pendingSecrets && pendingUid === current.session.status.uidHex) await writeSecretsAfterClaim();
      }
      // connectToGATT(selection) skipped the page's onConnect; run what follows its login.
      if (typeof tbAfterClaim === 'function') {
        try { await tbAfterClaim(screen); } catch (e) { addLog('After the claim: ' + e.message, 'warning'); }
      }
      return true;
    } catch (e) {
      selection?.cancel();
      tbFlash(e.code === 'exhausted' ? 'Ownership unconfirmed. Choose Connect over Bluetooth to recover ownership.' :
        e.textKey ? txt(e.textKey) : e.message);
      return false;
    } finally {
      selection?.dispose();
      ui?.close();
      choosing = false;
    }
  }

  /**
   * Firmware 3.4.x puts a new display into setup mode for up to 10 minutes and refuses images in
   * it; a plain restart does not end it. This page cannot claim 3.4.x, so it ends that setup mode
   * with EXIT of the retired SEC_CLAIM 0x0055: the display restarts unclaimed, in normal mode.
   * True when the display took the EXIT.
   */
  async function leaveSetupModeWithoutKey() {
    if (!link || link.mode !== 'sec2' || !bleLib || bleLib.sec2Link !== link) return false;
    let st = null;
    try { st = await link.own(ss => ss.readStatus()); } catch (e) { return false; }
    if (!st || st.capable || st.claimed || !st.claimMode || !st.claimModeFresh) return false;
    try {
      await link.own(ss => ss.exitClaimMode());
      addLog('Setup mode ended without a key; the display restarts in normal mode.', 'info');
      return true;
    } catch (e) {
      addLog('Could not end setup mode: ' + e.message + '. It ends by itself within 10 minutes.', 'warning');
      return false;
    }
  }
  // The page and toolbox-v3.js ask through this name after their config writes.
  root.tbLeaveSetupModeWithoutKey = leaveSetupModeWithoutKey;

  function readStored() {
    return new Promise((resolve, reject) => {
      bleLib.readConfig((bytes, e) => (e ? reject(e) : resolve(bytes))).catch(reject);
    });
  }
  async function writeSecretsAfterClaim() {
    const a = await ask({ title: 'Secrets', lines: ['Write the WiFi password and FindMy keys now, encrypted?'],
      buttons: [{ id: 'later', label: 'Later' }, { id: 'ok', label: 'Write them', primary: true }] });
    if (a !== 'ok') return;
    await bleLib.untilAnswering();   // after a claim the display draws its start screen first
    let blob = pendingSecrets;
    try {
      blob = addSecrets(await readStored(), blob);
    } catch (e) {
      if (!e.noConfig) {
        tbFlash('The settings could not be read, so the WiFi password and FindMy keys were not written. Enter them again under Change settings.');
        return;
      }
    }
    try { await bleLib.writeConfig(blob); pendingSecrets = null; addLog('Secrets written.', 'success'); } catch (e) {
      tbFlash(e.textKey ? txt(e.textKey) : e.message);
      return;
    }
    // The page has the settings from before the claim: its next write would remove the secrets again.
    if (typeof editorChangeSummary === 'function' && !editorChangeSummary().count) {
      parseRawBytes(blob); editorMarkClean(); renderEditor();
    }
  }

  // ---- config writes ---------------------------------------------------------------------
  /**
   * Settings read from a display with READ_IDENT level 11, also those of a file, do not hold its WiFi
   * password and FindMy keys: they only say that it has them. The display keeps the keys, and the password
   * for the same network. When it does not have them, ask here, where the settings go to the display.
   */
  async function completeSecrets(blob) {
    const V3 = root.OpenDisplayV3, w = P.walk(blob), find = (packets, type) => packets.find(p => p.type === type);
    const wifi = w.ok ? find(w.packets, P.PKT_WIFI) : null, findMy = w.ok ? find(w.packets, P.PKT_FINDMY) : null;
    const without = p => !!p && V3.storedSecrets(p.type, p.body).length > 0;
    const max = V3.textMax({ name: 'password', size: 32 }, typeof tbDeviceIdent === 'undefined' ? null : tbDeviceIdent);
    const tooLong = 'This display takes a WiFi password of up to ' + max + ' characters.';
    if (max < 61 && wifi && wifi.body[63] && wifi.body[131]) {
      const e = new Error(tooLong + ' Update its firmware for a longer one. Nothing was written.'); e.tbFriendly = true; throw e;
    }
    if (!without(wifi) && !without(findMy)) return blob;
    const now = await readStored().then(b => P.walk(b).packets, e => { if (e.noConfig) return []; throw e; });
    const there = find(now, P.PKT_WIFI), keys = find(now, P.PKT_FINDMY);
    // A name of 32 bytes and the same name cut to 31 are one network, because clients have cut it.
    const sameNetwork = (a, b) => {
      const size = a[31] && b[31] ? 32 : 31;
      return a[64] === b[64] && S.equal(a.subarray(0, size), b.subarray(0, size));
    };
    const askWifi = without(wifi) && !(without(there) && sameNetwork(there.body, wifi.body));
    // The EIK and the advertisement key are one pair: a new one of them replaces both.
    const has = keys ? V3.storedSecrets(keys.type, keys.body) : [];
    const newPair = !!findMy && [[8, 40], [76, 96]].some(([from, to]) => findMy.body.subarray(from, to).some(v => v));
    const kept = name => has.includes(name) && (name === 'net_a_adv_key' || !newPair);
    const lines = [];
    if (askWifi) {
      const name = new TextDecoder().decode(wifi.body.subarray(0, 32)).split('\0')[0];
      lines.push('These settings do not hold the password of “' + name + '”, because a display does not give it out. Enter it again, or leave it empty to go on without it.');
    }
    if (without(findMy) && !V3.storedSecrets(findMy.type, findMy.body).every(kept)) lines.push('The FindMy keys are not in these settings, because a display does not give them out. Enter the tracker code again afterwards.');
    // Only a display says what it has.
    if (without(wifi)) wifi.body.fill(0, 131);
    if (without(findMy)) findMy.body[3] = 0;
    if (lines.length) {
      const a = await ask({ title: askWifi ? 'WiFi password' : 'FindMy keys', lines,
        input: askWifi ? { label: 'Password', secret: true, check: v => (new TextEncoder().encode(v).length > max ? tooLong : '') } : null,
        buttons: [CANCEL, { id: 'ok', label: 'Continue', primary: true }] });
      if (!a) { const e = new Error('Not written.'); e.tbFriendly = true; throw e; }
      if (askWifi) {
        wifi.body.set(new TextEncoder().encode(a.value).subarray(0, 32), 32);
        V3.putLongWifiPassword(wifi.body, a.value);
      }
    }
    return P.buildBlob(w.packets, { version: blob[2], header: blob.subarray(0, 2) });
  }
  /** The config without WiFi / FindMy packets and with a zero 0x27 key. */
  function stripSecrets(blob) {
    const w = P.walk(blob);
    if (!w.ok) return null;
    const kept = w.packets.filter(p => p.type !== P.PKT_WIFI && p.type !== P.PKT_FINDMY);
    return P.zeroKeyField(P.buildBlob(kept, { version: blob[2], header: blob.subarray(0, 2) }));
  }
  /**
   * The config the display has now with the WiFi / FindMy packets of `full`, which had to wait for
   * the claim: the rest of `full` may be out of date. A display without settings gets all of it.
   */
  function addSecrets(stored, full) {
    const now = P.walk(stored), was = P.walk(full);
    if (!now.ok) throw new Error(now.error);
    const system = now.packets.find(p => p.type === 0x01), systemWas = was.packets.find(p => p.type === 0x01);
    if (!system) return full;
    const late = was.packets.filter(p => p.type === P.PKT_WIFI || p.type === P.PKT_FINDMY);
    // communication_modes: bit 2 switches WiFi on.
    if (systemWas && late.some(p => p.type === P.PKT_WIFI)) system.body[2] |= systemWas.body[2] & 0x04;
    const packets = now.packets.filter(p => !late.some(l => l.type === p.type));
    for (const p of late) {
      const at = packets.findIndex(x => x.type > p.type);
      packets.splice(at < 0 ? packets.length : at, 0, p);
    }
    const out = P.buildBlob(packets, { version: stored[2] });
    out.set(S.u16le(out.length));   // the CRC does not cover the length
    return out;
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
      pendingSecrets = blob; pendingUid = st.uidHex;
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
    // leavesNoRecovery() takes the 0x27 bodies (parsed), not whole config blobs. Only a claimed display keeps a
    // reset pin that the write leaves out. Null: how it is before the write.
    const stored27 = lastStored ? P.sec27Of(lastStored) : null;
    if (P.leavesNoRecovery(P.sec27Of(blob), st.claimed ? stored27 : null) && !P.leavesNoRecovery(null, stored27)) {
      const a = await ask({ title: 'No way back if the key is lost', lines: [txt('no_recovery')],
        buttons: [CANCEL, { id: 'ok', label: 'Switch it off anyway', primary: true }] });
      if (a !== 'ok') { const e = new Error('Not written.'); e.tbFriendly = true; throw e; }
    }
    return blob;
  }
  /** Sends every read and write of the settings through this module, whoever starts it. */
  function wrapConfig() {
    if (!bleLib || bleLib._sec2Wrapped) return;
    const orig = bleLib.writeConfig.bind(bleLib), read = bleLib.readConfig.bind(bleLib);
    bleLib.readConfig = (onComplete, onProgress) => read((bytes, error) => {
      if (bytes) lastStored = Uint8Array.from(bytes);
      else if (error && error.noConfig) lastStored = null;
      if (onComplete) onComplete(bytes, error);
    }, onProgress);
    const assertSourceIdle = () => {
      if (typeof tbSourcesOperation !== 'undefined' && tbSourcesOperation) {
        throw new Error('Wait for the slideshow source request to finish.');
      }
    };
    bleLib.writeConfig = async function (bytes, onComplete, bindingEdit) {
      assertSourceIdle();
      if (!bindingEdit && typeof tbGuardStorageBindings === 'function') bytes = await tbGuardStorageBindings(bytes);
      // A change of the storage bindings writes back exactly what the display returned.
      let blob = await checkWrite(bindingEdit ? bytes : await completeSecrets(Uint8Array.from(bytes)));
      if (bindingEdit) blob = await tbGuardStorageBindings(blob, bindingEdit);
      assertSourceIdle();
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
      if (typeof tbResetSlideshowSources === 'function') tbResetSlideshowSources();
      if (!bindingEdit && typeof tbResetStoreBindings === 'function') tbResetStoreBindings();
      const s27 = P.sec27Of ? P.sec27Of(blob) : null;
      const st = link && link.mode === 'sec2' ? (link.session.status || {}) : null;
      if (st && s27 && s27.showKeyOnScreen && (!st.claimed || st.locked)) {
        // Stored as 0 (rev 5 § 10.3): not a failed write. Tell why.
        addLog(txt('show_key_not_stored'), 'info'); tbFlash(txt('show_key_not_stored'), 'info');
        lastStored = P.deviceStoreUnclaimed(blob);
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
    wrapConfig();
    const r = await onConnect();
    if (r !== 'sec2') return origOnConnect();
  };
  const origOnDemand = typeof ensureAuthenticatedOnDemand === 'function' ? ensureAuthenticatedOnDemand : async () => {};
  root.ensureAuthenticatedOnDemand = async function () {
    if (link && link.mode === 'sec2' && bleLib && bleLib.sec2Link === link) {
      if (link.session.hasSession) return;
      const st = link.session.status;
      if (st?.checking) throw new Error('Checking ownership');
      if (st && !st.claimed) return;          // open device: no session needed
      if (!(await openSession())) throw new Error(txt(link.session.unsupportedKey || 'not_authorised'));
      return;
    }
    if (link && link.mode === 'refused') throw new Error(txt('seen_on_sec2'));
    return origOnDemand();
  };

  // ---- Security dialog --------------------------------------------------------------------
  async function securityMenu() {
    if (!bleLib || !bleLib.isConnected || !link || link.mode !== 'sec2') { tbFlash('Connect a firmware 3 display first.', 'info'); return; }
    const sess = link.session, name = deviceName(), s = keyStore();
    if (bleLib._loginDue()) await link.renew().catch(() => {});   // no login: the dialog offers to recover
    const st = await link.own(ss => ss.readStatus());
    const lines = [name + ': ' + (st ? st.stateName : 'unknown') + (sess.hasSession ? ', secure session open' : '')];
    const buttons = [CANCEL];
    if (st?.checking) { tbFlash('Checking ownership', 'info'); return; }
    if (st?.claimed && !sess.hasSession) buttons.push({ id: 'recover', label: 'Recover ownership' });
    if (st?.capable && st.eligibility === 0) buttons.push({ id: 'claim', label: 'Claim', primary: true });
    if (sess.hasSession) buttons.push({ id: 'rotate', label: 'Replace the key' }, { id: 'unclaim', label: 'Unclaim' });
    if (s.hasAnyKey(name)) buttons.push({ id: 'show', label: 'Show the key' }, { id: 'forget', label: 'Forget the key' });
    const a = await ask({ title: 'Security', lines, buttons, checkbox: { label: txt('no_rotate_this_display'), checked: s.noRotate(name) } });
    if (!a) return;
    const id = typeof a === 'string' ? a : a.id;
    if (a && typeof a === 'object' && !!a.checked !== s.noRotate(name)) await keyStore().locked(() => s.setNoRotate(name, !!a.checked));
    if (id === 'claim') return claim(bleLib.device);
    if (id === 'recover') return openSession(true);
    if (id === 'rotate') {
      try { await link.own(async ss => { await replaceKey(ss, { beforeOnlyKey }); await ss.readStatus(); await ss.authenticate(); }); tbFlash('Key replaced.', 'info'); } catch (e) { tbFlash(e.textKey ? txt(e.textKey) : e.message); }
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
      else if (f === 'forget') { await keyStore().locked(() => s.forget(name)); tbFlash('Key forgotten in this browser.', 'info'); }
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
    for (const id of ['tbHomeSecurity', 'tbDoneSecurity']) {
      const action = doc.getElementById(id);
      if (action) action.onclick = b.onclick;
    }
  }
  function addClaimButton() {
    for (const id of ['tbStartClaim', 'tbHomeClaim', 'tbDoneClaim']) {
      const action = root.document?.getElementById(id);
      if (action) action.onclick = () => claim(id !== 'tbStartClaim' && bleLib?.isConnected && bleLib.device?.id ? bleLib.device : null);
    }
    const bar = root.document?.getElementById('bleConnectionPanel');
    if (!bar) return;
    const button = root.document.createElement('button');
    button.type = 'button'; button.className = 'bt-btn bt-btn--outline';
    button.textContent = 'Claim a display';
    button.onclick = () => claim();
    bar.appendChild(button);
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
  captureUrlKey();
  try { addSecurityButton(); addClaimButton(); addNoRotateOption(); applySetupParams(); } catch (e) { /* page without these elements */ }

  root.TbSec2 = { takeKeyFromUrl, setupParams, stripSecrets, checkWrite, onConnect, openSession, claim,
    securityMenu, showKey, leaveSetupModeWithoutKey, keyStore, maybeRotate, showNotice, _state: () => ({ link, lastStored, pendingSecrets, linkKey }) };
})(typeof window !== 'undefined' ? window : globalThis);
