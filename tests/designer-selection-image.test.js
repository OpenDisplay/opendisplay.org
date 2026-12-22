// The outline and handles of the selected element are an editing aid: they are on the screen, never
// in the image that is sent to the display or downloaded.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { loadPage } = require('./helpers/page-dom');

const SELECTION = '#00bfff';
const selection = canvas => canvas.ops.filter(o => o.fillStyle === SELECTION || o.strokeStyle === SELECTION).length;
const texts = canvas => canvas.ops.filter(o => o.op === 'fillText').map(o => o.args[0]);

async function withSelectedText(globals) {
  const page = await loadPage('designer/index.html', { globals });
  page.run("addElement('text')");
  page.screen = page.$('#previewCanvas');
  assert.ok(selection(page.screen) > 0, 'a new element is selected on the screen');
  return page;
}

test('the downloaded image has the design without the selection, which stays on the screen', async () => {
  const page = await withSelectedText();
  page.run('downloadImage()');
  assert.equal(page.downloads.length, 1);
  assert.equal(selection(page.downloads[0]), 0);
  assert.deepEqual(texts(page.downloads[0]), ['Hello World']);
  assert.ok(selection(page.screen) > 0);
});

test('the image sent to the display has no selection, also when it is read later', async () => {
  let sent = null;
  const link = { isConnected: true, sendCanvasToDisplay(canvas) { sent = { canvas, atOnce: selection(canvas) }; } };
  const page = await withSelectedText({ link });
  page.run('bleLib = link');
  await page.run('sendCanvasToDisplay()');
  assert.equal(sent.atOnce, 0);
  assert.equal(selection(sent.canvas), 0);
  assert.deepEqual(texts(sent.canvas), ['Hello World']);
  assert.deepEqual([sent.canvas.width, sent.canvas.height], [800, 480]);
  assert.ok(selection(page.screen) > 0);
});

test('Cancel takes the selection off the screen', async () => {
  const page = await withSelectedText();
  page.run('cancelEdit()');
  assert.equal(selection(page.screen), 0);
  assert.deepEqual(texts(page.screen), ['Hello World']);
});
