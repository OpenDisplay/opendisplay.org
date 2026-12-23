// The upgrade page says how a display on 3.x gets its later updates. From firmware 3.5 it takes them
// over Bluetooth only from its owner (Firmware_Unified od_sec2_dfu_needs_unlock), and a phone app that
// only sends the file cannot use the display's key.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const page = fs.readFileSync(path.join(__dirname, '..', 'httpdocs', 'firmware', 'upgrade-3.html'), 'utf8');

test('nRF Connect Device Manager is named only for firmware 3.4 or older, next to a way that works on 3.5', () => {
  const texts = page.match(/<p>.*nRF Connect Device Manager.*<\/p>/g);
  assert.equal(texts.length, 2, 'nRF52840 and nRF54');
  for (const text of texts) {
    assert.match(text, /nRF Connect Device Manager.*no key.*3\.4 or older/);
    assert.match(text, /Home Assistant or the <a href="[^"]+\/docs\/cli\.md#firmware-3x-updates"[^>]*>opendisplay command<\/a>/);
  }
});
