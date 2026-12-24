// The QR code's content is plain text in the editor; only a plot's data and a polygon's points are JSON.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { loadPage } = require('./helpers/page-dom');

async function editor(type) {
  const page = await loadPage('designer/index.html');
  page.run(`addElement('${type}')`);
  return {
    alerts: page.alerts,
    list: () => page.$('#elementList').textContent,
    enter: (field, value) => { page.$('#' + field).value = value; page.$('#' + field).fire('input'); },
    saved: () => JSON.parse(page.storage.get('opendisplay_designer')).elements[0]
  };
}

test('a QR code takes any text, one key at a time, without an alert', async () => {
  const qr = await editor('qrcode');
  for (const text of ['h', 'ht', 'https://example.org/a?b="c"', '12345', '{"a":1}']) {
    qr.enter('data', text);
    assert.deepEqual(qr.alerts, []);
    assert.equal(qr.saved().data, text);
  }
  assert.match(qr.list(), /QR: "\{"a":1\}\.\.\."/);
});

test('an emptied QR code can be filled again', async () => {
  const qr = await editor('qrcode');
  qr.enter('data', '');
  assert.equal(qr.saved().data, undefined);
  qr.enter('data', 'x');
  assert.equal(qr.saved().data, 'x');
});

test('a QR code whose text is a number is listed', async () => {
  const page = await loadPage('designer/index.html');
  page.run("elements.push({ type: 'qrcode', visible: true, data: 12345 }); updateElementList()");
  assert.match(page.$('#elementList').textContent, /QR: "12345\.\.\."/);
});

test('plot data and polygon points are still JSON', async () => {
  const plot = await editor('plot');
  plot.enter('data', '[{"entity":"sensor.humidity"}]');
  assert.equal(plot.saved().data[0].entity, 'sensor.humidity');
  const polygon = await editor('polygon');
  polygon.enter('points', '[[1,2],[3,4],[5,6]]');
  assert.deepEqual(polygon.saved().points, [[1, 2], [3, 4], [5, 6]]);
  polygon.enter('points', '[[1,');
  assert.deepEqual(polygon.alerts, ['Invalid JSON for points']);
});
