(function (root, factory) {
    if (typeof module === 'object' && module.exports) module.exports = factory(require('./od-stores.js'));
    else root.OpenDisplayStoreManager = factory(root.OpenDisplayStores);
})(typeof globalThis === 'object' ? globalThis : this, function (stores) {
    'use strict';

    const { BACKEND, CAP, ERROR, FLAG, LOCATION, SLOT_STATE, STATE } = stores;
    const locations = {
        [LOCATION.INTERNAL]: 'Internal storage',
        [LOCATION.MODULE]: 'Module flash',
        [LOCATION.CARRIER]: 'Carrier flash',
        [LOCATION.REMOVABLE]: 'Removable storage'
    };
    const mediaStates = {
        [STATE.ABSENT]: 'Media absent',
        [STATE.BLANK]: 'Format sector erased, image data may remain',
        [STATE.FOREIGN]: 'Unrecognized format',
        [STATE.INCOMPATIBLE]: 'Incompatible layout',
        [STATE.AVAILABLE]: 'Available',
        [STATE.READ_ONLY]: 'Read-only',
        [STATE.UNKNOWN]: 'Media state unknown'
    };
    const slotStates = {
        [SLOT_STATE.FREE]: 'Empty',
        [SLOT_STATE.WRITING]: 'Unfinished write',
        [SLOT_STATE.VALID]: 'Image',
        [SLOT_STATE.BAD]: 'Unavailable image',
        [SLOT_STATE.MEMBER]: 'Part of another image'
    };

    function backendName(backend) {
        if (backend === BACKEND.RAW) return 'flash';
        if (backend === BACKEND.SD) return 'SD card';
        return 'unknown storage type';
    }

    function storeName(info) {
        const location = info.backend === BACKEND.SD && info.location === LOCATION.REMOVABLE
            ? 'SD card' : locations[info.location] || backendName(info.backend);
        return location + ' (store ' + info.id + ')';
    }

    function stateName(info) {
        // The firmware also reports a card absent when it cannot use its format.
        if (info.state === STATE.ABSENT && info.backend === BACKEND.SD) return 'No card, or not formatted as FAT32';
        return mediaStates[info.state] || 'Media state unknown';
    }

    function cardHint(info) {
        return info.backend === BACKEND.SD && (info.state === STATE.ABSENT || info.state === STATE.FOREIGN)
            ? 'Use a card formatted as FAT32 (MBR). New cards from 64 GB up usually come as exFAT.' : '';
    }

    /** A slideshow plays the default store, even if that is a card slot without a card. */
    function slideshowHint(info, { inventory, discovery }) {
        if (info.flags & FLAG.LEGACY) return 'Default store for older clients and for the slideshow';
        const played = inventory.find(item => item.flags & FLAG.LEGACY);
        return played ? 'The slideshow plays from ' + storeName(played)
            + (discovery.capabilities & CAP.SLIDESHOW ? ' unless other sources are chosen in the Toolbox' : ', not from here') : '';
    }

    function sameMedium(a, b) {
        return a.id === b.id && a.binding.length === b.binding.length
            && a.binding.every((byte, index) => byte === b.binding[index]);
    }

    function slotReadable(info) {
        return !!(info.flags & (FLAG.SLOT_LIST | FLAG.SLOT_DETAIL));
    }

    function uploadable(info) {
        return !!(info.flags & (FLAG.WRITE_DIRECT | FLAG.WRITE_PIPE | FLAG.WRITE_NAMED)) && slotReadable(info);
    }

    function sameSlotSnapshot(listed, inspected) {
        if (listed.state === undefined) return true;
        if (listed.state !== inspected.state) return false;
        if (listed.availability != null) {
            return listed.digest === inspected.digest && listed.fingerprint === inspected.fingerprint;
        }
        return listed.state !== SLOT_STATE.VALID || listed.digest === inspected.digest;
    }

    function slotActions(slot) {
        return {
            display: slot?.state === SLOT_STATE.VALID && slot.role !== 2,
            erase: slot != null && slot.role !== 2 && [SLOT_STATE.VALID, SLOT_STATE.WRITING, SLOT_STATE.BAD].includes(slot.state)
        };
    }

    class StoreManager {
        constructor(panel, { confirm, isBusy, waitForRead, setBusy, upload, onError }) {
            this.panel = panel;
            this.elements = Object.fromEntries(Array.from(panel.querySelectorAll('[data-storage]'),
                element => [element.dataset.storage, element]));
            this.confirm = confirm;
            this.isBusy = isBusy;
            this.waitForRead = waitForRead;
            this.setBusy = setBusy;
            this.onError = onError;
            this.session = null;
            this.renderedInventory = null;
            this.renderedSlots = null;

            const ui = this.elements;
            ui.refresh.addEventListener('click', () => void this.refresh());
            ui.store.addEventListener('change', () => void this.selectStore(ui.store.value));
            ui.slot.addEventListener('change', () => this.selectSlot(ui.slot.value));
            for (const action of ['adopt', 'initialize', 'scrub', 'display', 'erase', 'eraseAll']) {
                ui[action].addEventListener('click', () => void this.perform(action));
            }
            ui.upload.addEventListener('click', () => upload());
        }

        connect(client, deviceName) {
            const session = {
                client, deviceName, discovery: null, inventory: [], info: null, slots: [],
                slot: null, message: '', discoverOnIdle: true
            };
            this.session = session;
            return this.onBusyChange();
        }

        onBusyChange() {
            this.render();
            const session = this.session;
            if (!session?.discoverOnIdle || this.isBusy()) return;
            session.discoverOnIdle = false;
            return this.refresh();
        }

        disconnect() {
            this.session = null;
            this.render();
        }

        async run(operation) {
            const session = this.session;
            if (!session || this.isBusy()) return;
            session.message = '';
            this.setBusy('working with image storage…');
            try {
                const pendingRead = this.waitForRead?.();
                if (pendingRead) await pendingRead;
                if (this.session === session) await operation(session);
            } catch (error) {
                this.onError?.(error, session.info
                    ? storeName(session.info) + ' on ' + (session.deviceName || 'this display')
                    : session.deviceName);
                if (this.session === session) {
                    if (error.code === ERROR.STALE || error.code === ERROR.UNKNOWN_STORE) {
                        this.mediaChanged(session);
                    } else {
                        session.message = error.message;
                    }
                }
            } finally {
                if (this.session === session) {
                    this.setBusy(null);
                    this.render();
                }
            }
        }

        clearSelection(session) {
            session.info = null;
            session.slots = [];
            session.slot = null;
        }

        mediaChanged(session) {
            this.clearSelection(session);
            session.inventory = [];
            session.message = 'The selected storage changed. Refresh storage and choose the target again.';
        }

        refresh() {
            return this.run(session => this.readInventory(session));
        }

        async readInventory(session) {
            this.clearSelection(session);
            session.inventory = [];
            session.client.invalidate();
            const discovery = await session.client.discover();
            if (this.session !== session) return;
            session.discovery = discovery;
            this.render();
            if (!discovery) return;

            const inventory = [];
            for (const id of discovery.ids) {
                inventory.push(await session.client.info(id));
                if (this.session !== session) return;
            }
            session.inventory = inventory;
        }

        async readSlots(session, info) {
            if (info.flags & FLAG.SLOT_LIST) return session.client.listSlots(info);
            if (!slotReadable(info)) return [];
            return Array.from({ length: info.slots }, (_, slot) => ({ slot }));
        }

        selectStore(value) {
            return this.run(async session => {
                this.clearSelection(session);
                if (value === '') return;
                const listed = session.inventory.find(info => info.id === Number(value));
                if (!listed) return;
                const info = await session.client.info(listed.id);
                if (this.session !== session) return;
                if (!sameMedium(info, listed)) {
                    this.mediaChanged(session);
                    return;
                }
                session.inventory = session.inventory.map(entry => entry.id === info.id ? info : entry);
                session.info = info;
                session.slots = await this.readSlots(session, info);
            });
        }

        selectSlot(value) {
            const session = this.session;
            if (!session || this.isBusy()) return;
            const listed = value === '' ? null : session.slots.find(slot => slot.slot === Number(value));
            session.slot = listed || null;
            session.message = '';
            if (listed && (listed.state === undefined ||
                (listed.availability == null && (session.info.flags & FLAG.SLOT_DETAIL)))) {
                return this.run(async current => {
                    current.slot = null;
                    const detail = await current.client.inspectSlot(current.info, listed.slot);
                    if (this.session !== current) return;
                    if (!sameSlotSnapshot(listed, detail)) {
                        await this.slotChanged(current);
                        return;
                    }
                    current.slots = current.slots.map(entry => entry === listed ? detail : entry);
                    current.slot = detail;
                });
            }
            this.render();
        }

        async slotChanged(session) {
            session.slot = null;
            session.slots = await this.readSlots(session, session.info);
            session.message = 'The chosen slot changed. Select the image again.';
        }

        uploadTarget() {
            const session = this.session;
            if (!session?.info || !session.slot || !session.client.canChange || !uploadable(session.info)) {
                throw new Error('Choose a writable image store and a slot.');
            }
            if (this.isBusy()) throw new Error('Wait for the current device operation to finish.');
            return { info: session.info, slot: session.slot.slot, label: storeName(session.info), deviceName: session.deviceName };
        }

        async refreshAfterUpload(target, error) {
            return this.run(async session => {
                if (session.info !== target.info) return;
                if (error?.code === ERROR.STALE) {
                    this.mediaChanged(session);
                    return;
                }
                const info = await session.client.info(target.info.id);
                if (this.session !== session) return;
                if (!sameMedium(info, target.info)) {
                    this.mediaChanged(session);
                    return;
                }
                session.inventory = session.inventory.map(entry => entry.id === info.id ? info : entry);
                session.info = info;
                session.slot = null;
                session.slots = await this.readSlots(session, info);
                session.message = error ? error.message : 'Image stored in slot ' + target.slot + '.';
            });
        }

        perform(action) {
            return this.run(async session => {
                const { client, info, slot } = session;
                if (!info || !client.canChange) return;
                const flag = {
                    adopt: FLAG.ADOPT, initialize: FLAG.INITIALIZE, scrub: FLAG.INITIALIZE, display: FLAG.DISPLAY,
                    erase: FLAG.ERASE, eraseAll: FLAG.ERASE_ALL
                }[action];
                if (!(info.flags & flag)) return;

                const target = storeName(info) + ' on ' + (session.deviceName || 'this display');
                let message;
                if (action === 'adopt') {
                    if (!this.confirm('Adopt ' + target + '? This authorizes this device to manage the existing layout and preserves its images.')) return;
                    await client.adopt(info);
                    message = 'Storage adopted.';
                } else if (action === 'initialize' || action === 'scrub') {
                    if (!session.deviceName || info.backend !== BACKEND.RAW) return;
                    const current = await client.info(info.id);
                    if (this.session !== session || !client.canChange) return;
                    if (!sameMedium(info, current) || current.state !== info.state || !(current.flags & FLAG.INITIALIZE)) {
                        this.mediaChanged(session);
                        return;
                    }
                    session.info = current;
                    const scrub = action === 'scrub';
                    const recovery = info.state === STATE.INCOMPATIBLE
                        ? 'Earlier matching firmware or configuration may recover images already there. ' : '';
                    const effect = scrub
                        ? 'Full scrub will erase and verify every sector in the image region.'
                        : 'No scrub. Only format and slot header sectors are erased. Image data can remain.';
                    if (this.confirm(recovery + 'Initialize ' + target + '? Observed state is '
                        + stateName(info).toLowerCase() + '. All stored images will be lost. ' + effect) !== true) return;
                    if (this.session !== session) return;
                    await client.initialize(current, { confirmed: true, scrub });
                    message = 'Storage initialized.';
                } else if (action === 'eraseAll') {
                    if (!this.confirm('Erase all stored images in ' + target + '? This operation cannot be undone.')) return;
                    await client.eraseAll(info);
                    message = 'Stored images erased.';
                } else {
                    if (!slotActions(slot)[action]) return;
                    const detail = await client.inspectSlot(info, slot.slot);
                    if (this.session !== session) return;
                    if (!sameSlotSnapshot(slot, detail)) {
                        await this.slotChanged(session);
                        return;
                    }
                    if (action === 'display') {
                        await client.display(info, detail);
                        session.message = 'Image queued for display.';
                        return;
                    }
                    if (!this.confirm('Erase slot ' + slot.slot + ' from ' + target + '? This operation cannot be undone.')) return;
                    await client.erase(info, detail);
                    message = 'Slot erased.';
                }
                if (this.session !== session) return;
                await this.readInventory(session);
                session.message = message;
            });
        }

        replaceOptions(select, prompt, entries, format) {
            const doc = this.panel.ownerDocument;
            const placeholder = doc.createElement('option');
            placeholder.value = '';
            placeholder.textContent = prompt;
            select.replaceChildren(placeholder, ...entries.map(entry => {
                const option = doc.createElement('option');
                option.value = String(entry.id ?? entry.slot);
                option.textContent = format(entry);
                return option;
            }));
        }

        render() {
            const session = this.session;
            this.panel.classList.toggle('visible', !!session?.discovery);
            if (!session?.discovery) return;

            const ui = this.elements;
            const { inventory, info, slots, slot } = session;
            const busy = this.isBusy();
            const canChange = session.client.canChange;
            if (inventory !== this.renderedInventory) {
                this.replaceOptions(ui.store, 'Choose a store', inventory,
                    entry => storeName(entry) + ' · ' + stateName(entry));
                this.renderedInventory = inventory;
            }
            if (slots !== this.renderedSlots) {
                this.replaceOptions(ui.slot, 'Choose a slot', slots,
                    entry => 'Slot ' + entry.slot + (entry.state === undefined ? ''
                        : ' · ' + (slotStates[entry.state] || 'Unavailable')));
                this.renderedSlots = slots;
            }
            ui.refresh.disabled = busy;
            ui.store.disabled = busy || !inventory.length;
            ui.store.value = info ? String(info.id) : '';
            ui.slotField.hidden = !slots.length;
            ui.slot.disabled = busy;
            ui.slot.value = slot ? String(slot.slot) : '';
            ui.info.textContent = info ? [
                info.slots ? info.slots + ' slots' : '',
                slideshowHint(info, session),
                cardHint(info)
            ].filter(Boolean).join(' · ') : '';
            ui.risk.hidden = !canChange || session.client.owner || !inventory.length;
            ui.message.textContent = session.message || (!busy && !inventory.length ? 'No image stores found.' : '');

            const initialize = session.deviceName && info?.backend === BACKEND.RAW && (info.flags & FLAG.INITIALIZE);
            const visible = {
                adopt: info?.flags & FLAG.ADOPT,
                initialize, scrub: initialize,
                display: slots.length && (info?.flags & FLAG.DISPLAY),
                erase: slots.length && (info?.flags & FLAG.ERASE),
                eraseAll: info?.flags & FLAG.ERASE_ALL,
                upload: slots.length && info && uploadable(info)
            };
            const actions = slotActions(slot);
            const available = { display: actions.display, erase: actions.erase, upload: !!slot };
            ui.actions.hidden = !canChange || !Object.values(visible).some(Boolean);
            for (const action of Object.keys(visible)) {
                ui[action].hidden = !canChange || !visible[action];
                ui[action].disabled = busy || available[action] === false;
            }
        }
    }

    return StoreManager;
});
