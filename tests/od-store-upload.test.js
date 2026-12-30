'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const FLAG = { WRITE_DIRECT: 0x20, WRITE_PIPE: 0x40, WRITE_NAMED: 0x80 };
const ctx = vm.createContext({
    window: {}, console, navigator: {}, document: {}, setTimeout, clearTimeout,
    OpenDisplayStores: { FLAG }
});
const source = fs.readFileSync(path.join(__dirname, '../httpdocs/js/ble-common.js'), 'utf8');
vm.runInContext(source + '\nthis.BLE = OpenDisplayBLE;', ctx);

function setup(flags, writeStart) {
    const ble = new ctx.BLE({});
    const sent = [];
    const starts = [];
    const session = {};
    const statuses = [];
    const results = [];
    let disconnected = 0;
    ble.isConnected = true;
    ble.log = () => {};
    ble.setStatus = () => {};
    ble.sendHexCommand = async cmd => sent.push(cmd);
    ble.disconnect = async () => { disconnected++; ble.isConnected = false; };
    ble.sendStoreCommand = async (cmd, context) => {
        assert.equal(context, session);
        sent.push(Array.from(cmd));
    };
    Object.defineProperty(ble, 'stores', {value: {
        sessionContext: () => session,
        async writeStart(info, slot, start) {
            starts.push({info, slot, ...start});
            return writeStart(start);
        }
    }});
    ble.encodeCanvasToByteData = () => [1, 2, 3, 4];
    ble.encodeCanvasMultipass = () => Array.from(Buffer.from('123456789'));
    const info = {id: 9, flags, frameBytes: 4, binding: Uint8Array.of(1, 2, 3, 4, 5, 6, 7, 8)};
    const slot = {slot: 3, state: 0xff};
    const options = {
        storeTarget: {info, slot, guard: 0},
        onStatusChange: message => statuses.push(message),
        onComplete: (ok, err) => results.push([ok, err])
    };
    return {ble, sent, starts, info, slot, options, statuses, results, disconnects: () => disconnected};
}

const canvas = {width: 8, height: 4};
const frame = (...bytes) => Uint8Array.of(...bytes);
const tick = () => new Promise(resolve => setImmediate(resolve));

test('qualified Direct sends no DATA before the bound START ACK and keeps the live baseline', async () => {
    let accept;
    const {ble, sent, starts, info, slot, options, statuses, results} =
        setup(FLAG.WRITE_DIRECT, () => new Promise(resolve => { accept = resolve; }));
    const previous = {etag: 5};
    ble.driveFrameState = previous;
    const upload = ble.sendCanvasToDisplay(canvas, 0, {...options, driveEtag: true, keepDriveFrame: true});
    ble.handleDirectWriteNotification(frame(0, 0x70)); // only the wrapped ACK can start DATA
    assert.deepEqual(sent, []);
    assert.equal(starts.length, 1);
    assert.equal(starts[0].info, info);
    assert.equal(starts[0].slot, slot);
    assert.equal(starts[0].startCmd, 0x70);
    assert.deepEqual(Array.from(starts[0].startBody), []);
    accept(frame());
    await upload;
    assert.deepEqual(sent, [[0, 0x71, 1, 2, 3, 4]]);
    ble.handleDirectWriteNotification(frame(0, 0x71));
    assert.deepEqual(sent[1], [0, 0x72, 0]);
    ble.handleDirectWriteNotification(frame(0, 0x72));
    assert.deepEqual(results, []);
    ble.handleDirectWriteNotification(frame(0, 0x73));
    assert.deepEqual(results, [[true, null]]);
    assert.equal(statuses.at(-1), 'Image stored.');
    assert.equal(ble.driveFrameState, previous);
});

test('qualified compressed Direct sends a size-only START and all zlib bytes in DATA', async () => {
    ctx.pako = {deflate: () => frame(0x18, 0x95, 1, 2, 3)};
    const {ble, sent, starts, options} = setup(FLAG.WRITE_DIRECT, () => frame());
    try {
        await ble.sendCanvasToDisplay(canvas, 0, {...options, transmissionModes: 1});
        assert.deepEqual(Array.from(starts[0].startBody), [4, 0, 0, 0]);
        assert.deepEqual(sent, [[0, 0x71, 0x18, 0x95, 1, 2, 3]]);
        ble.handleDirectWriteNotification(frame(0, 0x71));
        ble.handleDirectWriteNotification(frame(0, 0x72));
        ble.handleDirectWriteNotification(frame(0, 0x73));
    } finally {
        delete ctx.pako;
    }
});

