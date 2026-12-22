// A design from a share link (?design=…) is foreign data: the element list shows it as text.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { loadPage } = require('./helpers/page-dom');

const open = elements => loadPage('designer/index.html',
  { search: '?design=' + Buffer.from(JSON.stringify({ elements })).toString('base64url') });
const MARKUP = '<img src=x onerror=alert(1)>';

for (const [name, element] of Object.entries({
  'the type': { type: MARKUP },
  'a text': { type: 'text', value: MARKUP, x: 1, y: 2 },
  'an icon name': { type: 'icon', value: MARKUP, x: 1, y: 2 },
  'a coordinate': { type: 'line', x_start: MARKUP, y_start: 2, x_end: 3, y_end: 4 },
  'any other field': { type: 'circle', fill: MARKUP }
})) {
  test(`markup in ${name} of a shared element is listed as text`, async () => {
    const page = await open([element]);
    const list = page.$('#elementList');
    assert.equal(list.querySelectorAll('.element-item').length, 1);
    assert.equal(list.querySelectorAll('img').length, 0, 'no element of the link is in the page');
    assert.ok(list.textContent.includes('<img src=x'), list.textContent);
  });
}

test('an unknown type is listed by its name, next to working buttons', async () => {
  const page = await open([{ type: 'hologram', visible: true }, { type: 'text', value: 'a < b', visible: true, x: 1, y: 2 }]);
  const items = page.$$('.element-item');
  assert.deepEqual(items.map(i => i.querySelector('.element-type').textContent), ['hologram', 'text']);
  assert.ok(items[1].textContent.includes('"a < b" at (1, 2)'));
  const [edit, remove] = items[1].querySelectorAll('button');
  edit.click();
  assert.equal(page.$('#value').value, 'a < b');
  remove.click();
  assert.deepEqual(page.$$('.element-type').map(e => e.textContent), ['hologram']);
});
