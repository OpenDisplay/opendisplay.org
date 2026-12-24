// The designer's output is YAML that reads back as the design, whatever its texts contain.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { loadPage } = require('./helpers/page-dom');

/** The output for these elements, read by the YAML library of the page. */
async function output(elements) {
  const page = await loadPage('designer/index.html');
  page.run(`elements = ${JSON.stringify(elements)}; updateYAML()`);
  return JSON.parse(page.run("JSON.stringify(jsyaml.load(document.getElementById('yamlOutput').value))"));
}

for (const [name, value] of Object.entries({
  quotes: 'say "hi"',
  'a template': '{{ states("sensor.outside") }} °C',
  backslashes: 'C:\\temp\\new',
  'a line break': 'one\ntwo',
  'YAML signs': "# - key: 'a', [b] {c} %d"
})) {
  test(`a text with ${name} keeps it`, async () => {
    const text = { type: 'text', visible: true, value, x: 10, y: 10, size: 20, color: 'black' };
    assert.deepEqual(await output([text]), [text]);
  });
}

test('the texts and colours inside a plot keep theirs', async () => {
  const plot = {
    type: 'plot', x_start: 10, y_start: 20, x_end: 199, y_end: 119,
    data: [{ entity: 'sensor.outside', color: '#ff0000', width: 1, point_color: '#00f' }],
    xlegend: { format: '%H "h"', color: 'black' }
  };
  assert.deepEqual(await output([plot]), [plot]);
});

test('a new multi-line text has its line distance in the output, Home Assistant draws none without it', async () => {
  const page = await loadPage('designer/index.html');
  page.run("addElement('multiline')");
  assert.match(page.$('#yamlOutput').value, /^  offset_y: 50$/m);
});
