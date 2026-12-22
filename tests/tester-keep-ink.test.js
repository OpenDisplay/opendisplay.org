// BLE Tester: the config is read on every connect, a reconnect after a lost link included. What was
// drawn on the canvas stays, with its undo history; a display of another size gets it scaled.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { loadPage } = require('./helpers/page-dom');

async function tester() {
  const page = await loadPage('firmware/display/index.html');
  page.run('bleLib = Object.assign(Object.create(OpenDisplayBLE.prototype), { isConnected: true })');
  page.connect = (pixelWidth, pixelHeight, colorScheme = 4, rotation = 0) => page.run(`applyParsedConfig({ packets: [{ id: 0x20, data: [],
    displayConfig: ${JSON.stringify({ instanceNumber: 0, pixelWidth, pixelHeight, colorScheme, rotation })} }] })`);
  page.ink = () => JSON.parse(page.run('JSON.stringify({ strokes, textObjects, qrObjects, actionStack })'));
  page.canvas = page.$('#myCanvas');
  Object.assign(page.canvas, { setPointerCapture() {}, releasePointerCapture() {} });
  return page;
}

function draw(page) {
  const at = (type, clientX, clientY) => page.canvas.fire(type, { pointerType: 'mouse', pointerId: 1, clientX, clientY });
  at('pointerdown', 100, 100);
  at('pointermove', 200, 300);
  at('pointerup', 200, 300);
  page.$('#drawTextInput').value = 'Hello';
  page.run('addUserText()');
  page.$('#qrDataInput').value = 'https://opendisplay.org';
  page.run('lastTextX = 700; lastTextY = 380; addUserQR()');
}

test('a reconnect to the same display keeps strokes, text, QR codes and undo', async () => {
  const page = await tester();
  page.connect(800, 480);
  draw(page);
  const before = page.ink();
  assert.deepEqual(before.actionStack, ['stroke', 'text', 'qr']);
  page.connect(800, 480);
  assert.deepEqual(page.ink(), before);
  assert.deepEqual(page.canvas.ops.filter(o => o.op === 'fillText').map(o => o.args[0]), ['Hello'], 'it is on the canvas again');
  page.run('undoLast()');
  assert.deepEqual(page.ink(), { ...before, qrObjects: [], actionStack: ['stroke', 'text'] });
});

test('another colour scheme keeps them too', async () => {
  const page = await tester();
  page.connect(800, 480, 4);
  draw(page);
  const before = page.ink();
  page.connect(800, 480, 0);
  assert.deepEqual(page.ink(), before);
});

test('on a display of another size they move with it and stay inside', async () => {
  const page = await tester();
  page.connect(800, 480);
  draw(page);
  page.connect(400, 240);
  const { strokes, textObjects, qrObjects } = page.ink();
  assert.deepEqual(strokes[0].points, [{ x: 50, y: 50 }, { x: 100, y: 150 }]);
  assert.equal(textObjects.length, 1);
  assert.deepEqual([qrObjects[0].x, qrObjects[0].y, qrObjects[0].size], [320, 160, 80]);
});

test('turning the canvas still keeps them', async () => {
  const page = await tester();
  page.connect(800, 480);
  draw(page);
  page.run('rotateCanvas()');
  assert.deepEqual([page.canvas.width, page.canvas.height], [480, 800]);
  const { strokes, actionStack } = page.ink();
  assert.deepEqual(strokes[0].points, [{ x: 60, y: 167 }, { x: 120, y: 500 }]);
  assert.deepEqual(actionStack, ['stroke', 'text', 'qr']);
});

test('"Clear all" still clears', async () => {
  const page = await tester();
  page.connect(800, 480);
  draw(page);
  page.run('clearDrawingCanvas()');
  assert.deepEqual(page.ink(), { strokes: [], textObjects: [], qrObjects: [], actionStack: [] });
});
