// Tick, label and grid steps come from the editor on every key ("0.5" starts with 0) and from
// share links. No value may keep the page drawing: it draws a bounded number of steps or none.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { loadPage } = require('./helpers/page-dom');

const drawn = (page, op) => page.$('#previewCanvas').ops.filter(o => !op || o.op === op);

async function editor(type) {
  const page = await loadPage('designer/index.html');
  page.run(`addElement('${type}')`);
  return { page, enter: (field, value) => { page.$('#' + field).value = value; page.$('#' + field).fire('input'); } };
}

for (const [type, field] of [['plot', 'xaxis_tick_every'], ['plot', 'xlegend_interval'], ['plot', 'yaxis_tick_every'],
  ['debug_grid', 'spacing'], ['debug_grid', 'label_step']]) {
  test(`${type} ${field}: 0, tiny and negative steps end`, async () => {
    const { page, enter } = await editor(type);
    for (const value of ['0', '0.000001', '-1', '-0.000001']) {
      enter(field, value);
      assert.ok(drawn(page).length < 20000, `${value} draws ${drawn(page).length} times`);
    }
  });
}

test('a plot over a wide value range has at most 100 ticks, as in Home Assistant', async () => {
  const { page, enter } = await editor('plot');
  enter('high', '10000000');
  assert.ok(drawn(page, 'fillText').length <= 120, String(drawn(page, 'fillText').length));
});

test('a pattern draws only the rectangles that can lie on the display', async () => {
  const { page, enter } = await editor('rectangle_pattern');   // 35 x 18 pixels, 10 and 2 apart, from 5, 10
  const rectangles = () => drawn(page, 'strokeRect').filter(o => o.strokeStyle === 'red').length;
  enter('y_repeat', '1000000000');
  enter('x_repeat', '1000000000');
  assert.equal(rectangles(), 18 * 25);
  enter('y_repeat', '1');
  for (const [x_start, x_offset, x_repeat, columns] of [[-900, 10, 100, 38], [700, -45, 71, 71], [20, -35, 50, 1], [20, 10, 3, 3]]) {
    enter('x_start', String(x_start));
    enter('x_offset', String(x_offset));
    enter('x_repeat', String(x_repeat));
    assert.equal(rectangles(), columns, `${x_repeat} from ${x_start}, ${35 + x_offset} pixels apart`);
  }
});

test('values that only a share link can hold end as well', async () => {
  const plot = more => `{"type":"plot","visible":true,"x_start":0,"y_start":0,"x_end":400,"y_end":200,"duration":36000,${more}}`;
  for (const element of [
    plot('"xaxis":{"tick_every":"0"}'), plot('"xlegend":{"interval":null}'), plot('"yaxis":{"tick_every":"x"}'),
    plot('"high":1e999'), plot('"low":-1e999'), plot('"duration":1e999'), plot('"x_end":1e999'),
    '{"type":"rectangle_pattern","visible":true,"fill":"red","x_repeat":1e999,"y_repeat":1e999}',
    '{"type":"debug_grid","visible":true,"spacing":"-5"}', '{"type":"debug_grid","visible":true,"label_step":-1e999}'
  ]) {
    const design = Buffer.from(`{"elements":[${element}]}`).toString('base64url');
    const page = await loadPage('designer/index.html', { search: '?design=' + design });
    assert.deepEqual(page.alerts, [], element);
    assert.equal(page.$$('.element-type').length, 1, element);
  }
});

test('a value range given as text is a range of numbers', async () => {
  const page = await loadPage('designer/index.html');
  page.run(`elements.push({ type: 'plot', visible: true, x_end: 400, y_end: 200, low: '2', high: '10', ylegend: { width: 20 }, yaxis: { tick_every: 4 } }); renderPreview()`);
  assert.deepEqual(drawn(page, 'fillText').map(o => o.args[0]).filter(t => !t.includes(':')), ['2', '6', '10']);
});

test('usual steps draw what they did', async () => {
  const plot = await editor('plot');
  plot.enter('xlegend_interval', '7200');
  const times = drawn(plot.page, 'fillText').filter(o => /^\d\d:\d\d$/.test(o.args[0]));
  assert.equal(times.length, 36000 / 7200 + 1);
  const grid = await editor('debug_grid');
  grid.enter('spacing', '40');
  assert.equal(drawn(grid.page, 'stroke').length, 800 / 40 + 480 / 40);
  assert.equal(drawn(grid.page, 'fillText').length, 800 / 80 + 480 / 80);
});
