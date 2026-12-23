'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { resolve } = require('node:path');
const vm = require('node:vm');
const StoreManager = require('../httpdocs/js/od-store-manager.js');
const { BACKEND, CAP, ERROR, FLAG, LOCATION, SLOT_STATE, STATE, StoreClient } = require('../httpdocs/js/od-stores.js');
const vectors = require('./fixtures/store_vectors.json');
const page = readFileSync(resolve(__dirname, '../httpdocs/firmware/display/index.html'), 'utf8');
const card = page.match(/<section id="imageStoragePanel"[\s\S]*?<\/section>/)[0];

function element(name) {
    return {
        dataset: { storage: name },
        listeners: {},
        children: [],
        addEventListener(event, callback) { this.listeners[event] = callback; },
        replaceChildren(...children) { this.children = children; }
    };
}

function fixture(clientOverrides = {}, consent = () => true, waitForRead) {
    const controls = Object.fromEntries(Array.from(card.matchAll(/data-storage="([^"]+)"/g),
        match => [match[1], element(match[1])]));
    let visible = false;
    let busy = false;
    const panel = {
        classList: { toggle(name, show) { assert.equal(name, 'visible'); visible = show; } },
        querySelectorAll: selector => {
            assert.equal(selector, '[data-storage]');
            return Object.values(controls);
        },
        ownerDocument: { createElement: element }
    };
    const sd = {
        id: 5, backend: BACKEND.SD, location: LOCATION.REMOVABLE, state: STATE.AVAILABLE,
        flags: FLAG.ADOPTED | FLAG.SLOT_LIST | FLAG.SLOT_DETAIL | FLAG.DISPLAY | FLAG.ERASE |
            FLAG.ERASE_ALL | FLAG.WRITE_DIRECT,
        slots: 2, binding: [5, 0, 0, 0, 0, 0, 0, 0]
    };
    const raw = {
        ...sd, id: 4, backend: BACKEND.RAW, location: LOCATION.MODULE,
        flags: sd.flags | FLAG.LEGACY, binding: [4, 0, 0, 0, 0, 0, 0, 0]
    };
    const saved = { slot: 0, state: SLOT_STATE.VALID, digest: 123, fingerprint: 0, availability: 0 };
    const empty = { slot: 1, state: SLOT_STATE.FREE, digest: 0, fingerprint: 0, availability: 1 };
    const media = new Map([[4, raw], [5, sd]]);
    const calls = [];
    const manager = new StoreManager(panel, {
        confirm(message) { calls.push(['consent', message]); return consent(message); },
        isBusy: () => busy,
        waitForRead,
        setBusy: reason => { busy = !!reason; },
        upload: () => calls.push(['upload', manager.uploadTarget()]),
        onError: error => calls.push(['error', error])
    });
    const client = {
        owner: true,
        canChange: true,
        invalidate() { calls.push(['invalidate']); },
        async discover() { return { ids: [...media.keys()], capabilities: 0 }; },
        async info(id) { calls.push(['info', id]); return media.get(id); },
        async listSlots(info) { calls.push(['slots', info]); return [saved, empty]; },
        async inspectSlot(info, slot) { calls.push(['inspect', info, slot]); return slot ? empty : saved; },
        async adopt(info) { calls.push(['adopt', info]); },
        async initialize(info, options) { calls.push(['initialize', info, options]); },
        async display(info, slot) { calls.push(['display', info, slot]); },
        async erase(info, slot) { calls.push(['erase', info, slot]); },
        async eraseAll(info) { calls.push(['eraseAll', info]); },
        ...clientOverrides
    };
    return { manager, client, controls, calls, media, raw, sd, saved, empty,
        visible: () => visible, busy: () => busy, setExternalBusy(value) { busy = value; } };
}

test('the BLE Tester loads store discovery before its manager and keeps direct draw separate', () => {
    assert.ok(page.indexOf('/js/od-stores.js') < page.indexOf('/js/od-store-manager.js'));
    assert.match(page, /onclick="sendDirectWriteAuto\(\);"/);
    assert.match(page, /upload: \(\) => sendDirectWriteAuto\(\{ storeImage: true \}\)/);
});

test('without negotiated discovery, the storage card remains hidden and no target exists', async () => {
    const f = fixture({ async discover() { return null; } });
    await f.manager.connect(f.client, 'OD123');
    assert.equal(f.visible(), false);
    assert.equal(f.busy(), false);
    assert.throws(() => f.manager.uploadTarget(), /Choose a writable image store and a slot/);
    assert.deepEqual(f.calls, [['invalidate']]);
});

