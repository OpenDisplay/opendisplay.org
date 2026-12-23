// The designer saves every edit in this browser: the design is there again on the next visit. A
// share link is shown instead of it, and a saved design that cannot be shown is left out.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { loadPage } = require('./helpers/page-dom');

const KEY = 'opendisplay_designer';
const text = value => ({ type: 'text', visible: true, value, x: 10, y: 10, size: 20, color: 'black' });
const MINE = JSON.stringify({
  elements: [text('one'), text('two'), text('three')],
  displayConfig: { width: 400, height: 300, colorScheme: 3, panelIcType: 40, frameLayout: { frame_split: 1 } },
  selectedElementIndex: -1
});
const visit = (saved, search = '') => loadPage('designer/index.html', { saved: saved === undefined ? {} : { [KEY]: saved }, search });
const link = design => '?design=' + Buffer.from(JSON.stringify(design)).toString('base64url');
const listed = page => page.$$('.element-type').length;
const stored = page => JSON.parse(page.storage.get(KEY)).elements.map(e => e.value);

test('the next visit shows the saved design, and the next edit adds to it', async () => {
  const first = await visit();
  first.run("addElement('text')");
  const page = await visit(first.storage.get(KEY));
  assert.equal(listed(page), 1);
  assert.match(page.$('#yamlOutput').value, /value: "Hello World"/);
  page.run("addElement('text')");
  assert.deepEqual(stored(page), ['Hello World', 'Hello World']);
});

test('the display settings come back too, except what only the connected display knows', async () => {
  const page = await visit(MINE);
  assert.equal(listed(page), 3);
  assert.deepEqual(['displayWidth', 'displayHeight', 'colorSchemeSelect'].map(id => page.$('#' + id).value), ['400', '300', '3']);
  assert.equal(page.$('#previewCanvas').width, 400);
  assert.equal(page.run('displayConfig.panelIcType'), null);
  assert.ok(!page.run('displayConfig.frameLayout'));
});

test('a share link is shown instead, and the saved design stays until the first edit', async () => {
  const page = await visit(MINE, link({ elements: [text('shared')] }));
  assert.equal(listed(page), 1);
  assert.match(page.$('#yamlOutput').value, /value: "shared"/);
  assert.equal(page.storage.get(KEY), MINE);
});

test('a share link that cannot be read leaves the saved design', async () => {
  const page = await visit(MINE, '?design=nonsense');
  assert.match(page.alerts[0], /^Failed to load design from URL/);
  assert.equal(listed(page), 3);
});

/** The page in a browser tab: Share puts the design into its address, and reload() starts again from there. */
async function tab(saved = {}, search = '') {
  const location = new URL('https://opendisplay.org/designer/' + search);
  const go = (state, title, url) => { location.href = url; };
  const page = await loadPage('designer/index.html', { saved, globals: { location, history: { pushState: go, replaceState: go } } });
  page.reload = () => tab(Object.fromEntries(page.storage), location.search);
  page.address = () => location.search;
  return page;
}

test('after "Share Design" a reload shows the work done since then', async () => {
  let page = await tab();
  page.run("addElement('text')");
  await page.run('shareDesign()');
  page.run("addElement('circle'); addElement('line')");
  page = await page.reload();
  assert.equal(listed(page), 3);
  page.run("addElement('text')");
  assert.equal(stored(page).length, 4);
});

test('until the next change the address is the share link', async () => {
  let page = await tab({}, link({ elements: [text('shared')] }));
  await page.run('shareDesign()');   // a design of somebody else, passed on
  assert.match(page.address(), /^\?design=/);
  page = await page.reload();
  assert.match(page.$('#yamlOutput').value, /value: "shared"/);
  await page.run('shareDesign()');
  page.run("localStorage.setItem = () => { throw new Error('full'); }; addElement('text')");
  assert.match(page.address(), /^\?design=/, 'a browser that saves nothing still has the shared design');
});

for (const [name, saved] of Object.entries({
  'text that is not JSON': '{"elements":[',
  'an element that is not one': '{"elements":[null]}',
  'a selected element that is not one': '{"elements":[null],"selectedElementIndex":0}'
})) {
  test(`a saved design with ${name} does not break the page`, async () => {
    const page = await visit(saved);
    assert.equal(listed(page), 0);
    page.run("addElement('text')");
    assert.deepEqual(stored(page), ['Hello World']);
  });
}