test('qualified named START carries the selected mode, slot, passes and digest', async () => {
    const {ble, sent, starts, options, results} = setup(FLAG.WRITE_NAMED, () => frame(2, 3, 0x7f));
    await ble.sendCanvasToDisplay(canvas, 10, {
        ...options, driveModeIndex: 2, multipassPalette: {codes: [[0, 1, 2]]}
    });
    assert.equal(starts[0].startCmd, 0x85);
    assert.deepEqual(Array.from(starts[0].startBody), [2, 0, 0x20, 3, 3, 0x26, 0x39, 0xf4, 0xcb]);
    assert.deepEqual(sent, [[0, 0x71, ...Buffer.from('123456789')]]);
    ble.handleDirectWriteNotification(frame(0, 0x71));
    ble.handleDirectWriteNotification(frame(0, 0x72));
    ble.handleDirectWriteNotification(frame(0, 0x73));
    assert.deepEqual(results, [[true, null]]);
});

test('qualified PIPE can complete during the final DATA write without using live upload', async () => {
    const {ble, sent, starts, options, results} =
        setup(FLAG.WRITE_PIPE, () => frame(1, 1, 1, 40, 0, 1));
    const send = ble.sendStoreCommand;
    ble.sendStoreCommand = async (cmd, context) => {
        await send(cmd, context);
        if (cmd[1] === 0x81) {
            ble.handlePipeWriteNotification(frame(0, 0x82));
            ble.handlePipeWriteNotification(frame(0, 0x73));
        }
    };
    await ble.sendCanvasToDisplay(canvas, 0, {...options, transmissionModes: 0x10});
    await tick();
    assert.equal(starts[0].startCmd, 0x80);
    assert.deepEqual(Array.from(starts[0].startBody).slice(6), [4, 0, 0, 0]);
    assert.deepEqual(sent, [[0, 0x81, 0, 1, 2, 3, 4]]);
    assert.deepEqual(results, [[true, null]]);
});

test('qualified START refusal and ambiguity never retry or select a legacy destination', async () => {
    for (const flag of [FLAG.WRITE_DIRECT, FLAG.WRITE_PIPE]) {
        for (const kind of ['refused', 'ambiguous']) {
            const error = Object.assign(new Error(kind), {kind});
            const {ble, sent, starts, options, results, disconnects} = setup(flag, () => { throw error; });
            await ble.sendCanvasToDisplay(canvas, 0, {...options, transmissionModes: 0x10});
            await tick();
            assert.equal(starts.length, 1);
            assert.deepEqual(sent, []);
            assert.equal(results.length, 1);
            assert.equal(results[0][0], false);
            assert.equal(disconnects(), kind === 'ambiguous' ? 1 : 0);
        }
    }
});

test('unexpected completion after qualified START aborts the original connection', async () => {
    const {ble, sent, options, results, disconnects} = setup(FLAG.WRITE_DIRECT, () => frame());
    await ble.sendCanvasToDisplay(canvas, 0, options);
    ble.handleDirectWriteNotification(frame(0, 0x73));
    await tick();
    assert.deepEqual(sent, [[0, 0x71, 1, 2, 3, 4]]);
    assert.equal(disconnects(), 1);
    assert.equal(results[0][0], false);
    assert.match(results[0][1].message, /inspect the original store/);
});

test('the qualified transfer ignores plaintext success and replies opened under an old session', async () => {
    const {ble, options, results} = setup(FLAG.WRITE_DIRECT, () => frame());
    await ble.sendCanvasToDisplay(canvas, 0, options);
    const original = ble.directWriteState.storeContext;
    original.record = {};
    let session = original;
    ble._stores = {answers: () => false, sessionContext: () => session, sameContext: context => context === session};
    ble.sec2Link = {incoming: async bytes => bytes[0] === 0xe5 ? bytes.subarray(1) : bytes};
    const notify = (...bytes) => ble.handleNotification({target: {value: new DataView(frame(...bytes).buffer)}});
    await notify(0, 0x71);
    assert.equal(ble.directWriteState.pendingAcks, 1);
    session = {record: {}};
    await notify(0xe5, 0, 0x71);
    assert.equal(ble.directWriteState.pendingAcks, 1);
    session = original;
    await notify(0xe5, 0, 0x71);
    await notify(0xe5, 0, 0x72);
    await notify(0xe5, 0, 0x73);
    assert.deepEqual(results, [[true, null]]);
});

test('an unclaimed display completes Direct and PIPE uploads with plaintext replies', async () => {
    for (const [flag, modes, start, data] of [[FLAG.WRITE_DIRECT, 0, frame(), 0x71],
        [FLAG.WRITE_PIPE, 0x10, frame(1, 1, 1, 40, 0, 1), 0x81]]) {
        const {ble, sent, options, results} = setup(flag, () => start);
        const context = ble.stores.sessionContext();
        ble._stores = {answers: () => false, sessionContext: () => context, sameContext: other => other === context};
        const notify = (...bytes) => ble.handleNotification({target: {value: new DataView(frame(...bytes).buffer)}});
        await ble.sendCanvasToDisplay(canvas, 0, {...options, transmissionModes: modes});
        ble.sec2Link = {incoming: async bytes => bytes};
        await tick();
        assert.equal(sent[0][1], data);
        if (data === 0x71) await notify(0, 0x71);
        await notify(0, data + 1);
        await notify(0, 0x73);
        assert.deepEqual(results, [[true, null]]);
    }
});