test('discovery waits for an in-flight advertising read before issuing store requests', async () => {
    let advertisingFinished;
    const advertising = new Promise(resolve => { advertisingFinished = resolve; });
    const f = fixture({}, undefined, () => advertising);
    const connecting = f.manager.connect(f.client, 'OD123');
    assert.equal(f.busy(), true);
    assert.deepEqual(f.calls, []);
    advertisingFinished();
    await connecting;
    assert.equal(f.visible(), true);
    assert.deepEqual(f.calls.slice(0, 2), [['invalidate'], ['info', 4]]);
});

test('initial discovery resumes once the connected page becomes idle and cancels on disconnect', async () => {
    const f = fixture();
    f.setExternalBusy(true);
    await f.manager.connect(f.client, 'OD123');
    assert.equal(f.visible(), false);
    assert.deepEqual(f.calls, []);
    f.setExternalBusy(false);
    await f.manager.onBusyChange();
    assert.equal(f.visible(), true);
    assert.equal(f.calls.filter(([kind]) => kind === 'invalidate').length, 1);
    await f.manager.onBusyChange();
    assert.equal(f.calls.filter(([kind]) => kind === 'invalidate').length, 1);

    f.setExternalBusy(true);
    await f.manager.connect(f.client, 'OD123');
    f.manager.disconnect();
    f.setExternalBusy(false);
    await f.manager.onBusyChange();
    assert.equal(f.visible(), false);
    assert.equal(f.calls.filter(([kind]) => kind === 'invalidate').length, 1);
});

test('store and slot are both explicit, even when two stores have the same slot', async () => {
    const f = fixture();
    await f.manager.connect(f.client, 'OD123');
    assert.equal(f.visible(), true);
    assert.equal(f.controls.store.value, '');
    assert.match(f.controls.store.children[2].textContent, /SD card \(store 5\) · Available/);
    assert.throws(() => f.manager.uploadTarget(), /Choose/);

    await f.manager.selectStore('5');
    assert.equal(f.controls.slot.value, '');
    assert.equal(f.controls.upload.disabled, true);
    f.manager.selectSlot('0');
    f.controls.upload.listeners.click();
    await f.manager.perform('display');
    assert.deepEqual(f.calls.at(-2), ['inspect', f.sd, 0]);
    assert.deepEqual(f.calls.at(-1), ['display', f.sd, f.saved]);
    assert.deepEqual(f.calls.find(([kind]) => kind === 'upload')?.[1], {
        info: f.sd, slot: 0, label: 'SD card (store 5)', deviceName: 'OD123'
    });
    assert.match(f.controls.message.textContent, /queued/);
    await f.manager.selectStore('4');
    assert.equal(f.controls.slot.value, '');
    assert.throws(() => f.manager.uploadTarget(), /Choose/);
});

test('storage reads remain visible without permission to change stores and no changes are emitted', async () => {
    const f = fixture({ owner: false, canChange: false });
    await f.manager.connect(f.client, 'OD123');
    await f.manager.selectStore('4');
    f.manager.selectSlot('0');
    await f.manager.perform('eraseAll');
    assert.equal(f.controls.actions.hidden, true);
    assert.equal(f.controls.slotField.hidden, false);
    assert.equal(f.controls.risk.hidden, true);
    assert.equal(f.calls.some(([kind]) => kind === 'eraseAll'), false);
});

test('an unclaimed display offers store changes with a warning that anyone nearby can make them', async () => {
    const f = fixture({ owner: false });
    await f.manager.connect(f.client, 'OD123');
    assert.equal(f.controls.risk.hidden, false);
    assert.match(card, /data-storage="risk" hidden>This display is unclaimed\. Anyone in Bluetooth range or on its network/);
    await f.manager.selectStore('4');
    f.manager.selectSlot('0');
    assert.equal(f.controls.actions.hidden, false);
    assert.equal(f.manager.uploadTarget().slot, 0);
    await f.manager.perform('eraseAll');
    assert.equal(f.calls.some(([kind]) => kind === 'eraseAll'), true);

    const owned = fixture();
    await owned.manager.connect(owned.client, 'OD123');
    assert.equal(owned.controls.risk.hidden, true);
});

