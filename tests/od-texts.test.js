// The shared user texts must be word-for-word the ones py-opendisplay shows.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const T = require('../httpdocs/js/od-texts.js');

const py = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'user_texts.json'), 'utf8'));

test('shared texts equal py-opendisplay user_texts.json, key for key and word for word', () => {
  assert.equal(py.schema, T.SCHEMA);
  assert.deepEqual(Object.keys(T.SHARED).sort(), Object.keys(py.texts).sort());
  for (const [k, v] of Object.entries(py.texts)) assert.equal(T.SHARED[k], v, k);
});

// The live comparison with a py-opendisplay checkout is in drift.test.js.

test('website texts never shadow a shared key', () => {
  for (const k of Object.keys(T.WEBSITE)) assert.ok(!(k in T.SHARED), k);
});

test('the two-cycle claim text and the five-cycle reset text are worded distinctly', () => {
  assert.match(T.text('gesture'), /twice in total, not more/);
  assert.match(T.text('factory_reset'), /five times/);
  assert.doesNotMatch(T.text('gesture'), /five/);
});

test('no website text still sends a firmware 3.4 display to a claim this page cannot do', () => {
  for (const k of ['claim_mode_refused', 'not_in_claim_mode']) {
    assert.doesNotMatch(T.text(k), /Claim it first|claim it within/, k);
  }
  for (const k of ['claim_needs_update', 'not_in_claim_mode']) assert.match(T.text(k), /Update its firmware/, k);
});

test('the show-key warning carries the required sentence', () => {
  assert.match(T.text('show_key'), /Anyone who can see the display, or a photo of it, has the key/);
});

test('placeholders and unknown keys', () => {
  assert.equal(T.text('verify_panel', { id: 'OD1A2B3C' }), 'Does the display show SETUP MODE and the ID OD1A2B3C?');
  assert.throws(() => T.text('nope'), /unknown text key/);
});
