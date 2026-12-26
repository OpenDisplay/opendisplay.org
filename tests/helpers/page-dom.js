// Loads a page of the site in node: its real markup and scripts on a small stand-in DOM, no
// browser and no packages. A canvas keeps a list of what is drawn on it (canvas.ops, emptied when
// all of it is filled or its size is set); drawing without end throws instead of hanging the test.
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..', '..', 'httpdocs');
const VOID = new Set(['br', 'col', 'hr', 'img', 'input', 'link', 'meta', 'path', 'source']);
const ENTITIES = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&nbsp;': '\u00a0' };
const MAX_OPS = 200000;

class El {
  constructor(page, tag) {
    Object.assign(this, { page, tag, childNodes: [], parentNode: null, attrs: {}, listeners: {}, dataset: {}, ops: [] });
    this.style = { setProperty(k, v) { this[k] = v; }, removeProperty(k) { delete this[k]; } };
    this.checked = this.disabled = this.hidden = false;
  }

  get tagName() { return this.tag.toUpperCase(); }
  get id() { return this.attrs.id || ''; }
  set id(v) { this.attrs.id = String(v); }
  get type() { return this.attrs.type || (this.tag === 'input' ? 'text' : ''); }
  set type(v) { this.attrs.type = v; }
  get className() { return this.attrs.class || ''; }
  set className(v) { this.attrs.class = v; }
  get classList() {
    const all = () => this.className.split(/\s+/).filter(Boolean);
    const put = (c, on) => { this.className = all().filter(x => x !== c).concat(on ? c : []).join(' '); return on; };
    return { contains: c => all().includes(c), add: (...cs) => cs.forEach(c => put(c, true)),
      remove: (...cs) => cs.forEach(c => put(c, false)), toggle: (c, on = !all().includes(c)) => put(c, on) };
  }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  getAttribute(k) { return this.attrs[k] ?? null; }
  removeAttribute(k) { delete this.attrs[k]; }

  get children() { return this.childNodes.filter(n => n instanceof El); }
  get firstChild() { return this.childNodes[0] || null; }
  get lastChild() { return this.childNodes[this.childNodes.length - 1] || null; }
  get textContent() { return this.childNodes.map(n => (n instanceof El ? n.textContent : n)).join(''); }
  set textContent(v) { this.childNodes = [String(v)]; }
  get innerHTML() { return this.markup ?? this.textContent; }
  set innerHTML(v) { this.markup = String(v); this.childNodes = []; parse(this.page, this.markup, this); }
  insertBefore(c, next) {
    c.remove();
    c.parentNode = this;
    this.childNodes.splice(next ? this.childNodes.indexOf(next) : this.childNodes.length, 0, c);
    return c;
  }
  appendChild(c) { return this.insertBefore(c, null); }
  append(...nodes) { nodes.forEach(n => (n instanceof El ? this.appendChild(n) : this.childNodes.push(String(n)))); }
  prepend(n) { n.remove(); this.insertBefore(n, this.firstChild); }
  replaceChildren(...nodes) { this.childNodes = []; this.append(...nodes); }
  removeChild(c) { this.childNodes = this.childNodes.filter(n => n !== c); return c; }
  remove() { if (this.parentNode) this.parentNode.removeChild(this); this.parentNode = null; }

