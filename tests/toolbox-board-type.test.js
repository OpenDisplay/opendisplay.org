// The board in the editor is a list from config.yaml. The presets of a newer firmware can bring a board
// number that is not in it yet: opening the settings must leave such a number as it is.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { cut, schemaOf, storageSource, compositionSource } = require('./helpers/toolbox-compose.js');
const P = require('../httpdocs/js/od-sec2-policy.js');

/** What the editor's fields need of an element. As in a browser, a select only takes the value of one of its options. */
function element(tag) {
  const e = { tagName: tag.toUpperCase(), children: [], dataset: {}, listeners: [], classList: { add() {}, toggle() {} },
    appendChild(child) { e.children.push(child); },
    removeChild(child) { e.children.splice(e.children.indexOf(child), 1); },
    addEventListener(_, fn) { e.listeners.push(fn); },
    get lastChild() { return e.children.at(-1); } };
  let picked = null;
  return tag !== 'select' ? e : Object.defineProperties(e, {
    options: { get: () => e.children },
    innerHTML: { set() { e.children = [{ value: '', textContent: 'Not set' }]; picked = e.children[0]; } },
    selectedIndex: { get: () => Math.max(0, e.children.indexOf(picked)) },
    value: { get: () => e.children[e.selectedIndex].value, set(v) { picked = e.children.find(o => o.value === String(v)); } }
  });
}

function editor(fields) {
  const packet = { uid: 'm', pid: '2', fields };
  const ctx = {
    TextEncoder, console: { log() {}, warn() {} }, bleLib: null, schema: schemaOf(), instances: { packets: [packet] },
    document: { createElement: element, getElementById: () => ({}) },
    OpenDisplayV3: require('../httpdocs/js/od-v3.js'), OpenDisplaySlideshow: require('../httpdocs/js/od-slideshow.js'),
    editorFieldIsWide: () => false, editorFieldLabel: name => name, editorFieldKey: () => element('code'),
    editorFieldHelp: () => '', editorFieldChanged: () => false, editorEnumOptionText: (_, entry) => entry.name
  };
  vm.createContext(ctx);
  vm.runInContext([storageSource(), compositionSource()].concat(['renderEditorField', 'updateConditionalEnum', 'editorValidate'].map(cut)).join('\n'), ctx);
  const def = ctx.schema.packet_types[2], card = element('section');
  const [maker, board] = ['manufacturer_id', 'board_type'].map(name => {
    const row = ctx.renderEditorField(packet, def, def.fields.find(f => f.name === name), card, () => {});
    return { row, select: row.children.find(e => e.tagName === 'SELECT') };
  });
  return {
    shown: () => board.select.options[board.select.selectedIndex].textContent,
    choices: () => board.select.options.map(o => o.textContent),
    written: () => P.walk(Uint8Array.from(ctx.collectPacketBytes())).packets.find(p => p.type === 2).body[2],
    chooseMaker(value) {
      maker.select.value = value;
      maker.select.onchange();
      card.listeners.forEach(fn => fn({ target: { closest: () => maker.row } }));
    }
  };
}

test('a board number that is not in the list is shown and written back as it is', () => {
  for (const [maker, number] of [['1', '250'], ['1', '0xFA'], ['0', '7'], ['99', '3']]) {
    const ui = editor({ manufacturer_id: maker, board_type: number });
    assert.equal(ui.written(), Number(number), 'manufacturer ' + maker + ', board ' + number);
    assert.equal(ui.shown(), 'Unknown (' + Number(number) + ')');
  }
});

test('a board number of the list is shown with its name, the EE03 included', () => {
  for (const [number, text] of [['8', '8 \u2014 reTerminal_E1003 (reTerminal E1003)'], ['18', '18 \u2014 EE03 (XIAO EE03(ESP32-S3))']]) {
    const ui = editor({ manufacturer_id: '1', board_type: number });
    assert.equal(ui.shown(), text);
    assert.equal(ui.written(), Number(number));
    assert.ok(!ui.choices().some(c => c.startsWith('Unknown')));
  }
});

test('choosing another manufacturer drops the board number, a known and an unknown one', () => {
  for (const number of ['8', '250']) {
    const ui = editor({ manufacturer_id: '1', board_type: number });
    ui.chooseMaker('2');
    assert.equal(ui.shown(), 'Not set');
    assert.equal(ui.written(), 0);
    assert.ok(!ui.choices().some(c => c.startsWith('Unknown')));
    ui.chooseMaker('1');
    assert.equal(ui.shown(), 'Not set');
    assert.equal(ui.written(), 0);
  }
});
