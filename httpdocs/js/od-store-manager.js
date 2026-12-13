(function (root, factory) {
    if (typeof module === 'object' && module.exports) module.exports = factory(require('./od-stores.js'));
    else root.OpenDisplayStoreManager = factory(root.OpenDisplayStores);
})(typeof globalThis === 'object' ? globalThis : this, function (stores) {
    'use strict';

    const { BACKEND, CAP, ERROR, FLAG, LOCATION, OUTCOME, REPORT, SLOT_STATE, STATE } = stores;
    const locations = {
        [LOCATION.INTERNAL]: 'Internal storage',
        [LOCATION.MODULE]: 'Module flash',
        [LOCATION.CARRIER]: 'Carrier flash',
        [LOCATION.REMOVABLE]: 'Removable storage'
    };
    const mediaStates = {
        [STATE.ABSENT]: 'Media absent',
        [STATE.BLANK]: 'Blank',
        [STATE.FOREIGN]: 'Unrecognized format',
        [STATE.INCOMPATIBLE]: 'Incompatible layout',
        [STATE.AVAILABLE]: 'Available',
        [STATE.READ_ONLY]: 'Read-only',
        [STATE.QUARANTINED]: 'Quarantined pending recovery',
        [STATE.UNKNOWN]: 'Media state unknown'
    };
    const slotStates = {
        [SLOT_STATE.FREE]: 'Empty',
        [SLOT_STATE.WRITING]: 'Unfinished write',
        [SLOT_STATE.VALID]: 'Image',
        [SLOT_STATE.BAD]: 'Unavailable image',
        [SLOT_STATE.MEMBER]: 'Part of another image'
    };
    const resetOutcomes = {
        [OUTCOME.VERIFIED]: 'Deletion verified',
        [OUTCOME.PENDING]: 'Pending',
        [OUTCOME.ABSENT]: 'Original media absent',
        [OUTCOME.UNPROVEN]: 'Original media or bounds could not be verified',
        [OUTCOME.IO]: 'Deletion or verification failed',
        [OUTCOME.METADATA]: 'Could not save the reset result',
        [OUTCOME.RETIRED_UNSANITIZED]: 'Retired without verified deletion',
        [OUTCOME.VERIFIED_AFTER_INCOMPLETE]: 'Deletion verified after an incomplete attempt'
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
        return mediaStates[info.state] || 'Media state unknown';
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
            this.renderedReport = null;

            const ui = this.elements;
            ui.refresh.addEventListener('click', () => void this.refresh());
            ui.store.addEventListener('change', () => void this.selectStore(ui.store.value));
            ui.slot.addEventListener('change', () => this.selectSlot(ui.slot.value));
            for (const action of ['adopt', 'initialize', 'display', 'erase', 'eraseAll']) {
                ui[action].addEventListener('click', () => void this.perform(action));
            }
            ui.upload.addEventListener('click', () => upload());
        }

        connect(client, deviceName) {
            const session = {
                client, deviceName, discovery: null, inventory: [], info: null, slots: [],
                slot: null, report: null, reportError: '', message: '', discoverOnIdle: true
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
                this.onError?.(error);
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
            session.report = null;
            session.reportError = '';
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
            if ((discovery.capabilities & CAP.RESET_REPORT) && session.client.owner) {
                try {
                    session.report = await session.client.resetReport();
                } catch (error) {
                    session.reportError = 'Could not read the factory reset report. ' + error.message;
                    this.onError?.(error);
                }
            }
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
            if (!session?.info || !session.slot || !session.client.owner || !uploadable(session.info)) {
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
                if (!info || !client.owner) return;
                const flag = {
                    adopt: FLAG.ADOPT, initialize: FLAG.INITIALIZE, display: FLAG.DISPLAY,
                    erase: FLAG.ERASE, eraseAll: FLAG.ERASE_ALL
                }[action];
                if (!(info.flags & flag)) return;

                const target = storeName(info) + ' on ' + session.deviceName;
                let message;
                if (action === 'adopt') {
                    if (!this.confirm('Adopt ' + target + '? This authorizes this device to manage the existing layout and preserves its images.')) return;
                    await client.adopt(info);
                    message = 'Storage adopted.';
                } else if (action === 'initialize') {
                    const preparation = await client.prepareInitialize(info);
                    if (this.session !== session) return;
                    const recovery = info.state === STATE.INCOMPATIBLE
                        ? ' Earlier matching firmware or configuration may recover images already there.' : '';
                    if (!this.confirm('Initialize ' + target + '? Observed state is '
                        + stateName(info).toLowerCase() + '. This erases the approved image region and creates an empty store.'
                        + recovery)) return;
                    await client.confirmInitialize(preparation);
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
            const { inventory, info, slots, slot, discovery, report } = session;
            const busy = this.isBusy();
            const owner = session.client.owner;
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
                (info.flags & FLAG.LEGACY) ? 'Default store for older clients' : ''
            ].filter(Boolean).join(' · ') : '';
            ui.message.textContent = session.message || (!busy && !inventory.length ? 'No image stores found.' : '');

            const visible = {
                adopt: info?.flags & FLAG.ADOPT,
                initialize: info?.flags & FLAG.INITIALIZE,
                display: slots.length && (info?.flags & FLAG.DISPLAY),
                erase: slots.length && (info?.flags & FLAG.ERASE),
                eraseAll: info?.flags & FLAG.ERASE_ALL,
                upload: slots.length && info && uploadable(info)
            };
            const actions = slotActions(slot);
            const available = { display: actions.display, erase: actions.erase, upload: !!slot };
            ui.actions.hidden = !owner || !Object.values(visible).some(Boolean);
            for (const action of Object.keys(visible)) {
                ui[action].hidden = !owner || !visible[action];
                ui[action].disabled = busy || available[action] === false;
            }
            ui.report.hidden = !owner || !(discovery.capabilities & CAP.RESET_REPORT);
            if (!ui.report.hidden) this.renderReport(report, session.reportError, busy);
        }

        renderReport(report, error, busy) {
            const ui = this.elements;
            const doc = this.panel.ownerDocument;
            if (report !== this.renderedReport) {
                if (report?.flags & (REPORT.INCOMPLETE | REPORT.IN_PROGRESS)) ui.report.open = true;
                this.renderedReport = report;
            }
            if (error) ui.reportStatus.textContent = error;
            else if (!report || report.epoch.every(byte => byte === 0)) {
                ui.reportStatus.textContent = busy ? 'Reading factory reset report…' : 'No factory reset report.';
            } else {
                const status = [];
                if (report.flags & REPORT.INCOMPLETE) status.push('Factory reset incomplete. Deletion could not be verified for every store.');
                if (report.flags & REPORT.IN_PROGRESS) status.push('A factory reset attempt is in progress.');
                ui.reportStatus.textContent = status.join(' ') || 'Factory reset results';
            }
            ui.reportRecords.replaceChildren(...(report?.records || []).map(record => {
                const li = doc.createElement('li');
                li.textContent = 'Store ' + record.id + ' (' + backendName(record.backend) + ') · '
                    + (resetOutcomes[record.outcome] || 'Unknown outcome');
                return li;
            }));
        }
    }

    return StoreManager;
});
