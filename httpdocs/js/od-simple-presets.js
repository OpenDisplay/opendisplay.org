// The simple-config presets from Firmware_Unified (presets/generated/simple_config_presets.json,
// schema "opendisplay.simple_config_presets" v1, contract in presets/simple_config/README.md
// there), vendored as /firmware/toolbox/simple_config_presets.json by
// .github/scripts/sync-simple-config-presets.py.
//
// toToolboxPresets() turns that file into the shape the setup tool has always worked with
// ({driverBoards, displays, powerOptions}, field names of config.yaml, string values), so the
// composition code (mergeSimpleConfigToFull, createDisplayConfig) is unchanged. Board and power
// packets are decoded from their `body_hex` with the toolbox's own schema (config.yaml), so no
// field is renamed by hand and an unset field carries the value the firmware file encodes for it
// (0, or 0xFF where opendisplay_structs.h says @default 0xFF).
//
// Each display keeps the file's `drive` (per drive class) and `noDrive`; od-v3.js
// buildDriveDb({ presets }) builds the drive lookup from them.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.OpenDisplaySimplePresets = factory();
}(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const SCHEMA = 'opendisplay.simple_config_presets';
  const SCHEMA_VERSION = 1;

  // Board packet id -> the legacy key of its first instance. Further instances go to
  // extraPackets, as the hand-written presets did.
  const REPEATABLE = Object.freeze({
    33: 'led', 35: 'sensorData', 36: 'dataBus', 37: 'buttons', 40: 'touchController',
    41: 'buzzerConfig', 42: 'nfcConfig', 43: 'flashConfig'
  });
  // DisplayConfig pins (canonical name) -> displayPins key read by createDisplayConfig.
  const PIN_KEYS = Object.freeze({
    reset_pin: 'reset', busy_pin: 'busy', dc_pin: 'dc', cs_pin: 'cs', data_pin: 'data', clk_pin: 'clk', cs_pin_2: 'cs2'
  });
  // The 0x20 fields a display preset sets (createDisplayConfig reads them from display.config).
  const DISPLAY_CONFIG_KEYS = Object.freeze([
    'pixel_width', 'pixel_height', 'active_width_mm', 'active_height_mm', 'partial_update_support',
    'color_scheme', 'full_update_mC', 'rotation', 'transmission_modes',
    'frame_split', 'frame_scan', 'part_width', 'part_stride', 'plane_invert', 'pixel_pack', 'row_order'
  ]);

  function sizeOf(f) {
    const n = parseInt(f && f.size, 10);
    return Number.isFinite(n) && n > 0 ? n : 0;
  }
  function packetDef(schema, pid) {
    const pt = schema && schema.packet_types;
    if (!pt) return null;
    return pt[pid] || pt[String(pid)] || pt['0x' + Number(pid).toString(16).padStart(2, '0')] || null;
  }
  function hexToBytes(hex) {
    const s = String(hex || '').replace(/\s+/g, '');
    const out = new Uint8Array(s.length >> 1);
    for (let i = 0; i < out.length; i++) out[i] = parseInt(s.substr(i * 2, 2), 16);
    return out;
  }
  function bytesHex(b) {
    return Array.from(b, x => x.toString(16).padStart(2, '0')).join('');
  }
  /**
   * Decode one fixed-size packet body with the toolbox schema, in the value formats the
   * toolbox encoder (collectPacketBytes) reads back: numbers as decimal strings (hex above
   * 6 bytes; instance_number as '0x..', which the composition matches as a string), text as text, byte blobs (type bytes, or wider than 8 bytes) as plain hex.
   */
  function decodeBody(schema, pid, bodyHex) {
    const def = packetDef(schema, pid);
    if (!def) throw new Error('simple-config presets: packet ' + pid + ' is not in config.yaml');
    const b = hexToBytes(bodyHex);
    const want = def.fields.reduce((n, f) => n + sizeOf(f), 0);
    if (b.length !== want) {
      throw new Error('simple-config presets: packet ' + pid + ' body is ' + b.length + ' B, config.yaml says ' + want + ' B');
    }
    const fields = {};
    let o = 0;
    for (const f of def.fields) {
      const s = sizeOf(f);
      const v = b.subarray(o, o + s);
      o += s;
      if (f.type === 'text' || f.name === 'ssid' || f.name === 'password') {
        const z = v.indexOf(0);
        fields[f.name] = String.fromCharCode.apply(null, Array.from(z >= 0 ? v.subarray(0, z) : v));
      } else if (f.type === 'bytes' || f.name === 'encryption_key' || s > 8) {
        fields[f.name] = bytesHex(v);
      } else if (s > 6) {
        fields[f.name] = '0x' + bytesHex(Array.from(v).reverse());
      } else {
        let n = 0;
        for (let i = s - 1; i >= 0; i--) n = n * 256 + v[i];
        // mergeSimpleConfigToFull finds an existing instance by instance_number === '0x0'.
        fields[f.name] = f.name === 'instance_number' ? '0x' + n.toString(16) : String(n);
      }
    }
    return fields;
  }
  const str = v => (v == null ? v : String(v));
  function strFields(obj) {
    const out = {};
    for (const [k, v] of Object.entries(obj || {})) {
      if (v == null || typeof v === 'object') continue;
      out[k] = String(v);
    }
    return out;
  }

  function adaptBoard(b, schema, target) {
    const f = b.fields || {};
    const d = f.display || {};
    const board = {
      id: b.id, name: b.name, index: b.index,
      connectorPins: (b.connector_pins || []).slice(),
      target: b.target, driveClass: b.drive_class, configCap: b.config_cap,
      supportsEncryption: b.supports_encryption !== false,
      installConfig: b.install ? JSON.parse(JSON.stringify(b.install)) : null,
      // The displays this board offers on firmware 3.x (drive data for its class); null when
      // the file does not say (then the drive data alone decides).
      displays3x: Array.isArray(b.displays_3x) ? b.displays_3x.slice() : null
    };
    const extra = [];
    for (const p of b.packets || []) {
      const fields = decodeBody(schema, p.id, p.body_hex);
      if (p.id === 1) board.systemConfig = fields;
      else if (p.id === 2) board.manufacturerData = fields;
      else if (REPEATABLE[p.id]) {
        const key = REPEATABLE[p.id];
        if (!board[key]) board[key] = fields;
        else extra.push({ pid: String(p.id), fields });
      } else {
        extra.push({ pid: String(p.id), fields });
      }
    }
    if (extra.length) board.extraPackets = extra;
    const pins = {};
    for (const [canon, key] of Object.entries(PIN_KEYS)) if (d[canon] != null) pins[key] = String(d[canon]);
    board.displayPins = pins;
    if (d.transmission_modes != null) board.transmission_modes = String(d.transmission_modes);
    if (d.rotation != null) board.defaultRotation = String(d.rotation);
    if (f.power_defaults && Object.keys(f.power_defaults).length) board.powerDefaults = strFields(f.power_defaults);
    if (b.defaults && b.defaults.display) board.defaultDisplay = b.defaults.display;
    if (b.defaults && b.defaults.power) board.defaultPower = b.defaults.power;
    return board;
  }

  function adaptDisplay(x) {
    const f = (x.fields && x.fields.display) || {};
    const config = {};
    for (const k of DISPLAY_CONFIG_KEYS) if (f[k] != null) config[k] = String(f[k]);
    const drive = {};
    for (const [cls, v] of Object.entries(x.drive || {})) {
      drive[cls] = Object.assign({}, v, { packets: (v.packets || []).map(p => ({ pid: String(p.id), raw: p.body_hex })) });
      delete drive[cls].framed_hex;
    }
    const ids = Object.values(drive).map(v => v.panel_ic_type).filter(v => v != null);
    const p2 = x.panel_ic_type_2x;
    const display = {
      id: x.id, name: x.name, index: x.index,
      connectorPins: (x.connector_pins || []).slice(),
      // The id a 2.x firmware is given; a 3.x-only display has none and names its drive id.
      panelIcType: str(p2 != null ? p2 : (ids.length ? ids[0] : null)),
      config, drive, driveRef: x.drive_ref == null ? null : x.drive_ref,
      noDrive: x.no_drive ? Object.assign({}, x.no_drive) : {}
    };
    if (p2 == null) display.v3Only = true;
    return display;
  }

  function adaptPower(p, schema) {
    return { id: p.id, name: p.name, index: p.index, powerOption: decodeBody(schema, 4, p.body_hex) };
  }

  /**
   * @param {object} doc     simple_config_presets.json
   * @param {object} schema  the toolbox schema (config.yaml ble_proto)
   * @returns {{driverBoards:object[], displays:object[], powerOptions:object[], source:object}}
   */
  function toToolboxPresets(doc, schema) {
    if (!doc || doc.schema !== SCHEMA) throw new Error('simple-config presets: unexpected schema ' + (doc && doc.schema));
    if (Number(doc.schema_version) !== SCHEMA_VERSION) {
      throw new Error('simple-config presets: unsupported schema_version ' + doc.schema_version + '; update od-simple-presets.js first');
    }
    if (!schema || !schema.packet_types) throw new Error('simple-config presets: the toolbox schema is not loaded');
    const byIndex = (a, b) => a.index - b.index;
    return {
      driverBoards: (doc.boards || []).map(b => adaptBoard(b, schema, doc.targets && doc.targets[b.target])).sort(byIndex),
      displays: (doc.displays || []).map(adaptDisplay).sort(byIndex),
      powerOptions: (doc.power || []).map(p => adaptPower(p, schema)).sort(byIndex),
      compose: doc.compose || {},
      targets: doc.targets || {},
      source: { file: 'simple_config_presets.json', schema_minor: doc.schema_minor, sources: doc.sources || {} }
    };
  }

  /**
   * Add the 2.x presets (simple-config-presets.json, the copy 2.x configs are composed from)
   * to adapted presets: `presets.legacy` is set, and a 2.x display the Firmware_Unified file
   * no longer lists is appended with `legacyOnly: true` (offered to 2.x devices only).
   */
  function withLegacyDisplays(presets, legacy) {
    if (!presets) return presets;
    presets.legacy = legacy && Array.isArray(legacy.displays) ? legacy : null;
    if (!presets.legacy) return presets;
    const have = new Set(presets.displays.map(d => d.id));
    for (const d of legacy.displays) {
      if (have.has(d.id)) continue;
      presets.displays.push({
        id: d.id, name: d.name, index: d.index, connectorPins: (d.connectorPins || []).slice(),
        panelIcType: str(d.panelIcType), config: Object.assign({}, d.config || {}),
        drive: {}, driveRef: null, noDrive: {}, legacyOnly: true
      });
    }
    return presets;
  }
  function legacyPair(presets, board, display) {
    const L = presets && presets.legacy;
    if (!L || !board || !display) return null;
    const lb = (L.driverBoards || []).find(x => x.id === board.id);
    const ld = (L.displays || []).find(x => x.id === display.id);
    return !!(lb && ld && (ld.connectorPins || []).some(p => (lb.connectorPins || []).includes(p)));
  }
  function connectorMatch(board, display) {
    return (display.connectorPins || []).some(p => (board.connectorPins || []).includes(p));
  }
  /**
   * Whether `board` offers `display` for generation `gen` ('v3' = config-driven firmware 3.x;
   * anything else is written like 2.x).
   *  - 3.x: only the board's `displays_3x` (Firmware_Unified decides from the drive data for
   *    the board's class); a 2.x-only display never.
   *  - 2.x: the pairing the 2.x presets file allows (same connector there), so a 2.x device is
   *    offered what it always was, whatever the 3.x file changed.
   * @returns {{offered:boolean, reason:string}}
   */
  function offeredOn(presets, board, display, gen) {
    if (!board || !display) return { offered: false, reason: '' };
    if (gen === 'v3') {
      if (display.legacyOnly) {
        return { offered: false, reason: 'Not yet available for firmware 3.x: there is no 3.x preset for this display. Keep it on firmware 2.x for now.' };
      }
      if (Array.isArray(board.displays3x) && !board.displays3x.includes(display.id)) {
        return { offered: false, code: 'board', reason: 'Not available on this board with firmware 3.x: there is no drive data for this display on its target.' };
      }
      return { offered: connectorMatch(board, display), reason: '' };
    }
    const pair = legacyPair(presets, board, display);
    if (pair === false) return { offered: false, code: 'board', reason: 'Not available on this board with firmware 2.x.' };
    if (pair === null && display.v3Only) return { offered: false, reason: 'This display needs firmware 3.x: firmware 2.x has no driver for it.' };
    return { offered: pair === true || connectorMatch(board, display), reason: '' };
  }
  /** The displays to list for `board`: every one it offers on 3.x or on 2.x. */
  function boardDisplays(presets, board) {
    if (!presets || !board) return [];
    return presets.displays.filter(d => offeredOn(presets, board, d, 'v3').offered || offeredOn(presets, board, d, 'v2').offered
      || (connectorMatch(board, d) && !Array.isArray(board.displays3x) && !presets.legacy));
  }

  return { SCHEMA, SCHEMA_VERSION, decodeBody, toToolboxPresets, withLegacyDisplays, offeredOn, boardDisplays };
}));
