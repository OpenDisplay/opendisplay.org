// common.css centres <main>. A <main> that is wider than the screen then sticks out on the left as well,
// and no browser can scroll there: on a phone the beginning of every line was missing. So <main> of the
// guides ends at the edge of the screen, and wide parts scroll inside themselves.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const FIRMWARE = path.join(__dirname, '..', 'httpdocs', 'firmware');

/** What the page's own styles say about a selector on a phone: { property: value }. */
function styles(html, selector) {
  const css = html.match(/<style>([\s\S]*?)<\/style>/)[1]
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/@media \(max-width: \d+px\) \{((?:[^{}]*\{[^{}]*\})*)\s*\}/g, '$1');
  const found = {};
  for (const [, selectors, body] of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    if (!selectors.split(',').some(s => s.trim() === selector)) continue;
    for (const [, property, value] of body.matchAll(/([\w-]+):\s*([^;]+);/g)) found[property] = value;
  }
  return found;
}

for (const name of fs.readdirSync(FIRMWARE).filter(file => file.endsWith('.html'))) {
  const html = fs.readFileSync(path.join(FIRMWARE, name), 'utf8');
  if (!html.includes('href="/common.css"')) continue;

  test(`${name} is never wider than the screen`, () => {
    const main = styles(html, 'main');
    assert.equal(main['max-width'], '100%', 'the text ends at the edge of the screen');
    assert.equal(main['overflow-wrap'], 'break-word', 'a long path breaks');
    if (/<pre>/.test(html)) assert.equal(styles(html, 'pre')['overflow-x'], 'auto', 'a long command scrolls inside itself');
    if (/<table>/.test(html)) {
      const { display, 'overflow-x': overflow } = styles(html, 'table');
      assert.deepEqual([display, overflow], ['block', 'auto'], 'a wide table scrolls inside itself');
    }
  });
}
