// "Paste Design" reads OpenDisplay Language back into the designer: the designer's own output, a list
// of elements, or the Home Assistant action, script or automation it is used in. What the designer does
// not know stays in the design, and a text it cannot read changes nothing.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { loadPage } = require('./helpers/page-dom');

const KEY = 'opendisplay_designer';
const text = value => ({ type: 'text', visible: true, value, x: 10, y: 10, size: 20, color: 'black' });

/** The designer with a design in it. paste() uses the button, the field and "Use This Design". */
async function designer(design = [], answer = true) {
  const questions = [];
  const page = await loadPage('designer/index.html', {
    saved: { [KEY]: JSON.stringify({ elements: design }) },
    globals: { Image: class {}, confirm: question => { questions.push(question); return answer; } }
  });
  page.questions = questions;
  page.paste = pasted => {
    page.$('#pasteToggle').click();
    page.$('#pasteText').value = pasted;
    page.$('#pasteField').querySelector('button').click();
    return page.$('#pasteNote').textContent;
  };
  page.elements = () => JSON.parse(page.run('JSON.stringify(elements)'));
  page.saved = () => JSON.parse(page.storage.get(KEY)).elements;
  page.output = () => page.$('#yamlOutput').value;
  return page;
}

test('the output for every element type reads back as the same design', async () => {
  const page = await designer();
  page.run('elements = elementTypes.map(({ type }) => createDefaultElement(type)); updateYAML()');
  // A field without a value (fill: null) is not in the output.
  const made = page.elements().map(element => Object.fromEntries(Object.entries(element).filter(([, value]) => value !== null)));
  const next = await designer();
  assert.equal(next.paste(page.output()), '');
  assert.equal(next.output(), page.output());
  assert.equal(next.$$('.element-type').length, made.length);
  assert.deepEqual(JSON.parse(next.run("JSON.stringify(readDesign(document.getElementById('yamlOutput').value).elements)")), made);
});

const FOREIGN = [
  { type: 'diagram', x: 10, height: 100, bars: { values: 'Mon,10;Tue,20', color: 'red' }, steps: [{ at: 1, tags: ['a: b', '#c'] }, { at: 2 }] },
  { type: 'text', value: "{{ states('sensor.outside') }} °C", x: '50%', y: 10, visible: "{{ is_state('sun.sun', 'below_horizon') }}", anchor: 'mt' },
  { type: 'plot', data: [{ entity: "{{ 'sensor.a' }}", smooth_steps: 5, color: 'red' }], ylegend: { position: null, width: 20 }, font: 'rbm.ttf' },
  { type: 'icon_sequence', icons: ['mdi:home', "{{ states('sensor.icon') }}"], x: 1, y: 2 },
  { type: 'rectangle', x_start: 0, y_start: 0, x_end: 9, y_end: 9, fill: 'red', outline: null },
  { type: 'chart', series: [{ entity: 'sensor.a', points: 20 }] },
  { type: 'text', value: '', x: 1, y: 1 }
];

test('types, fields and templates the designer does not know go out as they came in', async () => {
  const page = await designer();
  assert.equal(page.paste(JSON.stringify(FOREIGN)), 'Kept, but not shown in the preview: diagram, chart. '
    + 'The preview leaves out elements with a percentage or a template as position; they are kept too.');
  assert.deepEqual(JSON.parse(page.run("JSON.stringify(jsyaml.load(document.getElementById('yamlOutput').value))")), FOREIGN);
});

const LIST = '- type: text\n  value: "Outside: 5"\n  x: 10\n- type: circle\n  x: 50';
const indented = LIST.replace(/^/gm, '      ');
for (const [name, [pasted, note = '']] of Object.entries({
  'a list': [LIST],
  'a list with the indentation of its place': [indented],
  'an action': [`action: opendisplay.drawcustom\ntarget:\n  device_id: abc\ndata:\n  background: red\n  rotate: 90\n  payload:\n${indented}`,
    'Only the elements are taken. Keep the rest in Home Assistant: background, rotate.'],
  'a step of an older script': [`- service: open_epaper_link.drawcustom\n  data:\n    payload:   # the design\n${indented}`, 'Comments are not kept.'],
  'an automation with other steps': [`alias: Display\nactions:\n  - action: mqtt.publish\n    data:\n      payload: "ON"\n  - if: []\n    then:\n  - action: opendisplay.drawcustom\n    data:\n     payload:\n${indented}`],
  'an action in JSON': ['{\n\t"data": { "payload": [\n\t\t{"type": "text", "value": "Outside: 5", "x": 10},\n\t\t{"type": "circle", "x": 50}\n\t] }\n}']
})) {
  test(`${name} is read`, async () => {
    const page = await designer();
    assert.equal(page.paste(pasted), note);
    assert.deepEqual(page.saved(), [{ type: 'text', value: 'Outside: 5', x: 10 }, { type: 'circle', x: 50 }]);
    assert.ok(page.$('#pasteField').classList.contains('hidden'));
  });
}

test('a date is the text it was', async () => {
  const page = await designer();
  page.paste('- type: text\n  value: 2026-12-24');
  assert.deepEqual(page.saved(), [{ type: 'text', value: '2026-12-24' }]);
});

