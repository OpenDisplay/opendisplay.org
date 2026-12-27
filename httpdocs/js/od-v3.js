/*
 * OpenDisplay 3.x config-driven helpers (pure functions, no DOM, no BLE).
 *
 * Shared by the Toolbox, the BLE tester and the designer, and kept free of
 * browser APIs so it runs under plain `node` (tests/od-v3.test.js) and so the
 * Home Assistant integration / py-opendisplay can mirror it line by line.
 *
 * The model it works on is the Toolbox's editor model:
 *   packets = [{ pid: '32', fields: {...} }          legacy fixed-size packet
 *             | { pid: '174', raw: 'hex body' }       length-prefixed 0x80+ packet
 *             | { pid: '46', rawLegacy: 'hex body' }  burned / unknown legacy packet kept verbatim
 *             | { pid: '99', rawTail: 'hex' }]        unknown legacy id: rest of the blob, verbatim
 *
 * Firmware contract: opendisplay-protocol src/opendisplay_structs.h and opendisplay_protocol.h
 * (structs 2.15 / protocol 2.9, vendored by Firmware_Unified shared/protocol/; config minor 1.6: 0xAE display_mode, 0xAF display_lut, 0xB0
 * display_calibration, 0xB1 display_panel, 0xB2 action_table) and
 * docs/BG22_CONFIG_DRIVEN_PANEL.md.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.OpenDisplayV3 = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // ---- small helpers -------------------------------------------------------
  function num(v) {
    if (v == null) return null;
    if (typeof v === 'number') return Number.isFinite(v) ? v : null;
    const s = String(v).trim();
    if (!s) return null;
    if (/^0x[0-9a-f]+$/i.test(s)) return parseInt(s, 16);
    if (/^[-+]?\d+$/.test(s)) return parseInt(s, 10);
    return null;
  }
  function hexToBytes(hex) {
    const s = String(hex || '').replace(/[^0-9a-f]/gi, '');
    const out = new Uint8Array(s.length >> 1);
    for (let i = 0; i < out.length; i++) out[i] = parseInt(s.substr(i * 2, 2), 16);
    return out;
  }
  function bytesToHex(bytes) {
    return Array.from(bytes, b => (b & 0xff).toString(16).padStart(2, '0')).join('');
  }

  // ---- packet ids ------------------------------------------------------------
  const PID = Object.freeze({
    SYSTEM: '1', MANUFACTURER: '2', POWER: '4', DISPLAY: '32',
    DISPLAY_MODE: '174', DISPLAY_LUT: '175', DISPLAY_CALIBRATION: '176', DISPLAY_PANEL: '177',
    ACTION_TABLE: '178', DISPLAY_CONTROLLER: '179', DISPLAY_CANDIDATE: '180', DISPLAY_ALT: '181'
  });
  /** 0xAE-0xB1: the packets that describe ONE panel. 0xB2 (actions) is not panel data. */
  const DRIVE_PIDS = Object.freeze(['174', '175', '176', '177']);
  /** Burned lab-draft ids 0x2E-0x31 and the body sizes those builds wrote (od_config_tlv.h). */
  const BURNED_SIZES = Object.freeze({ 46: 157, 47: 541, 48: 116, 49: 36 });
  const LEN_PREFIXED_MIN = 0x80;

  function normalizePid(p) {
    if (p == null) return null;
    if (typeof p === 'number') return String(p);
    const s = String(p).trim();
    const n = num(s);
    return n == null ? null : String(n);
  }
  function isDrivePid(pid) { return DRIVE_PIDS.includes(normalizePid(pid)); }
  function isPanelCandidatePid(pid) {
    const id = normalizePid(pid);
    return id === PID.DISPLAY_CANDIDATE || id === PID.DISPLAY_ALT;
  }
  function isBurnedPid(pid) { return Object.prototype.hasOwnProperty.call(BURNED_SIZES, normalizePid(pid)); }

  // ---- firmware generation gate --------------------------------------------
  /**
   * THE version gate. Everything that behaves differently for 3.x devices asks this.
   *
   *   'v3'      firmware major >= 3 (Firmware_Unified 3.0+; lab builds stamped 9.9.x count too):
   *             config-driven. Presets write 0xAE-0xB1; panel_ic_type in 0x20 is informational.
   *   'v2'      major 1 or 2 (OpenDisplay/Firmware 2.x, Firmware_Silabs 2.x, Firmware_NRF54 1.x,
   *             Firmware_NRF): bb_epaper / panel_ic_type. Nothing new is written.
   *   'unknown' no answer to 0x0043, or major 0 (pre-release Unified previews).
   *             Treated like 'v2' for writing (conservative), but callers may warn.
   *
   * @param {{major:number}|string|number|null} info versionInfo from readFirmwareVersion(),
   *        a "3.0.1" / "v3.0.1" string, or a bare major.
   */
  function firmwareGeneration(info) {
    let major = null;
    if (info == null) major = null;
    else if (typeof info === 'number') major = info;
    else if (typeof info === 'string') {
      const m = info.trim().match(/^v?(\d+)(?:\.|$)/i);
      major = m ? parseInt(m[1], 10) : null;
    } else if (typeof info === 'object') major = num(info.major);
    if (major == null || !Number.isFinite(major) || major <= 0) return 'unknown';
    return major >= 3 ? 'v3' : 'v2';
  }
  function isConfigDriven(gen) { return gen === 'v3'; }
  /**
   * Does the connected device pack frames the 3.x way? The firmware version decides when it was
   * read; while it is unknown (the read failed or is still on its way), the config does: 0xAE
   * modes and the 0xB1 code map exist only on 3.x. `driveModes` is extractDriveModes()'s result.
   */
  function deviceIsConfigDriven(version, driveModes) {
    const g = firmwareGeneration(version);
    if (g !== 'unknown') return isConfigDriven(g);
    return !!(driveModes && ((driveModes.modes && driveModes.modes.length) || driveModes.codeMap));
  }

  /**
   * Which generation the preset picker builds for (maintainer decision 2026-11-11): the
   * connected device's when it is known; with nothing connected, the firmware the user
   * explicitly picked on the install screen, else 3.x. A connected device whose version could
   * not be read stays 'unknown' (written like 2.x, the conservative choice).
   * @param {{connected:boolean, deviceGen?:string, chosenInstallGen?:string|null}} o
   */
  function pickerGeneration({ connected = false, deviceGen = 'unknown', chosenInstallGen = null } = {}) {
    if (connected) return deviceGen || 'unknown';
    return chosenInstallGen || 'v3';
  }
  /**
   * 3.x -> 2.x is allowed (maintainer decision 2026-11-11), with this warning: 2.x reads the
   * panel from panel_ic_type and ignores the 3.x drive packets, and ESP32 / nRF52840 lose the
   * stored config across the change, so the configuration must be rewritten for 2.x.
   * @returns {string} the warning, or '' when it is not a downgrade
   */
  function downgradeWarning(fromGen, toGen) {
    if (fromGen !== 'v3' || toGen !== 'v2') return '';
    return 'Going back from firmware 3.x to 2.x is allowed, but the configuration must be rewritten for 2.x '
      + 'afterwards: set the display up again (or restore a backup saved on 2.x). 3.x drive data is not used by 2.x.';
  }
  /**
   * The install screen's default firmware line when the user has not picked one: 3.x wherever
   * the board has a 3.x image, a connected 2.x device included. The Toolbox writes settings to
   * firmware 3.x only, so a 2.x display is updated before it is set up again.
   */
  function defaultInstallGeneration() {
    return 'v3';
  }
  /**
   * Why settings must not be written to a device of generation `gen` ('' when they may). The
   * Toolbox has no 2.x presets: a 2.x display gets firmware 3.x first, then is set up again.
   * A device whose version could not be read is not written either.
   */
  function configWriteBlock(gen) {
    if (isConfigDriven(gen)) return '';
    if (gen === 'v2') {
      return 'This display runs firmware 2.x. The Toolbox sets up firmware 3.x only: update the firmware to 3.x first '
        + '(Update firmware, or the upgrade guide), then set the display up again. To change the settings of a display '
        + 'that stays on 2.x (for testing only), use opendisplay.org/firmware/rollback/.';
    }
    return 'The firmware version of this display could not be read, so nothing was written. Reconnect and try again; '
      + 'a display on firmware 2.x must be updated to 3.x first.';
  }

  /**
   * ESP Web Tools erases the whole flash before an install unless the manifest sets
   * new_install_prompt_erase: with false it calls _startInstall(true) (erase) straight away; with
   * true it asks, and the Toolbox answers "don't erase". So a usb-update (settings kept) must be
   * served with the flag true. Returns a copy with that flag and with each part path made absolute
   * against the manifest's URL (the copy is served from a blob: URL).
   */
  function keepSettingsManifest(json, manifestUrl) {
    const m = JSON.parse(JSON.stringify(json || {}));
    m.new_install_prompt_erase = true;
    for (const b of m.builds || []) for (const p of b.parts || []) p.path = new URL(p.path, manifestUrl).href;
    return m;
  }

  // ---- factory config: the config burned in by the USB install -----------------------------
  // Firmware_Unified reads this record from its factory-config partition (odfactory) when nothing
  // is stored, imports it like a config write (same checks), erases the partition (one-shot) and
  // boots configured, unclaimed and without claim mode. A record next to a stored config is dropped,
  // so only an install that replaces the settings writes one, never a settings-keeping update. A
  // release that has the region says so: flows['usb-install'].factory_config = { offset, size } in
  // its manifest, factoryConfig in the synced v3/index.json (unified-release.js). Record: u32 magic 0xFAC70A5A, u32 length, the outer config packet
  // ([len][ver][packets][crc16], as written over Bluetooth), the rest erased (0xFF).
  const FACTORY_CONFIG_MAGIC = 0xFAC70A5A;
  /** The factory-config region's bytes for `config`, `size` long. Throws when it doesn't fit. */
  function factoryConfigRecord(config, size) {
    const c = config instanceof Uint8Array ? config : Uint8Array.from(config || []);
    const n = num(size);
    if (!c.length || (c[0] | (c[1] << 8)) !== c.length) throw new Error('factory config: not an outer config packet');
    if (c.length > 4096) throw new Error('factory config: ' + c.length + ' bytes, the firmware takes at most 4096');
    if (!(n > 0) || 8 + c.length > n) throw new Error('factory config: ' + c.length + ' bytes do not fit the ' + n + '-byte region');
    const out = new Uint8Array(n).fill(0xff);
    const dv = new DataView(out.buffer);
    dv.setUint32(0, FACTORY_CONFIG_MAGIC, true);
    dv.setUint32(4, c.length, true);
    out.set(c, 8);
    return out;
  }
  /** The usb-install flow's factory-config region ({ offset, size }), or null when the release has none. */
  function factoryConfigRegion(flow) {
    const f = flow && flow.factoryConfig;
    const offset = f ? num(f.offset) : NaN, size = f ? num(f.size) : NaN;
    if (!(Number.isInteger(offset) && offset > 0 && Number.isInteger(size) && size > 8)) return null;
    // nRF52840 serial DFU: the record rides at the end of the install image, which starts at imageBase.
    const base = f.imageBase !== undefined ? num(f.imageBase) : null;
    if (base !== null && !(Number.isInteger(base) && base >= 0 && base < offset)) return null;
    return base !== null ? { offset, size, imageBase: base } : { offset, size };
  }
  /** The record without its erased tail: header and packet, rounded up to a flash word. */
  function factoryRecordUsed(record) {
    const len = record[4] | (record[5] << 8) | (record[6] << 16) | (record[7] << 24);
    return record.slice(0, Math.min(record.length, (8 + len + 3) & ~3));
  }
  /**
   * nRF52840 serial DFU (Adafruit bootloader): the install image (`bin`, written from imageBase) padded
   * with 0xFF (erased flash: MCUboot's trailer at the end of the slot must stay erased) up to the
   * region, then the record; and its legacy init packet (`dat`, dfu 0.5) with the CRC16 of the new
   * image in its last two bytes. Nothing in the signed image changes.
   */
  function nrfDfuWithRecord(bin, dat, region, record) {
    if (region.imageBase === undefined) throw new Error('factory config: the release gives no image base for this install');
    const at = region.offset - region.imageBase;
    if (bin.length > at) throw new Error('factory config: the image (' + bin.length + ' bytes) reaches past the record region');
    const used = factoryRecordUsed(record);
    const out = new Uint8Array(at + used.length).fill(0xff);
    out.set(bin, 0);
    out.set(used, at);
    if (!dat || dat.length < 4) throw new Error('factory config: no init packet');
    const init = Uint8Array.from(dat);
    const crc = crc16ccitt(out);
    init[init.length - 2] = crc & 0xff;
    init[init.length - 1] = crc >> 8;
    return { bin: out, dat: init };
  }
  /** Intel HEX text with `record` (its used part) at absolute `offset`, before the end-of-file record. */
  function hexWithRecord(text, offset, record) {
    const used = factoryRecordUsed(record);
    const hx = (n, w) => n.toString(16).toUpperCase().padStart(w, '0');
    const line = (addr, type, data) => {
      let sum = data.length + (addr >> 8) + (addr & 0xff) + type;
      for (const b of data) sum += b;
      return ':' + hx(data.length, 2) + hx(addr, 4) + hx(type, 2) + Array.from(data, b => hx(b, 2)).join('') + hx((-sum) & 0xff, 2);
    };
    const lines = [];
    let upper = -1;
    for (let i = 0; i < used.length; i += 16) {
      const a = offset + i;
      if ((a >>> 16) !== upper) { upper = a >>> 16; lines.push(line(0, 4, [upper >> 8, upper & 0xff])); }
      lines.push(line(a & 0xffff, 0, used.slice(i, Math.min(i + 16, used.length))));
    }
    const eof = /^:00000001FF[ \t]*$/im;
    if (!eof.test(text.replace(/\r/g, ''))) throw new Error('factory config: the image has no end-of-file record');
    const nl = text.includes('\r\n') ? '\r\n' : '\n';
    return text.replace(/^:00000001FF/im, () => lines.join(nl) + nl + ':00000001FF');
  }
  /**
   * A copy of the install manifest that also writes `recordUrl` at the region's offset, last (so it
   * wins over a merged image that would cover it). Part paths are made absolute: the copy is served
   * from a blob: URL.
   */
  function factoryInstallManifest(json, manifestUrl, recordUrl, region) {
    const m = JSON.parse(JSON.stringify(json || {}));
    for (const b of m.builds || []) {
      for (const p of b.parts || []) p.path = new URL(p.path, manifestUrl).href;
      (b.parts = b.parts || []).push({ path: recordUrl, offset: region.offset });
    }
    return m;
  }

  /** Only setup and an identified 2.x migration may use a merged install. Null blocks USB. */
  function esp32V3InstallFlow({ keepSettings = false, connected = false, deviceGen = 'unknown', board, preset, flows = {} } = {}) {
    if (!keepSettings) return 'usb-install';
    if (!connected) return null;
    if (deviceGen === 'v2') return 'usb-install';
    if (deviceGen !== 'v3') return null;
    // E1001 can run the same app on different partition tables, including under the generic preset mapping.
    if (board === 's3-n32r8-e1001' || preset === 'reterminal-e1001') return null;
    const upd = flows && flows['usb-update'];
    if (!upd || upd.hosted !== true || upd.erasesConfig !== false || typeof upd.webManifest !== 'string' ||
        !upd.webManifest.trim() || upd.webManifest === flows['usb-install']?.webManifest || upd.types?.includes('merged')) return null;
    return 'usb-update';
  }

  /**
   * Where the steps are for a display that another program updates over Bluetooth, or null when the Toolbox
   * updates it. upgrade-3.html has a part for each. An E1001 moves to 3.x over USB: only its later updates count.
   */
  function bluetoothUpdateGuide(board, deviceGen, target = targetFromInstallType(board?.installConfig?.type)) {
    const part = target === 'bg22' || target === 'nrf52811' ? target
      : board?.id === 'reterminal-e1001' && deviceGen === 'v3' ? board.id : null;
    return part && '../upgrade-3.html#' + part;
  }

  /**
   * Compare two version strings numerically, part by part. A leading "v" is ignored on either
   * side, so a "v3.0.0" release tag and a "3.0.0" one sort the same (Firmware_Unified
   * RELEASE_ARTEFACTS.md § 1 rule 5). Without this, "v3.0.0" parsed as 0 and sorted below 2.x.
   * @returns {number} <0, 0 or >0
   */
  function compareVersions(a, b) {
    const parts = v => String(v == null ? '' : v).trim().replace(/^v/i, '').split('.').map(n => parseInt(n, 10) || 0);
    const pa = parts(a), pb = parts(b);
    for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
      const d = (pa[i] || 0) - (pb[i] || 0);
      if (d) return d;
    }
    return 0;
  }

  // ---- targets and config size limits ---------------------------------------
  /** system_config (0x01) ic_type -> target family. */
  function targetFromIcType(ic) {
    switch (num(ic)) {
      case 1: return 'nrf52840';
      case 2: case 3: case 4: case 9: return 'esp32';
      case 5: return 'nrf52811';
      case 6: return 'bg22';
      case 7: case 8: return 'nrf54';
      default: return 'unknown';
    }
  }
  // ---- CMD_DEEP_SLEEP 0x0053, extended form (protocol 2.7, Firmware_Unified PR #135) ----
  // Request [00 53][first:2 BE][ver=01][flags][cycle:4 LE][first32:4 LE], flags bit 0 = PERSIST.
  // ACK [00 53][status][cycle:4 LE]: 0 = held in RTC, 1 = saved, 2 = already the saved value.
  // Firmware without the tail answers a plain 00 53 and only sleeps `first` once. ESP32 only:
  // BG22 NACKs it (EM4 has no timer wake), Nordic NACKs 0x0053.
  const SLEEP_MIN_S = 60, SLEEP_MAX_S = 604800, SLEEP_PERSIST_MAX_S = 65535;
  const DEEP_SLEEP_NACK = Object.freeze({
    0x00: 'not supported on this device', 0x01: 'deep sleep is off in the config', 0x02: 'the device is not on battery',
    0x03: 'bad sleep or cycle value', 0x04: 'saving the cycle failed'
  });
  function le32hex(v) {
    let h = '';
    for (let i = 0; i < 4; i++) h += ((v >>> (8 * i)) & 0xFF).toString(16).padStart(2, '0');
    return h;
  }
  /**
   * @param {{first?:number, cycle:number, persist?:boolean}} o  seconds; first 0 = one cycle
   * @returns {{hex:string}|{error:string}}
   */
  function encodeDeepSleepCycle({ first = 0, cycle, persist = false } = {}) {
    if (!Number.isInteger(cycle) || cycle < SLEEP_MIN_S || cycle > SLEEP_MAX_S) {
      return { error: 'The cycle must be 1 minute to 7 days.' };
    }
    if (persist && cycle > SLEEP_PERSIST_MAX_S) return { error: 'A saved cycle can be at most 1092 minutes (65535 s).' };
    if (!Number.isInteger(first) || (first !== 0 && (first < SLEEP_MIN_S || first > SLEEP_MAX_S))) {
      return { error: 'The first wake must be 1 minute to 7 days away.' };
    }
    const first16 = Math.min(first, 0xFFFF);
    return { hex: '0053' + first16.toString(16).padStart(4, '0') + '01' + (persist ? '01' : '00') + le32hex(cycle) + le32hex(first) };
  }
  /**
   * A response to 0x0053 (hex, any case).
   * @returns {{kind:'cycle', status:number, cycle:number}|{kind:'plain'}|{kind:'nack', code:number, reason:string}|null}
   */
  function parseDeepSleepResponse(hex) {
    const h = String(hex || '').toUpperCase();
    if (h.startsWith('FF53')) {
      const code = h.length >= 6 ? parseInt(h.substr(4, 2), 16) : NaN;
      return { kind: 'nack', code, reason: DEEP_SLEEP_NACK[code] || 'unknown error' };
    }
    if (!h.startsWith('0053')) return null;
    if (h.length >= 14) {
      const c = h.substr(6, 8);
      return { kind: 'cycle', status: parseInt(h.substr(4, 2), 16),
        cycle: parseInt(c.substr(6, 2) + c.substr(4, 2) + c.substr(2, 2) + c.substr(0, 2), 16) };
    }
    return { kind: 'plain' };
  }

  /** installConfig.type of a board preset -> target family. */
  function targetFromInstallType(type) {
    switch (String(type || '')) {
      case 'esp32': return 'esp32';
      case 'nrf52840': return 'nrf52840';
      case 'nrf52811': return 'nrf52811';
      case 'silabs_bg22': return 'bg22';
      case 'nrf54l15': case 'nrf54lm20': return 'nrf54';
      case 'telink_tlsr': return 'telink';
      case 'om6626_isp': return 'om6626';
      default: return 'unknown';
    }
  }
  const TARGET_LABEL = { esp32: 'ESP32', nrf52840: 'nRF52840', nrf52811: 'nRF52811 (Firmware_NRF)', bg22: 'EFR32BG22', nrf54: 'nRF54', telink: 'Telink TLSR825x', om6626: 'OnMicro OM6626', unknown: 'this device' };
  /**
   * Largest config (outer packet, header + CRC included) the target stores.
   *   BG22 3.x 3120 (shared/profiles.cmake), BG22 2.x 2048 (Firmware_Silabs, truncates silently),
   *   nRF52811 3.x 2000 (Firmware_NRF 3.0, READ_IDENT max_config), legacy Firmware_NRF 2.x 512,
   *   ESP32 / nRF52840 / nRF54 4096 on 2.x; Telink TLSR825x and OnMicro OM6626 (3.x only, provisional targets).
   *   Firmware 3.x stores 4096 there but transfers at most 20 chunks of 200 B = 4000
   *   (Firmware_Unified od_config_asm.h OD_CONFIG_ASM_MAX_TRANSFERABLE; READ_IDENT says 4000).
   * BG22 with an unknown generation gets the 2.x cap: the smaller one is the safe one.
   */
  function configSizeLimit(target, gen) {
    switch (target) {
      case 'bg22': return gen === 'v3' ? 3120 : 2048;
      case 'nrf52811': return gen === 'v3' ? 2000 : 512;
      case 'esp32': case 'nrf52840': case 'nrf54': return gen === 'v2' ? 4096 : 4000;
      case 'telink': case 'om6626': return 4000;
      default: return gen === 'v2' ? 4096 : 4000;
    }
  }
  /**
   * Bytes a CLAIMED 3.x device adds to a config written without a 0x27: it inserts its own
   * [00][27][64-byte body] and refuses the write when the result exceeds its cap
   * (Firmware_Unified shared/core/od_cfg_policy.c:36 INSERT_LEN, :321).
   */
  const SEC27_INSERT_BYTES = 2 + 64;
  function sec27InsertBytes(packets, claimed) {
    if (!claimed) return 0;
    return (packets || []).some(p => p && String(p.pid) === '39') ? 0 : SEC27_INSERT_BYTES;
  }
  /**
   * @param {object} [o]
   * @param {number|null} [o.deviceMax]  READ_IDENT max_config of the connected device
   *   (od_cmd_ident.c:33-34: min(OD_CONFIG_MAX_SIZE, the 20 x 200 transfer ceiling)); it wins
   *   when it is smaller than the table.
   * @param {number} [o.extra]  bytes the device adds on its side (sec27InsertBytes()).
   */
  function checkConfigSize(length, target, gen, { deviceMax = null, extra = 0 } = {}) {
    const table = configSizeLimit(target, gen);
    const dm = Number(deviceMax);
    const limit = Number.isFinite(dm) && dm > 0 && dm < table ? dm : table;
    const ok = length + extra <= limit;
    const genText = gen === 'v3' ? ' 3.x' : gen === 'v2' ? ' 2.x' : '';
    const who = (TARGET_LABEL[target] || TARGET_LABEL.unknown) + (target === 'unknown' ? '' : genText);
    return {
      ok, limit, length, target, who,
      extra,
      message: ok ? `${length + extra} of ${limit} bytes (${who})`
        : `This configuration is ${length} bytes` + (extra ? ` (${length + extra} once the display adds its ${extra}-byte security settings)` : '')
          + `, but ${who} stores at most ${limit} bytes. ` +
          `Remove ${length + extra - limit} bytes (for example an unused drive mode, Wi-Fi or Find My) before writing.`
    };
  }

  // ---- secrets (encryption, Wi-Fi password, Find My keys) -----------------------
  /**
   * Can the target store secrets? Firmware_NRF (nRF52811) has no security module: it refuses a
   * config whose 0x27 security packet is enabled or carries a key, a Wi-Fi password (0x26) or
   * Find My keys (0x2D), with SECRET_NEEDS_CLAIM (0x10), on 2.x and 3.x.
   */
  function targetSupportsEncryption(target) {
    return String(target || '') !== 'nrf52811';
  }
  function nonzeroHex(v) { return v != null && /[1-9a-f]/i.test(String(v).replace(/^0x/i, '')); }
  /**
   * Packets in an editor model that a target without encryption would refuse.
   * @returns {{ok:boolean, problems:string[]}}
   */
  function checkSecretsSupported(packets, target) {
    const res = { ok: true, problems: [] };
    if (targetSupportsEncryption(target)) return res;
    res.problems = secretProblems(packets);
    res.ok = !res.problems.length;
    return res;
  }
  /** The secrets in `packets` (editor model) that an unclaimed or keyless device refuses (0x10). */
  function secretProblems(packets) {
    const problems = [];
    for (const p of packets || []) {
      if (!p || !p.fields) continue;
      const f = p.fields, pid = String(p.pid);
      if (pid === '39' && (nonzeroHex(f.encryption_enabled) || nonzeroHex(f.encryption_key))) problems.push('encryption (security config 0x27)');
      if (pid === '38' && f.password != null && String(f.password) !== '') problems.push('a Wi-Fi password (0x26)');
      if (pid === '45' && (nonzeroHex(f.eik) || nonzeroHex(f.net_a_adv_key) || nonzeroHex(f.advertisement_key))) problems.push('Find My keys (0x2D)');
    }
    return problems;
  }

  // ---- secrets that stay in the display ---------------------------------------
  // From READ_IDENT level 11 on a display does not return its Wi-Fi password and its Find My keys: they
  // read as 0, and one bit each says which of them it stores. Written back like that, it keeps them. Its
  // Wi-Fi password may have up to 61 bytes: `password` (32), then `password_ext`, the last 29 of the packet.
  const SECRETS_LEVEL = 11, WIFI_PASSWORD = 32, WIFI_PASSWORD_EXT = 131, WIFI_SIZE = 160;
  const STAYING = {
    0x26: { set: WIFI_PASSWORD_EXT, fields: [['password', WIFI_PASSWORD, 32]] },
    0x2D: { set: 3, fields: [['eik', 8, 32], ['net_a_adv_key', 40, 28], ['advertisement_key', 76, 20]] }
  };
  /** The names of the secrets in this packet body that the display stores but did not return. */
  function storedSecrets(id, body) {
    const s = STAYING[id], b = body instanceof Uint8Array ? body : hexToBytes(body);
    if (!s || b.length <= s.set) return [];
    return s.fields.filter(([, at, size], i) => (b[s.set] >> i & 1) && b.subarray(at, at + size).every(v => !v)).map(f => f[0]);
  }
  /** The same for one field of a packet in the editor model. */
  function secretStored(p, name) {
    const f = p.fields || {}, pid = String(p.pid);
    if (pid === '38' && name === 'password') return !f.password && hexToBytes(f.reserved)[WIFI_PASSWORD_EXT - 65] === 1;
    const bit = pid === '45' ? STAYING[0x2D].fields.findIndex(x => x[0] === name) : -1;
    return bit >= 0 && !nonzeroHex(f[name]) && !!(num(f.reserved0) >> bit & 1);
  }
  /** The Wi-Fi fields of a JSON file: py-opendisplay has a name for the sign, which belongs into `reserved`. */
  function takePasswordStored({ password_stored: stored, ...fields }) {
    if (stored !== '1') return fields;
    const reserved = new Uint8Array(WIFI_SIZE - 65);
    reserved.set(hexToBytes(String(fields.reserved || '').replace(/^0x/i, '')).subarray(0, reserved.length));
    reserved[WIFI_PASSWORD_EXT - 65] = 1;
    return { ...fields, reserved: bytesToHex(reserved) };
  }
  /** The body of a written packet as the display returns it: what it stores without returning it is 0. */
  function asReturned(p, back) {
    const a = hexToBytes(p.body), b = hexToBytes(back.body), s = STAYING[p.id];
    if (a.length !== b.length || a.length <= s.set) return p.body;
    const kept = storedSecrets(p.id, b);
    for (const [name, at, size] of s.fields) if (kept.includes(name)) a.fill(0, at, at + size);
    if (p.id === 0x26 && kept.length) a.fill(0, WIFI_PASSWORD_EXT);
    if (p.id === 0x2D || kept.length) a[s.set] = b[s.set];
    return bytesToHex(a);
  }
  /** How many bytes of a text a settings field takes. The Wi-Fi name and password need no zero byte at the end. */
  function textMax(f, ident) {
    const size = num(f.size);
    if (f.name === 'password' && ident && ident.protoMinor >= SECRETS_LEVEL) return 61;
    return f.type === 'text' ? size - 1 : size;
  }
  /** All bytes of a Wi-Fi password that fills its 32 bytes at `at`. */
  function longWifiPassword(bytes, at) {
    const ext = at - WIFI_PASSWORD + WIFI_PASSWORD_EXT;
    const all = Uint8Array.from([...bytes.slice(at, at + 32), ...bytes.slice(ext, ext + 29)]);
    return all.includes(0) ? all.slice(0, all.indexOf(0)) : all;
  }
  /** Put what follows the first 32 bytes of the password into a 0x26 body. An empty one leaves the sign of a read. */
  function putLongWifiPassword(body, password) {
    const rest = new TextEncoder().encode(password || '').slice(32);
    const sign = !password && body[WIFI_PASSWORD_EXT] === 1;
    for (let i = 0; i < WIFI_SIZE - WIFI_PASSWORD_EXT; i++) body[WIFI_PASSWORD_EXT + i] = rest[i] || 0;
    if (sign) body[WIFI_PASSWORD_EXT] = 1;
    return body;
  }

  // ---- target classes (drive interpreter limits) ------------------------------
  /**
   * The od_epd interpreter differs per target, so drive data is derived per class
   * (Firmware_Unified panels/README.md "Target classes", drive_presets.json `target_classes`):
   *   default  ESP32, nRF52840, nRF54: WINDOW/FILL escapes.
   *   bg22     EFR32BG22: WINDOW/FILL since Firmware_Unified #127 (after 3.2.0; drive_presets
   *            schema_minor 6 derives bg22 partials with a window). A 3.2.0 BG22 reports no
   *            WINDOW in READ_IDENT: tbCheckDriveFit leaves its window modes out
   *            (dropModesNeedingWindow).
   *   nrf52811 Firmware_NRF 3.0 (nRF52811): no escapes (READ_IDENT escapes 0), and panel ids of its
   *            own (0xE000-0xE1FF, drive-presets-nrf52811.json), so its data is a separate file.
   *   telink   Telink TLSR825x (provisional target): OD_EPD_WITH_WINDOW 0, so no WINDOW/FILL. Its
   *            panels have provisional ids (0xF000-0xF0FF, panels.yaml `status: provisional`)
   *            that are not in drive-presets.json; their packets ship inline in the display presets.
   *   om6626   OnMicro OM6626 (Kodak SlideTag, provisional target): as telink, no WINDOW/FILL and a
   *            provisional panel id.
   * Since schema_minor 2 sequences stream from storage: there is no per-target sequence BYTE cap
   * any more (packets are bounded by the config size). What remains, on every target, is 128
   * steps per sequence (OD_EPD_MAX_SEQ_STEPS, a runaway bound) and 16 B for the 0xB1 sleep
   * sequence (OD_EPD_SLEEP_SEQ_MAX, still a RAM copy; 20 B since PROTOCOL_CHANGES_3.0 row 18).
   * They are the client's own copy on purpose: the pre-write check must not trust the file it checks.
   */
  const TARGET_CLASS_LIMITS = Object.freeze({
    default: Object.freeze({ max_steps: 128, window: true, sleep_max: 20 }),
    bg22: Object.freeze({ max_steps: 128, window: true, sleep_max: 20 }),
    nrf52811: Object.freeze({ max_steps: 128, window: false, sleep_max: 20 }),
    telink: Object.freeze({ max_steps: 128, window: false, sleep_max: 20 }),
    om6626: Object.freeze({ max_steps: 128, window: false, sleep_max: 20 })
  });
  /** The class used when the device's class cannot be determined: the smallest interpreter. */
  const RESTRICTIVE_CLASS = 'bg22';
  const TARGET_CLASS_LABEL = { default: 'ESP32 / nRF', bg22: 'EFR32BG22', nrf52811: 'nRF52811', telink: 'Telink TLSR825x', om6626: 'OnMicro OM6626' };
  /**
   * READ_IDENT (0x0046) fw_target byte -> class. One value per MCU family (PROTOCOL_CHANGES_3.0
   * row 5, final): 0x01 ESP32, 0x02 nRF54, 0x03 EFR32BG22, 0x04 nRF52811 (Firmware_NRF 3.0),
   * 0x05 nRF52840; and 0x06 Telink TLSR825x (PROVISIONAL, row 10: defined in
   * targets/telink-tlsr/CMakeLists.txt, not yet in shared/protocol) and 0x07 OnMicro OM6626 (PROVISIONAL
   * too, targets/onmicro-om6626/CMakeLists.txt). Anything else is unknown (null).
   */
  const FW_TARGET = Object.freeze({ ESP32: 0x01, NRF54: 0x02, SILABS: 0x03, NRF52811: 0x04, NRF52840: 0x05, TELINK: 0x06, OM6626: 0x07,
    THIRD_PARTY: 0x80 });
  const FW_TARGET_NAME = Object.freeze({ 1: 'ESP32', 2: 'nRF54', 3: 'EFR32BG22', 4: 'nRF52811', 5: 'nRF52840', 6: 'Telink TLSR825x', 7: 'OnMicro OM6626',
    0x80: 'third-party firmware' });
  /** fw_target 0x01-0x07: OpenDisplay firmware (Firmware_Unified, Firmware_NRF). */
  /** READ_IDENT proto_minor at which a display states it conforms to the standard (OD_STANDARD_PROTO_MINOR, protocol 2.9 § 11.0). */
  const STANDARD_PROTO_MINOR = 9;
  function isOpenDisplayTarget(fwTarget) { const t = num(fwTarget); return t != null && t >= 0x01 && t <= 0x07; }
  function targetClassFromIdent(fwTarget) {
    switch (num(fwTarget)) {
      case 0x01: case 0x02: case 0x05: return 'default';
      case 0x03: return 'bg22';
      case 0x04: return 'nrf52811';
      case 0x06: return 'telink';
      case 0x07: return 'om6626';
      default: return null;
    }
  }
  /** fw_target -> the chip family name used by targetFromIcType() ('esp32', 'nrf54', 'bg22', 'nrf52840', 'nrf52811', 'telink', 'om6626'), or null. */
  function targetFromIdent(fwTarget) {
    return { 1: 'esp32', 2: 'nrf54', 3: 'bg22', 4: 'nrf52811', 5: 'nrf52840', 6: 'telink', 7: 'om6626' }[num(fwTarget)] || null;
  }
  /**
   * The limits a device reports in its READ_IDENT tail win over the class table; the table is
   * the fallback for a device without a tail (PROTOCOL_CHANGES_3.0 row 4). WINDOW/FILL come from
   * the escapes byte when present.
   * @param {object|null} ident  parseReadIdent() result
   * @returns {{cls:string, limits:{max_steps:number, window:boolean, sleep_max:number}, maxConfig:number|null, how:string}}
   */
  function limitsFromIdent(ident, fallbackCls) {
    const cls = normalizeClass((ident && targetClassFromIdent(ident.target)) || fallbackCls);
    const limits = Object.assign({}, TARGET_CLASS_LIMITS[cls]);
    let how = 'table';
    if (ident && ident.maxSeqSteps) { limits.max_steps = ident.maxSeqSteps; how = 'device'; }
    if (ident && ident.escapes != null) { limits.window = !!(ident.escapes & (IDENT_ESC_WINDOW | IDENT_ESC_FILL)); how = 'device'; }
    return { cls, limits, maxConfig: ident && ident.maxConfig ? ident.maxConfig : null, how };
  }
  /** targetFromIcType() / targetFromInstallType() family -> class, or null when unknown. */
  function targetClassFromTarget(target) {
    switch (String(target || '')) {
      case 'bg22': return 'bg22';
      case 'nrf52811': return 'nrf52811';
      case 'telink': return 'telink';
      case 'om6626': return 'om6626';
      case 'esp32': case 'nrf52840': case 'nrf54': return 'default';
      default: return null;
    }
  }
  /**
   * The drive class of a device. READ_IDENT's fw_target wins when it is a known value; the
   * chip family (0x01 ic_type or the board preset) is the fallback. Because the fw_target values
   * are provisional, a disagreement between the two picks the restrictive class, and so does
   * "cannot tell" -- BG22 data runs on every target, default data does not run on BG22.
   * @param {{identTarget?:number|null, target?:string|null}} o
   * @returns {{cls:string, how:string, restrictive:boolean}}
   */
  function deviceTargetClass({ identTarget = null, target = null } = {}) {
    const a = targetClassFromIdent(identTarget);
    const b = targetClassFromTarget(target);
    if (a && b && a !== b) return { cls: RESTRICTIVE_CLASS, how: 'conflict', restrictive: true };
    if (a) return { cls: a, how: 'read-ident', restrictive: false };
    if (b) return { cls: b, how: 'chip', restrictive: false };
    return { cls: RESTRICTIVE_CLASS, how: 'unknown', restrictive: true };
  }
  function normalizeClass(cls) {
    return Object.prototype.hasOwnProperty.call(TARGET_CLASS_LIMITS, cls) ? cls : RESTRICTIVE_CLASS;
  }

  // display_mode (0xAE) seq_len, structs 2.8: bit 15 = seq[] is raw DEFLATE, bits 14..0 the
  // stored length. A mode's v1 tail starts at 37 + stored length.
  const MODE_SEQ_COMPRESSED = 0x8000, MODE_SEQ_LEN_MASK = 0x7FFF;
  // 0xAE tail v1 (structs 2.9): [ext_version][mode_flags][budget_cost][scrub_before][hold_mask]
  // [held_k_code][rect_align]; DriveModeFlags bit0 EXPERIMENTAL, bit1 AREA, bit2 FAST.
  const MODE_FLAG_EXPERIMENTAL = 0x01, MODE_FLAG_AREA = 0x02, MODE_FLAG_FAST = 0x04;
  // Built-in controller (0xB3) modes: lut_slot[0] names the controller's waveform.
  const NATIVE_WAVEFORMS = Object.freeze(['INIT', 'DU', 'GC16', 'GL16', 'GLR16', 'GLD16', 'A2', 'DU4']);
  const NATIVE_LOAD_STATE = 0xFE, NATIVE_NONE = 0xFF;
  /**
   * The parts of one 0xAE body: sequence (stored bytes), compressed flag, native (seq_len 0),
   * and the v1 tail read as flags and rect_align. null when the body is too short or overruns.
   */
  function parseModeBody(b) {
    if (!b || b.length < 37) return null;
    const raw = b[35] | (b[36] << 8);
    const len = raw & MODE_SEQ_LEN_MASK;
    if (37 + len > b.length) return null;
    const tail = b.subarray ? b.subarray(37 + len) : b.slice(37 + len);
    const v1 = tail.length > 1 && tail[0] === 1;
    const flags = v1 ? tail[1] : 0;
    return { seqLen: len, compressed: (raw & MODE_SEQ_COMPRESSED) !== 0, native: len === 0,
      seq: b.subarray ? b.subarray(37, 37 + len) : b.slice(37, 37 + len), tail,
      flags, experimental: !!(flags & MODE_FLAG_EXPERIMENTAL), area: !!(flags & MODE_FLAG_AREA),
      fast: !!(flags & MODE_FLAG_FAST), rectAlign: v1 && tail.length > 6 && tail[6] ? tail[6] : 8 };
  }
  /** Name of a built-in controller waveform byte (lut_slot of a native mode). */
  function nativeWaveformName(v) {
    if (v === NATIVE_LOAD_STATE) return 'load state';
    if (v === NATIVE_NONE) return null;
    return NATIVE_WAVEFORMS[v] || ('waveform ' + v);
  }
  /**
   * Walk one drive sequence (od_epd.h grammar). Returns { ok, bytes, steps, window, error }.
   * `steps` counts END like od_epd's cap does (panels/tools/pdlib.py count_steps).
   * An unknown escape (including the reserved 0x80+ range, which the firmware refuses
   * wholesale today) is an error: the caller must not write what it cannot vouch for.
   */
  function walkSequence(seq) {
    const s = seq instanceof Uint8Array ? seq : Uint8Array.from(seq || []);
    const res = { ok: false, bytes: s.length, steps: 0, window: false, error: '' };
    const ARGS = { 1: 0, 3: 0, 4: 0, 5: 2, 6: 2, 7: 2, 8: 1, 9: 2, 0x0A: 3, 0x0B: 4, 0x0D: 3 };
    let i = 0;
    while (i < s.length) {
      const n = s[i];
      if (n) {
        if (i + 1 + n > s.length) { res.error = 'step overruns the sequence'; return res; }
        res.steps++; i += 1 + n; continue;
      }
      if (i + 1 >= s.length) { res.error = 'truncated escape'; return res; }
      const e = s[i + 1];
      if (e === 0) { res.steps++; res.ok = true; return res; }
      let len;
      if (e === 0x02 || e === 0x0C) {
        if (i + 2 >= s.length) { res.error = 'truncated escape'; return res; }
        len = 3 + 2 * s[i + 2];
      } else if (Object.prototype.hasOwnProperty.call(ARGS, e)) {
        len = 2 + ARGS[e];
      } else { res.error = 'unknown escape 0x' + e.toString(16); return res; }
      if (i + len > s.length) { res.error = 'truncated escape'; return res; }
      if (e === 0x0C || e === 0x0D) res.window = true;
      res.steps++; i += len;
    }
    res.error = 'sequence has no END';
    return res;
  }
  /**
   * Second line of defence before a write: does every drive sequence in `packets` run on
   * `cls`? Checks each 0xAE mode sequence (bytes, steps, WINDOW/FILL) and each 0xB1 sleep
   * sequence. Accepts editor-model ({pid, raw}) or generated ({id, body_hex}) packets.
   * @returns {{ok:boolean, cls:string, problems:string[]}}
   */
  function checkDrivePacketsFit(packets, cls, limitsOverride) {
    const c = normalizeClass(cls);
    const L = Object.assign({}, TARGET_CLASS_LIMITS[c], limitsOverride || {});
    const problems = [];
    for (const p of packets || []) {
      if (!p) continue;
      const pid = Number(normalizePid(p.pid != null ? p.pid : p.id));
      const raw = p.raw != null ? p.raw : p.body_hex;
      if (raw == null || (pid !== 0xAE && pid !== 0xB1)) continue;
      const b = hexToBytes(raw);
      let seq, what, cap;
      if (pid === 0xAE) {
        if (b.length < 37) { problems.push('0xAE body shorter than its 37-byte head'); continue; }
        // A v1 mode tail may follow seq (structs 2.9); the device refuses only a seq that
        // overruns the body. seq_len bit 15 marks a compressed seq (structs 2.8).
        const m = parseModeBody(b);
        if (!m) { problems.push('0xAE mode ' + b[1] + ': seq_len ' + ((b[35] | (b[36] << 8)) & MODE_SEQ_LEN_MASK) + ' overruns the body'); continue; }
        // A built-in controller mode (0xB3 display) carries no sequence.
        if (m.native) continue;
        // A compressed sequence is checked by the device after it inflates it; the generator
        // already checked it per class. Nothing more to walk here.
        if (m.compressed) continue;
        seq = m.seq; what = 'mode ' + b[1]; cap = null;  // streamed: no byte cap
      } else {
        if (b.length < 13) { problems.push('0xB1 body shorter than its 13-byte head'); continue; }
        // A v1 panel tail (9 B: lut_family, busy_timeout_s, ...) may follow sleep_seq.
        if (13 + b[12] > b.length) { problems.push('0xB1: sleep_seq_len ' + b[12] + ' overruns the body'); continue; }
        if (!b[12]) continue;
        seq = b.subarray(13, 13 + b[12]); what = 'sleep sequence'; cap = L.sleep_max;
      }
      const w = walkSequence(seq);
      if (!w.ok) { problems.push(what + ': ' + w.error); continue; }
      if (cap != null && w.bytes > cap) problems.push(what + ' needs a ' + w.bytes + ' B sequence, limit ' + cap + ' B');
      if (pid === 0xAE && w.steps > L.max_steps) problems.push(what + ' needs ' + w.steps + ' steps, limit ' + L.max_steps);
      if (w.window && !L.window) problems.push(what + ' uses WINDOW/FILL, which this target does not implement');
    }
    return { ok: problems.length === 0, cls: c, problems };
  }

  // ---- panel drive database --------------------------------------------------
  const VERIFIED = Object.freeze(['glass', 'equivalent', 'untested']);
  /**
   * Does a panel need drive packets under 3.x? bb_epaper SPI panels (panel_ic_type < 1000) do:
   * 3.0 links no bb_epaper anywhere. So do the Firmware_NRF 3.0 panels 0xE000-0xE1FF
   * (drive-presets-nrf52811.json); their 2.x ids (1000-2999) are mapped onto them by
   * displayPanelIcType() / nrf52811PanelFor(). FastEPD / IT8951 / parallel panels (3000-3005)
   * are driven by their own path, not by drive packets (today).
   */
  const NRF52811_PANEL_MIN = 0xE000, NRF52811_PANEL_MAX = 0xE1FF;
  // Provisional ids of the Telink TLSR825x tags' and the SlideTag's panels (panels.yaml 0xF001-0xF003; PROTOCOL_CHANGES_3.0
  // rows 12-13): outside every canonical block until ../opendisplay-protocol assigns them.
  const TELINK_PANEL_MIN = 0xF000, TELINK_PANEL_MAX = 0xF0FF;
  function panelNeedsDriveData(panelIcType) {
    const t = num(panelIcType);
    return t != null && t > 0 && (t < 1000 || (t >= NRF52811_PANEL_MIN && t <= NRF52811_PANEL_MAX)
      || (t >= TELINK_PANEL_MIN && t <= TELINK_PANEL_MAX));
  }
  /**
   * The panel_ic_type a simple-config display preset writes for generation `gen` and drive
   * class `cls`. `panelIcType` is the 2.x id (a 3.x-only display, `v3Only`, has its 3.0 id
   * there); on 3.x the display's `drive[cls].panel_ic_type` wins (simple_config_presets.json),
   * then the legacy `v3PanelIcType`.
   */
  function displayPanelIcType(display, gen, cls) {
    if (!display) return null;
    // simple_config_presets.json: each drive class names its own panel id (an nRF52811 panel
    // has an id of its own; a 3.x-only display has no 2.x id).
    if (isConfigDriven(gen) && display.drive) {
      const view = display.drive[normalizeClass(cls)];
      if (view && view.panel_ic_type != null) return num(view.panel_ic_type);
      // No view for this class: the 3.x id of another class (a Firmware_NRF panel on an ESP32
      // is then refused as "not on this target" instead of passing as a 2.x id).
      const other = Object.values(display.drive).find(v => v && v.panel_ic_type != null);
      if (other) return num(other.panel_ic_type);
    }
    if (isConfigDriven(gen) && display.v3PanelIcType != null && display.v3PanelIcType !== '') return num(display.v3PanelIcType);
    return num(display.panelIcType);
  }
  /**
   * The Firmware_NRF 3.0 preset for a 2.x Firmware_NRF panel id (1000-2999), from the drive
   * database: the nRF52811 entry whose legacy.panel_ic_type is `legacyId`. Entries derived from
   * the 2.x driver (they carry legacy.model_id) win over op-list ones for the same panel.
   * @returns {number|null}
   */
  function nrf52811PanelFor(db, legacyId) {
    const t = num(legacyId);
    if (!db || t == null || t < 1000 || t > 2999) return null;
    let best = null;
    for (const e of db.values()) {
      if (!e || !e.classes || !e.classes.nrf52811 || !e.legacy || num(e.legacy.panel_ic_type) !== t) continue;
      const rank = e.legacy.model_id != null ? 0 : 1;
      if (!best || rank < best.rank || (rank === best.rank && e.panelIcType < best.t)) best = { rank, t: e.panelIcType };
    }
    return best ? best.t : null;
  }
  function normalizeVerified(v) {
    const s = String(v == null ? '' : v).toLowerCase();
    // drive-presets-nrf52811.json says where: "glass 2026-11-13: two 2.9in SSD BWR tags".
    if (s === 'glass' || s === 'verified' || s === 'true' || /^glass\b/.test(s)) return 'glass';
    if (s === 'equivalent' || s === 'derived') return 'equivalent';
    return 'untested';
  }
  function normalizePacketList(list) {
    if (!Array.isArray(list)) return [];
    const out = [];
    for (const p of list) {
      if (!p) continue;
      const pid = normalizePid(p.pid != null ? p.pid : (p.id != null ? p.id : p.type));
      const raw = p.raw != null ? p.raw : (p.body != null ? p.body : p.hex);
      if (pid == null || raw == null) continue;
      const n = Number(pid);
      if (n < LEN_PREFIXED_MIN || n > 0xff) continue;  // drive presets are 0x80+ only
      out.push({ pid, raw: String(raw).replace(/[^0-9a-f]/gi, '').toLowerCase() });
    }
    return out;
  }
  // ---- frame layout (DisplayConfig 0x20 offsets 33-41, structs 2.5, firmware 3.2) ------------
  const FRAME_LAYOUT_FIELDS = ['frame_split', 'frame_scan', 'part_width', 'part_stride', 'plane_invert', 'pixel_pack', 'row_order'];
  /** A drive preset's `frame_layout` object as all seven fields (missing = 0), or null without one. */
  function frameLayoutOfEntry(fl) {
    if (!fl || typeof fl !== 'object') return null;
    const out = {};
    for (const k of FRAME_LAYOUT_FIELDS) out[k] = num(fl[k]) || 0;
    return out;
  }
  /** The frame layout an editor 0x20 packet stores (missing fields read as 0). */
  function frameLayoutOfFields(fields) {
    const out = {};
    for (const k of FRAME_LAYOUT_FIELDS) out[k] = num(fields && fields[k]) || 0;
    return out;
  }
  function sameFrameLayout(a, b) { return FRAME_LAYOUT_FIELDS.every(k => (a[k] || 0) === (b[k] || 0)); }
  const SCHEME_BWGBRY_SPLIT = 8, SCHEME_BWGBRY = 4;
  /**
   * What firmware 3.x needs in 0x20 for this panel, next to the drive packets: the entry's frame
   * layout, and colour scheme 4 + frame_split HALVES instead of the retired scheme 8 (the same
   * bytes; 3.2 refuses uploads to a device that stores 8). 2.x is untouched: its firmware
   * ignores the layout bytes and still needs scheme 8.
   * @param {object} fields the 0x20 editor fields (color_scheme, frame_split, ...)
   * @param {object|null} entry drive db entry (driveEntryFor), may be null
   * @param {string} gen firmwareGeneration()
   * @returns {null | {fields: object, lines: string[]}} the fields to change, or null when none
   */
  function v3DisplayFields(fields, entry, gen) {
    if (!isConfigDriven(gen) || !fields) return null;
    const change = {}, lines = [];
    const scheme = num(fields.color_scheme);
    let want = entry && entry.frameLayout ? Object.assign({}, entry.frameLayout) : null;
    if (scheme === SCHEME_BWGBRY_SPLIT) {
      change.color_scheme = String(SCHEME_BWGBRY);
      lines.push('Change: colour scheme 8 (retired in firmware 3.2) to colour scheme 4 with frame split "halves" (the same bytes)');
      want = want || Object.assign(frameLayoutOfFields({}), { frame_split: 1 });
      if (!want.frame_split) want.frame_split = 1;
    }
    if (want) {
      const have = frameLayoutOfFields(fields);
      if (!sameFrameLayout(have, want)) {
        for (const k of FRAME_LAYOUT_FIELDS) if ((have[k] || 0) !== (want[k] || 0)) change[k] = '0x' + want[k].toString(16);
        lines.push('Change: frame layout to ' + FRAME_LAYOUT_FIELDS.filter(k => want[k]).map(k => k + ' ' + want[k]).join(', ')
          + (FRAME_LAYOUT_FIELDS.some(k => want[k]) ? '' : 'linear') + ' (firmware 3.2 panel byte order)');
      }
    }
    return Object.keys(change).length ? { fields: change, lines } : null;
  }

  /**
   * The inverse for a 2.x target: firmware 2.x has no frame layout (offsets 33-41 are reserved
   * there) and draws a two-controller 6-colour panel as colour scheme 8. A preset written as
   * scheme 4 + frame_split HALVES goes to 2.x as scheme 8 with the layout bytes zero; any other
   * preset is unchanged (null).
   */
  function v2DisplayFields(fields, gen) {
    if (isConfigDriven(gen) || !fields) return null;
    if (num(fields.color_scheme) !== SCHEME_BWGBRY || num(fields.frame_split) !== 1) return null;
    const change = { color_scheme: String(SCHEME_BWGBRY_SPLIT) };
    for (const k of FRAME_LAYOUT_FIELDS) change[k] = '0x0';
    return change;
  }

  /** Statuses whose packets may be written to a device. 'differs' (replay mismatch) is not. */
  // 'provisional' (a Telink panel in panels.yaml) and 'profile' (a full config tested on
  // glass, presets/simple_config) come from simple_config_presets.json only.
  const USABLE_STATUS = Object.freeze(['glass', 'equivalent', 'provisional', 'profile']);
  /**
   * One panel of Firmware_Unified panels/generated/drive_presets.json (schema
   * "opendisplay.drive_presets" v1, panels/README.md). `panels` is the whole map so an
   * `alias_of` entry can borrow its target's packets.
   */
  /**
   * The drive fields of one view of a panel (top level or targets.<class>)
   * -> the fields an entry carries. `cls` is the class the packets are for, or null for the
   * top level of a schema-minor-0 file.
   */
  function driveView(src, cls) {
    const status = String(src.status || (src.packets && src.packets.length ? 'equivalent' : 'blocked'));
    const packets = normalizePacketList((src.packets || []).map(p => ({ pid: p.id != null ? p.id : p.pid, raw: p.body_hex != null ? p.body_hex : p.raw })));
    // Data reported on glass is writable whatever its replay status: a hand-written panel with no
    // 2.x driver (0x004E) has no equivalence to check, so its status stays 'untested'.
    let usable = (USABLE_STATUS.includes(status) || normalizeVerified(src.verified) === 'glass') && packets.length > 0;
    let blockedReason = '';
    // The client's own caps, not the file's `limits`: the check must not trust the data it checks.
    const limits = cls ? Object.assign({}, TARGET_CLASS_LIMITS[normalizeClass(cls)]) : null;
    if (usable && cls) {
      // Second line of defence: the generator says these fit; check it anyway.
      const fit = checkDrivePacketsFit(packets, cls);
      if (!fit.ok) { usable = false; blockedReason = 'Not available on this target: ' + fit.problems.join('; ') + '.'; }
    }
    if (!usable && !blockedReason) {
      const on = (src.blocked_on || []).join(', ');
      if (status === 'blocked' && cls) {
        // Data-driven: the generator says this class cannot run the panel (none do in schema
        // minor 2, but the path must keep working if one reappears).
        blockedReason = 'Not available on this target (' + (TARGET_CLASS_LABEL[cls] || cls) + '): '
          + (on ? 'the drive data needs ' + on : 'no drive data for this target') + '.';
      } else {
        blockedReason = status === 'blocked'
          ? 'Not yet available for firmware 3.x: the drive sequence needs a firmware change (' + (on || 'unspecified') + ').'
          : status === 'differs' ? 'Not yet available for firmware 3.x: the converted drive data does not match the 2.x driver.'
          : status === 'corrected' || status === 'extracted' ? 'Not yet available for firmware 3.x: the drive data exists but has not been checked on a real panel or against a compiled driver (' + status + ').'
          : 'Not yet available for firmware 3.x: no drive data (' + status + ').';
      }
    }
    return {
      status,
      verified: normalizeVerified(src.verified != null ? src.verified : status),
      usable,
      blockedReason,
      blockedOn: src.blocked_on || [],
      requiresEscapes: src.requires_escapes || [],
      modes: src.modes || [],
      modesBlocked: src.modes_blocked || [],
      targetClass: cls || null,
      limits,
      packets: usable ? packets : []
    };
  }
  function entryFromGenerated(key, e, panels) {
    if (!e) return null;
    const t = num(e.panel_ic_type != null ? e.panel_ic_type : (e.legacy && e.legacy.panel_ic_type != null ? e.legacy.panel_ic_type : key));
    if (t == null) return null;
    let src = e;
    if (e.alias_of && panels && panels[e.alias_of]) src = panels[e.alias_of];
    const notes = Array.isArray(e.notes) ? e.notes : (e.notes ? [String(e.notes)] : []);
    // The generator states palette doubts in plain text; surface them as a flag the UI can show.
    const paletteDoubt = notes.some(n => /palette/i.test(n) && /not measured|doubt|borrowed|unverified/i.test(n));
    const meta = {
      panelIcType: t,
      name: e.name || '',
      legacy: e.legacy || null,
      notes,
      paletteVerified: paletteDoubt ? false : null,
      aliasOf: e.alias_of || null,
      // Firmware 3.2 (schema_minor 5): the 0x20 frame layout and colour scheme the preset writes.
      frameLayout: frameLayoutOfEntry(e.frame_layout || (src && src.frame_layout)),
      colorScheme: num(e.color_scheme != null ? e.color_scheme : (src && src.color_scheme)),
      source: 'drive_presets.json'
    };
    // schema_minor >= 1: one view per target class. `alternatives[]` (minor 1 only, untested
    // single-init variants) is ignored: none are emitted since minor 2 and none are offered.
    const classes = {};
    for (const [cls, view] of Object.entries(src.targets || {})) {
      if (!Object.prototype.hasOwnProperty.call(TARGET_CLASS_LIMITS, cls) || !view) continue;
      classes[cls] = Object.assign({}, meta, driveView(view, cls));
    }
    return Object.assign({}, meta, driveView(src, Object.keys(classes).length ? 'default' : null), { classes });
  }
  /**
   * One lookup table, two sources:
   *  - `generated`: Firmware_Unified panels/generated/drive_presets.json (vendored as
   *    toolbox/drive-presets.json by .github/scripts/sync-drive-presets.sh). Wins when present.
   *  - `presets`: the adapted simple_config_presets.json (od-simple-presets.js); each display's
   *    `drive` views fill panel ids the other sources do not have.
   *  - `displays`: legacy presets with inline drivePackets (none ship any more; kept for old
   *    callers). Their status comes from display.driveVerified.
   * @returns {Map<number, object>} panel_ic_type -> entry
   */
  function buildDriveDb({ generated = null, displays = [], classFiles = {}, presets = null } = {}) {
    const db = new Map();
    db.natives = new Map();

    // A class-specific file (drive-presets-nrf52811.json): its panels exist on that class only,
    // so the top level is never usable and driveEntryFor() uses the class view.
    for (const [cls, doc] of Object.entries(classFiles || {})) {
      if (!doc || !Object.prototype.hasOwnProperty.call(TARGET_CLASS_LIMITS, cls)) continue;
      if (doc.schema != null && doc.schema !== 'opendisplay.drive_presets') {
        throw new Error('drive presets (' + cls + '): unexpected schema ' + doc.schema);
      }
      const panels = doc.panels || {};
      for (const [k, e] of Object.entries(panels)) {
        const entry = entryFromGenerated(k, { ...e, panel_ic_type: e.panel_ic_type != null ? e.panel_ic_type : k }, panels);
        if (!entry || db.has(entry.panelIcType)) continue;
        const only = 'Only on ' + (TARGET_CLASS_LABEL[cls] || cls) + ' firmware 3.x.';
        db.set(entry.panelIcType, Object.assign(entry, {
          classes: { [cls]: Object.assign({}, entry, driveView(e, cls), { classes: undefined }) },
          usable: false, packets: [], blockedReason: only, onlyClass: cls
        }));
      }
    }
    for (const d of displays || []) {
      if (!d || !Array.isArray(d.drivePackets) || !d.drivePackets.length) continue;
      const t = num(d.panelIcType);
      if (t == null || db.has(t)) continue;
      const packets = normalizePacketList(d.drivePackets);
      // `driveClass`: the packets exist for that target class only (the Telink tags' provisional
      // panels). The top level is then never usable; driveEntryFor() takes the class view.
      const onlyCls = d.driveClass && Object.prototype.hasOwnProperty.call(TARGET_CLASS_LIMITS, d.driveClass) ? d.driveClass : null;
      db.set(t, {
        panelIcType: t,
        name: d.name || '',
        status: normalizeVerified(d.driveVerified) === 'glass' ? 'glass' : 'equivalent',
        verified: normalizeVerified(d.driveVerified),
        usable: packets.length > 0,
        blockedReason: '',
        blockedOn: [], requiresEscapes: [], modes: [], modesBlocked: [],
        legacy: { panel_ic_type: t, color_scheme: d.config ? num(d.config.color_scheme) : null },
        notes: d.driveNotes ? [String(d.driveNotes)] : [],
        paletteVerified: d.drivePaletteVerified != null ? !!d.drivePaletteVerified : null,
        aliasOf: null,
        source: 'simple-config-presets.json',
        packets
      });
      if (onlyCls) {
        const e = db.get(t);
        const view = Object.assign({}, e, { targetClass: onlyCls, limits: Object.assign({}, TARGET_CLASS_LIMITS[onlyCls]) });
        const fit = checkDrivePacketsFit(packets, onlyCls);
        if (!fit.ok) Object.assign(view, { usable: false, packets: [], blockedReason: 'Not available on this target: ' + fit.problems.join('; ') + '.' });
        Object.assign(e, { classes: { [onlyCls]: view }, usable: false, packets: [], onlyClass: onlyCls,
          blockedReason: 'Only on ' + (TARGET_CLASS_LABEL[onlyCls] || onlyCls) + ' firmware 3.x.' });
      }
    }
    if (generated) {
      if (generated.schema != null && generated.schema !== 'opendisplay.drive_presets') {
        throw new Error('drive presets: unexpected schema ' + generated.schema);
      }
      if (generated.schema_version != null && Number(generated.schema_version) !== 1) {
        throw new Error('drive presets: unsupported schema_version ' + generated.schema_version);
      }
      const panels = generated.panels || {};
      for (const [k, e] of Object.entries(panels)) {
        const entry = entryFromGenerated(k, e, panels);
        if (entry) db.set(entry.panelIcType, entry);
      }
      // schema_minor 3: IT8951 / parallel panels get one 0xB3 display_controller packet
      // (ESP32 only, PROTOCOL_CHANGES_3.0 row 6) instead of 0xAE-0xB1.
      for (const [k, e] of Object.entries(generated.native_controllers || {})) {
        const t = num(e && e.panel_ic_type != null ? e.panel_ic_type : k);
        // schema_minor 6: the 0xB3, then the board's native 0xAE modes (seq_len 0), then the
        // measured 0xB0 palettes of those modes (Firmware_Unified f894870; 4-bit codes, structs 2.10).
        const packets = normalizePacketList(((e && e.packets) || []).map(p => ({ pid: p.id != null ? p.id : p.pid, raw: p.body_hex != null ? p.body_hex : p.raw })))
          .filter(p => p.pid === PID.DISPLAY_CONTROLLER || p.pid === PID.DISPLAY_MODE || p.pid === PID.DISPLAY_CALIBRATION);
        if (t == null || !packets.some(p => p.pid === PID.DISPLAY_CONTROLLER)) continue;
        db.natives.set(t, { panelIcType: t, name: e.name || '', board: e.board || '',
          controllerClass: e.controller_class || '', displayPins: e.display_pins || {}, packets });
      }
    }
    // simple_config_presets.json (od-simple-presets.js toToolboxPresets): the drive data of every
    // display, per class. Alone (buildDriveDb({ presets })) it is what the setup tool's choices
    // use; next to `generated` it fills the panels that file does not have (Telink).
    if (presets) addPresetDrive(db, presets.displays || []);
    return db;
  }
  /**
   * Drive entries from the displays of simple_config_presets.json. Views of one panel id are
   * merged into one entry with a view per class; a panel without a default view (nRF52811,
   * Telink, OM6626) is usable on its own classes only. Built-in controller panels (status 'native') go to
   * db.natives, as from drive-presets.json: the setup tool adds their 0xB3 when it connects.
   */
  function addPresetDrive(db, displays) {
    const panels = {};
    for (const d of displays) {
      for (const [cls, v] of Object.entries((d && d.drive) || {})) {
        const t = num(v && v.panel_ic_type);
        if (t == null || !Object.prototype.hasOwnProperty.call(TARGET_CLASS_LIMITS, cls)) continue;
        if (v.status === 'native') {
          if (!db.natives.has(t)) {
            db.natives.set(t, { panelIcType: t, name: v.name || '', board: '', controllerClass: v.controller_class || 'IT8951',
              displayPins: {}, onlyTargets: v.only_targets || null,
              packets: normalizePacketList(v.packets || []).filter(p => p.pid === PID.DISPLAY_CONTROLLER || p.pid === PID.DISPLAY_MODE) });
          }
          continue;
        }
        const p = panels[t] || (panels[t] = { panel_ic_type: t, name: v.name || '', targets: {}, legacy: null });
        if (!p.targets[cls]) p.targets[cls] = v;
        if (!p.frame_layout && v.frame_layout) p.frame_layout = v.frame_layout;
        if (d.panelIcType != null && num(d.panelIcType) === t && d.config) {
          p.legacy = { panel_ic_type: t, color_scheme: num(d.config.color_scheme) };
        }
      }
    }
    for (const [k, p] of Object.entries(panels)) {
      const top = p.targets.default || null;
      const src = Object.assign({}, p, top ? { status: top.status, verified: top.verified, modes: top.modes, packets: top.packets } : { status: 'blocked', packets: [] });
      const entry = entryFromGenerated(k, src, panels);
      if (!entry) continue;
      entry.source = 'simple_config_presets.json';
      const classes = Object.keys(p.targets);
      if (!top && classes.length) {
        Object.assign(entry, { usable: false, packets: [], onlyClass: classes.length === 1 ? classes[0] : undefined,
          blockedReason: 'Only on ' + classes.map(c => TARGET_CLASS_LABEL[c] || c).join(' or ') + ' firmware 3.x.' });
      }
      if (!db.has(entry.panelIcType)) db.set(entry.panelIcType, entry);
    }
  }
  /** The 0xB3 entry of a native-controller panel id (3000-3005), or null. */
  function nativeControllerFor(db, panelIcType) {
    const t = num(panelIcType);
    return (db && db.natives && t != null && db.natives.get(t)) || null;
  }
  /**
   * What syncDrivePackets writes for a built-in controller panel (IT8951 / parallel): its 0xB3,
   * the board's native 0xAE modes and their 0xB0 palettes. Those panels are driven by ESP32
   * firmware only: null for any other known chip, and for a panel that is not one of them.
   */
  function nativeDriveEntry(db, panelIcType, chip) {
    const n = nativeControllerFor(db, panelIcType);
    if (!n || (chip && chip !== 'unknown' && chip !== 'esp32')) return null;
    return { panelIcType: n.panelIcType, name: n.name, native: true, usable: true,
      controllerClass: n.controllerClass, packets: n.packets };
  }
  /**
   * THE lookup for writing: the drive entry of panel `t` for target class `cls`.
   *  - `cls` null / unknown -> the restrictive class (bg22).
   *  - Per-class data (targets.<cls>) when the file has it. An entry without per-class data
   *    (inline presets, schema minor 0) is used only if its packets pass checkDrivePacketsFit.
   *  - A panel blocked on `cls` returns a non-usable entry whose blockedReason says what it
   *    needs.
   * @returns {object|null} entry with targetClass, usable, packets, blockedReason
   */
  function driveEntryFor(db, panelIcType, cls) {
    const t = num(panelIcType);
    const top = (db && t != null && db.get(t)) || null;
    if (!top) return null;
    const c = normalizeClass(cls);
    let ce = top.classes && top.classes[c];
    if (!ce) {
      // No per-class view: only the class-independent packets, and only if they fit this class.
      ce = Object.assign({}, top, { targetClass: c, limits: Object.assign({}, TARGET_CLASS_LIMITS[c]) });
      if (ce.usable) {
        const fit = checkDrivePacketsFit(ce.packets, c);
        if (!fit.ok) Object.assign(ce, { usable: false, packets: [], blockedReason: 'Not available on this target: ' + fit.problems.join('; ') + '.' });
      }
    }
    return ce;
  }
  /**
   * Can this display preset be chosen for a device of generation `gen` and drive class `cls`?
   * 3.x + bb_epaper panel without drive data for that class -> not selectable (the device would
   * stay dark).
   */
  function driveAvailability(display, db, gen, cls) {
    const t = displayPanelIcType(display, gen, cls);
    const needsDrive = panelNeedsDriveData(t);
    const entry = driveEntryFor(db, t, cls);
    const res = { selectable: true, needsDrive, entry, badge: null, reason: '', targetClass: normalizeClass(cls) };
    if (display && display.v3Only && !isConfigDriven(gen)) {
      res.selectable = false;
      res.reason = 'This display needs firmware 3.x: firmware 2.x has no driver for it.';
      return res;
    }
    // nRF52811 on 3.x drives only panels with a preset; there is no built-in driver to fall back
    // to, so a display without one (no v3PanelIcType: no preset checked on glass) is refused.
    if (isConfigDriven(gen) && res.targetClass === 'nrf52811' && !needsDrive) {
      res.selectable = false;
      res.reason = 'Not yet available for firmware 3.x on the nRF52811: no preset for this panel has been checked on a real panel. Keep this display on firmware 2.x for now.';
      return res;
    }
    if (!isConfigDriven(gen) || !needsDrive) return res;
    if (!entry || !entry.usable) {
      res.selectable = false;
      const why = display && display.noDrive && display.noDrive[res.targetClass];
      res.reason = entry && entry.blockedReason ? entry.blockedReason
        : 'Not yet available for firmware 3.x: no drive data for panel_ic_type ' + t + (why ? ' (' + why + ')' : '') + '.';
      res.reason += ' Keep this display on firmware 2.x for now.';
      return res;
    }
    // 'equivalent' is host-proven (replay matches the 2.x driver byte for byte) but has never
    // been seen on a real panel: the UI calls it "untested on glass", same as 'untested'.
    if (entry.verified !== 'glass') res.badge = 'untested';
    if (entry.paletteVerified === false) res.paletteWarning = '16-colour palette not measured on this panel (borrowed from the 2.9in)';
    return res;
  }
  function badgeText(avail) {
    if (!avail) return '';
    if (!avail.selectable) {
      if (avail.needsUpdate) return 'update to 3.x first';
      if (avail.notOnBoard) return 'not on this board';
      // Data that exists for another target only (a Firmware_NRF panel on an ESP32), or the
      // BG22 interpreter limit: "not on this target". Everything else: "not yet on 3.x".
      const e = avail.entry;
      const elsewhere = e && ((e.onlyClass && e.onlyClass !== avail.targetClass) || avail.targetClass === 'bg22');
      return elsewhere ? 'not on this target' : 'not yet on 3.x';
    }
    if (avail.badge === 'untested') return 'untested on glass';
    return '';
  }

  // ---- drive packets in a config ---------------------------------------------
  function hasUnreadableTail(packets, matches = () => true) {
    return packets?.some(p => p.rawTail != null && matches(p.rawTail));
  }
  function unreadablePanelData(packets) {
    return hasUnreadableTail(packets, tail => hexToBytes(tail).some(b => isPanelCandidatePid(b)))
      ? 'The panel data can’t be changed because part of the configuration can’t be read.' : null;
  }
  function panelOwner(p) { return p && p.raw != null ? hexToBytes(p.raw.slice(0, 2))[0] : undefined; }
  function displayInstance(p) { return num(p?.fields?.instance_number) ?? 0; }
  function panelOwners(packets) {
    return new Set((packets || []).filter(p => p?.fields && normalizePid(p.pid) === PID.DISPLAY).map(displayInstance));
  }
  function isPanelDrivePacket(p) {
    return p?.raw != null && (isDrivePid(p.pid) || normalizePid(p.pid) === PID.DISPLAY_CONTROLLER);
  }
  function orphanedDrivePackets(packets) {
    const owners = panelOwners(packets);
    return (packets || []).filter(p => isPanelDrivePacket(p) && !owners.has(panelOwner(p)));
  }
  function replacesPanel(p) {
    return p && p.raw != null && [PID.DISPLAY_PANEL, PID.DISPLAY_MODE, PID.DISPLAY_CONTROLLER].includes(normalizePid(p.pid));
  }
  function stalePanelCandidates(packets, changes) {
    const owners = panelOwners(packets);
    const replaced = new Set(changes.filter(replacesPanel).map(panelOwner));
    return (packets || []).filter(p => isPanelCandidatePid(p?.pid)
      && (replaced.has(panelOwner(p)) || !owners.has(panelOwner(p))));
  }
  function stampPanelPacket(p, instance) {
    if (!instance || !p.raw) return p;
    const b = hexToBytes(p.raw);
    b[0] = instance;
    if (normalizePid(p.pid) === PID.DISPLAY_ALT) b[2] = instance;
    return { ...p, raw: bytesToHex(b) };
  }
  function panelModeContract(pid, b) {
    if (pid === PID.DISPLAY_PANEL) {
      return b.length >= 13 ? (b[1] & 4) + ':' + bytesToHex(b.subarray(7, 11)) : null;
    }
    const mode = parseModeBody(b);
    return mode ? bytesToHex(b.subarray(14, 16)) + ':' + bytesToHex(mode.tail) : null;
  }
  /** The alternate uses the default's colour map and wire mode contract. */
  function panelCandidatesFor(board, display, entry, cls, defaults, instance = 0) {
    const packets = board?.panelCandidates?.[display?.id];
    const panel = num(display?.drive?.[cls]?.panel_ic_type);
    if (!packets || board.driveClass !== cls || panel !== num(entry.panelIcType)) return [];
    const own = defaults.filter(p => panelOwner(p) === instance);
    if (own.some(p => normalizePid(p.pid) === PID.DISPLAY_CONTROLLER)) return [];
    for (const p of packets) {
      if (p.pid !== PID.DISPLAY_ALT) continue;
      const b = hexToBytes(p.raw);
      const id = String(b[1]), body = b.subarray(2);
      if (id === PID.DISPLAY_LUT) continue;
      const reference = own.find(q => normalizePid(q.pid) === id
        && (id !== PID.DISPLAY_MODE || hexToBytes(q.raw.slice(0, 4))[1] === body[1]));
      if (!reference || panelModeContract(id, body) !== panelModeContract(id, hexToBytes(reference.raw))) return [];
    }
    return packets.map(p => stampPanelPacket(p, instance));
  }
  function findPanelCandidatePreset(packets, presets, panel, cls) {
    const mfr = findPacket(packets, PID.MANUFACTURER)?.fields;
    const system = findPacket(packets, PID.SYSTEM)?.fields;
    const display = findPacket(packets, PID.DISPLAY)?.fields;
    const matches = [];
    let related = false;
    if (unreadablePanelData(packets) || !mfr || !system || !display || num(mfr.manufacturer_id) == null
        || num(mfr.board_type) == null) return { match: null, related };
    for (const board of presets?.driverBoards || []) {
      if (!board.panelCandidates || !['manufacturer_id', 'board_type'].every(k =>
        num(mfr[k]) === num(board.manufacturerData?.[k]))) continue;
      for (const preset of presets.displays || []) {
        if (!board.panelCandidates[preset.id] || num(preset.drive?.[board.driveClass]?.panel_ic_type) !== panel) continue;
        related = true;
        const previous = num(display.panel_ic_type);
        if (num(mfr.board_revision) === num(board.manufacturerData.board_revision)
            && [0, num(board.index)].includes(num(mfr.simple_config_driver_index) ?? 0)
            && [0, num(preset.index)].includes(num(mfr.simple_config_display_index) ?? 0)
            && num(system.ic_type) != null && num(system.ic_type) === num(board.systemConfig?.ic_type) && board.driveClass === cls
            && (previous === panel || previous != null && previous === num(preset.panelIcType))
            && ['pixel_width', 'pixel_height', 'color_scheme'].every(k => num(display[k]) != null && num(display[k]) === num(preset.config[k]))) {
          matches.push({ board, display: preset });
        }
      }
    }
    return { match: matches.length === 1 ? matches[0] : null, related };
  }

  function drivePacketsOf(packets) { return (packets || []).filter(p => p && p.raw != null && isDrivePid(p.pid)); }
  function hasPanelPacket(packets) { return drivePacketsOf(packets).some(p => normalizePid(p.pid) === PID.DISPLAY_PANEL); }
  function hasModePacket(packets) { return drivePacketsOf(packets).some(p => normalizePid(p.pid) === PID.DISPLAY_MODE); }

  /**
   * Make a config's drive packets match `entry` (the selected panel) for generation `gen`.
   * Replaces the preset display's default and alternate data. Other displays keep their data.
   * - v3: removes burned 0x2E-0x31 (ignored by 3.x, up to 850 B against a 3120 B cap) and appends
   *   the entry's packets.
   * - v2 / unknown: adds nothing, keeps burned packets byte-for-byte.
   * 0xB2 and every other packet are left untouched.
   */
  function syncDrivePackets(packets, entry, gen, makeUid, cls, board, display) {
    const uid = makeUid || (() => Math.random().toString(36).slice(2, 10));
    const v3 = isConfigDriven(gen);
    const owners = panelOwners(packets);
    const kept = (packets || []).filter(p => {
      const instance = panelOwner(p);
      if ((instance === 0 || !owners.has(instance)) && p.raw != null
          && (isPanelDrivePacket(p) || isPanelCandidatePid(p.pid))) return false;
      if (v3 && isBurnedPid(p.pid)) return false;
      return true;
    });
    // Packets that do not run on the device's class (no class given = the restrictive one)
    // are not added: the device would refuse them and stay blank anyway.
    if (v3 && entry && entry.usable !== false && entry.packets && checkDrivePacketsFit(entry.packets, cls).ok) {
      const alternate = panelCandidatesFor(board, display, entry, cls, entry.packets);
      for (const dp of [...entry.packets, ...alternate]) kept.push({ ...dp, uid: uid(), fields: {}, _simpleDrive: true });
    }
    return kept;
  }

  // ---- decoding drive packets for display -------------------------------------
  function decodeDrivePacket(pid, raw) {
    const b = hexToBytes(raw);
    const id = Number(normalizePid(pid));
    const out = { pid: String(id), id: '0x' + id.toString(16).toUpperCase(), size: b.length };
    if (id === 0xAE && b.length >= 37) {
      const nameBytes = b.slice(2, 14);
      const z = nameBytes.indexOf(0);
      out.kind = 'display_mode';
      out.instance = b[0]; out.modeIndex = b[1];
      out.modeName = String.fromCharCode.apply(null, Array.from(z >= 0 ? nameBytes.slice(0, z) : nameBytes));
      out.colorScheme = b[14]; out.passes = b[15];
      out.tempMin = (b[16] << 24) >> 24; out.tempMax = (b[17] << 24) >> 24;
      const m = parseModeBody(b);
      const notes = [];
      if (m) {
        out.compressed = m.compressed; out.native = m.native; out.experimental = m.experimental;
        out.area = m.area; out.fast = m.fast; out.rectAlign = m.rectAlign;
        if (m.native) {
          out.waveform = nativeWaveformName(b[19]); out.clearWaveform = nativeWaveformName(b[20]);
          notes.push('controller waveform ' + out.waveform + (out.clearWaveform ? ' after ' + out.clearWaveform : ''));
        }
        if (m.compressed) notes.push('compressed');
        if (m.experimental) notes.push('experimental');
      }
      out.text = `Drive mode ${b[1]} "${out.modeName}" (${b[15]} pass${b[15] === 1 ? '' : 'es'}${notes.length ? ', ' + notes.join(', ') : ''})`;
    } else if (id === 0xAF && b.length >= 4) {
      out.kind = 'display_lut'; out.instance = b[0]; out.lutSlot = b[1];
      out.text = `Waveform slot ${b[1]} (${b.length - 4} bytes)`;
    } else if (id === 0xB0 && b.length >= 4) {
      out.kind = 'display_calibration'; out.instance = b[0]; out.modeIndex = b[1]; out.entries = b[3];
      out.text = `Colour palette for mode ${b[1]} (${b[3]} colours)`;
    } else if (id === 0xB1 && b.length >= 13) {
      out.kind = 'display_panel'; out.instance = b[0]; out.panelFlags = b[1];
      out.codeMap = Array.from(b.slice(7, 11)); out.modeCount = b[11];
      out.text = `Panel settings (BUSY, colour codes ${out.codeMap.join(',')}, ${b[11]} modes)`;
    } else if (id === 0xB2) {
      out.kind = 'action_table'; out.text = `Action table (${b.length} bytes)`;
    } else if (id === 0xB3 && b.length >= 3) {
      const cls = ['command', 'IT8951', 'parallel'][b[2]] || ('class ' + b[2]);
      out.kind = 'display_controller'; out.instance = b[0]; out.controllerClass = cls;
      out.text = `Display controller (${cls})`;
    } else if (isPanelCandidatePid(pid)) {
      out.kind = id === 0xB4 ? 'display_candidate' : 'display_alt';
      out.instance = b[0];
      out.text = id === 0xB4 ? 'Panel identification check' : 'Alternate panel data';
    } else {
      out.kind = 'unknown'; out.text = `Packet ${out.id} (${b.length} bytes)`;
    }
    return out;
  }
  /** 0xB1 code_map of display instance 0, or null. */
  function codeMapFromPackets(packets) {
    const p = drivePacketsOf(packets).find(x => normalizePid(x.pid) === PID.DISPLAY_PANEL && hexToBytes(x.raw)[0] === 0);
    if (!p) return null;
    const d = decodeDrivePacket(p.pid, p.raw);
    return d.codeMap || null;
  }
  /**
   * 3.x only: the 4-colour (scheme 3) palette-index -> panel-code table from 0xB1 code_map
   * (logical colour index -> panel 2-bit code; structs.h DisplayPanelHead). Returns null for an
   * invalid map so the caller can refuse rather than guess. NEVER apply this to 0xB0 codes.
   */
  function wireMapFromCodeMap(codeMap) {
    if (!Array.isArray(codeMap) && !(codeMap instanceof Uint8Array)) return null;
    const m = Array.from(codeMap).slice(0, 4).map(Number);
    if (m.length !== 4 || m.some(v => !Number.isInteger(v) || v < 0 || v > 3)) return null;
    if (new Set(m).size !== 4) return null;
    return m;
  }

  // ---- identifying which preset a stored config came from ---------------------
  function findPacket(packets, pid) { return (packets || []).find(p => String(p.pid) === pid && p.fields); }
  function presetIndexOf(item, list) {
    if (!item || !list) return 0;
    if (item.index != null && item.index !== '') return Number(item.index);
    const i = list.findIndex(x => x.id === item.id);
    return i >= 0 ? i + 1 : 0;
  }
  /**
   * Which simple-config presets produced this config?
   *  1. the simple_config_*_index the Toolbox wrote into manufacturer data (0x02) -- exact;
   *  2. otherwise an UNAMBIGUOUS match: the one display preset with this panel_ic_type and size,
   *     the one board preset with this ic_type and display pins;
   *  3. otherwise null with the candidates, so the UI can ask the user.
   * @returns {{driverBoard, display, power, how:{driverBoard,display,power}, candidates:{displays, driverBoards}}}
   */
  function identifyPreset(packets, presets) {
    const res = { driverBoard: null, display: null, power: null,
      how: { driverBoard: null, display: null, power: null }, candidates: { displays: [], driverBoards: [] } };
    if (!presets) return res;
    const m = findPacket(packets, PID.MANUFACTURER);
    const byIndex = (list, field) => {
      const i = m ? num(m.fields[field]) : null;
      return i ? (list || []).find(x => presetIndexOf(x, list) === i) || null : null;
    };
    res.driverBoard = byIndex(presets.driverBoards, 'simple_config_driver_index');
    res.display = byIndex(presets.displays, 'simple_config_display_index');
    res.power = byIndex(presets.powerOptions, 'simple_config_power_index');
    if (res.driverBoard) res.how.driverBoard = 'simple-config-index';
    if (res.display) res.how.display = 'simple-config-index';
    if (res.power) res.how.power = 'simple-config-index';

    const disp = findPacket(packets, PID.DISPLAY);
    const sys = findPacket(packets, PID.SYSTEM);
    // An index that disagrees with the stored panel is not trusted (the editor may have changed 0x20).
    // A display preset is named by its 2.x id or by the panel id of any of its drive views
    // (simple_config_presets.json: an nRF52811 panel has a 3.0 id of its own).
    const idsOf = d => [num(d.panelIcType), num(d.v3PanelIcType)]
      .concat(Object.values(d.drive || {}).map(v => v && num(v.panel_ic_type)))
      .filter(x => x != null);
    if (res.display && disp && num(disp.fields.panel_ic_type) != null &&
        !idsOf(res.display).includes(num(disp.fields.panel_ic_type))) {
      res.display = null; res.how.display = null;
    }
    if (!res.display && disp) {
      const t = num(disp.fields.panel_ic_type);
      const w = num(disp.fields.pixel_width), h = num(disp.fields.pixel_height);
      let c = (presets.displays || []).filter(d => idsOf(d).includes(t));
      const sized = c.filter(d => d.config && num(d.config.pixel_width) === w && num(d.config.pixel_height) === h);
      if (sized.length) c = sized;
      if (res.driverBoard) {
        const compat = c.filter(d => (d.connectorPins || []).some(p => (res.driverBoard.connectorPins || []).includes(p)));
        if (compat.length) c = compat;
      }
      res.candidates.displays = c;
      if (c.length === 1) { res.display = c[0]; res.how.display = 'panel-match'; }
    }
    if (!res.driverBoard && sys) {
      const ic = num(sys.fields.ic_type);
      let c = (presets.driverBoards || []).filter(b => b.systemConfig && num(b.systemConfig.ic_type) === ic);
      if (disp) {
        const pins = ['reset', 'busy', 'dc', 'cs', 'data', 'clk'];
        const fieldOf = { reset: 'reset_pin', busy: 'busy_pin', dc: 'dc_pin', cs: 'cs_pin', data: 'data_pin', clk: 'clk_pin' };
        const pinMatch = c.filter(b => b.displayPins && pins.every(k => num(b.displayPins[k]) === num(disp.fields[fieldOf[k]])));
        if (pinMatch.length) c = pinMatch;
      }
      res.candidates.driverBoards = c;
      if (c.length === 1) { res.driverBoard = c[0]; res.how.driverBoard = 'board-match'; }
    }
    return res;
  }

  // ---- migration ---------------------------------------------------------------
  /**
   * Does this config need drive data added before a 3.x device can show anything?
   * @param {object} o
   * @param {Array} o.packets editor-model packets read from the device
   * @param {string} o.gen firmwareGeneration()
   * @param {Map} o.db buildDriveDb()
   * @param {boolean} [o.deviceSaysNeedsMigration] firmware flag (READ_IDENT / MSD), when available
   * @param {number} [o.panelIcType] override: the panel the user picked when the config did not say
   * @param {string} [o.targetClass] deviceTargetClass().cls; missing / unknown = the restrictive class
   * @returns {{needed:boolean, blocked:boolean, reason:string, panelIcType:number|null, targetClass:string,
   *            entry, add:Array, remove:Array}}
   */
  function planMigration(opts = {}) {
    const plan = planDriveMigration(opts);
    if (!isConfigDriven(opts.gen)) return plan;
    // Firmware 3.2: 0x20 must also carry the panel's frame layout, and scheme 8 is retired.
    const disp = findPacket(opts.packets, PID.DISPLAY);
    if (!disp) return plan;
    const entry = plan.entry || (plan.panelIcType != null ? driveEntryFor(opts.db, plan.panelIcType, plan.targetClass) : null);
    const change = !plan.native && v3DisplayFields(disp.fields, entry, opts.gen);
    if (change) {
      plan.display = change;
      if (!plan.needed) {
        plan.needed = true;
        plan.reason = num(disp.fields.color_scheme) === SCHEME_BWGBRY_SPLIT
          ? 'colour scheme 8 is retired: firmware 3.2 refuses uploads until the display settings use colour scheme 4 with frame split "halves"'
          : 'the display settings do not carry this panel\'s frame layout (firmware 3.2)';
      }
    }
    if (!plan.needed || plan.blocked) return plan;
    const unreadable = [...plan.remove, ...plan.add].some(replacesPanel) && unreadablePanelData(opts.packets);
    if (unreadable) return { ...plan, blocked: true, reason: unreadable };
    const instance = displayInstance(disp);
    plan.add = plan.add.map(p => stampPanelPacket(p, instance));
    plan.remove.push(...stalePanelCandidates(opts.packets, [...plan.remove, ...plan.add]));
    if (!plan.native && plan.add.length && entry) {
      const { match, related } = findPanelCandidatePreset(opts.packets, opts.presets, num(entry.panelIcType), plan.targetClass);
      if (match) {
        const defaults = opts.packets.filter(p => !plan.remove.includes(p)).concat(plan.add);
        const alternate = panelCandidatesFor(match.board, match.display, entry, plan.targetClass, defaults, instance);
        if (alternate.length) plan.add.push(...alternate);
        else plan.alternateNote = 'Alternate panel data was left out because it does not match the panel settings.';
      } else if (related) {
        plan.alternateNote = 'Alternate panel data was left out because the board or display could not be matched to one preset.';
      }
    }
    return plan;
  }
  function planDriveMigration({ packets, gen, db, deviceSaysNeedsMigration = false, panelIcType = null, targetClass = null,
    chip = null, builtinDriver = null } = {}) {
    const cls = normalizeClass(targetClass);
    const plan = { needed: false, blocked: false, reason: '', panelIcType: null, targetClass: cls, entry: null, add: [], remove: [] };
    if (!isConfigDriven(gen)) { plan.reason = 'not a 3.x device'; return plan; }
    const disp = findPacket(packets, PID.DISPLAY);
    let t = panelIcType != null ? num(panelIcType) : (disp ? num(disp.fields.panel_ic_type) : null);
    // A config carried over from Firmware_NRF 2.x names the panel by its 2.x id; 3.0 names it by
    // the drive preset's id (applyMigration rewrites 0x20).
    if (cls === 'nrf52811') { const m = nrf52811PanelFor(db, t); if (m != null) t = m; }
    plan.panelIcType = t;
    const remapped = disp && panelIcType == null && t !== num(disp.fields.panel_ic_type);
    if (!disp && panelIcType == null) { plan.reason = 'no display configured'; return plan; }
    const burned = (packets || []).filter(p => isBurnedPid(p.pid));
    const own = (packets || []).filter(p => panelOwner(p) === displayInstance(disp));
    const missing = !hasPanelPacket(own) || !hasModePacket(own);
    const native = nativeControllerFor(db, t);
    if (native) {
      planNativeController(plan, own, native, burned, { chip, builtinDriver, deviceSaysNeedsMigration });
      if (plan.add.length) plan.remove.push(...orphanedDrivePackets(packets));
      return plan;
    }
    if (!panelNeedsDriveData(t)) {
      plan.reason = 'this panel is not driven by drive packets';
      if (burned.length) { plan.needed = true; plan.remove = burned; plan.reason = 'remove burned lab packets'; }
      return plan;
    }
    // Drive packets already present but not runnable on this class (e.g. default-class data on a
    // BG22): they must be replaced, the device refuses them.
    const present = drivePacketsOf(own);
    const presentFit = present.length ? checkDrivePacketsFit(present, cls) : { ok: true };
    if (!missing && presentFit.ok && !deviceSaysNeedsMigration && panelIcType == null && !remapped) {
      if (burned.length) { plan.needed = true; plan.remove = burned; plan.reason = 'remove burned lab packets'; }
      else plan.reason = 'already has drive data';
      return plan;
    }
    plan.needed = true;
    const entry = driveEntryFor(db, t, cls);
    if (!entry || !entry.usable) {
      plan.blocked = true;
      plan.entry = entry || null;
      plan.reason = (entry && entry.blockedReason ? entry.blockedReason
        : 'No 3.x drive data exists for panel_ic_type ' + t + ' yet.') + ' The display stays blank on 3.x firmware until it does.';
      return plan;
    }
    plan.entry = entry;
    plan.reason = missing ? 'config has no drive packets (carried over from 2.x)'
      : !presentFit.ok ? 'stored drive packets do not run on this target (' + presentFit.problems.join('; ') + ')'
      : 'device asked for migration';
    plan.remove = [...new Set(burned.concat(present, orphanedDrivePackets(packets)))];
    plan.add = entry.packets.map(p => Object.assign({}, p, { summary: decodeDrivePacket(p.pid, p.raw) }));
    return plan;
  }
  /**
   * IT8951 / parallel panels (native_controllers, ESP32 only): the config needs one 0xB3 and no
   * 0xAE-0xB1. `chip` is targetFromIdent()/targetFromIcType(); `builtinDriver` is READ_IDENT's
   * BUILTIN_DRIVER bit when known (true = the firmware already drives it from the stored 0xB3).
   */
  function isNativeModePacket(p) {
    if (!p || p.raw == null || normalizePid(p.pid) !== PID.DISPLAY_MODE) return false;
    const m = parseModeBody(hexToBytes(p.raw));
    return !!(m && m.native);
  }
  /** The mode indexes of the native 0xAE modes in `packets`. */
  function nativeModeIndexes(packets) {
    return new Set((packets || []).filter(isNativeModePacket).map(p => hexToBytes(p.raw)[1]));
  }
  /** A 0xB0 palette of one of those native modes ([inst][mode_index]...): it belongs to the controller. */
  function isNativeCalibrationPacket(p, nativeModes) {
    if (!p || p.raw == null || normalizePid(p.pid) !== PID.DISPLAY_CALIBRATION) return false;
    const b = hexToBytes(p.raw);
    return b.length >= 2 && nativeModes.has(b[1]);
  }
  /**
   * Drop the 0xAE modes whose sequence needs WINDOW/FILL, for a device that reports it has
   * neither (READ_IDENT escapes; a BG22 on firmware 3.2.0). The firmware bounds modes by the
   * highest index present and reads a gap as absent, so the other modes keep their numbers.
   * @returns {{packets:Array, dropped:Array<{modeIndex:number,name:string}>}}
   */
  function dropModesNeedingWindow(packets) {
    const dropped = [], out = [], owners = new Set();
    for (const p of packets || []) {
      if (p && p.raw != null && normalizePid(p.pid) === PID.DISPLAY_MODE) {
        const b = hexToBytes(p.raw);
        const m = parseModeBody(b);
        if (m && !m.native && !m.compressed && walkSequence(m.seq).window) {
          const d = decodeDrivePacket(p.pid, p.raw);
          dropped.push({ modeIndex: d.modeIndex, name: d.modeName });
          owners.add(b[0]);
          continue;
        }
      }
      out.push(p);
    }
    const unreadable = dropped.length && unreadablePanelData(packets);
    if (unreadable) throw new Error(unreadable);
    return { packets: out.filter(p => !isPanelCandidatePid(p?.pid) || !owners.has(panelOwner(p))), dropped };
  }
  function planNativeController(plan, packets, native, burned, { chip, builtinDriver, deviceSaysNeedsMigration }) {
    plan.native = true;
    plan.entry = native;
    if (chip && chip !== 'esp32') {
      plan.needed = true; plan.blocked = true;
      plan.reason = native.controllerClass + ' panels are driven only by ESP32 firmware; this device is ' + chip + '.';
      return plan;
    }
    const has = (packets || []).some(p => p && p.raw != null && normalizePid(p.pid) === PID.DISPLAY_CONTROLLER);
    // A built-in controller's own 0xAE modes (seq_len 0, schema_minor 6) and their measured 0xB0
    // palettes belong to it; every other drive packet (a sequence mode, 0xAF, other 0xB0, 0xB1)
    // does not.
    const natModes = nativeModeIndexes(packets);
    const stale = burned.concat((packets || []).filter(p => p.raw != null && isDrivePid(p.pid)
      && !isNativeModePacket(p) && !isNativeCalibrationPacket(p, natModes)));
    if (has && builtinDriver !== false && !deviceSaysNeedsMigration) {
      if (stale.length) { plan.needed = true; plan.remove = stale; plan.reason = 'remove packets a native-controller panel does not use'; }
      else plan.reason = 'already has its display controller packet';
      return plan;
    }
    plan.needed = true;
    plan.reason = 'add the ' + native.controllerClass + ' display controller packet (0xB3)';
    plan.remove = stale.concat((packets || []).filter(p => p && p.raw != null
      && (normalizePid(p.pid) === PID.DISPLAY_CONTROLLER || isNativeModePacket(p) || isNativeCalibrationPacket(p, natModes))));
    plan.add = native.packets.map(p => Object.assign({}, p, { summary: decodeDrivePacket(p.pid, p.raw) }));
    return plan;
  }
  /**
   * Apply a plan: drop plan.remove, append plan.add. Every other packet is kept as is.
   * Throws (and changes nothing) when a sequence in plan.add does not fit plan.targetClass.
   */
  function applyMigration(packets, plan, makeUid) {
    const fit = checkDrivePacketsFit(plan.add || [], plan.targetClass);
    if (!fit.ok) throw new Error('Refusing to write drive data that does not run on this target: ' + fit.problems.join('; ') + '.');
    const uid = makeUid || (() => Math.random().toString(36).slice(2, 10));
    const drop = new Set(plan.remove || []);
    for (const p of stalePanelCandidates(packets, [...drop, ...(plan.add || [])])) drop.add(p);
    const out = (packets || []).filter(p => !drop.has(p));
    for (const p of plan.add || []) out.push({ uid: uid(), pid: p.pid, raw: p.raw, fields: {}, _simpleDrive: true,
      ...(p.number != null ? { number: p.number } : {}) });
    if (plan.panelIcType != null) {
      const disp = findPacket(out, PID.DISPLAY);
      if (disp && num(disp.fields.panel_ic_type) !== plan.panelIcType) {
        disp.fields = Object.assign({}, disp.fields, { panel_ic_type: String(plan.panelIcType) });
      }
    }
    if (plan.display && plan.display.fields) {
      const disp = findPacket(out, PID.DISPLAY);
      if (disp) disp.fields = Object.assign({}, disp.fields, plan.display.fields);
    }
    return out;
  }
  function describePlan(plan) {
    const lines = plan.display && plan.display.lines ? plan.display.lines.slice() : [];
    if (plan.alternateNote) lines.push(plan.alternateNote);
    for (const p of plan.add || []) lines.push('Add: ' + (p.summary ? p.summary.text : decodeDrivePacket(p.pid, p.raw).text));
    for (const p of plan.remove || []) {
      const id = Number(normalizePid(p.pid));
      lines.push('Remove: ' + (isBurnedPid(id) ? 'obsolete lab packet 0x' + id.toString(16).toUpperCase() + ' (ignored by 3.x)'
        : decodeDrivePacket(p.pid, p.raw).text));
    }
    return lines;
  }

  // ---- byte level: walk, compare, verify ------------------------------------
  function crc16ccitt(buf) {
    let crc = 0xFFFF;
    for (let i = 0; i < buf.length; i++) {
      crc ^= (buf[i] << 8);
      for (let j = 0; j < 8; j++) crc = ((crc & 0x8000) ? ((crc << 1) ^ 0x1021) : (crc << 1)) & 0xFFFF;
    }
    return crc;
  }
  /** CRC of an outer config blob as the firmware computes it: over everything but the CRC, length bytes zeroed. */
  function outerCrc(bytes) {
    const b = new Uint8Array(bytes.length - 2);
    b.set(bytes.subarray(0, bytes.length - 2));
    b[0] = 0; b[1] = 0;
    return crc16ccitt(b);
  }
  /**
   * Walk a raw config. `legacySize(id)` returns the body size of a legacy (< 0x80) id, or null if
   * unknown. Burned ids are sized internally. An unknown legacy id ends the walk with a `tail`.
   */
  function walkConfig(input, legacySize) {
    const bytes = input instanceof Uint8Array ? input : Uint8Array.from(input || []);
    const res = { ok: false, length: 0, version: 0, crcOk: false, packets: [], tail: null, error: '' };
    if (bytes.length < 5) { res.error = 'too short'; return res; }
    res.length = bytes[0] | (bytes[1] << 8);
    res.version = bytes[2];
    res.crcOk = (bytes[bytes.length - 2] | (bytes[bytes.length - 1] << 8)) === outerCrc(bytes);
    const end = bytes.length - 2;
    let o = 3;
    while (o + 2 <= end) {
      const id = bytes[o + 1];
      if (id >= LEN_PREFIXED_MIN) {
        if (o + 4 > end) { res.error = 'truncated header'; return res; }
        const len = bytes[o + 2] | (bytes[o + 3] << 8);
        if (o + 4 + len > end) { res.error = 'truncated 0x' + id.toString(16); return res; }
        res.packets.push({ id, lengthPrefixed: true, body: bytesToHex(bytes.subarray(o + 4, o + 4 + len)),
          ...(isPanelCandidatePid(id) ? { number: bytes[o] } : {}) });
        o += 4 + len;
        continue;
      }
      const size = isBurnedPid(id) ? BURNED_SIZES[id] : (legacySize ? legacySize(id) : null);
      if (size == null) { res.tail = { id, bytes: bytesToHex(bytes.subarray(o + 1, end)) }; break; }
      if (o + 2 + size > end) { res.error = 'truncated 0x' + id.toString(16); return res; }
      res.packets.push({ id, lengthPrefixed: false, body: bytesToHex(bytes.subarray(o + 2, o + 2 + size)) });
      o += 2 + size;
    }
    res.ok = true;
    return res;
  }
  function checkConfigIndex(bytes, legacySize, target) {
    const { packets } = walkConfig(bytes, legacySize);
    const count = packets.filter(p => p.body.length && (
      isDrivePid(p.id) || p.id === Number(PID.ACTION_TABLE) || p.id === Number(PID.DISPLAY_ALT)
      || (target === 'esp32' && p.id === Number(PID.DISPLAY_CONTROLLER)))).length;
    return { ok: count <= 32 || !packets.some(p => isPanelCandidatePid(p.id)), count, message: 'This configuration needs room for ' + count
      + ' panel and action records. The device has room for 32.' };
  }
  /**
   * Did the device store what we wrote? Byte equality first; otherwise packet-by-packet
   * (the per-packet `number` byte is ignored by the firmware and may be renumbered).
   */
  function compareConfigs(written, readBack, legacySize) {
    const a = written instanceof Uint8Array ? written : Uint8Array.from(written || []);
    const b = readBack instanceof Uint8Array ? readBack : Uint8Array.from(readBack || []);
    if (a.length === b.length && a.every((v, i) => v === b[i])) return { equal: true, reason: 'identical' };
    const wa = walkConfig(a, legacySize), wb = walkConfig(b, legacySize);
    if (!wa.ok || !wb.ok) return { equal: false, reason: 'could not parse ' + (!wa.ok ? 'written' : 'read-back') + ' config' };
    // 0x27 is compared on its own: the device changes it on a write and on a read.
    const s27a = wa.packets.filter(p => p.id === 0x27), s27b = wb.packets.filter(p => p.id === 0x27);
    if (s27a.length ? s27a.length !== s27b.length : s27b.length > 1) {
      return { equal: false, reason: `0x27 count differs (${s27a.length} written, ${s27b.length} read back)` };
    }
    for (let i = 0; i < s27a.length; i++) if (!sameSec27(s27a[i].body, s27b[i].body)) return { equal: false, reason: 'packet 0x27 differs' };
    const key = p => p.id + ':' + p.body;
    const candidates = w => w.packets.filter(p => isPanelCandidatePid(p.id)).map(key).join(',');
    if (candidates(wa) !== candidates(wb)) return { equal: false, reason: 'alternate panel data differs' };
    const not27 = p => p.id !== 0x27;
    const back = wb.packets.slice();
    const sent = wa.packets.filter(not27).map(p => {
      const at = STAYING[p.id] ? back.findIndex(b => b.id === p.id) : -1;
      return at < 0 ? p : { id: p.id, body: asReturned(p, back.splice(at, 1)[0]) };
    });
    const ka = sent.map(key).sort(), kb = wb.packets.filter(not27).map(key).sort();
    if (ka.length !== kb.length) return { equal: false, reason: `packet count differs (${ka.length} written, ${kb.length} read back)` };
    for (let i = 0; i < ka.length; i++) if (ka[i] !== kb[i]) return { equal: false, reason: 'packet 0x' + Number(ka[i].split(':')[0]).toString(16) + ' differs' };
    if ((wa.tail && wa.tail.bytes) !== (wb.tail && wb.tail.bytes)) return { equal: false, reason: 'trailing bytes differ' };
    return { equal: true, reason: 'same packets' };
  }
  /**
   * Did the device keep a written 0x27 SecurityConfig? The device sets these itself (SECURITY_V2
   * § 10.2-10.6, Firmware_Unified od_cfg_policy.c): encryption_enabled, the key and the at-rest
   * marker (a claimed read view returns K_dev; a write with no 0x27 on a claimed device gets the
   * stored one inserted), SHOW_KEY_ON_SCREEN stored 0 while unclaimed, and a reset pin in force
   * stays when the write has none. Everything else must be as written.
   */
  function sameSec27(writtenHex, readHex) {
    const a = hexToBytes(writtenHex), b = hexToBytes(readHex);
    if (a.length !== b.length || a.length < 22) return writtenHex === readHex;
    const stickyPin = (b[19] & 0x04) && !(a[19] & 0x04);
    for (const x of [a, b]) {
      x[0] = 0; x.fill(0, 1, 17); x[21] = 0; x[19] &= ~0x02;
      if (stickyPin) { x[19] &= ~0x3c; x[20] = 0; }
    }
    return a.every((v, i) => v === b[i]);
  }
  /**
   * A read-back's CRC: a claimed device's read view substitutes the 0x27 fields and keeps the
   * CRC of the stored (at-rest) form, so with a 0x27 present a mismatch is expected.
   */
  function readBackCrcExpected(w) { return w.crcOk || w.packets.some(p => p.id === 0x27); }
  /**
   * After a migration write: the read-back must carry 0xB1 and at least one 0xAE, or, for a
   * built-in controller panel, its 0xB3 display_controller (no 0xB1 there).
   */
  function verifyDriveReadback(readBack, legacySize) {
    const w = walkConfig(readBack, legacySize);
    if (!w.ok) return { ok: false, reason: 'read-back did not parse: ' + w.error };
    if (!readBackCrcExpected(w)) return { ok: false, reason: 'read-back CRC mismatch' };
    if (w.packets.some(p => p.id === 0xB3)) return { ok: true, reason: 'display controller packet present' };
    const hasB1 = w.packets.some(p => p.id === 0xB1), hasAE = w.packets.some(p => p.id === 0xAE);
    if (!hasB1 || !hasAE) return { ok: false, reason: 'read-back is missing ' + (!hasB1 ? '0xB1 display_panel' : '0xAE display_mode') };
    return { ok: true, reason: 'drive packets present' };
  }

  // ---- READ_IDENT (0x0046) -------------------------------------------------------
  const IDENT_FLAG_CONFIG_DRIVEN = 0x01;
  const IDENT_FLAG_NEEDS_MIGRATION = 0x02;
  const IDENT_FLAG_BUILTIN_DRIVER = 0x04;
  const IDENT_FLAG_SEC_V2 = 0x08;
  const IDENT_FLAG_CLAIMED = 0x10;
  const IDENT_FLAG_CLAIM_MODE = 0x20;
  const IDENT_FLAG_LEGACY_SECRETS_OPEN = 0x40;
  const IDENT_ESC_WINDOW = 0x01;
  const IDENT_ESC_FILL = 0x02;
  /**
   * [0x00][0x46][proto_minor][target][count] + count x {ic:u16, w:u16, h:u16, scheme} (7 B)
   * + the 3.0 tail [flags:1][max_config:2 LE][max_seq_steps:2 LE][escapes:1]
   * (PROTOCOL_CHANGES_3.0 row 4; SECURITY_V2 § 5.2). flags bit0 CONFIG_DRIVEN, bit1
   * NEEDS_MIGRATION, bit2 BUILTIN_DRIVER, bit3 SEC_V2, bit4 CLAIMED, bit5 CLAIM_MODE, bit6
   * LEGACY_SECRETS_OPEN. A shorter tail is read as far as it goes; old readers ignore it.
   */
  function parseReadIdent(bytes) {
    const b = bytes instanceof Uint8Array ? bytes : Uint8Array.from(bytes || []);
    if (b.length < 5 || b[0] !== 0x00 || b[1] !== 0x46) return null;
    const count = b[4];
    const res = { protoMinor: b[2], target: b[3], targetName: FW_TARGET_NAME[b[3]] || null,
      thirdParty: b[3] === FW_TARGET.THIRD_PARTY, openDisplayFirmware: isOpenDisplayTarget(b[3]), displays: [],
      flags: null, configDriven: null, needsMigration: false, builtinDriver: false,
      sec2: false, claimed: false, claimMode: false, legacySecretsOpen: false,
      maxConfig: null, maxSeqSteps: null, escapes: null };
    let o = 5;
    for (let i = 0; i < count; i++) {
      if (o + 7 > b.length) return res;
      res.displays.push({ panelIcType: b[o] | (b[o + 1] << 8), width: b[o + 2] | (b[o + 3] << 8), height: b[o + 4] | (b[o + 5] << 8), colorScheme: b[o + 6] });
      o += 7;
    }
    if (o < b.length) {
      const f = b[o];
      res.flags = f;
      res.configDriven = !!(f & IDENT_FLAG_CONFIG_DRIVEN);
      res.needsMigration = !!(f & IDENT_FLAG_NEEDS_MIGRATION);
      res.builtinDriver = !!(f & IDENT_FLAG_BUILTIN_DRIVER);
      res.sec2 = !!(f & IDENT_FLAG_SEC_V2);
      res.claimed = !!(f & IDENT_FLAG_CLAIMED);
      res.claimMode = !!(f & IDENT_FLAG_CLAIM_MODE);
      res.legacySecretsOpen = !!(f & IDENT_FLAG_LEGACY_SECRETS_OPEN);
    }
    if (o + 3 <= b.length) res.maxConfig = b[o + 1] | (b[o + 2] << 8);
    if (o + 5 <= b.length) res.maxSeqSteps = b[o + 3] | (b[o + 4] << 8);
    if (o + 6 <= b.length) res.escapes = b[o + 5];
    if (o + 7 <= b.length && b[o + 6] > 0 && b[o + 6] <= 32 && o + 7 + b[o + 6] <= b.length) {
      const board = String.fromCharCode(...b.subarray(o + 7, o + 7 + b[o + 6]));
      if (/^[a-z0-9_-]+$/.test(board)) res.board = board;
    }
    return res;
  }

  // ---- OpenDisplay standard (protocol 2.9, structs 2.15): third-party firmware ---------
  // ManufacturerData (0x02) byte 16 firmware_flags; OD_ERR_CONFIG_READ_ONLY on 0x41/0x42.
  const FW_FLAG = Object.freeze({ THIRD_PARTY: 0x01, CONFIG_READ_ONLY: 0x02 });
  const MANUFACTURER_FIRMWARE_FLAGS_OFFSET = 16;
  const ERR_CONFIG_READ_ONLY = 0x02;
  /** firmware_flags of a parsed config (packets [{id, data}]); 0 without a long enough 0x02. */
  function firmwareFlagsOf(packets) {
    const p = (packets || []).find(x => x && Number(x.id) === 0x02 && x.data && x.data.length > MANUFACTURER_FIRMWARE_FLAGS_OFFSET);
    return p ? p.data[MANUFACTURER_FIRMWARE_FLAGS_OFFSET] & 0xFF : 0;
  }
  function manufacturerIdOf(packets) {
    const p = (packets || []).find(x => x && Number(x.id) === 0x02 && x.data && x.data.length >= 2);
    return p ? (p.data[0] | (p.data[1] << 8)) : null;
  }
  /**
   * What firmware a device runs, by the trust order of OpenDisplay § 11.7: IDENT fw_target decides
   * (0x80 = third-party whatever byte 16 says; 0x01-0x06 = OpenDisplay firmware, THIRD_PARTY
   * ignored). Without an IDENT answer (old firmware) the 0x02 flags are taken as read.
   * @param {{ident?:object|null, firmwareFlags?:number|null}} o  ident: parseReadIdent() result
   * @returns {{thirdParty:boolean, configReadOnly:boolean, openDisplayFirmware:boolean|null,
   *   staleThirdPartyFlag:boolean, fwTarget:number|null}}
   */
  function firmwareKind({ ident = null, firmwareFlags = 0 } = {}) {
    const flags = num(firmwareFlags) || 0;
    const t = ident && ident.target != null ? num(ident.target) : null;
    const readOnly = !!(flags & FW_FLAG.CONFIG_READ_ONLY);
    if (t === FW_TARGET.THIRD_PARTY) {
      return { thirdParty: true, configReadOnly: readOnly, openDisplayFirmware: false, staleThirdPartyFlag: false, fwTarget: t };
    }
    if (isOpenDisplayTarget(t)) {
      return { thirdParty: false, configReadOnly: readOnly, openDisplayFirmware: true,
        staleThirdPartyFlag: !!(flags & FW_FLAG.THIRD_PARTY), fwTarget: t };
    }
    const tp = !!(flags & FW_FLAG.THIRD_PARTY);
    return { thirdParty: tp, configReadOnly: readOnly, openDisplayFirmware: tp ? false : null, staleThirdPartyFlag: false, fwTarget: t };
  }
  /**
   * What a client may offer (OpenDisplay § 11.7 matrix). `warnConfigWrite`: a third-party display
   * that takes config writes gets them with a warning, plain packets only.
   * @param {ReturnType<typeof firmwareKind>} kind
   */
  function standardPermissions(kind) {
    const k = kind || {};
    if (k.thirdParty) {
      return { configWrite: !k.configReadOnly, warnConfigWrite: !k.configReadOnly, presets: false, firmwareUpdate: false, factoryReset: false };
    }
    if (k.configReadOnly) return { configWrite: false, warnConfigWrite: false, presets: false, firmwareUpdate: true, factoryReset: true };
    return { configWrite: true, warnConfigWrite: false, presets: true, firmwareUpdate: true, factoryReset: true };
  }
  /**
   * The manufacturer of a device from config.yaml's manufacturer_id enum: {id, name, label, url}.
   * `schema` is the parsed config.yaml (or its packet_types); unknown ids give "manufacturer <id>".
   */
  function manufacturerInfo(schema, id) {
    const n = num(id);
    const types = schema && (schema.packet_types || schema);
    const pkt = types && (types[2] || types['2']);
    const f = pkt && Array.isArray(pkt.fields) ? pkt.fields.find(x => x.name === 'manufacturer_id') : null;
    const e = f && f.enum ? (f.enum[n] || f.enum[String(n)]) : null;
    if (!e) return { id: n, name: null, label: n == null ? 'unknown manufacturer' : 'manufacturer ' + n, url: '' };
    return { id: n, name: e.name, label: e.description || e.name, url: typeof e.url === 'string' ? e.url : '' };
  }
  /**
   * Write 0x02 back without changing byte 16 (OpenDisplay § 11.2 MUST 13): the body to write gets
   * the firmware_flags byte of the body that was read. Bodies are byte arrays (packet data).
   */
  function preserveFirmwareFlags(writeBody, readBody) {
    const out = Uint8Array.from(writeBody || []);
    if (readBody && readBody.length > MANUFACTURER_FIRMWARE_FLAGS_OFFSET && out.length > MANUFACTURER_FIRMWARE_FLAGS_OFFSET) {
      out[MANUFACTURER_FIRMWARE_FLAGS_OFFSET] = readBody[MANUFACTURER_FIRMWARE_FLAGS_OFFSET];
    }
    return out;
  }
  /**
   * Whether this device's firmware honours 0x20 bytes 33-41 (OpenDisplay § 11.3): IDENT
   * proto_minor >= 9, or fw_target 0x01-0x07 with 0x0043 >= 3.2.
   */
  function honoursFrameLayout(ident, version) {
    if (ident && num(ident.protoMinor) >= STANDARD_PROTO_MINOR) return true;
    if (!ident || !isOpenDisplayTarget(ident.target)) return false;
    let major = null, minor = null;
    if (version && typeof version === 'object') { major = num(version.major); minor = num(version.minor); }
    else if (typeof version === 'string') {
      const m = version.trim().match(/^v?(\d+)\.(\d+)/i);
      if (m) { major = parseInt(m[1], 10); minor = parseInt(m[2], 10); }
    }
    if (major == null || !Number.isFinite(major)) return false;
    return major > 3 || (major === 3 && minor != null && minor >= 2);
  }

  // ---- NACK bytes the 3.0 firmware adds (PROTOCOL_CHANGES_3.0 rows 3, 13, 14) ----------
  const NACK = Object.freeze({ NEEDS_MIGRATION: 0x08, PANEL_BUSY: 0x09, DRIVE_PANEL_BUSY: 0x08, CONFIG_WRITE_BUSY: 0x01 });
  /**
   * Explain a 4-byte NACK [FF][cmd][code][x] from the 3.0 firmware. Returns null when the frame
   * is not a NACK. `retry` = transient (wait and resend, do not migrate).
   * @returns {{cmd:number, code:number, kind:string, retry:boolean, mode?:number}|null}
   */
  function explainNack(frame) {
    const b = frame instanceof Uint8Array ? frame : Uint8Array.from(frame || []);
    if (b.length < 3 || b[0] !== 0xFF) return null;
    const cmd = b[1], code = b[2];
    const out = { cmd, code, kind: 'failed', retry: false };
    if (cmd === 0x70 || cmd === 0x76 || cmd === 0x80) {
      if (code === NACK.NEEDS_MIGRATION) out.kind = 'needs_migration';
      else if (code === NACK.PANEL_BUSY) { out.kind = 'panel_busy'; out.retry = true; }
    } else if (cmd === 0x85) {
      out.mode = b.length > 3 ? b[3] : null;
      if (code === NACK.DRIVE_PANEL_BUSY) { out.kind = 'panel_busy'; out.retry = true; }
    } else if (cmd === 0x41 || cmd === 0x42) {
      if (code === NACK.CONFIG_WRITE_BUSY) { out.kind = 'config_busy'; out.retry = true; }
      else if (code === ERR_CONFIG_READ_ONLY) out.kind = 'config_read_only';
      else if (code === 0x10) out.kind = 'secrets_need_key';
      else if (code === 0x11) out.kind = 'key_mismatch';
    }
    return out;
  }

  /**
   * CMD_ACTION_INFO (0x004C) reply [00][4C] + ActionInfoResponse: entries, active, inactive,
   * rejected, last_trigger, fire_count, last_temp_c (int8) and, since 3.0, `tables` (the number
   * of 0xB2 packets; only the first runs, > 1 means a host appended instead of replacing).
   * 9 bytes on 2.4, 10 bytes on 3.0 (PROTOCOL_CHANGES_3.0 row 7). Extra bytes are ignored.
   */
  function parseActionInfo(bytes) {
    const b = bytes instanceof Uint8Array ? bytes : Uint8Array.from(bytes || []);
    if (b.length < 9 || b[0] !== 0x00 || b[1] !== 0x4C) return null;
    return { entries: b[2], active: b[3], inactive: b[4], rejected: b[5], lastTrigger: b[6],
      fireCount: b[7], lastTempC: (b[8] << 24) >> 24,
      tables: b.length >= 10 ? b[9] : null, extraTables: b.length >= 10 && b[9] > 1 };
  }

  /** After a config write the device reboots; wait at least this long for it to reappear (BG22 pauses advertising ~24 s). */
  const RECONNECT_AFTER_CONFIG_MS = 30000;

  // ---- backup files ---------------------------------------------------------
  const BACKUP_FORMAT = 'opendisplay-config-backup';
  /**
   * JSON backup of a raw config. Contains the encryption key if the config does: the file is
   * as sensitive as the device itself, and the UI must say so.
   */
  function makeBackup(bytes, meta = {}) {
    const b = bytes instanceof Uint8Array ? bytes : Uint8Array.from(bytes || []);
    return JSON.stringify({
      format: BACKUP_FORMAT,
      formatVersion: 1,
      createdAt: meta.createdAt || new Date().toISOString(),
      device: {
        name: meta.name || '',
        firmware: meta.firmware || '',
        target: meta.target || ''
      },
      length: b.length,
      config: bytesToHex(b)
    }, null, 2) + '\n';
  }
  /**
   * Is this the read view of a claimed 3.x display? It has the display's key in 0x27 under the CRC
   * of the stored form (Firmware_Unified SECURITY_V3 § 10.2), so only its packets can be checked.
   */
  function isClaimedReadView(w, firmware) {
    const sec = w.packets.find(p => p.id === 0x27);
    const b = hexToBytes(sec ? sec.body : '');
    return w.ok && !w.tail && firmwareGeneration(firmware) !== 'v2' && b[0] === 1 && b.subarray(1, 17).some(v => v);
  }
  /**
   * Accepts a backup JSON string/object, or a raw .bin config (Uint8Array / ArrayBuffer). The
   * config's own length field is not checked: it may be 0, or short once a claim has added 0x27.
   */
  function parseBackup(input, legacySize) {
    let bytes = null, meta = {};
    if (input instanceof ArrayBuffer) input = new Uint8Array(input);
    if (input instanceof Uint8Array) {
      const first = input.length ? input[0] : 0;
      if (first === 0x7b /* '{' */) input = new TextDecoder().decode(input);
      else bytes = input;
    }
    if (!bytes) {
      let o = input;
      if (typeof input === 'string') {
        try { o = JSON.parse(input); } catch (e) { return { ok: false, error: 'not a backup file (invalid JSON)' }; }
      }
      if (!o || o.format !== BACKUP_FORMAT || typeof o.config !== 'string') return { ok: false, error: 'not an OpenDisplay config backup' };
      if (o.formatVersion !== 1) return { ok: false, error: 'unsupported backup version ' + o.formatVersion };
      bytes = hexToBytes(o.config);
      if (o.length !== bytes.length) return { ok: false, error: `length field ${o.length} does not match ${bytes.length} bytes` };
      meta = Object.assign({ createdAt: o.createdAt }, o.device || {});
    }
    if (bytes.length < 5) return { ok: false, error: 'config too short' };
    const w = walkConfig(bytes, legacySize);
    if (!w.crcOk && !isClaimedReadView(w, meta.firmware)) return { ok: false, error: 'CRC mismatch: the file is damaged' };
    return { ok: true, bytes, meta };
  }
  function backupFileName(name, date) {
    const d = (date || new Date()).toISOString().slice(0, 10);
    return 'opendisplay-config-' + (String(name || 'device').replace(/[^A-Za-z0-9_-]+/g, '') || 'device') + '-' + d + '.json';
  }

  return {
    PID, DRIVE_PIDS, BURNED_SIZES, VERIFIED, BACKUP_FORMAT,
    num, hexToBytes, bytesToHex, normalizePid, isDrivePid, isPanelCandidatePid, isBurnedPid, hasUnreadableTail, unreadablePanelData,
    encodeDeepSleepCycle, parseDeepSleepResponse, DEEP_SLEEP_NACK,
    firmwareGeneration, isConfigDriven, deviceIsConfigDriven, pickerGeneration, defaultInstallGeneration, configWriteBlock, esp32V3InstallFlow, bluetoothUpdateGuide, keepSettingsManifest, FACTORY_CONFIG_MAGIC, factoryConfigRecord, factoryConfigRegion, factoryInstallManifest, factoryRecordUsed, nrfDfuWithRecord, hexWithRecord, downgradeWarning, compareVersions,
    targetFromIcType, targetFromInstallType, configSizeLimit, checkConfigSize, sec27InsertBytes, SEC27_INSERT_BYTES,
    TARGET_CLASS_LIMITS, TARGET_CLASS_LABEL, RESTRICTIVE_CLASS, targetClassFromIdent, targetClassFromTarget, deviceTargetClass,
    FW_TARGET, FW_TARGET_NAME, targetFromIdent, limitsFromIdent,
    walkSequence, checkDrivePacketsFit,
    panelNeedsDriveData, displayPanelIcType, nrf52811PanelFor, targetSupportsEncryption, checkSecretsSupported, secretProblems,
    storedSecrets, secretStored, takePasswordStored, textMax, longWifiPassword, putLongWifiPassword,
    parseModeBody, nativeWaveformName, dropModesNeedingWindow, isNativeModePacket,
    buildDriveDb, driveEntryFor, nativeControllerFor, nativeDriveEntry, driveAvailability, badgeText,
    drivePacketsOf, hasPanelPacket, syncDrivePackets,
    decodeDrivePacket, codeMapFromPackets, wireMapFromCodeMap,
    identifyPreset, findPanelCandidatePreset, planMigration, applyMigration, describePlan,
    FRAME_LAYOUT_FIELDS, frameLayoutOfEntry, frameLayoutOfFields, v3DisplayFields, v2DisplayFields,
    crc16ccitt, outerCrc, walkConfig, checkConfigIndex, compareConfigs, sameSec27, verifyDriveReadback,
    parseReadIdent, NACK, explainNack,
    isOpenDisplayTarget, STANDARD_PROTO_MINOR, FW_FLAG, ERR_CONFIG_READ_ONLY, MANUFACTURER_FIRMWARE_FLAGS_OFFSET, firmwareFlagsOf, manufacturerIdOf,
    firmwareKind, standardPermissions, manufacturerInfo, preserveFirmwareFlags, honoursFrameLayout, parseActionInfo, RECONNECT_AFTER_CONFIG_MS,
    makeBackup, parseBackup, backupFileName
  };
});