test('adoption and destructive initialization each need owner consent', async () => {
    const approving = [];
    const f = fixture({}, message => approving.some(word => message.includes(word)));
    const old = { ...f.raw, state: STATE.READ_ONLY, flags: FLAG.ADOPT | FLAG.SLOT_LIST };
    f.media.set(old.id, old);
    await f.manager.connect(f.client, 'OD123');
    await f.manager.selectStore('4');
    await f.manager.perform('adopt');
    assert.match(f.calls.at(-1)[1], /Adopt Module flash \(store 4\) on OD123/);
    assert.equal(f.calls.some(([kind]) => kind === 'adopt'), false);
    approving.push('Adopt');
    await f.manager.perform('adopt');
    assert.deepEqual(f.calls.find(([kind]) => kind === 'adopt'), ['adopt', old]);

    const incompatible = { ...f.raw, state: STATE.INCOMPATIBLE, flags: FLAG.INITIALIZE, slots: 0 };
    f.media.set(incompatible.id, incompatible);
    await f.manager.refresh();
    await f.manager.selectStore('4');
    await f.manager.perform('initialize');
    assert.deepEqual(f.calls.at(-2), ['info', 4]);
    const message = f.calls.at(-1)[1];
    assert.match(message, /Initialize Module flash \(store 4\) on OD123/);
    assert.match(message, /incompatible layout/);
    assert.match(message, /No scrub.*Image data can remain/);
    assert.match(message, /Earlier matching firmware or configuration may recover images/);
    assert.equal(f.calls.some(([kind]) => kind === 'initialize'), false);

    approving.push('Initialize');
    await f.manager.perform('initialize');
    const init = f.calls.findIndex(([kind]) => kind === 'initialize');
    assert.deepEqual(f.calls[init - 2], ['info', 4]);
    assert.deepEqual(f.calls[init - 1], ['consent', message]);
    assert.deepEqual(f.calls[init], ['initialize', incompatible, { confirmed: true, scrub: false }]);
});

test('slot changes before confirmation block deletion, and erasing all never changes store', async () => {
    let currentSlot = { slot: 0, state: SLOT_STATE.VALID, digest: 999, fingerprint: 0, availability: 0 };
    const f = fixture({ async inspectSlot() { return currentSlot; } });
    await f.manager.connect(f.client, 'OD123');
    await f.manager.selectStore('5');
    f.manager.selectSlot('0');
    await f.manager.perform('erase');
    assert.match(f.controls.message.textContent, /slot changed/);
    assert.equal(f.controls.slot.value, '');
    assert.equal(f.calls.some(([kind]) => kind === 'consent' || kind === 'erase'), false);

    currentSlot = f.saved;
    f.manager.selectSlot('0');
    await f.manager.perform('erase');
    assert.deepEqual(f.calls.find(([kind]) => kind === 'erase'), ['erase', f.sd, f.saved]);
    await f.manager.selectStore('5');
    await f.manager.perform('eraseAll');
    assert.match(f.calls.filter(([kind]) => kind === 'consent').at(-1)[1], /all stored images in SD card \(store 5\) on OD123/);
    assert.deepEqual(f.calls.filter(([kind]) => kind === 'eraseAll'), [['eraseAll', f.sd]]);
});

test('real slot-list records acquire the indexed fingerprint for display and deletion', async () => {
    const bytes = hex => Uint8Array.from(hex.split(' '), value => parseInt(value, 16));
    const [infoRequest, infoReply] = vectors.available_info.map(bytes);
    infoReply[9] = 2;
    const discovery = [bytes('00 58 01 00 20'), bytes('00 58 01 00 00 FF 01 07')];
    const [listRequest, listReply] = vectors.slot_list.map(bytes);
    listRequest.set([0, 32], 12);
    listReply.set([0, 2, 0], 12);
    listReply[20] = 1;
    const [detailRequest, detailReply] = vectors.slot_detail.map(bytes);
    detailRequest[12] = 0;
    detailReply.set([0, SLOT_STATE.VALID, 1, 0], 12);
    const stepAtSlotZero = name => vectors[name].map(hex => {
        const packet = bytes(hex);
        packet[12] = 0;
        return packet;
    });
    const steps = [
        discovery, [infoRequest, infoReply], [infoRequest, infoReply], [listRequest, listReply],
        [detailRequest, detailReply], [detailRequest, detailReply], stepAtSlotZero('display'),
        [detailRequest, detailReply], stepAtSlotZero('erase'), discovery, [infoRequest, infoReply]
    ];
    const client = new StoreClient({
        isConnected: true, _storeConnection: {}, characteristic: {},
        sec2Link: { sealed: true, session: { rl: {}, maxFrame: 244 } },
        async readIdent() { return bytes('00 46 0A 01 00 18'); },
        async sendStoreCommand(request) {
            const [expected, reply] = steps.shift();
            assert.deepEqual(request, expected);
            client.receive(reply, true);
        },
        async disconnect() { assert.fail('The projected slot must remain usable on this connection'); }
    });
    const f = fixture();
    await f.manager.connect(client, 'OD123');
    await f.manager.selectStore('7');
    await f.manager.selectSlot('0');
    await f.manager.perform('display');
    assert.match(f.controls.message.textContent, /queued/);
    await f.manager.perform('erase');
    assert.match(f.controls.message.textContent, /Slot erased/);
    assert.equal(steps.length, 0);
});

