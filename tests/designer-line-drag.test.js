// Dragging a line moves both of its ends by the same distance, whichever way it runs.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { loadPage } = require('./helpers/page-dom');

/** Drags the middle of the line [x_start, y_start, x_end, y_end] by (dx, dy). */
async function dragged([x_start, y_start, x_end, y_end], dx, dy) {
  const page = await loadPage('designer/index.html');
  page.run(`elements.push(${JSON.stringify({ type: 'line', visible: true, x_start, y_start, x_end, y_end, width: 1, fill: 'black' })})`);
  const canvas = page.$('#previewCanvas');
  const x = (x_start + x_end) / 2, y = (y_start + y_end) / 2;
  canvas.fire('mousedown', { clientX: x, clientY: y });
  canvas.fire('mousemove', { clientX: x + dx, clientY: y + dy });
  canvas.fire('mouseup');
  const line = JSON.parse(page.storage.get('opendisplay_designer')).elements[0];
  return [line.x_start, line.y_start, line.x_end, line.y_end];
}

for (const [name, line] of Object.entries({
  'a falling line': [100, 100, 300, 200],
  'a rising line': [100, 200, 300, 100],
  'a line from right to left': [300, 100, 100, 200],
  'a horizontal line': [10, 50, 100, 50]
})) {
  test(`${name} keeps its direction`, async () => {
    const [x1, y1, x2, y2] = line;
    assert.deepEqual(await dragged(line, 20, 30), [x1 + 20, y1 + 30, x2 + 20, y2 + 30]);
  });
}

test('a rising line stops at the edges of the display as a whole', async () => {
  assert.deepEqual(await dragged([100, 200, 300, 100], -500, -500), [0, 100, 200, 0]);
  assert.deepEqual(await dragged([100, 200, 300, 100], 700, 470), [600, 480, 800, 380]);
});
