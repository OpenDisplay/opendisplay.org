// httpdocs/l/qrcode.js: the error correction blocks of all versions, and the texts that need version 15.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SOURCE = fs.readFileSync(path.join(__dirname, '..', 'httpdocs', 'l', 'qrcode.js'), 'utf8');

// Codewords of a QR code of version 1 to 40 (ISO/IEC 18004, table 1).
const CODEWORDS = [26, 44, 70, 100, 134, 172, 196, 242, 292, 346, 404, 466, 532, 581, 655, 733, 815, 901, 991, 1085,
  1156, 1258, 1364, 1474, 1588, 1706, 1828, 1921, 2051, 2185, 2323, 2465, 2611, 2761, 2876, 3034, 3196, 3362, 3532, 3706];

test('the blocks of every version and level fill the code', () => {
  const table = JSON.parse(/RS_BLOCK_TABLE=(\[\[.*?\]\]);/.exec(SOURCE)[1]);
  assert.equal(table.length, 160);
  table.forEach((row, i) => {
    let codewords = 0;
    for (let k = 0; k < row.length; k += 3) codewords += row[k] * row[k + 1];
    assert.equal(codewords, CODEWORDS[i >> 2], `version ${(i >> 2) + 1}-${'LMQH'[i & 3]}`);
  });
});

test('texts of 195 to 220 characters make a version 15 code at level H', () => {
  // Without a canvas the library draws the code as a table.
  const page = vm.createContext({ document: { documentElement: { tagName: 'html' } }, navigator: { userAgent: 'node' } });
  vm.runInContext(SOURCE, page);
  const version = length => (new page.QRCode({ childNodes: [{ style: {} }] }, { text: 'x'.repeat(length) })._oQRCode.getModuleCount() - 17) / 4;
  assert.equal(version(194), 14);
  for (let length = 195; length <= 220; length++) assert.equal(version(length), 15, `${length} characters`);
  assert.equal(version(221), 16);
});