test('the storage button verifies the destination before asking for upload consent', async () => {
    const page = fs.readFileSync(path.join(__dirname, '../httpdocs/firmware/display/index.html'), 'utf8');
    const start = page.indexOf('        async function storeCurrentImage() {');
    const end = page.indexOf('        async function sendDirectWriteAuto(', start);
    const script = page.slice(start, end);
    const stores = require('../httpdocs/js/od-stores.js');
    const { BACKEND, GUARD, SLOT_STATE } = stores;
    const target = {info: {flags: FLAG.WRITE_DIRECT}, slot: 3, deviceName: 'Hallway display', label: 'SD (store 2)'};
    const filled = {slot: 3, state: 0xfc, role: 0, fingerprint: 0, availability: 0, digest: 12};
    const prompted = [];
    const transfers = [];
    const refreshes = [];
    const busy = [];
    const stale = Object.assign(new Error('Changed media'), {code: 5});
    let inspect = () => filled;
    let consent = false;
    let finish;
    const pageContext = vm.createContext({
        storageManager: {
            uploadTarget: () => target,
            async refreshAfterUpload(target, error) { refreshes.push([target, error]); }
        },
        bleLib: {isConnected: true, stores: {inspectSlot: async () => inspect()}},
        displayConnectionGeneration: 1,
        selectedDriveMode: () => null,
        OpenDisplayStores: stores,
        setDeviceBusy(reason) { busy.push(reason); }, addLog() {}, setStatus() {},
        waitForDisplayAdvertisingRead: () => undefined,
        window: {confirm(message) { prompted.push(message); return consent; }},
        async sendDirectWriteAuto(options) { transfers.push(options.storeTarget); finish = options.onComplete; }
    });
    vm.runInContext(script, pageContext);
    await pageContext.storeCurrentImage();
    assert.match(prompted[0], /Overwrite.*Hallway display, SD \(store 2\), slot 3/);
    assert.equal(transfers.length, 0);
    assert.equal(refreshes.length, 0);

    consent = true;
    await pageContext.storeCurrentImage();
    assert.equal(transfers[0].slot, filled);
    assert.equal(transfers[0].guard, 1);
    finish(true, null);
    assert.deepEqual(refreshes, [[target, null]]);

    inspect = () => { throw stale; };
    await pageContext.storeCurrentImage();
    assert.equal(transfers.length, 1);
    assert.deepEqual(refreshes[1], [target, stale]);

    inspect = () => filled;
    await pageContext.storeCurrentImage();
    pageContext.displayConnectionGeneration++;
    finish(true, null);
    assert.equal(busy.at(-1), 'Storing image…');
    assert.equal(refreshes.length, 2);

    let finishAdvertising;
    let inspected = false;
    inspect = () => { inspected = true; return filled; };
    pageContext.waitForDisplayAdvertisingRead = () => new Promise(resolve => { finishAdvertising = resolve; });
    const waiting = pageContext.storeCurrentImage();
    assert.equal(inspected, false);
    pageContext.displayConnectionGeneration++;
    finishAdvertising();
    await waiting;
    assert.equal(inspected, false);

    pageContext.waitForDisplayAdvertisingRead = () => undefined;
    const mode = {modeIndex: 2, name: 'gray16', passes: 3};
    pageContext.selectedDriveMode = () => mode;
    const reservation = {
        slot: target.slot, state: SLOT_STATE.BAD, role: 0, availability: 7,
        mode: mode.modeIndex, passes: mode.passes, fingerprint: 11
    };
    for (const [backend, slot] of [
        [BACKEND.RAW, reservation],
        [BACKEND.SD, {...reservation, state: SLOT_STATE.VALID}],
        [BACKEND.SD, {...reservation, role: 1}],
        [BACKEND.SD, {...reservation, mode: 1}],
        [BACKEND.SD, {...reservation, passes: 2}]
    ]) {
        target.info = {backend, flags: FLAG.WRITE_NAMED};
        inspect = () => slot;
        const before = [prompted.length, transfers.length];
        await pageContext.storeCurrentImage();
        assert.deepEqual([prompted.length, transfers.length], before);
    }
    target.info = {backend: BACKEND.SD, flags: FLAG.WRITE_NAMED};
    inspect = () => reservation;
    await pageContext.storeCurrentImage();
    assert.match(prompted.at(-1), /Restart the unfinished "gray16" upload.*Hallway display, SD \(store 2\), slot 3/);
    assert.equal(transfers.at(-1).guard, GUARD.RESTART);
    assert.equal(transfers.at(-1).slot, reservation);
});
