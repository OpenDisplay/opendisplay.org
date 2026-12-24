// SEC2 (firmware 3.0 security) for the pages that are not the Toolbox: the designer, the BLE
// Tester and the battery page. Needs od-sec2.js, od-sec2-policy.js, od-keystore.js,
// od-sec2-session.js, ble-sec2.js, od-texts.js and sec2-downgrade.js, loaded after ble-common.js.
//
// On every connect (OpenDisplayBLE.secureOnConnect, awaited before the page's onConnect):
//   - 2.x devices: nothing changes ('v1'); the page's own v1 login still runs;
//   - a 3.x device with SEC2: the link is attached, so the v1 login (0x0050) is never sent;
//     a claimed device gets a sealed session with the keys this browser stored (the Toolbox's
//     store, the same localStorage entry), asking for a key when none works;
//   - unclaimed: works without a session; claiming and setup stay in the Toolbox.
// No wizard, no claim, no key rotation here: those need the Toolbox.
'use strict';

(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./od-keystore.js'), require('./ble-sec2.js'), require('./od-texts.js'), require('./sec2-downgrade.js'));
  } else {
    root.OpenDisplaySec2Page = factory(root.OpenDisplayKeyStore, root.OpenDisplaySec2Link, root.OpenDisplayTexts, root.OpenDisplaySec2Downgrade);
    // ble-common.js declares OpenDisplayBLE as a top-level class: a global binding, not a
    // property of window.
    /* global OpenDisplayBLE */
    if (typeof OpenDisplayBLE === 'function' && root.OpenDisplaySec2Page) {
      OpenDisplayBLE.secureOnConnect = ble => root.OpenDisplaySec2Page.secure(ble);
    }
  }
})(typeof self !== 'undefined' ? self : this, function (KS, L, T, D) {
  if (!KS || !L || !T) return null;
  const txt = k => T.text(k);
  const g = typeof self !== 'undefined' ? self : globalThis;
  const OPEN_IN_TOOLBOX = 'To set up or claim this display, open it in the Toolbox.';
  const RESET_STEPS = 'The steps: https://opendisplay.org/firmware/upgrade-3.html#factory-reset';
  const CLAIM_MODE_NOTICE = 'This display is in setup (claim mode) and refuses images until setup ends. Try again later.';
  /** parseReadIdent() from od-v3.js when loaded; else the few fields this page needs. */
  function parseIdent(raw) {
    const V3 = g.OpenDisplayV3 || (typeof require === 'function' ? (() => { try { return require('./od-v3.js'); } catch (e) { return null; } })() : null);
    if (V3 && V3.parseReadIdent) return V3.parseReadIdent(raw);
    const b = raw ? Uint8Array.from(raw) : null;
    if (!b || b.length < 5 || b[0] !== 0x00 || b[1] !== 0x46) return null;
    const o = 5 + 7 * b[4];
    const f = o < b.length ? b[o] : null;
    return { protoMinor: b[2], target: b[3], flags: f, sec2: !!(f & 0x08), claimed: !!(f & 0x10), claimMode: !!(f & 0x20) };
  }

  let store = null;
  function defaultStore() {
    if (store) return store;
    let storage = null;
    try { storage = g.localStorage; storage.getItem('x'); } catch (e) { storage = null; }
    const ns = g.navigator && g.navigator.storage;
    store = new KS.KeyStore({ storage, persisted: () => (ns && ns.persisted ? ns.persisted() : Promise.resolve(false)) });
    return store;
  }
  const param = k => { try { return new URLSearchParams(g.location.search).get(k) || ''; } catch (e) { return ''; } };
  const keyDisplay = KS.linkDisplay(g.location?.search);
  /** ?key= on the page address (the BLE Tester's 2.x link), if it is for this display: a connected one, or a name. */
  function linkKey(display) {
    return (typeof display === 'string' ? display === keyDisplay.name : keyDisplay.is(display)) ? KS.normKey(param('key')) : null;
  }
  async function defaultAsk(ble, again, problem) {
    const why = problem || (again ? txt('not_authorised') + ' ' + RESET_STEPS : null);
    const msg = (why ? why + '\n\n' : 'This display is claimed. ') + 'Enter its key (32 hex characters):';
    if (typeof ble.requestKey === 'function') return ble.requestKey(why);
    return typeof g.prompt === 'function' ? g.prompt(msg) : null;
  }

  /**
   * Run on connect. Returns 'v1' (not a SEC2 device: let the page's 2.x path run), 'sec2'
   * (session open), 'open' (SEC2, not claimed: no session needed) or 'failed' (SEC2, but no
   * session: the link stays attached so nothing falls back to v1).
   * @param {object} ble OpenDisplayBLE
   * @param {{keyStore?, ask?:(again:boolean, problem?:string)=>Promise<string|null>, recover?:()=>Promise<boolean>, link?, confirmDowngrade?:({name,fw})=>Promise<boolean>}} [o]
   */
  async function secure(ble, o = {}) {
    if (!ble || !ble.isConnected) return 'v1';
    const k = linkKey(ble.device);   // on every connection: the first display that fits is the one the key is for
    const name = (ble.device && ble.device.name) || o.name || '';
    if (!name) return 'v1';
    const v1Key = ble.encryptionSession.masterKey;
    /** No secure sessions: go on with the 2.x key that attachSec2() has dropped. */
    const v1 = () => { ble.attachSec2(null); ble.encryptionSession.masterKey = v1Key; return 'v1'; };
    const ks = o.keyStore || defaultStore();
    let link = ble.sec2Link;
    if (!link || !link.transport.connected || link.session.name !== name) {
      link = o.link || new L.Sec2Link(ble, { keyStore: ks, name, onError: (e, x) => ble._onSec2Error(e, x) });
      ble.attachSec2(link);
    }
    // OpenDisplay § 11.2 MUST 4/5: READ_IDENT decides. Its flags say whether the display has
    // security (0x08 SEC_V2), is claimed (0x10) or is in claim mode (0x20). Old firmware answers
    // FF 46 or nothing within 2 s: carry on as a display without security, unless this browser
    // saw it on SEC2 before (then select() refuses the downgrade).
    const pinned = !!(ks && typeof ks.isPinned === 'function' && ks.isPinned(name));
    let ident = null;
    try {
      const raw = await link.own(s => s.readIdent());
      ident = parseIdent(raw);
    } catch (e) { ident = null; }
    ble.ident = ident;
    ble.identAnswered = !!ident;
    if (!pinned && (!ident || (ident.flags != null && !ident.sec2))) {
      if (!ident) ble.log('No READ_IDENT answer (old firmware): the display is treated as having no security', 'info');
      return v1();
    }
    if (ident && ident.claimMode && !ident.claimed) ble.log(CLAIM_MODE_NOTICE, 'warning');
    let sel;
    try { sel = await link.own(s => s.select()); } catch (e) {
      if (e.code === 'downgrade_refused') {
        if (D && D.applies(e)) {
          const confirm = o.confirmDowngrade || (x => D.ask(Object.assign({ doc: g.document }, x)));
          if (await confirm({ name, fw: e.fw })) {
            await ks.locked(() => ks.unpin(name));
            ble.log(name + ' runs firmware ' + e.fw.text + ' now: no longer treated as a secure-session display in this browser', 'warning');
            return v1();
          }
        }
        ble.log(txt('seen_on_sec2'), 'error');
        return 'failed';
      }
      ble.log('SEC2 probe failed: ' + e.message, 'warning');
      link.session.mode = 'refused';
      return 'failed';
    }
    if (sel.mode !== 'sec2') return v1();
    const st = sel.status;
    ble.log('Security: SEC2, ' + st.stateName + (st.claimMode ? ', claim mode' : ''), 'info');
    if (st.checking) { ble.log('Checking ownership', 'warning'); return 'failed'; }
    if (st.locked) { ble.log(txt('locked') + ' ' + RESET_STEPS, 'error'); return 'failed'; }
    if (!st.claimed) { ble.log(OPEN_IN_TOOLBOX, 'info'); return 'open'; }
    // A claimed display in claim mode still needs its key for anything but a new claim (Toolbox).
    if (k) await ks.locked(() => ks.addCandidate(name, k, 'link'));
    if (st.claimMode && !ks.hasAnyKey(name)) ble.log(OPEN_IN_TOOLBOX, 'info');
    const ask = o.ask || ((again, problem) => defaultAsk(ble, again, problem));
    let again = false;
    for (let tries = 0; tries < 2; tries++) {
      if (again || !ks.hasAnyKey(name)) {
        let typed = await ask(again);
        while (typed && !KS.keyFromText(typed)) typed = await ask(again, KS.keyProblem(typed));
        if (typed == null || (typed === '' && !again)) { ble.keyDeclined = true; return 'failed'; }
        if (typed) await ks.locked(() => ks.addCandidate(name, KS.keyFromText(typed), 'user'));
      }
      try {
        await link.own(s => s.authenticate({ restart: again }));
        ble.keyDeclined = false;
        ble.log('Secure session open', 'success');
        return 'sec2';
      } catch (e) {
        if (e.code === 'busy') { ble.log(txt('busy_retry'), 'warning'); return 'failed'; }
        if (e.code !== 'exhausted') { ble.log('Secure session failed: ' + (e.code === 'unsupported' ? txt(e.textKey) : e.message), 'error'); return 'failed'; }
        ble.log('Ownership unconfirmed', 'warning');
        const recover = o.recover || (() => g.confirm?.('Ownership unconfirmed. Recover ownership? Enter a replacement key or leave it blank to retry saved credentials.'));
        if (again || !(await recover())) { ble.keyDeclined = true; return 'failed'; }
        link.session.status = null;
        again = true;
      }
    }
    return 'failed';
  }

  return { secure, linkKey, OPEN_IN_TOOLBOX, CLAIM_MODE_NOTICE };
});
