// "Choose the parts": the display list is rebuilt when another board is chosen, so the display that
// was chosen for the previous board must not stay selected behind it.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { schemaOf, cut } = require('./helpers/toolbox-compose.js');

const ROOT = path.join(__dirname, '..', 'httpdocs');
const presets = require('../httpdocs/js/od-simple-presets.js').toToolboxPresets(
  JSON.parse(fs.readFileSync(path.join(ROOT, 'firmware', 'toolbox', 'simple_config_presets.json'), 'utf8')), schemaOf());

function element() {
  const e = { options: [], picked: null, dataset: {}, style: {}, hidden: false, disabled: false, setAttribute() {}, removeAttribute() {},
    get value() { return e.picked ? e.picked.value : ''; },
    set value(v) { e.picked = e.options.find(o => o.value === v) || null; },
    get selectedOptions() { return e.picked ? [e.picked] : []; },
    set innerHTML(_) { e.options = [{ value: '', dataset: {} }]; e.picked = e.options[0]; },
    appendChild(o) { e.options.push(o); } };
  return e;
}

test('choosing another board drops the display that was chosen for the previous one', async () => {
  const elements = new Map(), get = id => { if (!elements.has(id)) elements.set(id, element()); return elements.get(id); };
  const ctx = {
    OpenDisplayV3: require('../httpdocs/js/od-v3.js'), OpenDisplaySimplePresets: require('../httpdocs/js/od-simple-presets.js'),
    console, URL, setTimeout, clearTimeout, fetch: async () => ({ ok: false }), bleLib: null, schema: schemaOf(), instances: { packets: [] },
    document: { readyState: 'complete', addEventListener() {}, getElementById: get, createElement: () => ({ value: '', textContent: '', title: '', disabled: false, dataset: {} }) },
    simpleConfigPresets: presets, simpleConfigSelections: { driverBoard: null, display: null, power: null }, tbFirmwareVersion: '', tbMode: 'setup', tbScreen: 'parts',
    toolboxFirmwareInstalled: false, toolboxDeviceConfigured: false, toolboxCanShowUsbInstall: () => false, addLog() {}, tbFlash() {},
    tbApplyFirmwareChoice() {}, resetInstallState() {}, updateInstallStepForBoard() {}, updateEspDeepSleepVisibility() {}, updateWifiVisibility() {},
    updateButtonFeedbackVisibility() {}, updateSwitchToFullModeButton: () => ctx.updatePartsContinue()
  };
  vm.createContext(ctx);
  vm.runInContext(['handleDriverBoardChange', 'handleDisplayChange', 'handlePowerChange', 'updatePartsContinue'].map(cut).join('\n')
    + '\n' + fs.readFileSync(path.join(ROOT, 'js', 'toolbox-v3.js'), 'utf8'), ctx);
  await ctx.tbLoadDriveDb();
  for (const [id, list] of [['driverBoardSelect', presets.driverBoards], ['powerSelect', presets.powerOptions]]) {
    get(id).innerHTML = '';
    for (const x of list) get(id).appendChild({ value: x.id, dataset: {} });
  }
  const chooseBoard = id => { get('driverBoardSelect').value = id; ctx.handleDriverBoardChange(); };
  const chosen = () => ctx.simpleConfigSelections.display && ctx.simpleConfigSelections.display.id;
  const next = get('tbPartsContinueBtn');

  chooseBoard('reterminal-e1003');
  assert.equal(chosen(), 'seeed-ed103-1872x1404');
  assert.equal(next.disabled, false);
  chooseBoard('ee04');
  assert.equal(get('displaySelect').value, '');
  assert.equal(chosen(), null);
  assert.equal(next.disabled, true, 'Continue waits for a display');

  chooseBoard('reterminal-e1002');
  assert.equal(chosen(), 'ep73-spectra-800x480', 'the display the board comes with is still selected');
  assert.equal(next.disabled, false);
  chooseBoard('');
  assert.equal(chosen(), null);
});
