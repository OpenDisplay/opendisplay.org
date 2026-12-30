'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const page = fs.readFileSync(path.join(__dirname, '../httpdocs/firmware/display/index.html'), 'utf8');

function clearConfigPage({ clearError } = {}) {
    const events = [];
    const scheduled = [];
    const context = vm.createContext({
        bleLib: {
            isConnected: true,
            async clearConfig() {
                events.push('clear config');
                if (clearError) throw clearError;
            }
        },
        displayConnectionGeneration: 1,
        deviceDisplayConfigReady: true,
        deviceEncryptionRequired: false,
        lastDeviceParsedConfigForMsd: {},
        addLog() {},
        setDeviceBusy(reason) { events.push(reason || 'idle'); },
        confirm() { return true; },
        updatePreviewLine() {},
        async waitForDisplayAdvertisingRead() { events.push('wait for the running read'); },
        OpenDisplayBLE: { isAuthError: () => false },
        async readDynamicConfig() { events.push('read config'); },
        setTimeout(callback, delay) { scheduled.push({ callback, delay }); }
    });
    const start = page.indexOf('async function deviceClearConfig()');
    assert.notEqual(start, -1);
    vm.runInContext(page.slice(start, page.indexOf('        // CMD_DEEP_SLEEP', start)), context);
    return { context, events, scheduled };
}
const BEFORE = ['clearing configuration…', 'wait for the running read', 'clear config'];

test('clearing the configuration keeps the buttons locked until the new one is read', async () => {
    const { context, events, scheduled } = clearConfigPage();
    await context.deviceClearConfig();
    assert.deepEqual(events, BEFORE);
    assert.equal(scheduled[0].delay, 500);
    await scheduled[0].callback();
    assert.deepEqual(events, [...BEFORE, 'read config', 'idle']);
});

test('a new connection is left alone after a configuration was cleared on the old one', async () => {
    const { context, events, scheduled } = clearConfigPage();
    await context.deviceClearConfig();
    context.displayConnectionGeneration++;
    await scheduled[0].callback();
    assert.deepEqual(events, BEFORE);
});

test('a refused clear frees the buttons again without reading the configuration', async () => {
    const { context, events, scheduled } = clearConfigPage({ clearError: new Error('clear refused') });
    await context.deviceClearConfig();
    assert.equal(scheduled[0].delay, 0);
    await scheduled[0].callback();
    assert.deepEqual(events, [...BEFORE, 'idle']);
});
