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

test('a pattern of any length draws all its rectangles that lie on the display, and few others', async () => {
  const { page, enter } = await editor('rectangle_pattern');   // 35 x 18 pixels on a display of 800 x 480
  for (const [axis, size, span] of [['x', 35, 800], ['y', 18, 480]]) {
    enter('x_repeat', '1');
    enter('y_repeat', '1');
    for (const [start, offset, repeat] of [[5, 10, 3], [5, 10, 1e9], [-900, 10, 100], [-100000, 10, 5000], [-100000, 10, 1e9],
      [700, -45, 71], [90000, -45, 1e9], [20, -size, 1e9], [-50, 10, 1]]) {
      enter(`${axis}_start`, String(start));
      enter(`${axis}_offset`, String(offset));
      enter(`${axis}_repeat`, String(repeat));
      const step = size + offset;
      const shown = at => at + size > 0 && at < span;
      const drawnAt = drawn(page, 'strokeRect').filter(o => o.strokeStyle === 'red').map(o => o.args[axis === 'x' ? 0 : 1]);
      const near = Array.from({ length: Math.min(repeat, step ? 10000 : 1) }, (_, i) => start + i * step);
      assert.deepEqual([...new Set(drawnAt.filter(shown))], near.filter(shown), `${axis}: ${repeat} from ${start}, ${step} pixels apart`);
      assert.ok(drawnAt.length <= span / 9 + 5, `${drawnAt.length} drawn`);
    }
  }
});

test('values that only a share link can hold end as well', async () => {
  const plot = more => `{"type":"plot","visible":true,"x_start":0,"y_start":0,"x_end":400,"y_end":200,"duration":36000,${more}}`;
  for (const element of [
    plot('"xaxis":{"tick_every":"0"}'), plot('"xlegend":{"interval":null}'), plot('"yaxis":{"tick_every":"x"}'),
    plot('"low":100000000000000000,"high":100000000000000032,"yaxis":{"tick_every":1}'), plot('"high":1e999'), plot('"low":-1e999'), plot('"duration":1e999'), plot('"x_end":1e999'),
    '{"type":"rectangle_pattern","visible":true,"fill":"red","x_repeat":1e999,"y_repeat":1e999}',
    '{"type":"rectangle_pattern","visible":true,"x_start":-1e18,"x_repeat":1e18}',
    '{"type":"rectangle_pattern","visible":true,"y_start":-1e18,"y_repeat":1e18}',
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
