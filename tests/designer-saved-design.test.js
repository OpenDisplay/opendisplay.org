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