test('a replacement card drops the selection before another command can use it', async () => {
    const stale = Object.assign(new Error('Stale binding'), { code: ERROR.STALE });
    const f = fixture({
        async eraseAll(info) {
            f.calls.push(['eraseAll', info]);
            throw stale;
        }
    });
    await f.manager.connect(f.client, 'OD123');
    await f.manager.selectStore('5');
    f.manager.selectSlot('0');
    const replacement = { ...f.sd, binding: [6, 0, 0, 0, 0, 0, 0, 0] };
    f.media.set(5, replacement);
    await f.manager.perform('eraseAll');
    assert.match(f.controls.message.textContent, /storage changed/);
    assert.equal(f.controls.store.value, '');
    assert.equal(f.controls.slot.value, '');
    assert.throws(() => f.manager.uploadTarget(), /Choose/);
    await f.manager.perform('eraseAll');
    assert.deepEqual(f.calls.filter(([kind]) => kind === 'eraseAll'), [['eraseAll', f.sd]]);
    f.client.eraseAll = async info => f.calls.push(['eraseAll', info]);
    await f.manager.refresh();
    assert.equal(f.controls.store.value, '');
    await f.manager.selectStore('5');
    await f.manager.perform('eraseAll');
    assert.deepEqual(f.calls.filter(([kind]) => kind === 'eraseAll'), [['eraseAll', f.sd], ['eraseAll', replacement]]);
});

test('a replacement between inventory and store selection requires a fresh choice', async () => {
    const f = fixture();
    await f.manager.connect(f.client, 'OD123');
    f.media.set(5, { ...f.sd, binding: [6, 0, 0, 0, 0, 0, 0, 0] });
    await f.manager.selectStore('5');
    assert.match(f.controls.message.textContent, /storage changed/);
    assert.equal(f.calls.some(([kind]) => kind === 'slots'), false);
    assert.equal(f.controls.store.value, '');
});

test('upload settlement verifies the selected medium and clears the slot', async () => {
    const f = fixture();
    await f.manager.connect(f.client, 'OD123');
    await f.manager.selectStore('5');
    f.manager.selectSlot('1');
    await f.manager.refreshAfterUpload(f.manager.uploadTarget());
    assert.match(f.controls.message.textContent, /Image stored in slot 1/);
    assert.equal(f.controls.store.value, '5');
    assert.equal(f.controls.slot.value, '');
    f.manager.selectSlot('1');
    const target = f.manager.uploadTarget();
    f.media.set(5, { ...f.sd, binding: [6, 0, 0, 0, 0, 0, 0, 0] });
    await f.manager.refreshAfterUpload(target, new Error('Transfer unverified'));
    assert.match(f.controls.message.textContent, /storage changed/);
    assert.equal(f.controls.store.value, '');
});

