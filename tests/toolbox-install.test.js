// The ESP32 install with fewer clicks: the Toolbox answers ESP Web Tools' own screens, and the
// patched "Installation complete" button continues (or closes) with one click.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const TB = path.join(__dirname, '..', 'httpdocs', 'firmware', 'toolbox');
const page = fs.readFileSync(path.join(TB, 'index.html'), 'utf8');
const dialogJs = fs.readFileSync(path.join(TB, 'js', 'install-dialog-im156JnI.js'), 'utf8');

/** The source of a top-level `function name(...) {...}` in the Toolbox page. */
function fn(name) {
  const m = new RegExp('\\nfunction ' + name + '\\(').exec(page);
  assert.ok(m, name);
  let i = page.indexOf('{', m.index), depth = 0;
  for (; i < page.length; i++) {
    if (page[i] === '{') depth++;
    else if (page[i] === '}' && --depth === 0) break;
  }
  return page.slice(m.index, i + 1);
}
function world(extra) {
  const ctx = Object.assign({}, extra);
  vm.createContext(ctx);
  vm.runInContext(['tbAutoStartInstall', 'tbInstallFinishLabel', 'tbRefreshInstallFlow'].map(fn).join('\n'), ctx);
  return ctx;
}
function dialog(over) {
  const calls = [];
  return Object.assign({
    calls, _state: 'DASHBOARD', _manifest: { name: 'OpenDisplay' }, _client: null,
    _startInstall(erase) { calls.push(['start', erase]); this._state = 'INSTALL'; },
    _confirmInstall() { calls.push(['confirm']); }
  }, over);
}

test('install: the port choice starts the flash, without erasing, once', () => {
  const ctx = world();
  const d = dialog();
  assert.equal(ctx.tbAutoStartInstall(d), true);
  assert.deepEqual(d.calls, [['start', false], ['confirm']]);
  d._state = 'DASHBOARD';   // a failed install's Back: the user's own Install from here
  assert.equal(ctx.tbAutoStartInstall(d), false);
  assert.equal(d.calls.length, 2);
});

test('install: nothing is started before the manifest, while connecting, or with Improv', () => {
  const ctx = world();
  for (const over of [{ _manifest: undefined }, { _client: undefined }, { _client: { improv: true } }, { _state: 'ERROR' }, { _state: 'LOGS' }]) {
    const d = dialog(over);
    assert.equal(ctx.tbAutoStartInstall(d), false, JSON.stringify(over));
    assert.deepEqual(d.calls, []);
  }
});

test('install: the finished installer says what its one button does next', () => {
  assert.equal(world({ tbMode: 'setup' }).tbInstallFinishLabel(), 'Continue setup');
  assert.equal(world({ tbMode: 'update', tbUpdateLosesConfig: () => true }).tbInstallFinishLabel(), 'Continue');
  assert.equal(world({ tbMode: 'update', tbUpdateLosesConfig: () => false }).tbInstallFinishLabel(), 'Done');
});

test('install: ESP Web Tools is patched to close with the Toolbox label when it is given', () => {
  assert.match(dialogJs, /@click=\$\{\(\)=>\{this\.finishLabel\?this\._closeDialog\(\):this\._state=i&&this\._installErase\?"PROVISION":"DASHBOARD"\}\}/);
  assert.match(dialogJs, /\$\{this\.finishLabel\?this\.finishLabel\(\):"Next"\}/);
  assert.match(page, /node\.finishLabel = tbInstallFinishLabel;/);
  assert.match(page, /tbAutoStartInstall\(node\);\n\s+tbKeepSettingsOnInstall\(node\);/);
  // The close it triggers is the click the Bluetooth list after it needs.
  assert.match(page, /node\.addEventListener\('closed', function\(\) \{[\s\S]{0,200}tbContinueSetup\(\);/);
});

test('update: the image is picked again when the display connects or disconnects', () => {
  const applied = [];
  const esp = { installConfig: { type: 'esp32' } };
  const ctx = world({ tbMode: 'update', simpleConfigSelections: { driverBoard: esp }, tbApplyFirmwareChoice: b => applied.push(b) });
  ctx.tbRefreshInstallFlow();
  assert.deepEqual(applied, [esp]);
  ctx.tbMode = 'setup';
  ctx.tbRefreshInstallFlow();
  ctx.tbMode = 'update';
  ctx.simpleConfigSelections.driverBoard = { installConfig: { type: 'nrf54' } };
  ctx.tbRefreshInstallFlow();
  assert.equal(applied.length, 1);
  assert.match(page, /tbAnnotateDisplayOptions\(\);\n\s+tbRefreshInstallFlow\(\);/);
  assert.match(page, /setStatus\("Disconnected"\);\n\s+if \(!document\.querySelector\('ewt-install-dialog'\)\) tbRefreshInstallFlow\(\);/);
});
