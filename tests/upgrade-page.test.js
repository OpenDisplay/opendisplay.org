// The upgrade page says how a display on 3.x gets its later updates. Unclaimed, it takes them over
// Bluetooth from anyone in range, claimed only from its owner (Firmware_Unified od_sec2_dfu_needs_unlock).
// A phone app that only sends the file cannot use the display's key, and py-opendisplay 8.16.0 refuses an
// unclaimed display on 3.5. The Toolbox leads to the parts with an id.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { SHARED } = require('../httpdocs/js/od-texts.js');

const read = file => fs.readFileSync(path.join(__dirname, '..', 'httpdocs', file), 'utf8');
const page = read('firmware/upgrade-3.html');

test('the steps of a factory reset are the ones py-opendisplay shows, and the guides lead to them', () => {
  const [, steps = ''] = page.split('<h2 id="factory-reset">');
  for (const fact of ['at least 2 seconds', 'about 4 to 10 seconds', 'five times', 'FACTORY RESET']) {
    assert.ok(SHARED.factory_reset.includes(fact) && steps.includes(fact), fact);
  }
  assert.match(page, /needs a <a href="#factory-reset">factory reset<\/a>/);
  assert.match(read('protocol/standard.html'), /only a <a href="\.\.\/firmware\/upgrade-3\.html#factory-reset">factory reset<\/a>/);
});

test('nRF Connect Device Manager is named only for an unclaimed display, next to a way that works on a claimed one', () => {
  const texts = page.match(/<p>.*nRF Connect Device Manager.*<\/p>/g);
  assert.equal(texts.length, 2, 'nRF52840 and nRF54');
  for (const text of texts) {
    assert.match(text, /nRF Connect Device Manager.*can only update an unclaimed display: it can't use the key of a claimed one\./);
    assert.match(text, /Home Assistant or the <a href="[^"]+\/docs\/cli\.md#firmware-3x-updates"[^>]*>opendisplay command<\/a>/);
  }
});

test('BG22 and the ESP32 displays with a new memory layout: a display on 3.x is updated over Bluetooth, by a program that can use its key', () => {
  for (const [part, build] of [['bg22', 'bg22'], ['reterminal-e1001', 's3-n16r8']]) {
    const [, text] = new RegExp(`id="${part}"[^>]*>(.*?)</p>`, 's').exec(page);   // up to the end of its first paragraph
    assert.match(text, /over Bluetooth with Home Assistant or the <a href="[^"]+\/docs\/cli\.md#firmware-3x-updates"[^>]*>opendisplay command<\/a>/);
    assert.match(text, /needs the key of a claimed display\. With version 8\.16\.0 .*3\.5 or later has to be <a href="#claim-first">claimed first<\/a>/);
    assert.match(text, new RegExp(`on 3\\.0: use the command with <code>--board ${build}</code>`));
    assert.doesNotMatch(text, /Simplicity Connect|nRF Connect/);
  }
  assert.match(page, /id="reterminal-e1001".*an update over USB.*erases the pictures stored inside the display\. The settings and the pictures on an SD card stay\./);
  assert.match(page, /<li>An unclaimed display takes updates over Bluetooth from anyone in range\..*a claimed display takes them only from its owner\./);
  assert.match(page, /<li id="claim-first">.*8\.16\.0 refuses to update an unclaimed display on 3\.5 or later/);
});