for (const [name, [pasted, message]] of Object.entries({
  'a colon in a text without quotes': ['- type: text\n  value: a: b\n  x: 1', /^Line 2 cannot be read \(.+\): value: a: b$/],
  'a quote that is not closed': ['- type: text\n  value: "abc\n  x: 1', /^Line 2 cannot be read \(a quote is not closed\): value: "abc$/],
  'a template without quotes': ["- type: text\n  x: 1\n  value: {{ states('sensor.a') }}", /^Line 3 cannot be read \(a template needs quotes around it\)/],
  'a mistake in JSON on one line': [JSON.stringify([{ type: 'text', value: 'a'.repeat(300) }, { type: 'text' }]).replace('},{', '}{'), /^Line 1 cannot be read \(.+\): … .{20,80} …$/],
  'an element without a type': ['- type: text\n- value: b', /^Element 2 \(line 2\) has no type\.$/],
  'a list entry that is no element': ['- type: text\n- hello', /^Element 2 has no type\.$/],
  'a template for a list in an element': ['- type: icon_sequence\n  icons: "{{ a }}"', /^Element 1 \(line 1\): icons must be a list/],
  'a number in place of a text': ['- type: circle\n- type: multiline\n  value: 5', /^Element 2 \(line 2\) cannot be drawn/],
  'a template for all elements': ['data:\n  payload: >\n    {{ elements }}', /^The payload is a text or a template/],
  'a text with two designs': ['- data:\n    payload:\n      - type: text\n- data:\n    payload:\n      - type: line', /^There are 2 designs in this text \(lines 2, 5\)/],
  'a text without a design': ['# No elements added yet', /^There is no design in this text/]
})) {
  test(`${name} is explained, and the design stays`, async () => {
    const page = await designer([text('mine')]);
    const before = page.output();
    assert.match(page.paste(pasted), message);
    assert.deepEqual([page.elements(), page.saved(), page.output()], [[text('mine')], [text('mine')], before]);
    assert.deepEqual(page.$('#previewCanvas').ops.map(({ op, args }) => (op === 'fillText' ? args[0] : op)), ['fillRect', 'mine']);
    assert.equal(page.questions.length, 0);
    assert.equal(page.$('#pasteText').value, pasted, 'the text is there to be corrected');
    assert.ok(!page.$('#pasteField').classList.contains('hidden'));
  });
}

test('a design that is there is replaced only after a yes', async () => {
  const kept = await designer([text('mine')], false);
  kept.paste(LIST);
  assert.equal(kept.questions.length, 1);
  assert.deepEqual([kept.elements(), kept.saved()], [[text('mine')], [text('mine')]]);

  const replaced = await designer([text('mine'), text('in the form')]);
  replaced.run('selectElement(1)');
  replaced.paste(LIST);
  assert.equal(replaced.saved()[0].value, 'Outside: 5');
  assert.equal(replaced.run('selectedElementIndex'), -1, 'the form of the old design is closed');
});

test('markup in a pasted text is text, in the list and in a message', async () => {
  const page = await designer();
  page.paste('- type: "<img src=x>"\n  value: a');
  assert.ok(page.$('#elementList').textContent.includes('<img src=x>'));
  assert.match(page.paste('- type: text\n  value: <img src=x>: b'), /<img src=x>/);
  assert.equal(page.$('#main-content').querySelectorAll('img').length, 0);
});

test('an element without "visible" is drawn, and a click on it finds it', async () => {
  const page = await designer();
  page.paste('- type: text\n  value: Hello\n  x: 10\n  y: 10');
  assert.ok(page.$('#previewCanvas').ops.some(({ op, args }) => op === 'fillText' && args[0] === 'Hello'));
  page.$('#previewCanvas').fire('mousedown', { clientX: 15, clientY: 15 });
  assert.equal(page.run('selectedElementIndex'), 0);
  assert.equal(page.$('#visible').checked, true);
});

test('an edited field leaves the others as they were pasted', async () => {
  const icon = { type: 'icon', value: "{{ states('sensor.icon') }}", x: 1, y: 2, size: 24, visible: "{{ is_state('a.b', 'on') }}", color: 'red' };
  const lines = { type: 'text', value: ' one\ntwo ', x: 1, y: '50%', size: 20, color: 'black', font: 'a.ttf', visible: true };
  const plot = { type: 'plot', x_start: 1, data: [{ entity: 'sensor.a' }], ylegend: { position: null }, visible: true };
  const page = await designer();
  page.paste(JSON.stringify([icon, lines, plot]));
  const type = (index, id, value) => {
    page.run(`selectElement(${index})`);
    const field = page.$('#elementEditorContent').querySelector('#' + id);
    field.value = value;
    field.fire('input');
  };
  type(0, 'x', '5');
  type(1, 'x', '6');
  type(2, 'x_start', '7');
  assert.deepEqual(page.saved().slice(0, 2), [{ ...icon, x: 5 }, { ...lines, x: 6 }]);
  assert.deepEqual([page.saved()[2].x_start, page.saved()[2].ylegend.position], [7, null]);

  type(0, 'value', "{{ states('sensor.other') }}");
  type(1, 'value', 'one\nthree');
  assert.deepEqual(page.saved().slice(0, 2).map(element => element.value), ["{{ states('sensor.other') }}", 'one\nthree']);
});
