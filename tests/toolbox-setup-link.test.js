// Setup links (?driver=&display=&power=) and preset cards, while the panel drive files are still on
// their way. The display choices take their drive data from simple_config_presets.json, which is
// there before the first choice.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { schemaOf, cut } = require('./helpers/toolbox-compose.js');
const { parseSetupUrl, toolboxLinkFor } = require('../httpdocs/js/od-setup-url.js');

const ROOT = path.join(__dirname, '..', 'httpdocs');
const presetsDoc = JSON.parse(fs.readFileSync(path.join(ROOT, 'firmware', 'toolbox', 'simple_config_presets.json'), 'utf8'));

function element() {
  const e = { options: [], picked: null, dataset: {}, style: {}, hidden: false, disabled: false, setAttribute() {}, removeAttribute() {},
    get value() { return e.picked ? e.picked.value : ''; },
    set value(v) { e.picked = e.options.find(o => o.value === v) || null; },
    get selectedOptions() { return e.picked ? [e.picked] : []; },
    set innerHTML(_) { e.options = [{ value: '', dataset: {} }]; e.picked = e.options[0]; },
    appendChild(o) { e.options.push(o); } };
  return e;
}

/** The page with its presets read and drive-presets.json requested but not answered yet. */
function openPage(search) {
  const flashes = [], elements = new Map(), get = id => { if (!elements.has(id)) elements.set(id, element()); return elements.get(id); };
  const ctx = {
    OpenDisplayV3: require('../httpdocs/js/od-v3.js'), OpenDisplaySimplePresets: require('../httpdocs/js/od-simple-presets.js'),
    console, URL, URLSearchParams, clearTimeout, setTimeout: fn => setImmediate(fn), fetch: () => new Promise(() => {}),
    window: { location: { search } }, bleLib: null, tbFirmwareVersion: '', tbMode: 'setup', tbScreen: 'start',
    document: { readyState: 'complete', addEventListener() {}, getElementById: get, createElement: () => ({ value: '', textContent: '', title: '', disabled: false, dataset: {} }) },
    schema: schemaOf(), simpleConfigPresetsDoc: presetsDoc, simpleConfigPresets: null, simpleConfigMode: true, instances: { packets: [] },
    simpleConfigSelections: { driverBoard: null, display: null, power: null }, tbSharedConfig: null, tbDeviceFromLink: false,
    toolboxFirmwareInstalled: false, toolboxDeviceConfigured: false, toolboxCanShowUsbInstall: () => false,
    addLog() {}, tbFlash: m => flashes.push(m), tbApplyFirmwareChoice() {}, resetInstallState() {}, updateInstallStepForBoard() {},
    updateEspDeepSleepVisibility() {}, updateWifiVisibility() {}, updateButtonFeedbackVisibility() {}, updateSwitchToFullModeButton() {}
  };
  vm.createContext(ctx);
  vm.runInContext(['adaptSimpleConfigPresets', 'loadSimpleConfigFromUrl', 'getUrlParameter', 'isToolboxEncodedConfigParam',
    'applySimpleSelection', 'handleDriverBoardChange', 'handleDisplayChange', 'handlePowerChange', 'initialScreen', 'initialToolboxMode'].map(cut).join('\n')
    + '\n' + fs.readFileSync(path.join(ROOT, 'js', 'toolbox-v3.js'), 'utf8'), ctx);
  ctx.adaptSimpleConfigPresets();
  for (const [id, list] of [['driverBoardSelect', ctx.simpleConfigPresets.driverBoards], ['powerSelect', ctx.simpleConfigPresets.powerOptions]]) {
    get(id).innerHTML = '';
    for (const x of list) get(id).appendChild({ value: x.id, dataset: {} });
  }
  const chosen = () => {
    const s = ctx.simpleConfigSelections;
    return [s.driverBoard, s.display, s.power].map(x => x && x.id);
  };
  return { ctx, chosen, flashes, get, settled: () => new Promise(resolve => setTimeout(resolve, 20)) };
}

test('a setup link keeps its display when the firmware lookup is faster than the drive data', async () => {
  const link = ['reterminal-e1002', 'ep73-spectra-800x480', 'battery-2000'];
  const p = openPage('?driver=' + link[0] + '&display=' + link[1] + '&power=' + link[2]);
  p.ctx.loadSimpleConfigFromUrl();
  await p.settled();
  p.ctx.tbAnnotateDisplayOptions();   // tbApplyFirmwareChoice, once v3/index.json is there
  assert.deepEqual(p.flashes, []);
  assert.deepEqual(p.chosen(), link);
  assert.equal(p.get('displaySelect').value, link[1]);
});

test('a preset card keeps its display too', () => {
  const p = openPage('');
  p.ctx.applySimpleSelection({ driverBoardId: 'reterminal-e1001', displayId: 'ep75-800x480', powerId: 'battery-2000' });
  p.ctx.tbAnnotateDisplayOptions();
  assert.deepEqual(p.flashes, []);
  assert.deepEqual(p.chosen(), ['reterminal-e1001', 'ep75-800x480', 'battery-2000']);
});

test('a link that names only the board selects the display the board comes with', async () => {
  const p = openPage('?driver=opendisplay-73-color-kit');
  p.ctx.loadSimpleConfigFromUrl();
  await p.settled();
  assert.deepEqual(p.chosen(), ['opendisplay-73-color-kit', 'ep73-spectra-800x480', 'battery-2000']);
});

test('a link that names board, display and power skips the device choice', () => {
  for (const [search, known] of [['?driver=m3-pro-silabs&display=ep215yr-160x296&power=battery-prim-2p', true],
    ['?driver=ee04&display=ep75-800x480&power=usb', true], ['?driver=ee04&display=ep75-800x480', false], ['?driver=ee04', false]]) {
    const p = openPage(search);
    p.ctx.loadSimpleConfigFromUrl();
    // loadYamlFromText decides on the first screen right after this.
    assert.equal(p.ctx.initialScreen(), 'start');
    assert.equal(p.ctx.tbDeviceFromLink, known, search);
  }
});

test('the code on a display opens the setup, also when it does not name the hardware', () => {
  for (const code of ['?f=1&k=2&i=111111&t=1&v=3.4.0', '?f=1&k=1&i=111111&t=1&v=3.4.0']) {
    const link = toolboxLinkFor(parseSetupUrl('https://opendisplay.org/l/' + code), null, 'https://opendisplay.org/firmware/toolbox/index.html');
    assert.match(link, /[?&]device=OD111111/);
    assert.equal(openPage(new URL(link).search).ctx.initialToolboxMode(), 'setup', code);
  }
  assert.equal(openPage('?device=OD111111').ctx.initialToolboxMode(), 'edit', '"Change hardware configuration"');
});
