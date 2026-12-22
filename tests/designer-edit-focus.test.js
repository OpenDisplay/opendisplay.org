// What is typed in the designer's form stays on its own element, whatever is clicked next.
// The stand-in DOM knows no focus, so this file adds what Chrome does after typing in a field: it
// fires `change` when the field loses the focus, also when that is because the field is being removed.
// A button that is replaced between pressing and releasing the mouse gets no click.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { loadPage } = require('./helpers/page-dom');

const DESIGN = [
  { type: 'text', visible: true, value: 'first', x: 10, y: 10, size: 20, color: 'black' },
  { type: 'text', visible: true, value: 'second', x: 10, y: 100, size: 20, color: 'red' },
  { type: 'icon', visible: true, value: 'mdi:home', x: 200, y: 100, size: 60, fill: 'black' }
];

/** The designer with DESIGN[selected] in the form, and a user who types and clicks. */
async function designer(selected) {
  const page = await loadPage('designer/index.html');
  page.run(`elements = ${JSON.stringify(DESIGN)}; selectElement(${selected});`);
  const form = page.$('#elementEditorContent');
  const canvas = page.run('canvas');
  let typed = null;
  const leave = () => { const field = typed; typed = null; if (field) field.fire('change'); };
  const { set } = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(form), 'innerHTML');
  Object.defineProperty(form, 'innerHTML', { set(markup) { leave(); set.call(this, markup); } });
  return {
    type(id, text) { typed = form.querySelector('#' + id); typed.value = text; typed.fire('input'); },
    tick(id, on) { const box = form.querySelector('#' + id); box.checked = on; box.fire('input'); box.fire('change'); },
    click(button) { leave(); if (page.$$('button').includes(button)) button.click(); },
    clickCanvas(clientX, clientY) { canvas.fire('mousedown', { clientX, clientY }); leave(); canvas.fire('mouseup', { clientX, clientY }); },
    inList: (item, label) => page.$$('.element-item')[item].querySelectorAll('button').find(b => b.textContent === label),
    inForm: label => page.$('#elementEditor').querySelectorAll('button').find(b => b.textContent === label),
    selected: () => page.run('selectedElementIndex'),
    elements: () => JSON.parse(page.run('JSON.stringify(elements)')),
    saved: () => JSON.parse(page.storage.get('opendisplay_designer')).elements
  };
}

for (const [field, from, id, text, kept] of [
  ['a text', 0, 'value', 'edited', 'edited'], ['a number', 0, 'x', '50', 50], ['an icon name', 2, 'value', 'mdi:star', 'mdi:star']
]) {
  test(`${field} is typed, then another element is clicked on the canvas`, async () => {
    const d = await designer(from);
    d.type(id, text);
    d.clickCanvas(15, 105);
    assert.equal(d.selected(), 1);
    assert.equal(d.elements()[from][id], kept);
    assert.deepEqual(d.elements()[1], DESIGN[1]);
    assert.deepEqual(d.saved(), d.elements());
  });

  test(`${field} is typed, then Edit of another element is clicked once`, async () => {
    const d = await designer(from);
    d.type(id, text);
    d.click(d.inList(1, 'Edit'));
    assert.equal(d.selected(), 1);
    assert.equal(d.elements()[from][id], kept);
    assert.deepEqual(d.elements()[1], DESIGN[1]);
  });
}

test('an element of another type gets no fields of the edited one', async () => {
  const d = await designer(0);
  d.type('value', 'edited');
  d.clickCanvas(205, 105);
  assert.equal(d.selected(), 2);
  assert.deepEqual(d.elements()[2], DESIGN[2]);
});

for (const [which, from, gone] of [['before', 1, 0], ['after', 0, 1]]) {
  test(`Delete of the element ${which} the edited one takes one click and keeps the edit`, async () => {
    const d = await designer(from);
    d.type('value', 'edited');
    d.click(d.inList(gone, 'Delete'));
    assert.equal(d.selected(), -1);
    assert.deepEqual(d.elements().map(e => e.value), ['edited', 'mdi:home']);
    assert.deepEqual(d.elements()[1], DESIGN[2]);
    assert.deepEqual(d.saved(), d.elements());
  });
}

test('Cancel closes the form and leaves what was typed', async () => {
  const d = await designer(0);
  d.type('value', 'edited');
  d.click(d.inForm('Cancel'));
  assert.equal(d.selected(), -1);
  assert.deepEqual(d.elements().map(e => e.value), ['edited', 'second', 'mdi:home']);
});

test('a checkbox is saved when it is ticked', async () => {
  const d = await designer(0);
  d.tick('visible', false);
  assert.equal(d.elements()[0].visible, false);
  assert.equal(d.saved()[0].visible, false);
});
