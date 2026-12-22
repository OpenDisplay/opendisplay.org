// The nRF52840 installer's dialog (httpdocs/js/nrf_web_tools.js): a click beside it, during and after an install.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const NrfWebTools = require('../httpdocs/js/nrf_web_tools.js');

function element() {
  const classes = new Set();
  const el = {
    style: {}, children: [], innerHTML: '', appendChild() {}, closest: () => null, querySelector: () => element(),
    classList: { add: c => classes.add(c), remove: c => classes.delete(c), contains: c => classes.has(c) },
    addEventListener: (type, fn) => { el['on' + type] = fn; },
  };
  return el;
}

/** A bootloader's serial port that acknowledges every packet. */
function serialPort(ids, onPacket) {
  const acks = [];
  let waiting = null;
  const send = chunk => { if (waiting) { waiting(chunk); waiting = null; } else acks.push(chunk); };
  return {
    getInfo: () => ids, open: async () => {}, close: async () => {},
    writable: { getWriter: () => ({
      write: async () => { onPacket(); send({ value: Uint8Array.of(0xC0, 1 << 3, 0, 0xC0), done: false }); },
      close: async () => {}, releaseLock() {},
    }) },
    readable: { getReader: () => ({
      read: () => new Promise(resolve => { if (acks.length) resolve(acks.shift()); else waiting = resolve; }),
      cancel: async () => send({ done: true }), releaseLock() {},
    }) },
  };
}

/** The installer with its dialog open on the first package, and `click()` on the area beside the dialog. */
async function install({ ids = {}, rules = null, packages = 1, onPacket = () => {} } = {}) {
  const els = {};
  globalThis.window = {};
  globalThis.document = {
    getElementById: id => (id === 'nrf52-dfu-modal' ? null : els[id] || (els[id] = element())),
    createElement: element, body: element(), head: element(),
  };
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: {
    serial: { requestPort: async () => serialPort(ids, () => onPacket(dialog)), getPorts: async () => [] },
  } });
  const installer = new NrfWebTools(element(), 'firmware.zip');
  installer.sleep = async () => {};
  installer.firstPackageRules = rules;
  installer.loadPackages = async () => {
    installer.firmwareQueue = Array.from({ length: packages }, (_, pkg) =>
      ({ type: 'application', mode: 4, pkg, bin: new Uint8Array(4 * 512), dat: new Uint8Array(14) }));
  };
  const dialog = {
    installer,
    click: () => installer.modal.onclick({ target: installer.modal }),
    visible: () => installer.modal.classList.contains('show'),
  };
  await installer.startInstall();
  return dialog;
}

test('a click beside the dialog leaves it open while the firmware is transferred', async () => {
  const seen = [];
  const dialog = await install({ onPacket: d => {
    d.click();
    seen.push([d.installer.currentState, d.visible()]);
  } });
  assert.equal(dialog.installer.currentState, 'WAITING_CONTINUE');
  await dialog.installer.continueFlash();
  assert.ok(seen.length > 4, seen.length + ' packets');
  assert.deepEqual(seen.filter(([state, visible]) => state !== 'INSTALLING' || !visible), []);
  assert.equal(dialog.installer.currentState, 'SUCCESS');
  dialog.click();
  assert.equal(dialog.visible(), false, 'closes once the install is done');
});

test('the question for the old firmware, which has no close button, closes with a click beside it', async () => {
  const bootloader = { usbVendorId: 0x2886, usbProductId: 0x0064 };
  const dialog = await install({ ids: bootloader, rules: { newApp: [], bootloader: [bootloader] }, packages: 2 });
  assert.equal(dialog.installer.currentState, 'WAITING_CONTINUE');
  assert.equal(dialog.visible(), true);
  dialog.click();
  assert.equal(dialog.visible(), false);
});
