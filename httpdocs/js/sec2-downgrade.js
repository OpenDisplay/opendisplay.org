// A display this browser saw on SEC2 (firmware 3 secure sessions) now answers as firmware 2.x.
// That is what a user's own 2.x reinstall looks like, and also what another device posing as the
// display to get its 2.x key looks like. The pages refuse it (od-sec2-session.js select(),
// 'downgrade_refused'); this warning lets the user release it: a big Cancel (keep refusing) and
// a small Ignore (stop treating it as a SEC2 display in this browser, then the 2.x login runs).
// Used by the Toolbox (toolbox-sec2.js) and the other pages (sec2-page.js). Built with
// textContent and inline styles only, so it looks the same on pages without the Toolbox CSS.
'use strict';

(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.OpenDisplaySec2Downgrade = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  /** fw from the refusal (Sec2SessionError.fw); the warning is offered for a 2.x answer only. */
  function applies(e) {
    return !!(e && e.code === 'downgrade_refused' && e.fw && typeof e.fw.major === 'number' && e.fw.major < 3);
  }

  function texts(name, fw) {
    const n = name || 'This display';
    return {
      title: 'Warning: this display no longer uses secure sessions',
      lines: [
        n + ' used firmware 3 secure sessions in this browser before. Now it reports firmware ' + fw.text + ', which has none.',
        'This is expected if you installed firmware 2.x on it yourself. If you did not, another device may be posing as your display to get its key: cancel and check the display.',
        'Ignore: this browser stops treating ' + n + ' as a secure-session display and asks for its firmware 2.x key.'
      ],
      cancel: 'Cancel',
      ignore: 'Ignore'
    };
  }

  /**
   * Show the warning. Resolves true for Ignore, false for Cancel (Escape and closing count as
   * Cancel). Without a document (no page), false.
   */
  function ask({ doc, name, fw }) {
    if (!doc || typeof doc.createElement !== 'function') return Promise.resolve(false);
    const t = texts(name, fw);
    const dlg = doc.createElement('dialog');
    dlg.className = 'tb-dialog od-downgrade';
    dlg.setAttribute('role', 'alertdialog');
    dlg.style.cssText = 'width:min(440px,calc(100vw - 32px));box-sizing:border-box;padding:18px;border:2px solid #c0392b;' +
      'border-radius:14px;background:var(--od-paper,Canvas);color:var(--fg1,CanvasText);font-family:var(--font-sans,system-ui,sans-serif)';
    const h = doc.createElement('h2');
    h.textContent = t.title;
    h.style.cssText = 'margin:0 0 10px;font-size:1.15rem;line-height:1.3;color:#c0392b';
    dlg.appendChild(h);
    for (const l of t.lines) {
      const p = doc.createElement('p');
      p.textContent = l;
      p.style.cssText = 'margin:0 0 10px;font-size:.92rem;line-height:1.45';
      dlg.appendChild(p);
    }
    const cancel = doc.createElement('button');
    cancel.type = 'button';
    cancel.className = 'bt-btn bt-btn--primary';
    cancel.dataset.id = 'cancel';
    cancel.textContent = t.cancel;
    cancel.style.cssText = 'display:block;width:100%;min-height:52px;margin:8px 0 0;font-size:1.05rem;font-weight:700';
    const ignore = doc.createElement('button');
    ignore.type = 'button';
    ignore.className = 'od-downgrade__ignore';
    ignore.dataset.id = 'ignore';
    ignore.textContent = t.ignore;
    ignore.style.cssText = 'display:block;margin:10px auto 0;padding:4px 8px;border:0;background:none;color:inherit;' +
      'opacity:.7;font-size:.8rem;text-decoration:underline;cursor:pointer';
    dlg.appendChild(cancel);
    dlg.appendChild(ignore);
    (doc.body || doc.documentElement).appendChild(dlg);
    return new Promise(resolve => {
      const done = v => { try { dlg.close(); } catch (e) { /* closed */ } dlg.remove(); resolve(v); };
      cancel.onclick = () => done(false);
      ignore.onclick = () => done(true);
      dlg.oncancel = e => { if (e && e.preventDefault) e.preventDefault(); done(false); };
      dlg.showModal();
      if (cancel.focus) cancel.focus();
    });
  }

  return { applies, texts, ask };
});
