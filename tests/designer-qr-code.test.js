// The designer draws the QR code Home Assistant's drawcustom draws for the same element: a real one,
// error correction H, in the same size. The sizes are those of its renderer (python qrcode, fit=True).
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { loadPage } = require('./helpers/page-dom');

const URL_TEXT = 'https://opendisplay.org';
// Format information of level H with masks 0 to 7 (ISO 18004): a scanner reads this first.
const FORMAT_H = ['001011010001001', '001001110111110', '001110011100111', '001100111010000',
  '000011101100010', '000001001010101', '000110100001100', '000100000111011'];

async function withCode(fields) {
  const page = await loadPage('designer/index.html');
  const element = { type: 'qrcode', visible: true, x: 140, y: 50, color: 'black', bgcolor: 'white', ...fields };
  page.run(`elements.push(${JSON.stringify(element)}); renderPreview()`);
  page.element = () => JSON.parse(page.run('JSON.stringify(elements[0])'));
  return page;
}

/** The drawn square and its dark modules, from the filled boxes after the white display. */
function drawn(page, boxsize = 2, border = 1) {
  const [, back, ...boxes] = page.$('#previewCanvas').ops.filter(o => o.op === 'fillRect');
  if (!back) return null;
  const dark = new Set(boxes.map(o => `${(o.args[1] - 50) / boxsize - border},${(o.args[0] - 140) / boxsize - border}`));
  return { size: back.args[2], bit: (row, col) => (dark.has(row + ',' + col) ? '1' : '0') };
}

for (const [name, fields, size] of [
  ['the default element', { data: URL_TEXT, boxsize: 2, border: 2 }, 66],
  ['no border', { data: URL_TEXT, boxsize: 3, border: 0 }, 87],
  ['no box size and border given', { data: URL_TEXT }, 62],
  ['a Wi-Fi code', { data: 'WIFI:T:WPA;S:Home;P:correct horse battery;;', boxsize: 2, border: 2 }, 82],
  ['a long link', { data: 'https://example.org/a/rather/long/path?with=some&more=parameters&and=a-token-0123456789abcdef', boxsize: 4, border: 1 }, 220]
]) {
  test(`${name}: a level H code of ${size} pixels`, async () => {
    const page = await withCode(fields);
    const { size: side, bit } = drawn(page, fields.boxsize, fields.border);
    assert.equal(side, size);
    const format = [0, 1, 2, 3, 4, 5, 7, 8].map(col => bit(8, col)).concat([7, 5, 4, 3, 2, 1, 0].map(row => bit(row, 8))).join('');
    assert.ok(FORMAT_H.includes(format), format);
    const n = side / (fields.boxsize || 2) - 2 * (fields.border ?? 1);
    const code = page.run(`new QRCode(document.createElement('div'), { text: ${JSON.stringify(fields.data)} })._oQRCode`);
    for (let row = 0; row < n; row++) for (let col = 0; col < n; col++) assert.equal(bit(row, col), code.isDark(row, col) ? '1' : '0', `${row},${col}`);
  });
}

test('the outline, the clickable area and the resize handles follow the drawn size', async () => {
  const page = await withCode({ data: URL_TEXT, boxsize: 2, border: 2 });
  const canvas = page.$('#previewCanvas');
  canvas.fire('mousedown', { clientX: 140 + 64, clientY: 50 + 40 });
  canvas.fire('mouseup');
  assert.deepEqual(canvas.ops.find(o => o.op === 'strokeRect').args, [138, 48, 70, 70]);
  canvas.fire('mousedown', { clientX: 140 + 66, clientY: 50 + 66 });
  canvas.fire('mousemove', { clientX: 140 + 99, clientY: 50 + 66 });
  canvas.fire('mouseup');
  assert.equal(page.element().boxsize, 3, 'half as wide again: 3 instead of 2 pixels per box');
});

test('no text, or one too long for a QR code, draws none and leaves the rest', async () => {
  for (const data of ['', 'x'.repeat(1300)]) {
    const page = await withCode({ data });
    assert.equal(drawn(page), null);
    page.run("addElement('text')");
    assert.equal(page.$('#previewCanvas').ops.filter(o => o.op === 'fillText').length, 1);
  }
});
