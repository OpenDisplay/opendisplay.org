// SEC2 (firmware 3.0 security) for the pages that are not the Toolbox: the designer, the BLE
// Tester and the battery page. Needs od-sec2.js, od-sec2-policy.js, od-keystore.js,
// od-sec2-session.js, ble-sec2.js and od-texts.js, loaded after ble-common.js.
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
    module.exports = factory(require('./od-keystore.js'), require('./ble-sec2.js'), require('./od-texts.js'));
  } else {
    root.OpenDisplaySec2Page = factory(root.OpenDisplayKeyStore, root.OpenDisplaySec2Link, root.OpenDisplayTexts);
    // ble-common.js declares OpenDisplayBLE as a top-level class: a global binding, not a
    // property of window.
    /* global OpenDisplayBLE */
    if (typeof OpenDisplayBLE === 'function' && root.OpenDisplaySec2Page) {
      OpenDisplayBLE.secureOnConnect = ble => root.OpenDisplaySec2Page.secure(ble);
    }
  }
})(typeof self !== 'undefined' ? self : this, function (KS, L, T) {
  if (!KS || !L || !T) return null;
  const txt = k => T.text(k);
  const g = typeof self !== 'undefined' ? self : globalThis;
  const OPEN_IN_TOOLBOX = 'To set up or claim this display, open it in the Toolbox.';

  let store = null;
  function defaultStore() {
    if (store) return store;
    let storage = null;
    try { storage = g.localStorage; storage.getItem('x'); } catch (e) { storage = null; }
    const ns = g.navigator && g.navigator.storage;
    store = new KS.KeyStore({ storage, persisted: () => (ns && ns.persisted ? ns.persisted() : Promise.resolve(false)) });
    return store;
  }
  /** ?key= on the page address (the BLE Tester's 2.x link), as a candidate. */
  function urlKey() {
    try { return KS.normKey(new URLSearchParams(g.location.search).get('key') || ''); } catch (e) { return null; }
  }
  async function defaultAsk(ble, again) {
    const msg = (again ? txt('not_authorised') + '\n\n' : 'This display is claimed. ') + 'Enter its key (32 hex characters):';
    if (typeof ble.requestKey === 'function') return ble.requestKey(again ? txt('not_authorised') : null);
    return typeof g.prompt === 'function' ? g.prompt(msg) : null;
  }

  /**
   * Run on connect. Returns 'v1' (not a SEC2 device: let the page's 2.x path run), 'sec2'
   * (session open), 'open' (SEC2, not claimed: no session needed) or 'failed' (SEC2, but no
   * session: the link stays attached so nothing falls back to v1).
   * @param {object} ble OpenDisplayBLE
   * @param {{keyStore?, ask?:(again:boolean)=>Promise<string|null>, link?}} [o]
   */
  async function secure(ble, o = {}) {
    if (!ble || !ble.isConnected) return 'v1';
    const name = (ble.device && ble.device.name) || o.name || '';
    if (!name) return 'v1';
    const ks = o.keyStore || defaultStore();
    let link = ble.sec2Link;
    if (!link || link.session.name !== name) {
      link = o.link || new L.Sec2Link(ble, { keyStore: ks, name, onError: (e, x) => ble._onSec2Error(e, x) });
      ble.attachSec2(link);
    }
    let sel;
    try { sel = await link.own(s => s.select()); } catch (e) {
      if (e.code === 'downgrade_refused') { ble.log(txt('seen_on_sec2'), 'error'); return 'failed'; }
      ble.log('SEC2 probe failed: ' + e.message, 'warning');
      ble.attachSec2(null);
      return 'v1';
    }
    if (sel.mode !== 'sec2') { ble.attachSec2(null); return 'v1'; }
    const st = sel.status;
    ble.log('Security: SEC2, ' + st.stateName + (st.claimMode ? ', claim mode' : ''), 'info');
    if (st.locked) { ble.log(txt('locked') + ' ' + OPEN_IN_TOOLBOX, 'error'); return 'failed'; }
    if (!st.claimed) { ble.log(OPEN_IN_TOOLBOX, 'info'); return 'open'; }
    // A claimed display in claim mode still needs its key for anything but a new claim (Toolbox).
    const k = urlKey();
    if (k) ks.addCandidate(name, k, 'link');
    if (st.claimMode && !ks.hasAnyKey(name)) ble.log(OPEN_IN_TOOLBOX, 'info');
    const ask = o.ask || (again => defaultAsk(ble, again));
    let again = false;
    for (let tries = 0; tries < 4; tries++) {
      if (again || !ks.hasAnyKey(name)) {
        const typed = await ask(again);
        if (!typed || !KS.normKey(typed)) { ble.log(txt('not_authorised'), 'error'); return 'failed'; }
        ks.addCandidate(name, typed, 'user');
      }
      try {
        await link.own(s => s.authenticate());
        ble.log('Secure session open', 'success');
        return 'sec2';
      } catch (e) {
        if (e.code === 'busy') { ble.log(txt('busy_retry'), 'warning'); continue; }
        if (e.code !== 'not_authorised') { ble.log('Secure session failed: ' + e.message, 'error'); return 'failed'; }
        link.session.status = null;   // the device keeps the link after AUTH_FAILED
        again = true;
      }
    }
    return 'failed';
  }

  return { secure, OPEN_IN_TOOLBOX };
});
