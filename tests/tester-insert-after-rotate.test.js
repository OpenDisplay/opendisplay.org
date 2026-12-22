// BLE Tester: a new text or QR code goes where the preview was tapped, also when the screen was
// rotated in between.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { loadPage } = require('./helpers/page-dom');

/** The page after a tap on its 800x480 preview. */
async function tapped(x, y) {
  const page = await loadPage('firmware/display/index.html');
  const screen = page.$('#myCanvas');
  screen.setPointerCapture = screen.releasePointerCapture = () => {};
  for (const type of ['pointerdown', 'pointerup']) screen.fire(type, { pointerType: 'mouse', pointerId: 1, clientX: x, clientY: y });
  return page;
}
const size = page => [page.$('#myCanvas').width, page.$('#myCanvas').height];

function add(page, what) {
  page.$(what === 'text' ? '#drawTextInput' : '#qrDataInput').value = 'Hello';
  page.$(what === 'text' ? '#addTextBtn' : '#addQRBtn').click();
  const { x, y } = page.run(what === 'text' ? 'textObjects' : 'qrObjects').at(-1);
  return [x, y];
}

for (const what of ['text', 'QR code']) {
  test(`a ${what} added after rotating goes to the same place of the turned screen`, async () => {
    const page = await tapped(700, 100);
    page.$('#rotateCanvasBtn').click();
    assert.deepEqual(size(page), [480, 800]);
    assert.deepEqual(add(page, what), [420, 167]);
  });

  test(`a ${what} added after turning the screen all the way round goes where it was tapped`, async () => {
    const page = await tapped(700, 100);
    for (let i = 0; i < 4; i++) page.$('#rotateCanvasBtn').click();
    assert.deepEqual(size(page), [800, 480]);
    assert.deepEqual(add(page, what), [700, 100]);
  });
}

test('a text that was there before rotating and one added after it end up in the same place', async () => {
  const page = await tapped(700, 100);
  add(page, 'text');
  page.$('#rotateCanvasBtn').click();
  const { x, y } = page.run('textObjects')[0];
  assert.deepEqual(add(page, 'text'), [x, y]);
});