test('both initialization modes identify same-name devices and keep uncertain results visible after disconnect', async () => {
    assert.match(page, /id="storageWarning" class="bt-notice" role="alert" hidden[\s\S]*?<section id="connectionPanel"/);
    assert.match(page, /onError: reportStorageError/);
    for (const action of ['initialize', 'scrub']) {
        for (const id of ['id-A', 'id-B', undefined]) {
            const { context } = clearConfigPage();
            const warning = { hidden: true, scrollIntoView() {} };
            const message = {};
            context.document = { getElementById: key => ({ storageWarning: warning, storageWarningText: message })[key] };
            const f = fixture();
            context.storageManager = f.manager;
            context.bleLib.device.id = id;
            context.bleLib.stores = f.client;
            f.manager.onError = context.reportStorageError;
            f.media.set(4, { ...f.raw, state: STATE.BLANK, slots: 0, flags: FLAG.INITIALIZE });
            let writes = 0;
            f.client.initialize = async () => {
                writes++;
                f.manager.disconnect();
                throw Object.assign(new Error('Result uncertain. Reconnect and inspect.'), { kind: 'ambiguous' });
            };
            await context.discoverImageStorage(1);
            await f.manager.selectStore('4');
            await f.manager.perform(action);
            const prompt = f.calls.find(([kind]) => kind === 'consent');
            if (!id) {
                assert.equal(prompt, undefined);
                assert.equal(writes, 0);
                continue;
            }
            assert.ok(prompt[1].includes('OD123 (Bluetooth ID ' + id + ')'));
            assert.match(prompt[1], /format sector erased, image data may remain/);
            assert.equal(writes, 1);
            assert.equal(f.visible(), false);
            assert.equal(warning.hidden, false);
            assert.ok(message.textContent.includes('Module flash (store 4) on OD123 (Bluetooth ID ' + id + ')'));
            assert.match(message.textContent, /uncertain.*Reconnect and inspect.*Do not retry/);
        }
    }
});

test('full scrub has separate consent and a change of evidence cancels the prompt', async () => {
    const f = fixture();
    const blank = { ...f.raw, state: STATE.BLANK, slots: 0, flags: FLAG.INITIALIZE };
    f.media.set(4, blank);
    await f.manager.connect(f.client, 'OD123');
    await f.manager.selectStore('4');
    await f.manager.perform('scrub');
    assert.match(f.calls.find(([kind]) => kind === 'consent')[1], /Full scrub.*erase and verify every sector/);
    assert.deepEqual(f.calls.find(([kind]) => kind === 'initialize'), ['initialize', blank, { confirmed: true, scrub: true }]);
    await f.manager.selectStore('4');
    f.media.set(4, { ...blank, binding: [9, 0, 0, 0, 0, 0, 0, 0] });
    await f.manager.perform('scrub');
    assert.equal(f.calls.filter(([kind]) => kind === 'consent').length, 1);
    assert.match(f.controls.message.textContent, /changed/);
});

test('compatible SD offers adoption alone', async () => {
    const f = fixture();
    const card = { ...f.sd, state: STATE.READ_ONLY, flags: FLAG.ADOPT };
    f.media.set(5, card);
    await f.manager.connect(f.client, 'OD123');
    await f.manager.selectStore('5');
    assert.equal(f.controls.initialize.hidden, true);
    assert.equal(f.controls.scrub.hidden, true);
    await f.manager.perform('adopt');
    assert.deepEqual(f.calls.find(([kind]) => kind === 'adopt'), ['adopt', card]);
});

test('a card the display cannot use is not called absent, and the panel names the format it needs', async () => {
    const f = fixture();
    f.media.set(4, { ...f.raw, state: STATE.ABSENT, flags: 0, slots: 0 });
    f.media.set(5, { ...f.sd, state: STATE.ABSENT, flags: 0, slots: 0 });
    await f.manager.connect(f.client, 'OD123');
    const [, raw, sd] = f.controls.store.children;
    assert.equal(raw.textContent, 'Module flash (store 4) · Media absent');
    assert.match(sd.textContent, /SD card \(store 5\) · No card, or not .*FAT32/);
    await f.manager.selectStore('4');
    assert.equal(f.controls.info.textContent, '');
    for (const state of [STATE.ABSENT, STATE.FOREIGN]) {
        f.media.set(5, { ...f.sd, state, flags: 0, slots: 0 });
        await f.manager.selectStore('5');
        assert.match(f.controls.info.textContent, /FAT32 \(MBR\).*exFAT/);
    }
    f.media.set(5, f.sd);
    await f.manager.selectStore('5');
    assert.doesNotMatch(f.controls.info.textContent, /FAT32/);
});

test('disconnect during the INFO refresh prevents consent on the old connection', async () => {
    let finish;
    const f = fixture();
    f.media.set(4, { ...f.raw, state: STATE.BLANK, slots: 0, flags: FLAG.INITIALIZE });
    await f.manager.connect(f.client, 'OD123');
    await f.manager.selectStore('4');
    f.client.info = id => new Promise(resolve => { finish = () => resolve(f.media.get(id)); });
    const pending = f.manager.perform('initialize');
    f.manager.disconnect();
    finish();
    await pending;
    assert.equal(f.visible(), false);
    assert.equal(f.calls.some(([kind]) => kind === 'consent' || kind === 'initialize'), false);
});

