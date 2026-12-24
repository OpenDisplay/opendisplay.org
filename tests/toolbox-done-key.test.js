// The last page of a setup shows the key of the display it is about. A shared link (?config=) sets up
// one display after the other in one visit, and each of them can be claimed there.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { cut } = require('./helpers/toolbox-compose.js');

const KEY_1 = 'A1'.repeat(16), KEY_2 = 'B2'.repeat(16);

/** The page behind a shared link without a key in it. */
function page() {
  const elements = new Map();
  const el = id => { if (!elements.has(id)) elements.set(id, { hidden: true, textContent: '', value: '' }); return elements.get(id); };
  const none = () => {}, log = [];
  const ctx = {
    URLSearchParams, console, document: { getElementById: el }, addLog: message => log.push(message), crypto: globalThis.crypto,
    OpenDisplayV3: { isConfigDriven: () => true, planMigration: () => ({ needed: false }) }, tbDeviceGeneration: () => 'v3', tbTargetClass: () => 'default',
    tbDriveDb: null, simpleConfigPresets: null, simpleConfigSelections: {}, isWifiEnabledInUi: () => false,
    tbSharedConfig: Uint8Array.of(1), tbSharedSlideshow: null, instances: { packets: [] }, parseRawBytes() { ctx.instances = { packets: [] }; },
    bleLib: { isConnected: false, delay: async () => {}, disconnect() { this.isConnected = false; } }, connectToBleDevice: async () => ctx.next(),
    writeConfigToDevice: async () => {}, tbInstallBurned: false, configureRunning: false, toolboxDeviceConfigured: false,
    tbMode: 'setup', tbPath: 'ble', tbInstalledName: null, tbNameWait: 0, tbPickAnyDisplay: false, tbLinkDeviceKnown: false, tbCanFindNameOverUsb: () => false,
    lastAutoInstallRedirectKeyHex: null, tbClaimedKeyHex: null, tbClaimedName: '', setupKeyHex: null, TOOLBOX_CONFIGURE_BTN_LABEL: '',
    tbAssertStorageConfig: none, tbRenderSlideshow: none, tbRenderSlideshowResult: none, updateBackButton: none, setSimpleConfigStatus: none, tbSetBusy: none, tbClearBusy: none,
    updateProgressBar: none, updateLeaveWarning: none, updateStepStates: none, resetInstallState: none, updateSimpleConfigStatus: none, tbForgetDisplay: none,
    showScreen(screen) { ctx.tbScreen = screen; }
  };
  vm.createContext(ctx);
  vm.runInContext(['startSimpleAutoInstall', 'tbDeviceSec2', 'tbWantsKey', 'tbOnClaimed', 'tbRenderDoneKey', 'newSetupKey', 'showDone', 'renderDoneName', 'resetSetupFlow',
    'displayTesterUrlForDevice', 'toolboxDeviceName', 'configKeyHex', 'configEncryptionEnabled', 'tbSyncKeyAfterWrite'].map(cut).join('\n'), ctx);
  return {
    /** Applies the link to the display `name`; returns what the last page says. nameLost: the page does not connect again after the restart (so after a claim). */
    async apply(name, { nameLost = false } = {}) {
      ctx.next = () => Object.assign(ctx.bleLib, { isConnected: true, device: { name }, sec2Link: { mode: 'sec2' } });
      ctx.reboot = async () => { if (nameLost) Object.assign(ctx.bleLib, { isConnected: false, device: null }); };
      ctx.tbScreen = 'settings';
      await ctx.startSimpleAutoInstall();
      assert.equal(ctx.tbScreen, 'done', log.at(-1));
      return this.lastPage();
    },
    claimed: (name, key) => ctx.tbOnClaimed(name, key.toLowerCase()),
    another: () => ctx.resetSetupFlow(),
    lastPage: () => ({ name: el('tbDoneNameId').textContent, key: el('tbDoneKey').hidden ? '' : el('tbDoneKeyValue').textContent, text: el('tbDoneText').textContent })
  };
}

for (const how of ['Set up another device', 'Back']) test(`${how}: the next display is not shown with the key of the one before`, async () => {
  const p = page();
  assert.equal((await p.apply('OD111111')).key, '');
  p.claimed('OD111111', KEY_1);
  assert.equal(p.lastPage().key, KEY_1);

  if (how !== 'Back') p.another();
  const next = await p.apply('OD222222');
  assert.equal(next.name, 'OD222222');
  assert.equal(next.key, '');
  assert.match(next.text, /It has no key, so anyone nearby can change it/);

  p.claimed('OD222222', KEY_2);
  assert.equal(p.lastPage().key, KEY_2);
});

for (const nameLost of [false, true]) test('a claimed display that gets the link once more is still shown with its key' + (nameLost ? ', also over the connection of the claim' : ''), async () => {
  const p = page();
  await p.apply('OD111111');
  p.claimed('OD111111', KEY_1);
  if (!nameLost) p.another();
  const { key, text } = await p.apply('OD111111', { nameLost });
  assert.deepEqual({ key, text }, { key: KEY_1, text: 'It restarts in a moment.' });
});