  /** Descendants matching tag, #id, .class or tag.class; several with commas. */
  querySelectorAll(sel) {
    const wanted = sel.split(',').map(s => /^([\w-]*)(?:#([\w-]+))?(?:\.([\w-]+))?$/.exec(s.trim())).filter(Boolean);
    const found = [];
    const walk = e => e.children.forEach(c => {
      if (wanted.some(([, tag, id, cls]) => (!tag || c.tag === tag) && (!id || c.id === id) && (!cls || c.classList.contains(cls)))) found.push(c);
      walk(c);
    });
    walk(this);
    return found;
  }
  querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
  closest(sel) {
    const all = this.page.$$(sel);
    let e = this;
    while (e && !all.includes(e)) e = e.parentNode;
    return e;
  }

  get options() { return this.querySelectorAll('option'); }
  get selectedOptions() { return this.options.filter(o => o.value === this.value).slice(0, 1); }
  get value() {
    if (this.tag === 'option') return this.attrs.value ?? this.textContent;
    if (this.tag !== 'select') return this.typed ?? this.attrs.value ?? '';
    const picked = this.picked ?? this.options.find(o => 'selected' in o.attrs) ?? this.options[0];
    return this.options.includes(picked) ? picked.value : '';
  }
  // As in a browser, a select takes only the value of one of its options and is '' otherwise.
  set value(v) {
    if (this.tag === 'option') this.attrs.value = String(v);
    else if (this.tag === 'select') this.picked = this.options.find(o => o.value === String(v)) || false;
    else this.typed = String(v);
  }

  addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
  /** Runs the element's handlers for an event, an onclick="…" of the markup included. */
  fire(type, props = {}) {
    const event = { type, target: this, preventDefault() {}, stopPropagation() {}, ...props };
    if (this.attrs['on' + type]) this.page.run(this.attrs['on' + type]);
    if (this['on' + type]) this['on' + type](event);
    for (const fn of this.listeners[type] || []) fn.call(this, event);
  }
  click() { this.fire('click'); }
  focus() {}

  get width() { return this.size?.[0] ?? Number(this.attrs.width || 300); }
  set width(v) { this.size = [Number(v), this.height]; this.ops = []; }
  get height() { return this.size?.[1] ?? Number(this.attrs.height || 150); }
  set height(v) { this.size = [this.width, Number(v)]; this.ops = []; }
  getBoundingClientRect() { return { left: 0, top: 0, width: this.width, height: this.height }; }
  getContext() { return (this.context ||= context2d(this)); }
  toBlob(done) { done({ ops: [...this.ops] }); }
}

function context2d(canvas) {
  const state = { fillStyle: '#000000', strokeStyle: '#000000', lineWidth: 1, font: '10px sans-serif' };
  const results = {
    measureText: t => ({ width: String(t).length * parseFloat(state.font) / 2 }),
    getImageData: (x, y, w, h) => ({ width: w, height: h, data: new Uint8ClampedArray(w * h * 4) })
  };
  const draw = (op, args) => {
    if (op === 'fillRect' && args[0] <= 0 && args[1] <= 0 && args[2] >= canvas.width && args[3] >= canvas.height) canvas.ops = [];
    if (op === 'drawImage' && args[0].ops.length) canvas.ops.push(...args[0].ops);
    else canvas.ops.push({ op, args, fillStyle: state.fillStyle, strokeStyle: state.strokeStyle });
    if (canvas.ops.length > MAX_OPS) throw new Error('drawing does not end');
  };
  return new Proxy(state, { get: (_, k) => state[k] ?? results[k] ?? ((...args) => draw(k, args)) });
}

/** Enough HTML for the site's own pages and templates: tags, attributes and text. */
function parse(page, markup, into) {
  let at = into;
  const text = s => s.replace(/&\w+;/g, e => ENTITIES[e] || e);
  for (const [, close, tag, attrs, chars] of markup.matchAll(/<(\/?)([a-z][\w-]*)((?:"[^"]*"|'[^']*'|[^>"'])*)>|([^<]+|<)/gi)) {
    if (chars !== undefined) { at.childNodes.push(text(chars)); continue; }
    const name = tag.toLowerCase();
    if (close) {
      let open = at;
      while (open !== into && open.tag !== name) open = open.parentNode;
      if (open !== into) at = open.parentNode;
      continue;
    }
    const el = new El(page, name);
    for (const [, k, dq, sq, bare] of attrs.matchAll(/([\w-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"']+)))?/g)) el.attrs[k] = text(dq ?? sq ?? bare ?? '');
    for (const flag of ['checked', 'disabled', 'hidden']) el[flag] = flag in el.attrs;
    at.appendChild(el);
    if (!VOID.has(name) && !attrs.endsWith('/')) at = el;
  }
}

/**
 * Loads httpdocs/<file>, runs its scripts in order and then its DOMContentLoaded and load handlers.
 * search: the query string; saved: the content of localStorage; globals: what else the page finds.
 */
async function loadPage(file, { search = '', saved = {}, globals = {} } = {}) {
  const html = fs.readFileSync(path.join(ROOT, file), 'utf8');
  const page = { alerts: [], downloads: [], storage: new Map(Object.entries(saved)) };
  const body = new El(page, 'body');
  parse(page, html.replace(/^[\s\S]*?<body[^>]*>/, '').replace(/<!--[\s\S]*?-->|<(script|style)\b[\s\S]*?<\/\1>/g, ''), body);
  const events = new El(page, 'window');
  const addEventListener = (type, fn) => events.addEventListener(type, fn);
  class PageURL extends URL {
    static createObjectURL(blob) { page.downloads.push(blob); return 'blob:'; }
    static revokeObjectURL() {}
  }
  const ctx = vm.createContext({
    addEventListener, URL: PageURL, URLSearchParams, TextEncoder, TextDecoder, atob, btoa, crypto: globalThis.crypto,
    console: { log() {}, info() {}, warn() {}, error() {} }, setTimeout: () => 0, clearTimeout() {}, setInterval: () => 0, clearInterval() {},
    navigator: { userAgent: 'node' }, location: new URL('https://opendisplay.org/' + file + search), history: { replaceState() {} },
    alert: text => { page.alerts.push(String(text)); }, fetch: () => Promise.reject(new Error('offline')), CanvasRenderingContext2D: class {},
    Option: function (text, value) { return Object.assign(new El(page, 'option'), { textContent: text, value }); },
    localStorage: { getItem: k => page.storage.get(k) ?? null, setItem: (k, v) => { page.storage.set(k, String(v)); }, removeItem: k => { page.storage.delete(k); } },
    document: { addEventListener, body, head: new El(page, 'head'), documentElement: body, getElementById: id => body.querySelector('#' + id), createElement: tag => new El(page, tag),
      createTextNode: text => ({ remove() {}, toString: () => String(text) }),
      querySelector: sel => body.querySelector(sel), querySelectorAll: sel => body.querySelectorAll(sel) },
    ...globals
  });
  ctx.window = ctx;
  /** Runs code as a script of the page; a loop without end throws after five seconds. */
  page.run = code => vm.runInContext(code, ctx, { timeout: 5000 });
  page.$ = sel => body.querySelector(sel);
  page.$$ = sel => body.querySelectorAll(sel);
  page.settled = async () => { for (let i = 0; i < 5; i++) await new Promise(done => setImmediate(done)); };
  for (const [, attrs, code] of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g)) {
    if (attrs.includes('type="module"')) continue;
    const src = /\bsrc="([^"]+)"/.exec(attrs);
    page.run(src ? fs.readFileSync(path.join(ROOT, src[1].startsWith('/') ? '' : path.dirname(file), src[1]), 'utf8') : code);
  }
  events.fire('DOMContentLoaded');
  events.fire('load');
  await page.settled();
  return page;
}

module.exports = { loadPage };