function clearConfigPage({ minor = 10, clearError, consent = true } = {}) {
    const events = [];
    const scheduled = [];
    const stores = {};
    const context = vm.createContext({
        bleLib: {
            isConnected: true, stores, device: { name: 'OD123', id: 'id-A' },
            async clearConfig() {
                events.push('clear config');
                if (clearError) throw clearError;
            }
        },
        deviceIdent: { protoMinor: minor },
        displayConnectionGeneration: 1,
        deviceDisplayConfigReady: true,
        deviceEncryptionRequired: false,
        lastDeviceParsedConfigForMsd: {},
        storageManager: {
            disconnect() { events.push('drop storage selection'); },
            connect(client, name) {
                assert.equal(client, stores);
                assert.equal(name, 'OD123 (Bluetooth ID id-A)');
                events.push('rediscover storage');
            }
        },
        addLog() {},
        setDeviceBusy(reason) { events.push(reason || 'idle'); },
        confirm() { return consent; },
        updatePreviewLine() {},
        waitForDisplayAdvertisingRead() {},
        OpenDisplayBLE: { isAuthError: () => false },
        async readDynamicConfig() { events.push('read config'); },
        setTimeout(callback, delay) { scheduled.push({ callback, delay }); }
    });
    for (const [functionName, end] of [
        ['async function deviceClearConfig()', '        // CMD_DEEP_SLEEP'],
        ['function discoverImageStorage(generation)', '        function ensureDisplayBleLib']
    ]) {
        const start = page.indexOf(functionName);
        assert.notEqual(start, -1);
        vm.runInContext(page.slice(start, page.indexOf(end, start)), context);
    }
    return { context, events, scheduled };
}

test('clearing config drops the old storage selection and rediscovers after reading the new config', async () => {
    const { context, events, scheduled } = clearConfigPage();
    await context.deviceClearConfig();
    assert.deepEqual(events, ['drop storage selection', 'clearing configuration…', 'clear config']);
    assert.equal(scheduled.length, 1);
    assert.equal(scheduled[0].delay, 500);
    await scheduled[0].callback();
    assert.deepEqual(events.slice(-3), ['read config', 'idle', 'rediscover storage']);
});

test('a different connection cannot inherit delayed storage discovery after a config clear', async () => {
    const { context, events, scheduled } = clearConfigPage();
    await context.deviceClearConfig();
    context.displayConnectionGeneration++;
    await scheduled[0].callback();
    assert.deepEqual(events, ['drop storage selection', 'clearing configuration…', 'clear config']);
});

test('an unsuccessful clear rediscovers on the same connection without assuming config changed', async () => {
    const { context, events, scheduled } = clearConfigPage({ clearError: new Error('clear refused') });
    await context.deviceClearConfig();
    assert.equal(scheduled[0].delay, 0);
    await scheduled[0].callback();
    assert.deepEqual(events, ['drop storage selection', 'clearing configuration…', 'clear config', 'idle', 'rediscover storage']);
});

test('legacy clear reads the config normally without starting storage discovery', async () => {
    const { context, events, scheduled } = clearConfigPage({ minor: 9 });
    await context.deviceClearConfig();
    await scheduled[0].callback();
    assert.deepEqual(events, ['clear config', 'read config']);
});

test('the page says which store the slideshow plays from, also when its card slot is empty', async () => {
    for (const [capabilities, expected] of [[0, /plays from SD card \(store 5\), not from here/], [CAP.SLIDESHOW, /plays from SD card \(store 5\) unless/]]) {
        const f = fixture({ async discover() { return { ids: [4, 5], capabilities }; } });
        f.raw.flags &= ~FLAG.LEGACY;
        Object.assign(f.sd, { flags: f.sd.flags | FLAG.LEGACY, state: STATE.ABSENT });
        await f.manager.connect(f.client, 'OD123');
        await f.manager.selectStore('4');
        assert.match(f.controls.info.textContent, expected);
        await f.manager.selectStore('5');
        assert.match(f.controls.info.textContent, /Default store for older clients and for the slideshow/);
    }
});
