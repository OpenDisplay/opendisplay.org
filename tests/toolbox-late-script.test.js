// The page reads its presets and config.yaml from its inline script; toolbox-v3.js, which decides what
// can be chosen, comes after it. Both files can be in the browser cache while the script is not.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { schemaOf, cut } = require('./helpers/toolbox-compose.js');

const ROOT = path.join(__dirname, '..', 'httpdocs');
const TOOLBOX = path.join(ROOT, 'firmware', 'toolbox');
const script = fs.readFileSync(path.join(ROOT, 'js', 'toolbox-v3.js'), 'utf8');

function element() {
  const e = { options: [], picked: null, dataset: {}, style: {}, hidden: false, disabled: false, setAttribute() {}, removeAttribute() {},
    get value() { return e.picked ? e.picked.value : ''; },
    set value(v) { e.picked = e.options.find(o => o.value === v) || null; },
    get selectedOptions() { return e.picked ? [e.picked] : []; },
    set innerHTML(_) { e.options = [{ value: '', dataset: {} }]; e.picked = e.options[0]; },
    appendChild(o) { e.options.push(o); } };
  return e;
}
const ticks = () => new Promise(resolve => setTimeout(resolve, 30));

for (const order of ['script first', 'presets and config.yaml first']) {
  test('displays can be chosen: ' + order, async () => {
    const flashes = [], ready = [], elements = new Map(), get = id => { if (!elements.has(id)) elements.set(id, element()); return elements.get(id); };
    const nothing = () => {};
    const ctx = {
      OpenDisplayV3: require('../httpdocs/js/od-v3.js'), OpenDisplaySimplePresets: require('../httpdocs/js/od-simple-presets.js'),
      jsyaml: { load: () => ({ ble_proto: schemaOf() }) }, console, URL, setTimeout, clearTimeout,
      fetch: async name => ({ ok: true, text: async () => 'config.yaml', json: async () => JSON.parse(fs.readFileSync(path.join(TOOLBOX, name), 'utf8')) }),
      document: { readyState: 'loading', addEventListener: (type, fn) => { if (type === 'DOMContentLoaded') ready.push(fn); },
        getElementById: get, createElement: () => ({ value: '', textContent: '', title: '', disabled: false, dataset: {} }) },
      schema: null, simpleConfigPresetsDoc: null, simpleConfigPresets: null, initialModeChosen: true, instances: { packets: [] }, bleLib: null,
      simpleConfigSelections: { driverBoard: null, display: null, power: null }, tbFirmwareVersion: '', tbMode: 'setup', tbScreen: 'start',
      toolboxFirmwareInstalled: false, toolboxDeviceConfigured: false, toolboxCanShowUsbInstall: () => false, addLog: nothing, tbFlash: m => flashes.push(m),
      initializeSimpleConfigMode: nothing, renderBuilder: nothing, populateEditorPresetSelect: nothing, tbApplyFirmwareChoice: nothing,
      resetInstallState: nothing, updateInstallStepForBoard: nothing, updateEspDeepSleepVisibility: nothing, updateWifiVisibility: nothing,
      updateButtonFeedbackVisibility: nothing, updateSwitchToFullModeButton: nothing
    };
    vm.createContext(ctx);
    vm.runInContext(['loadYamlFromFile', 'loadSimpleConfigPresets', 'adaptSimpleConfigPresets', 'loadYamlFromText',
      'applySimpleSelection', 'handleDriverBoardChange', 'handleDisplayChange', 'handlePowerChange'].map(cut).join('\n'), ctx);
    ctx.loadYamlFromFile();
    if (order !== 'script first') await ticks();
    vm.runInContext(script, ctx);
    await ticks();
    ctx.document.readyState = 'interactive';
    for (const fn of ready) fn();
    await ticks();

    get('driverBoardSelect').innerHTML = '';
    for (const b of ctx.simpleConfigPresets.driverBoards) get('driverBoardSelect').appendChild({ value: b.id, dataset: {} });
    ctx.applySimpleSelection({ driverBoardId: 'reterminal-e1001', displayId: 'ep75-800x480' });
    ctx.tbAnnotateDisplayOptions();
    assert.deepEqual(flashes, []);
    assert.equal(ctx.simpleConfigSelections.display.id, 'ep75-800x480');
  });
}
