// A value that does not fit its field stays marked in the settings editor until somebody corrects it,
// also when the editor is drawn again. It would be cut to the size of the field.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { loadPage } = require('./helpers/page-dom.js');

const TOOLBOX = path.join(__dirname, '..', 'httpdocs', 'firmware', 'toolbox');
const fetch = async file => {
  const text = fs.readFileSync(path.join(TOOLBOX, file), 'utf8');
  return { ok: true, text: async () => text, json: async () => JSON.parse(text) };
};

/** The editor with the settings of a board and a panel, connected to a display. */
async function editor() {
  const page = await loadPage('firmware/toolbox/index.html', { globals: { fetch, history: { replaceState() {}, pushState() {} } } });
  for (let i = 0; i < 10; i++) await page.settled();
  page.run('bleLib = { isConnected: true }');
  // The stand-in DOM knows no nested selectors.
  const document = page.run('document'), all = document.querySelectorAll;
  document.querySelectorAll = selector => all(selector.replace('#builderUI .tb-field.is-invalid', '.is-invalid'));
  const fill = (board, panel) => page.run(`applySimpleSelection({ driverBoardId: '${board}', displayId: '${panel}', powerId: 'battery-2000' });
    instances = { packets: [] }; mergeSimpleConfigToFull(); setMode('edit'); renderEditor()`);
  fill('ee04', 'ep75-800x480');
  page.run('editorMarkClean()');   // as after a read
  return { page, fill,
    enter(name, value) { const input = page.$$('input').find(i => i.id.endsWith('-' + name)); input.value = value; input.fire('input'); },
    marked: () => page.$$('.is-invalid').map(row => row.dataset.fieldName + ': ' + row.querySelector('.tb-field__error').textContent),
    says: () => page.$('#editorChanges').textContent,
    canWrite: () => !page.$('#editorWriteBtn').disabled };
}

test('a value that does not fit stays marked when a part is added or removed', async () => {
  const e = await editor();
  e.enter('pixel_width', '70000');
  const wrong = { marked: ['pixel_width: Between 0 and 65535.'], says: '1 field needs fixing', canWrite: false };
  const now = () => ({ marked: e.marked(), says: e.says(), canWrite: e.canWrite() });
  assert.deepEqual(now(), wrong);
  e.page.run("editorAddPacket('33')");
  assert.deepEqual(now(), wrong);
  e.page.run('editorRemovePacket(instances.packets.at(-1).uid)');
  assert.deepEqual(now(), wrong);
  e.enter('pixel_width', '640');
  assert.deepEqual([e.marked(), e.canWrite()], [[], true]);
  assert.deepEqual(e.page.$$('.tb-field').filter(row => row.classList.contains('is-changed')).map(row => row.dataset.fieldName), ['pixel_width']);
});

test('the mark goes with a board that another manufacturer does not have', async () => {
  const e = await editor();
  e.page.run("instances.packets.find(p => p.pid == 2).fields.board_type = '300'; renderEditor()");   // as from an imported file
  assert.deepEqual([e.marked(), e.canWrite()], [['board_type: Between 0 and 255.'], false]);
  const manufacturer = e.page.$$('select').find(s => s.id.endsWith('-manufacturer_id'));
  manufacturer.value = '2';
  manufacturer.fire('change');
  manufacturer.closest('.tb-packet').fire('change', { target: manufacturer });   // events do not travel up in the stand-in DOM
  assert.deepEqual([e.marked(), e.canWrite()], [[], true]);
});

test('nothing is marked in the settings of any board or panel', async () => {
  const e = await editor(), ids = list => e.page.run(`simpleConfigPresets.${list}.map(p => p.id).join()`).split(',');
  const boards = ids('driverBoards'), panels = ids('displays');
  assert.ok(boards.length > 20 && panels.length > 40);
  for (const [board, panel] of [...boards.map(b => [b, 'ep75-800x480']), ...panels.map(p => ['ee04', p])]) {
    e.fill(board, panel);
    assert.ok(e.page.$$('.tb-field').length > 40, board);
    assert.deepEqual(e.marked(), [], board + ' ' + panel);
  }
});
