// The designer's form follows an element that is dragged or resized with the mouse. Every key typed
// in the form writes all of its fields to the element, so an old position in it would come back.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { loadPage } = require('./helpers/page-dom');

const text = { type: 'text', visible: true, value: 'Hello', x: 10, y: 10, size: 20, color: 'black' };
const rectangle = { type: 'rectangle', visible: true, x_start: 10, x_end: 100, y_start: 10, y_end: 50, fill: null, outline: 'black', width: 1 };

// name: [element, where the mouse goes down, where it goes up, what this changes, a field typed in afterwards, its text]
const CASES = {
  'a text that was moved': [text, [15, 15], [315, 215], { x: 310, y: 210 }, 'value', 'Hello!'],
  'a text that was made larger': [text, [62, 32], [92, 32], { size: 50 }, 'color', 'red'],
  'a rectangle that was moved': [rectangle, [50, 30], [150, 130], { x_start: 110, x_end: 200, y_start: 110, y_end: 150 }, 'fill', 'red'],
  'a rectangle that was resized': [rectangle, [100, 50], [300, 250], { x_end: 300, y_end: 250 }, 'fill', 'red'],
  'a circle that was made larger': [{ type: 'circle', visible: true, x: 200, y: 200, radius: 20, fill: null, outline: 'black', width: 1 },
    [220, 200], [260, 200], { radius: 60 }, 'outline', 'red'],
  'an icon that was moved': [{ type: 'icon', visible: true, value: 'mdi:home', x: 60, y: 120, size: 100, fill: 'black' },
    [100, 150], [140, 160], { x: 100, y: 130 }, 'value', 'mdi:star'],
  'a polygon that was moved': [{ type: 'polygon', visible: true, points: [[10, 10], [50, 10], [50, 50], [10, 50]], fill: 'red', outline: 'black', width: 1 },
    [30, 30], [130, 80], { points: [[110, 60], [150, 60], [150, 100], [110, 100]] }, 'outline', 'red']
};

for (const [name, [element, from, to, changed, field, typed]] of Object.entries(CASES)) {
  test(`${name} stays so when one of its fields is changed`, async () => {
    const page = await loadPage('designer/index.html');
    page.run(`elements = [${JSON.stringify(element)}]; selectElement(0);`);
    const canvas = page.$('#previewCanvas');
    const input = id => page.$('#elementEditorContent').querySelector('#' + id);
    const now = () => JSON.parse(page.run('JSON.stringify(elements[0])'));
    const at = ([clientX, clientY]) => ({ clientX, clientY });

    canvas.fire('mousedown', at(from));
    canvas.fire('mousemove', at(to));
    canvas.fire('mouseup', at(to));
    assert.deepEqual(now(), { ...element, ...changed });
    for (const [id, value] of Object.entries(changed)) {
      assert.equal(input(id).value, typeof value === 'object' ? JSON.stringify(value) : String(value), `the form shows ${id}`);
    }

    input(field).value = typed;
    input(field).fire('input');
    const after = now();
    assert.equal(after[field], typed);
    for (const id of Object.keys(changed)) assert.deepEqual(after[id], changed[id], id);
    assert.deepEqual(JSON.parse(page.storage.get('opendisplay_designer')).elements[0], after);
  });
}

test('a drag that leaves the display updates the form as well', async () => {
  const page = await loadPage('designer/index.html');
  page.run(`elements = [${JSON.stringify(text)}]; renderPreview();`);
  const canvas = page.$('#previewCanvas');
  canvas.fire('mousedown', { clientX: 15, clientY: 15 });
  canvas.fire('mousemove', { clientX: 795, clientY: 15 });
  canvas.fire('mouseleave', { clientX: 805, clientY: 15 });
  assert.equal(page.$('#elementEditorContent').querySelector('#x').value, '790');
});
