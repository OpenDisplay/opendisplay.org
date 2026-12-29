/**
 * Open Display BLE Common Library
 * 
 * Provides a reusable BLE communication interface for Open Display devices.
 * Supports automatic reconnection, built-in config reading handlers, and
 * forward compatibility through YAML configuration.
 */

// Packet sizes and offsets will be calculated dynamically from YAML

const OPENDISPLAY_BLE_SERVICE_UUID = '00002446-0000-1000-8000-00805f9b34fb';
// Company ID in BLE manufacturer data (same 0x2446 as the GATT service). All OpenDisplay
// firmwares broadcast this in MSD; iOS WebKit often cannot see the name or service UUID
// in the advertising packet (especially ESP32), but MSD is usually present.
const OPENDISPLAY_MSD_COMPANY_ID = 0x2446;
// BLE frame budget for an encrypted session. Module scope because more than one
// upload path needs it: they were locals of sendCanvasToDisplay, so a second
// sender referencing them was a ReferenceError, and copying the numbers would
// have let the two drift apart silently.
const ENCRYPTION_OVERHEAD = 31;
const MAX_ENCRYPTED_PACKET_SIZE = 185;
const DIRECT_WRITE_CHUNK_UNENCRYPTED = 230;

// Two steps of connecting can wait for ever in the browser. Opening the link: macOS never gives up
// on a display that is asleep or out of reach (Linux does after 40 s, Windows and Android sooner).
// Looking for the services: Chrome gets stuck on a link that a stale page still holds.
const GATT_CONNECT_TIMEOUT_MS = 45000;
const GATT_SERVICES_TIMEOUT_MS = 20000;

// Timeout (ms) to wait for each config-write ack (0x41/0x42) from the device.
// The firmware acks every chunk, so this bounds a dead connection per expected reply.
const CONFIG_WRITE_ACK_TIMEOUT_MS = 15000;

// Timeout (ms) to wait for each direct-write ack (start 0x70/0x76, chunk 0x71,
// end 0x72) from the device. A stalled transfer that never gets a response aborts
// the upload instead of leaving the UI stuck at "Uploading N%" forever.
// OpenDisplay § 11.2 MUST 3 sets the minimum waits: START 10 s, each DATA 30 s, END 90 s,
// and 130 s for the refresh result (00 73 / 00 74) after END.
const DIRECT_WRITE_ACK_TIMEOUT_MS = 15000;
const DIRECT_WRITE_CHUNK_ACK_TIMEOUT_MS = 30000;

// Some firmware (seen on v2.3.0 with a 2.6" BWRY panel) only acks the end command
// (0x72) after the display refresh finishes, which takes ~20 s on color e-paper.
// Give that one step a longer bound so a successful upload isn't reported as a timeout.
const DIRECT_WRITE_END_ACK_TIMEOUT_MS = 90000;
// After END is acked: wait this long for 00 73 (refresh done) or 00 74 (BUSY never released).
// A display must answer within 120 s of END; the client allows 130 s (decision 8).
const DIRECT_WRITE_REFRESH_TIMEOUT_MS = 130000;
// The config read (0x0040): bound the wait for each chunk, so a silent device cannot hang it.
const CONFIG_READ_CHUNK_TIMEOUT_MS = 5000;
// READ_IDENT (0x0046): old firmware answers FF 46 or nothing; 2 s of silence = no IDENT.
const READ_IDENT_TIMEOUT_MS = 2000;
// Firmware version (0x0043): never wait forever.
const FIRMWARE_VERSION_TIMEOUT_MS = 5000;
// After connecting: no answer for this long means the display is busy, or its firmware is very old
// (untilAnswering).
const FIRST_ANSWER_TIMEOUT_MS = 2000;
// After a claim the display draws its start screen. BG22 and Telink firmware answers the version
// meanwhile, but refuses every other command with FF xx 0C (busy). Ask again this often.
const BUSY_RETRY_MS = 3000;
const BUSY_RETRIES = Math.ceil(DIRECT_WRITE_REFRESH_TIMEOUT_MS / BUSY_RETRY_MS);
// A multi-pass frame boundary blocks the device for a full panel refresh before
// it can ack. Measured worst case on a 2.9in BWRY colour16 pass 0: 20637 ms.
const DIRECT_WRITE_PASS_ACK_TIMEOUT_MS = 90000;
// Per-refresh budget used when SEVERAL refreshes are owed at once (the end ack of
// a multi-pass upload). Kept separate from the single-boundary bound above so the
// multi-pass case does not multiply that one's generous margin by the pass count:
// 3 x 90 s would let a genuinely stalled upload hang for four and a half minutes.
//
// SIZED FOR THE SLOWEST PANEL, NOT THE ONE IN FRONT OF YOU. The 2.9in refreshes
// in 20637 ms, but the 4.2in GDEM042F52 has an unusable BUSY line and so runs on
// a 35000 ms FIXED delay (panels.yaml busy.fixed_delay_ms). A budget tuned to the
// 2.9in would abort the 4.2in whenever its refreshes bunch up before the end ack,
// which happens when the compressed payload fits entirely in the START command
// and there are no chunk acks to absorb them. 45 s is ~1.3x the 4.2in figure.
const PANEL_REFRESH_BUDGET_MS = 45000;

// CMD_DRIVE_WRITE_START 0x0085 carrying data: the device feeds the inline data before it acks,
// and a compressed tail can cross every pass boundary (EN04 / Nordic: 189 B inflated to 32 kB,
// two pass refreshes, ack after 23 s, past the 15 s start bound). Allow the single-boundary
// bound or one refresh budget per boundary, whichever is larger; never unbounded. py-opendisplay
// uses the same rule (10 s + max(90 s, (passes - 1) x 45 s)).
function driveStartAckTimeoutMs(passes) {
  const boundaries = Math.max(1, (passes || 1) - 1);
  return DIRECT_WRITE_ACK_TIMEOUT_MS
    + Math.max(DIRECT_WRITE_PASS_ACK_TIMEOUT_MS, boundaries * PANEL_REFRESH_BUDGET_MS);
}

// PIPE_WRITE (sliding-window) upload tuning. The web tester attempts a windowed
// 0x0080/0x0081/0x0082 transfer when the device config advertises it
// (transmission_modes bit 4) and falls back to the legacy 0x70 path if the START
// draws no response. See _activatePipeWrite / handlePipeWriteNotification below.
const PIPE_START_TIMEOUT_MS = 15000;  // silence after 0x0080 START => legacy fallback
const PIPE_ACK_TIMEOUT_MS = 15000;    // data-phase stall bound (mirrors direct write)
const PIPE_TAIL_FLUSH_MS = 600;       // tail dup-probe delay (< ackEvery unacked at the tail)
const PIPE_VERSION = 1;
const PIPE_FLAG_COMPRESSED = 0x01;
const PIPE_FLAG_PARTIAL = 0x02;       // 0x0080 flags bit1: transfer is a partial-region refresh
const PIPE_REQ_WINDOW = 16;           // requested max queue size (tokens in flight)
const PIPE_REQ_ACK_EVERY = 4;         // requested ACK cadence (tighter than python's 8)
const PIPE_MAX_PTO = 3;               // silent tail/PTO probes before abort
const PIPE_RETX_ACK_SPACING = 2;      // ACKs a retransmit gets to land before repeating it
const PIPE_MAX_RETX_FRACTION = 0.5;   // per-transfer retx budget as a fraction of chunk count
const TRANSMISSION_MODE_PIPE_WRITE = 0x10; // transmission_modes bit 4
/**
 * The one compression rule (shared with py-opendisplay, maintainer decision 2026-11-11):
 * compressed image data is supported if EITHER transmission_modes bit 0x01 (streaming
 * decompression) or 0x02 (zip) is set.
 */
function transmissionModesSupportCompression(modes) {
  return modes !== null && modes !== undefined && (Number(modes) & 0x03) !== 0;
}
// PIPE_WRITE_START NACK err codes (OD_ERR_PIPE_START_*). Partial-specific codes
// mirror py-opendisplay PIPE_START_NACK_*; 0x02 doubles as "unknown flag" for
// older pipe-capable firmware that does not understand PIPE_FLAG_PARTIAL.
const PIPE_START_NACK_COMPRESSION = 0x02;
const PIPE_START_NACK_ETAG_MISMATCH = 0x05;
const PIPE_START_NACK_PARTIAL_UNSUPPORTED = 0x06;
const PIPE_START_NACK_RECT_INVALID = 0x07;
const PARTIAL_START_NACK_UNSUPPORTED = 0x07;
const DRIVE_START_NACK_BAD_MODE = 0x03;
const REFRESH_PARTIAL = 2;            // wire refresh selector for true partial waveform

// display.partial_update_support (config tool enum)
const PARTIAL_UPDATE_NONE = 0;
const PARTIAL_UPDATE_REGION = 1;
const PARTIAL_UPDATE_FULL_FRAME = 2;

function normalizeBluetoothUuid(uuid) {
  if (uuid == null || uuid === '') return OPENDISPLAY_BLE_SERVICE_UUID;
  if (typeof uuid === 'string') {
    const s = uuid.trim().toLowerCase();
    if (s.includes('-')) return s;
    const n = parseInt(s.replace(/^0x/i, ''), 16);
    if (!Number.isNaN(n)) return normalizeBluetoothUuid(n);
    return s;
  }
  if (typeof uuid === 'number') {
    const hex = uuid.toString(16).padStart(4, '0');
    return `0000${hex}-0000-1000-8000-00805f9b34fb`;
  }
  return String(uuid);
}

function bluetoothUuidShortLabel(uuid) {
  const n = normalizeBluetoothUuid(uuid);
  const m = n.match(/^0000([0-9a-f]{4})-/i);
  return m ? ('0x' + m[1]) : n;
}

// A page that nobody has clicked, touched, scrolled or typed in for this long is open, but not in use.
const PAGE_UNUSED_MS = 5 * 60000;
/** The last use of this page, and what waits for the next one: `ble` connects `again` (handleDisconnect). */
const pageUse = { at: Date.now(), ble: null, again: null };
for (const type of ['pointerdown', 'click', 'keydown', 'wheel']) {
  globalThis.addEventListener?.(type, () => {
    pageUse.at = Date.now();
    const again = pageUse.again;
    pageUse.again = null;
    again?.();
  }, { capture: true, passive: true });
}

class OpenDisplayBLE {
  /**
   * Resolve once /js/dither.js (an ES module) has published window.OpenDisplayDither.
   * @returns {Promise<object>}
   */
  static ditherReady() {
    if (window.OpenDisplayDither) return Promise.resolve(window.OpenDisplayDither);
    return new Promise((resolve) => {
      window.addEventListener(
        'opendisplay-dither-ready',
        () => resolve(window.OpenDisplayDither),
        { once: true }
      );
    });
  }

  constructor(options = {}) {
    // Configuration
    this.serviceUUID = normalizeBluetoothUuid(options.serviceUUID || OPENDISPLAY_BLE_SERVICE_UUID);
    this.characteristicUUID = normalizeBluetoothUuid(
      options.characteristicUUID || this.serviceUUID
    );
    this.deviceNamePrefix = options.deviceNamePrefix || 'OD';
    this.maxReconnectAttempts = options.maxReconnectAttempts || 5;
    this.reconnectDelay = options.reconnectDelay || 2500;
    this.gattRetryDelay = options.gattRetryDelay || 300;
    this.gattMaxRetries = options.gattMaxRetries || 5;
    
    // State
    this.device = null;
    this.gattServer = null;
    this.service = null;
    this.characteristic = null;
    this.isConnected = false;
    this.reconnectAttempts = 0;
    this.reconnectTimer = null;
    this._gattConnecting = null;
    this._gattAttempt = null;         // { device } of the attempt that may still set the state here
    this._storeConnection = {};
    this.autoReconnectEnabled = true; // disabled by explicit user disconnect
    this.keyDeclined = false; // the user was asked for the key of this display and gave none
    this.choosing = null; // the answer of the list that a claim has opened
    // Bound once so add/removeEventListener share the same reference.
    this._onDisconnect = () => this.handleDisconnect();
    // Bound once as well: connectToGATT() re-runs on auto-reconnect against
    // Chrome's cached characteristic object, so a fresh anonymous listener each
    // time would stack and process every notification twice. Removing this exact
    // reference before adding it keeps the count at one per characteristic.
    //
    // Notifications are processed strictly one after another, in arrival order. The handler
    // awaits (SEC2 record open, v1 decrypt), and Web Bluetooth fires the next event without
    // waiting for it: two sealed replies opened concurrently could reach the handler chain out
    // of order, and both could pass the record counter check before either committed it. The
    // value is copied at once, before the next notification can replace it.
    this._rxChain = Promise.resolve();
    this._onNotification = (event) => {
      const v = event && event.target && event.target.value;
      if (!v || v.byteLength === 0 || (this.characteristic && event.target !== this.characteristic)) return;
      const copy = new DataView(v.buffer.slice(v.byteOffset, v.byteOffset + v.byteLength));
      const ev = { target: { value: copy } };
      const connection = this._storeConnection;
      this._rxChain = this._rxChain
        .then(() => {
          // A queued handshake reply may install the record that opens the next notification.
          if (connection === this._storeConnection) return this.handleNotification(ev);
        })
        .catch(e => this.log(`Notification handler failed: ${e && e.message}`, 'error'));
    };
    this.configYAML = null;
    this.packetSchema = null;  // Parsed packet schema from YAML
    this.packetSizes = {};     // Cached packet sizes
    this.packetFieldOffsets = {};  // Cached field offsets per packet type
    
    // Callbacks
    this.onConnect = options.onConnect || null;
    this.onDisconnect = options.onDisconnect || null;
    this.onError = options.onError || null;
    this.onNotification = options.onNotification || null;
    this.onLog = options.onLog || null;
    this.onStatusChange = options.onStatusChange || null;
    this.onFirmwareVersion = options.onFirmwareVersion || null;
    this.onCommandAck = options.onCommandAck || null;
    this.onCommandError = options.onCommandError || null;
    
    // Built-in handlers
    this.configReadState = {
      active: false,
      totalLength: 0,
      receivedLength: 0,
      chunks: {},
      expectedChunks: 0,
      onComplete: null,
      onProgress: null
    };
    
    this.directWriteState = null;

    // Sliding-window (PIPE_WRITE) upload state; null when no pipe transfer is
    // active. pipeProbe caches the per-connection probe result so a device that
    // ignores the 0x0080 START (stale config bit) is only probed once — it resets
    // on disconnect (see resetState).
    this.pipeWriteState = null;
    this.pipeProbe = { probed: false, supported: false };
    // null = unprobed this connection; false = device rejected pipe-partial
    // (ACK without bit1, or NACK 0x02 on a partial START) — skip 0x0080
    // partial for the rest of the connection and use legacy 0x76.
    this.pipePartialSupported = null;
    this.partialUnavailable = false;

    this.partialState = {
      etag: 0,
      lastPalette: null,
      width: 0,
      height: 0
    };
    // The single-pass drive-mode frame the panel shows and the etag END named for it
    // ({ etag, frame, key }), or null. A mode with hold codes sends only what changed against it.
    this.driveFrameState = null;
    
    this.dfuState = {
      active: false,
      packets: [],
      totalPackets: 0,
      packetIndex: 0,
      currentBlockId: 0,
      imgArray: "",
      imgArrayLen: 0,
      onProgress: null,
      onComplete: null,
      onError: null
    };
    
    this.firmwareVersionState = {
      active: false,
      onComplete: null
    };

    // READ_IDENT (0x0046, firmware 3.x, pre-auth): see readIdent().
    this.identState = { active: false, resolve: null, timer: null };
    this._identPending = null;
    this.actionInfoRead = null;
    
    this.msdReadState = {
      active: false,
      onComplete: null,
      timeoutId: null
    };

    this.commandResponseState = {
      active: false,
      expectedCmd: null,
      fireAndForget: true,
      resolve: null,
      reject: null
    };
    
    this.configWriteState = {
      active: false,
      onComplete: null,
      // Per-chunk ack waiter: settled by handleConfigWriteNotification.
      expectedCommand: null,
      ackResolve: null,
      ackReject: null,
      timeoutId: null
    };
    
    // Encryption session state
    this.encryptionSession = {
      authenticated: false,
      masterKey: null,  // Uint8Array(16) - master encryption key
      masterKeyFor: null, // Bluetooth ID of the display that masterKey is for
      sessionKey: null, // Uint8Array(16) - derived session key
      sessionId: null, // Uint8Array(8) - session identifier
      nonceCounter: 0, // 64-bit counter for data packets (Number, safe up to 2^53)
      lastSeenCounter: 0, // Last accepted counter value (Number)
      replayWindow: new Array(64).fill(0), // Sliding window for replay protection
      sessionStartTime: 0,
      lastActivity: 0,
      integrityFailures: 0,
      authAttempts: 0,
      lastAuthTime: 0,
      clientNonce: null, // Uint8Array(16)
      serverNonce: null, // Uint8Array(16)
      pendingServerNonce: null, // Uint8Array(16) - from challenge
      serverNonceTime: 0,
      deviceId: null // Uint8Array(4) - device unique ID from firmware
    };
    
    // Load YAML config for forward compatibility
    // Default to static absolute URL
    const defaultPath = '/firmware/toolbox/config.yaml';
    // Delay loading to ensure js-yaml script has time to load
    // Scripts load asynchronously, so we need to wait for them
    const loadConfig = () => {
      this.loadYAMLConfig(options.configYAMLPath || defaultPath);
    };
    
    if (typeof window !== 'undefined') {
      // In browser - wait for scripts to load
      if (document.readyState === 'loading') {
        // DOM still loading - wait for it, then wait a bit more for scripts
        document.addEventListener('DOMContentLoaded', () => {
          setTimeout(loadConfig, 200);
        });
      } else {
        // DOM already loaded - wait a bit for scripts to load
        setTimeout(loadConfig, 200);
      }
    } else {
      // Not in browser - load immediately
      loadConfig();
    }
  }
  
  /**
   * Parse size token (handles numeric values and "variable")
   */
  parseSizeToken(size) {
    if (typeof size === 'number') return size;
    if (typeof size === 'string') {
      if (size === 'variable') return null;
      const num = parseInt(size, 10);
      if (!isNaN(num)) return num;
      return null;
    }
    return null;
  }
  
  /**
   * Calculate packet size from YAML field definitions
   */
  calculatePacketSize(packetDef) {
    if (!packetDef || !packetDef.fields) return null;
    let totalSize = 0;
    for (const field of packetDef.fields) {
      const size = this.parseSizeToken(field.size);
      if (size === null) {
        // Variable size field - can't calculate total
        return null;
      }
      totalSize += size;
    }
    return totalSize;
  }
  
  /**
   * Calculate field offsets from YAML field definitions
   */
  calculateFieldOffsets(packetDef) {
    if (!packetDef || !packetDef.fields) return {};
    const offsets = {};
    let currentOffset = 0;
    for (const field of packetDef.fields) {
      offsets[field.name] = currentOffset;
      const size = this.parseSizeToken(field.size);
      if (size === null) {
        // Variable size field - stop here
        break;
      }
      currentOffset += size;
    }
    return offsets;
  }
  
  /**
   * Simple YAML parser for packet_types section (basic implementation)
   * This is a minimal parser that extracts packet_types from YAML
   */
  parseYAMLBasic(yamlText) {
    try {
      // Try using jsyaml if available (check multiple possible names and scopes)
      // js-yaml.min.js exposes jsyaml on globalThis/self/window
      let yamlLoader = null;
      let jsyamlObj = null;
      
      // Check global scope (works in most cases)
      if (typeof jsyaml !== 'undefined') {
        jsyamlObj = jsyaml;
      } 
      // Check window scope (fallback)
      else if (typeof window !== 'undefined' && typeof window.jsyaml !== 'undefined') {
        jsyamlObj = window.jsyaml;
      }
      // Check globalThis (modern browsers)
      else if (typeof globalThis !== 'undefined' && typeof globalThis.jsyaml !== 'undefined') {
        jsyamlObj = globalThis.jsyaml;
      }
      // Check self (web workers)
      else if (typeof self !== 'undefined' && typeof self.jsyaml !== 'undefined') {
        jsyamlObj = self.jsyaml;
      }
      // Check alternative name
      else if (typeof jsYAML !== 'undefined') {
        jsyamlObj = jsYAML;
      }
      
      if (jsyamlObj && jsyamlObj.load) {
        yamlLoader = jsyamlObj.load;
      }
      
      if (yamlLoader) {
        try {
          const doc = yamlLoader(yamlText);
          if (doc && doc.ble_proto && doc.ble_proto.packet_types) {
            this.log(`Using jsyaml parser, found ${Object.keys(doc.ble_proto.packet_types).length} packet types`, 'info');
            return doc.ble_proto.packet_types;
          } else {
            this.log('jsyaml loaded but packet_types not found in YAML structure', 'warning');
          }
        } catch (error) {
          this.log(`jsyaml parse error: ${error.message}`, 'error');
          return null;
        }
      }
      
      // jsyaml is required - no fallback
      const debugInfo = {
        'typeof jsyaml': typeof jsyaml,
        'typeof window.jsyaml': typeof window !== 'undefined' ? typeof window.jsyaml : 'N/A',
        'typeof globalThis.jsyaml': typeof globalThis !== 'undefined' ? typeof globalThis.jsyaml : 'N/A',
        'typeof self.jsyaml': typeof self !== 'undefined' ? typeof self.jsyaml : 'N/A'
      };
      this.log(`jsyaml not available. Debug: ${JSON.stringify(debugInfo)}`, 'error');
      return null;
    } catch (error) {
      this.log(`YAML parsing error: ${error.message}`, 'error');
      return null;
    }
  }
  
  /**
   * Load YAML configuration and parse packet schema
   */
  async loadYAMLConfig(path) {
    try {
      // Wait for jsyaml to load if scripts are loading asynchronously
      // js-yaml.min.js exposes jsyaml globally, but scripts load async
      if (typeof jsyaml === 'undefined' && typeof window !== 'undefined') {
        // Check if js-yaml script is in the DOM
        const jsyamlScript = document.querySelector('script[src*="js-yaml"], script[src*="jsyaml"]');
        if (jsyamlScript) {
          // Script is in DOM but might not be loaded yet - wait for it
          this.log('js-yaml script found in DOM, waiting for it to load...', 'info');
          let attempts = 0;
          while (attempts < 50 && typeof jsyaml === 'undefined') {
            // Check all possible scopes
            if (typeof window.jsyaml !== 'undefined' || 
                typeof globalThis !== 'undefined' && typeof globalThis.jsyaml !== 'undefined' ||
                typeof self !== 'undefined' && typeof self.jsyaml !== 'undefined') {
              break;
            }
            await this.delay(100);
            attempts++;
          }
          if (typeof jsyaml !== 'undefined' || 
              (typeof window !== 'undefined' && typeof window.jsyaml !== 'undefined') ||
              (typeof globalThis !== 'undefined' && typeof globalThis.jsyaml !== 'undefined')) {
            this.log('jsyaml loaded after waiting', 'info');
          } else {
            this.log('jsyaml still not available after waiting 5 seconds, will use basic parser', 'warning');
          }
        } else {
          // Script not in DOM - list all script tags for debugging
          if (typeof document !== 'undefined') {
            const allScripts = Array.from(document.querySelectorAll('script[src]')).map(s => s.src);
            this.log(`js-yaml script not found in DOM. Available scripts: ${allScripts.join(', ')}`, 'info');
          } else {
            this.log('js-yaml script not found in DOM (document not available), will use basic parser', 'info');
          }
        }
      }
      
      const response = await fetch(path);
      if (response.ok) {
        const text = await response.text();
        this.configYAML = text;
        
        // Parse packet types from YAML
        const packetTypes = this.parseYAMLBasic(text);
        if (packetTypes) {
          this.packetSchema = packetTypes;
          
          // Calculate and cache packet sizes and offsets
          for (const [packetIdStr, packetDef] of Object.entries(packetTypes)) {
            const packetId = parseInt(packetIdStr, 10);
            if (isNaN(packetId)) {
              this.log(`Skipping invalid packet ID: ${packetIdStr}`, 'warning');
              continue;
            }
            const size = this.calculatePacketSize(packetDef);
            if (size !== null) {
              this.packetSizes[packetId] = size;
            }
            this.packetFieldOffsets[packetId] = this.calculateFieldOffsets(packetDef);
          }
          
          this.log(`YAML config loaded: ${Object.keys(packetTypes).length} packet types, ${Object.keys(this.packetSizes).length} with fixed sizes`, 'info');
          this.log(`Loaded packet IDs (hex): ${Object.keys(this.packetSizes).map(k => '0x' + parseInt(k).toString(16)).join(', ')}`, 'info');
        } else {
          this.log('YAML config loaded but packet_types could not be parsed', 'warning');
        }
      } else {
        this.log(`Could not load YAML config: HTTP ${response.status}`, 'warning');
      }
    } catch (error) {
      this.log(`Could not load YAML config: ${error.message}`, 'warning');
    }
  }
  
  /**
   * Logging helper
   */
  log(message, type = 'info') {
    if (this.onLog) {
      this.onLog(message, type);
    } else {
      console.log(`[BLE ${type.toUpperCase()}] ${message}`);
    }
  }
  
  /**
   * Status update helper
   */
  setStatus(message, isConnected = false) {
    this.isConnected = isConnected;
    if (this.onStatusChange) {
      this.onStatusChange(message, isConnected);
    }
  }
  
  /**
   * Bluefy's BLE engine is the only practical Web Bluetooth on iOS (mobile
   * Safari has none, so it never reaches this code). It matches name and
   * manufacturer-data filters against our advertising packets, but not
   * service-UUID-only filters (ESP32 drops the 128-bit UUID from the 31-byte
   * primary packet), so its requestDevice attempts are built specially.
   */
  usesBluefyBleEngine() {
    return !!(typeof window !== 'undefined'
      && window.OpenDisplayBrowser
      && window.OpenDisplayBrowser.isBluefy()
      && window.OpenDisplayBrowser.isWebBluetoothSupported());
  }

  // Back-compat aliases for the previous names.
  usesUnfilteredBleScan() {
    return this.usesBluefyBleEngine();
  }

  usesWebKitBleRequestDeviceWorkaround() {
    return this.usesBluefyBleEngine();
  }

  buildRequestDeviceOptionAttempts(prefix) {
    return this._baseRequestDeviceOptionAttempts(prefix);
  }

  _baseRequestDeviceOptionAttempts(prefix) {
    const prefixes = prefix.split(',').map(p => p.trim()).filter(p => p);
    const effectivePrefixes = prefixes.length ? prefixes : ['OD'];
    const nameFilters = effectivePrefixes.map(p => ({ namePrefix: p }));
    const serviceUuid = this.serviceUUID;
    const mfgFilter = {
      manufacturerData: [{ companyIdentifier: OPENDISPLAY_MSD_COMPANY_ID }]
    };
    const serviceFilter = { services: [serviceUuid] };
    // Web Bluetooth ORs separate filter objects. MSD/service-only entries match
    // every OpenDisplay device, so a specific name prefix must not share the
    // filters array with them — only the default "OD" scan uses broad OR discovery.
    const isBroadDiscovery =
      effectivePrefixes.length === 1 && effectivePrefixes[0] === 'OD';

    if (this.usesBluefyBleEngine()) {
      // A device MUST match the (user-configurable, default "OD") name prefix —
      // Bluefy matches namePrefix against the advertised Complete Local Name.
      // We deliberately do NOT OR in the manufacturer-id / service filters here:
      // those match every OpenDisplay device and would defeat a specific prefix,
      // putting unrelated displays back in the chooser. optionalServices is
      // required in every attempt or getPrimaryService() rejects with a
      // SecurityError right after selection.
      return [
        {
          optionalServices: [serviceUuid],
          filters: nameFilters
        },
        {
          // Escape hatch: only reached if Bluefy rejects the filter set
          // outright (validation/not-supported), never on an empty chooser.
          acceptAllDevices: true,
          optionalServices: [serviceUuid]
        }
      ];
    }

    if (isBroadDiscovery) {
      return [
        {
          optionalServices: [serviceUuid],
          filters: [mfgFilter, serviceFilter, ...nameFilters]
        },
        {
          // Fallback: some older Chromium builds reject a manufacturerData filter
          // with a "payload ... parse" error. Retry with name/service-only filters.
          optionalServices: [serviceUuid],
          filters: [serviceFilter, ...nameFilters]
        }
      ];
    }

    return [
      {
        optionalServices: [serviceUuid],
        filters: nameFilters
      },
      {
        // AND service + name within each filter (still OR across comma-separated prefixes).
        optionalServices: [serviceUuid],
        filters: nameFilters.map(nf => ({ ...serviceFilter, ...nf }))
      }
    ];
  }

  isRequestDevicePayloadError(error) {
    const msg = (error && error.message) ? error.message.toLowerCase() : '';
    return msg.includes('payload') && msg.includes('pars');
  }

  // A rejection from requestDevice() caused by the *options* (an unsupported or
  // malformed filter), not by the user or the scan. These are thrown during
  // option validation — before the chooser opens and before the user gesture is
  // consumed — so it is safe to advance to a simpler fallback attempt. A user
  // cancel / empty chooser is NotFoundError/AbortError and must NOT match here,
  // or we would re-prompt (and burn the gesture) in a loop.
  isRequestDeviceOptionsError(error) {
    if (!error) return false;
    if (error.name === 'TypeError' || error.name === 'NotSupportedError') return true;
    const msg = (error.message || '').toLowerCase();
    return msg.includes('filter') || msg.includes('not supported') || msg.includes('manufacturerdata');
  }

  async requestBleDevice(prefix) {
    const attempts = this.buildRequestDeviceOptionAttempts(prefix);
    let lastError = null;
    for (let i = 0; i < attempts.length; i++) {
      const deviceOptions = attempts[i];
      try {
        this.log(
          `Requesting device (attempt ${i + 1}/${attempts.length}): ${JSON.stringify(deviceOptions)}`,
          'info'
        );
        return await navigator.bluetooth.requestDevice(deviceOptions);
      } catch (error) {
        lastError = error;
        const canRetry = this.isRequestDevicePayloadError(error) || this.isRequestDeviceOptionsError(error);
        if (!canRetry || i === attempts.length - 1) {
          throw error;
        }
        this.log(`requestDevice attempt ${i + 1} failed (${error.message}), retrying...`, 'warning');
      }
    }
    throw lastError || new Error('Bluetooth device request failed');
  }

  /**
   * Request device and connect
   *
   * @param {string|null} deviceNamePrefix - name filter for the chooser
   * @param {object} [options]
   * @param {boolean} [options.useCachedDevice] - reconnect to the previously
   *   selected device via device.gatt.connect() instead of opening a new
   *   chooser. requestDevice() needs a live user gesture (and is blocked off the
   *   experimental flag), so this cached path is the only reliable way to
   *   reconnect after a device reboot — and it is iOS/Bluefy-safe.
   */
  async connect(deviceNamePrefix = null, options = {}) {
    if (this.isConnected && this.device && this.device.gatt && this.device.gatt.connected) {
      this.log('Already connected', 'info');
      return true;
    }

    // No display is taken back any more, also not by a previous object of this page.
    if (pageUse.ble) pageUse.ble.autoReconnectEnabled = false;
    pageUse.ble = pageUse.again = null;

    // Gesture-free reconnect to the device the user already chose.
    if (options.useCachedDevice && this.device) {
      try {
        this.log('Reconnecting to previously selected device...', 'info');
        this.autoReconnectEnabled = true;
        // addEventListener with the same bound reference is a no-op if already
        // attached, so this is safe whether or not disconnect() removed it.
        this.device.addEventListener('gattserverdisconnected', this._onDisconnect);
        return await this.connectToGATT();
      } catch (error) {
        this.handleError(error);
        throw error;
      }
    }

    const prefix = deviceNamePrefix || this.deviceNamePrefix;
    if (!prefix) {
      throw new Error('Device name prefix required');
    }

    try {
      // The choice replaces the previous display: stop reconnecting to it before the list opens,
      // and forget what it shows and what it measured.
      this.autoReconnectEnabled = false;
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
      this.reconnectAttempts = 0;
      this.device?.removeEventListener('gattserverdisconnected', this._onDisconnect);
      this.resetPartialState();
      this.lastPanelTempC = null;
      this.setStatus('Requesting device...', false);

      this.device = await this.requestBleDevice(prefix);
      if (this.encryptionSession.masterKeyFor !== this.device.id) this.encryptionSession.masterKey = null;
      this.autoReconnectEnabled = true;
      this.log(`Found: ${this.device.name || 'Unknown device'} (${this.device.id})`, 'success');
      this.setStatus(`Found ${this.device.name || 'device'}`, false);

      this.device.addEventListener('gattserverdisconnected', this._onDisconnect);

      return await this.connectToGATT();
    } catch (error) {
      if (error.name === 'NotFoundError' || error.name === 'AbortError') {
        this.log('No device selected/found', 'error');
        this.setStatus('No device selected', false);
        throw new Error('Device selection cancelled or not found');
      }
      if (error.name === 'SecurityError') {
        // A SecurityError here almost always means requestDevice() was called
        // without a live user gesture (e.g. from a timer or after an await).
        // Without a message this just looks like nothing happened.
        this.log('Bluetooth chooser was blocked — tap Connect to select a device.', 'error');
        this.setStatus('Tap Connect to choose a device', false);
      }
      this.handleError(error);
      throw error;
    }
  }
  
  /**
   * Check if encryption is established on the GATT server
   */
  async checkEncryptionStatus() {
    if (!this.gattServer) {
      return false;
    }
    
    try {
      // Try to read a characteristic property to check if encryption is established
      // If encryption is required but not established, this will fail
      if (this.service && this.characteristic) {
        // Characteristic already obtained, encryption should be established
        return true;
      }
      
      // If we don't have the service yet, we can't check encryption
      // Return true to proceed (encryption will be checked when accessing characteristic)
      return true;
    } catch (error) {
      this.log(`Encryption check failed: ${error.name} - ${error.message}`, 'warning');
      return false;
    }
  }
  
  /**
   * Enable notifications with retry logic
   * Some devices need time for encryption to fully establish before CCCD can be written
   */
  async enableNotificationsWithRetry(maxRetries = 5, delayMs = 400, check = null) {
    let lastError = null;
    
    for (let i = 0; i < maxRetries; i++) {
      check?.();
      try {
        await this.characteristic.startNotifications();
        if (i > 0) {
          this.log(`Notifications enabled after ${i + 1} attempt(s)`, 'success');
        }
        return;
      } catch (error) {
        lastError = error;
        const isRetryableError = error.name === 'NotSupportedError' ||
                                error.name === 'NetworkError' ||
                                error.name === 'SecurityError' ||
                                error.message.toLowerCase().includes('gatt') ||
                                error.message.toLowerCase().includes('unknown') ||
                                error.message.toLowerCase().includes('not supported');
        
        if (isRetryableError && i < maxRetries - 1) {
          this.log(`Retrying notification enable (attempt ${i + 1}/${maxRetries}): ${error.message}`, 'info');
          await new Promise(resolve => setTimeout(resolve, delayMs));
          continue;
        } else {
          // Not a retryable error or max retries reached
          throw error;
        }
      }
    }
    
    // If we get here, all retries failed
    throw lastError || new Error('Failed to enable notifications after retries');
  }
  
  /**
   * Wait for encryption to be established with retries
   * Attempts to get the characteristic, which will trigger encryption if needed
   */
  async waitForEncryptionAndGetCharacteristic(maxRetries = 5, delayMs = 400, check = null) {
    let lastError = null;
    
    for (let i = 0; i < maxRetries; i++) {
      check?.();
      try {
        // Try to get characteristic (this will trigger encryption if needed)
        const char = await this.service.getCharacteristic(this.characteristicUUID);
        if (char) {
          if (i > 0) {
            this.log(`Encryption established after ${i + 1} attempt(s)`, 'success');
          } else {
            this.log('Characteristic accessible (encryption ready)', 'info');
          }
          return char;
        }
      } catch (error) {
        lastError = error;
        const isSecurityError = error.name === 'SecurityError' || 
                               error.name === 'NetworkError' ||
                               error.message.toLowerCase().includes('encrypt') || 
                               error.message.toLowerCase().includes('security') ||
                               error.message.toLowerCase().includes('not authorized') ||
                               error.message.toLowerCase().includes('insufficient encryption');
        
        if (isSecurityError && i < maxRetries - 1) {
          this.log(`Waiting for encryption (attempt ${i + 1}/${maxRetries}): ${error.message}`, 'info');
          await new Promise(resolve => setTimeout(resolve, delayMs));
          continue;
        } else {
          // Not a security error or max retries reached
          throw error;
        }
      }
    }
    
    // If we get here, all retries failed
    throw lastError || new Error('Failed to establish encryption after retries');
  }
  
  /**
   * Connect to GATT server
   */
  async connectToGATT(selection = null) {
    if (!this.device) {
      throw new Error('No device selected');
    }

    // Fully set up already — nothing to do.
    if (this.isConnected && this.characteristic && this.device.gatt && this.device.gatt.connected) {
      this.log('Already connected', 'info');
      return true;
    }

    // Coalesce concurrent connectToGATT calls for one device (stacked reconnect timers / listeners).
    if (this._gattConnecting && this._gattAttempt.device === this.device) {
      if (selection) throw new Error('Connection in progress');
      this.log('GATT connect already in progress', 'info');
      return this._gattConnecting;
    }

    const connecting = this._doConnectToGATT(selection).finally(() => {
      if (this._gattConnecting === connecting) this._gattConnecting = null;
    });
    this._gattConnecting = connecting;
    return connecting;
  }

  /** What a step of connecting resolves to, or an error with advice once the browser took longer than ms. */
  static unlessStuck(step, ms) {
    const error = new Error('The browser did not get through to the display. Make sure it is on and nearby, '
      + 'and close other tabs that use it. If that does not help, restart the browser.');
    Object.assign(error, { code: 'browser_stuck', tbFriendly: true });   // the Toolbox shows it as it is
    let timer;
    const limit = new Promise((_, reject) => { timer = setTimeout(() => reject(error), ms); });
    return Promise.race([step, limit]).finally(() => clearTimeout(timer));
  }

  /**
   * @returns {Promise<boolean>} false when another device or disconnect() took over meanwhile, or
   *   the link dropped before the display answered
   */
  async _doConnectToGATT(selection) {
    const device = this.device;
    this._firstAnswer?.stop();   // an attempt with another device may still wait for its answer
    const own = this._gattAttempt = { device };
    const generation = this._storeConnection;
    // A pending gatt.connect() can't be aborted: it may answer long after the user moved on.
    const superseded = () => this._gattAttempt !== own || !this.autoReconnectEnabled;
    // Nobody waits for this link any more: cancel or close it, without telling the page, which may use
    // another display by now. Not if a newer attempt with the same display is under way or connected.
    const letGo = () => {
      const newer = this._gattAttempt !== own && this._gattAttempt.device.id === device.id;
      if (newer && (this._gattConnecting || this.isConnected)) return;
      device.removeEventListener('gattserverdisconnected', this._onDisconnect);
      try { device.gatt.disconnect(); } catch (_) { /* nothing to close */ }
    };
    const check = () => {
      if (!selection) {
        if (superseded()) throw new Error('Connection changed');
        return;
      }
      if (this.device !== device || generation !== this._storeConnection) selection.cancel('Connection changed');
      selection.check();
    };
    const connect = async () => {
      check();
      const link = device.gatt.connect();
      const server = await OpenDisplayBLE.unlessStuck(link, GATT_CONNECT_TIMEOUT_MS).catch(error => {
        if (error.code === 'browser_stuck') {
          letGo();
          link.then(letGo, () => {});   // a browser that cannot cancel it may still open it
        }
        throw error;
      });
      check();
      return server;
    };
    try {
      if (selection) check();
      else device.addEventListener('gattserverdisconnected', this._onDisconnect);   // letGo() removes it
      this.autoReconnectEnabled = !selection;
      this.keyDeclined = false;

      // Browser may still hold an open GATT link while our app state was reset
      // (failed service discovery, mid-reconnect race, etc.). Reuse it and finish
      // setup — do not early-return or isConnected stays false and commands fail.
      if (this.device.gatt && this.device.gatt.connected) {
        this.log('GATT already open; finishing service setup...', 'info');
        this.gattServer = this.device.gatt;
      } else {
        this.log(`Connecting to GATT Server on: ${this.device.name || this.device.id}...`, 'info');
        this.setStatus('Connecting...', false);
        this.gattServer = await connect();
        this.log('GATT Server connected', 'success');
      }

      this.log(`GATT Server state: connected=${this.gattServer.connected}`, 'info');

      // A STALE GATT CACHE LOOKS EXACTLY LIKE A MISSING SERVICE. Chrome caches a
      // device's service list, and a device that has been through an OTA has
      // exposed a DIFFERENT database in the meantime (AppLoader publishes the OTA
      // service, not the application one). The GATT connect then succeeds and
      // getPrimaryService rejects with NotFoundError for a service the device is
      // in fact advertising -- verified with a fresh enumeration.
      //
      // Disconnecting drops Chrome's cached attribute table for the device, so a
      // reconnect re-discovers. Bounded, because a genuinely absent service must
      // still fail rather than loop.
      this.service = null;
      let stuckBefore = false;   // a search that gets stuck is tried once more, on top of the three
      for (let attempt = 1; attempt <= 3 && !this.service; attempt++) {
        try {
          check();
          const service = await OpenDisplayBLE.unlessStuck(
            this.gattServer.getPrimaryService(this.serviceUUID), GATT_SERVICES_TIMEOUT_MS);
          check();
          this.service = service;
        } catch (svcError) {
          check();
          const stuck = svcError.code === 'browser_stuck';
          if (!stuck && (svcError.name !== 'NotFoundError' || attempt === 3)) {
            if (svcError.name === 'NotFoundError') {
              this.log(
                `Service ${bluetoothUuidShortLabel(this.serviceUUID)} not found after `
                + `${attempt} attempts. If this device was recently updated, the browser `
                + `is probably holding a stale GATT cache: forget it in `
                + `chrome://bluetooth-internals (or your OS Bluetooth settings) and `
                + `reconnect.`, 'error');
            }
            throw svcError;
          }
          this.log(stuck
            ? 'The browser does not finish looking for the services; closing the link...'
            : `Service not found (attempt ${attempt}/3) -- likely a stale GATT cache; `
            + `reconnecting to force re-discovery...`, 'warning');
          // Our own disconnect: handleDisconnect must not reset state or schedule a reconnect
          // that would race this one.
          this._gattRetrying = own;
          try {
            try { this.device.gatt.disconnect(); } catch (_) { /* already gone */ }
            await new Promise(r => setTimeout(r, 600));
            if (stuck && stuckBefore) throw svcError;
            this.gattServer = await connect();
            if (stuck) { stuckBefore = true; attempt--; }
          } finally {
            this._gattRetrying = null;
          }
        }
      }
      this.log(`Service ${bluetoothUuidShortLabel(this.serviceUUID)} found`, 'success');

      this.log('Accessing characteristic (encryption will be established if needed)...', 'info');
      try {
        const characteristic = await this.waitForEncryptionAndGetCharacteristic(5, 400, check);
        check();
        this.characteristic = characteristic;
        this.log(`Characteristic ${bluetoothUuidShortLabel(this.characteristicUUID)} found`, 'success');
      } catch (charError) {
        this.log(`Failed to get characteristic: ${charError.name} - ${charError.message}`, 'error');
        this.log(`Error details: code=${charError.code}, stack=${charError.stack}`, 'error');
        throw charError;
      }

      this.log('Waiting for encryption to stabilize...', 'info');
      await new Promise(resolve => setTimeout(resolve, 800));

      try {
        await this.enableNotificationsWithRetry(5, 400, check);
        check();
        // Remove first so a reconnect against Chrome's cached characteristic
        // object doesn't stack a second listener (which would process every
        // notification twice). No-op the first time / on a fresh characteristic.
        this.characteristic.removeEventListener('characteristicvaluechanged', this._onNotification);
        this.characteristic.addEventListener('characteristicvaluechanged', this._onNotification);
        this.log('Notifications started', 'success');
      } catch (notifyError) {
        check();
        this.log(`Failed to start notifications: ${notifyError.name} - ${notifyError.message}`, 'error');
        this.log(`Error details: code=${notifyError.code}, stack=${notifyError.stack}`, 'error');

        this.log(`Characteristic properties: ${JSON.stringify(this.characteristic.properties || {})}`, 'error');
        try {
          const descriptors = await this.characteristic.getDescriptors();
          this.log(`Available descriptors: ${descriptors.length}`, 'error');
          for (const desc of descriptors) {
            this.log(`  Descriptor UUID: ${desc.uuid}`, 'error');
          }
        } catch (descError) {
          this.log(`Could not get descriptors: ${descError.message}`, 'error');
        }

        throw notifyError;
      }

      // Let SoftDevice / Chrome finish link-param negotiation before the first write.
      await this.delay(500);

      check();
      this.isConnected = true;
      this.reconnectAttempts = 0;
      this.setStatus('Connected', true);

      await this.untilAnswering();
      check();

      // The explicit claim selection owns everything from here on, and all setup callbacks.
      if (selection) return true;
      // The link dropped meanwhile: handleDisconnect() told the page and reconnects.
      if (!this.isConnected) return false;

      // BLE link drop invalidates the device-side crypto session. If we still have
      // a master key from before the disconnect, re-handshake before onConnect so
      // callers don't send with a stale session (or skip auth because authenticated
      // was still true).
      if (!this.sec2Link && this.encryptionSession.masterKey && !this.encryptionSession.authenticated) {
        try {
          this.log('Re-establishing encryption session...', 'info');
          await this.authenticate();
        } catch (authError) {
          this.log(
            `Re-authentication after reconnect failed: ${authError.message}`,
            'warning'
          );
        }
      }

      // Pages without their own SEC2 flow (sec2-page.js: designer, BLE Tester, battery) open a
      // session here, before onConnect, so a claimed 3.x device is never sent the v1 login.
      if (typeof OpenDisplayBLE.secureOnConnect === 'function') {
        try { this.sec2Result = await OpenDisplayBLE.secureOnConnect(this); } catch (e) {
          this.sec2Result = 'failed';
          this.log('Security: ' + (e && e.message ? e.message : e), 'error');
        }
      }

      check();
      if (this.onConnect) {
        this.onConnect();
      }

      return true;
    } catch (error) {
      if (!selection && superseded()) {
        letGo();
        return false;
      }
      if (selection) {
        // Cancel can precede physical connection. Drain this attempt before another
        // attempt may reuse the browser's cached GATT handle.
        if (device.gatt.connected) device.gatt.disconnect();
        check();
      }
      this.handleError(error);
      throw error;
    }
  }
  
  /**
   * Wait until the display answers. While it redraws its panel (about 30 s on a colour panel) it
   * takes commands but answers none of them, and afterwards it answers them all in order. A page
   * that goes on asking meanwhile takes the silence for old firmware or a broken display, and the
   * late answers then meet its next commands. So ask for the firmware version, which needs no
   * login, and wait for that one answer. Firmware from before November 2025 does not know this
   * command, but every firmware answers a config read, if only with a refusal.
   * Some firmware answers the version while it draws. Inside a secure session that shows: it
   * refuses the other commands as busy, so ask one of them until it is taken.
   * Also resolves when the link drops or no answer ever comes: the page's own limits apply then.
   * Call it only while no other command is waiting for its answer.
   * @returns {Promise<void>}
   */
  untilAnswering() {
    if (!this.isConnected) return Promise.resolve();
    const device = this.device;
    if (this._firstAnswer?.device === device) return this._firstAnswer.promise;
    this._firstAnswer?.stop();
    const answers = [];
    let wake = null, stopped = false;
    const own = this._firstAnswer = {
      device,
      takes: [0x43, 0x40],
      take: bytes => { answers.push(Uint8Array.from(bytes)); wake?.(); },
      stop: () => { stopped = true; wake?.(); }
    };
    /** The next answer, or null after ms or once stopped. */
    const next = ms => new Promise(resolve => {
      const timer = setTimeout(() => wake?.(), ms);
      wake = () => { clearTimeout(timer); wake = null; resolve(answers.shift() || null); };
      if (answers.length || stopped) wake();
    });
    const ask = command => this.writeCommandValue(Uint8Array.of(0x00, command));
    /** It dropped the questions: ask for the version until it answers. */
    const askAgain = async () => {
      for (let left = DIRECT_WRITE_REFRESH_TIMEOUT_MS; left > 0 && !stopped; left -= FIRST_ANSWER_TIMEOUT_MS) {
        await ask(0x43);
        if (await next(FIRST_ANSWER_TIMEOUT_MS)) return;
      }
    };
    const work = async () => {
      await ask(0x43);
      let answer = await next(FIRST_ANSWER_TIMEOUT_MS);
      // Firmware with an open secure session knows 0x0043, and would refuse an unsealed 0x0040.
      const askConfig = !this.sec2Link?.session?.hasSession;
      if (answer && !askConfig) await this._untilNotBusy(() => stopped);
      if (answer || stopped) return;
      if (askConfig) {
        await ask(0x40);
        answer = await next(FIRST_ANSWER_TIMEOUT_MS / 2);
      }
      if (!answer && !stopped) {
        const why = 'The display does not answer yet. It is probably redrawing, which can take a minute.';
        this.log(why, 'info');
        this.setStatus(why, true);
        // After a claim, BG22 and Telink firmware puts its picture back and drops what a new
        // connection asks meanwhile, except the security status. That answer then comes first.
        if (askConfig) {
          own.takes.push(0x54);
          await ask(0x54);
        }
        answer = await next(DIRECT_WRITE_REFRESH_TIMEOUT_MS);
        const dropped = answer?.[1] === 0x54;
        if (dropped) await askAgain();
        if (!stopped) this.setStatus('Connected', true);
        if (dropped) return;
      }
      if (!askConfig) {
        if (answer) await this._untilNotBusy(() => stopped);
        return;
      }
      // Nobody uses this config, but its last chunk must be in before the page asks anything.
      let owed = own.takes.includes(0x54);                      // the security status is still to come
      for (let left = 0; answer; answer = await next(CONFIG_READ_CHUNK_TIMEOUT_MS)) {
        if (answer[1] === 0x54) owed = false;
        if (answer[1] !== 0x40) continue;                       // the version, answered late
        if (answer[0] !== 0x00 || answer.length < 5) break;    // refused, or none stored
        if (answer[2] === 0 && answer[3] === 0) left = (answer[4] | (answer[5] << 8)) - (answer.length - 6);
        else left -= answer.length - 4;
        if (left <= 0) break;
      }
      // It was asked last. Firmware before 3.0 does not know it.
      if (answer && owed) await next(FIRST_ANSWER_TIMEOUT_MS / 2);
    };
    device.addEventListener('gattserverdisconnected', own.stop);
    own.promise = work()
      .catch(e => this.log(`Could not ask the display: ${e && e.message}`, 'warning'))
      .finally(() => {
        device.removeEventListener('gattserverdisconnected', own.stop);
        if (this._firstAnswer === own) this._firstAnswer = null;
      });
    return own.promise;
  }

  /** Inside a secure session: wait while the display refuses commands because it is redrawing. */
  async _untilNotBusy(stopped) {
    let tries = 0;
    while (!stopped() && tries <= BUSY_RETRIES && OpenDisplayBLE.isBusyReply(await this.readActionInfo())) {
      if (!tries++) this._sayRedrawing();
      await new Promise(resolve => setTimeout(resolve, BUSY_RETRY_MS));
    }
    if (tries && this.isConnected && !stopped()) this.setStatus('Connected', true);
  }
  _sayRedrawing() {
    const why = 'The display is still redrawing, which can take a minute.';
    this.log(why, 'info');
    this.setStatus(why, true);
  }
  /** FF xx 0C: the display takes no command now, because it is redrawing after a claim. */
  static isBusyReply(bytes) {
    return !!bytes && bytes.length === 3 && bytes[0] === 0xFF && bytes[2] === 0x0C;
  }

  /**
   * Disconnect from device
   */
  async disconnect() {
    this._storeConnection = {};
    this._stores?.invalidate();
    // User initiated disconnect; don't attempt auto-reconnect from the ensuing
    // gattserverdisconnected event.
    this.autoReconnectEnabled = false;
    pageUse.again = null;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    
    if (this.device && this.device.removeEventListener) {
      this.device.removeEventListener('gattserverdisconnected', this._onDisconnect);
    }
    
    if (this.device && this.device.gatt && this.device.gatt.connected) {
      try {
        await this.device.gatt.disconnect();
      } catch (error) {
        this.log(`Error during disconnect: ${error.message}`, 'warning');
      }
    }
    
    this.resetState();
    this.setStatus('Disconnected', false);
    
    if (this.onDisconnect) {
      this.onDisconnect();
    }
  }
  
  /**
   * Handle disconnection event
   */
  handleDisconnect() {
    if (this._gattRetrying && this._gattRetrying === this._gattAttempt) return;   // the stale-GATT retry in _doConnectToGATT disconnected on purpose
    this.log('Device disconnected', 'warning');
    // An upload was under way: somebody waits for it, also without touching the page.
    const uploading = !!this._stores?.pending || [this.directWriteState, this.pipeWriteState,
      this.configWriteState, this.dfuState].some(s => s?.active);
    // The user did not unlock the display: connecting again would only ask for its key again.
    const locked = this.keyDeclined && !this._linkSealed();
    // SEC2: a disconnect right after refusals is the device closing the link on us.
    if (this.sec2Link && this.sec2Link.session.feSeen > 0 && !this.sec2Link.session.hasSession) {
      this._onSec2Error(this.sec2Link.session.notAuthorisedError(null), { fatal: true });
    }
    this.resetState();
    this.setStatus('Disconnected', false);

    if (this.onDisconnect) {
      this.onDisconnect();
    }

    // Attempt reconnection unless explicitly disabled by user disconnect
    if (this.autoReconnectEnabled && !locked && this.device && this.reconnectAttempts < this.maxReconnectAttempts) {
      // A failed attempt (the display still restarting) schedules the next one, up to the cap.
      const attempt = () => {
        this.reconnectAttempts++;
        const delay = this.reconnectDelay * this.reconnectAttempts;
        this.log(`Connection lost. Retrying (${this.reconnectAttempts}/${this.maxReconnectAttempts}) in ${delay}ms...`, 'info');
        this.setStatus(`Reconnecting ${this.reconnectAttempts}/${this.maxReconnectAttempts}...`, false);
        if (this.reconnectTimer) {
          clearTimeout(this.reconnectTimer);
          this.reconnectTimer = null;
        }
        this.reconnectTimer = setTimeout(async () => {
          this.reconnectTimer = null;
          await this.choosing?.catch(() => {});   // the list of a claim is open: leave the display alone until it closes
          // A claim selection took over the link; it owns its own retries and the device.
          if (!this.autoReconnectEnabled) return;
          this.connectToGATT().catch(error => {
            if (this.isConnected || !this.autoReconnectEnabled) return;
            if (this.device && this.reconnectAttempts < this.maxReconnectAttempts) { attempt(); return; }
            this.log('Reconnection failed after max attempts', 'error');
            if (error.code !== 'browser_stuck') this.setStatus('Connection failed', false);   // else its advice stays
            this.device = null;
          });
        }, delay);
      };
      // Displays end a link that nobody uses, so that others can reach them and they can sleep. A
      // page that nobody uses must not take the display back at once: it waits until somebody returns.
      if (!uploading && Date.now() - pageUse.at > PAGE_UNUSED_MS) {
        const waiting = 'Disconnected while this page was not in use. It connects again when you use it.';
        this.log(waiting, 'info');
        this.setStatus(waiting, false);
        pageUse.ble = this;
        pageUse.again = attempt;
      } else {
        attempt();
      }
    } else {
      if (this.reconnectAttempts >= this.maxReconnectAttempts) {
        this.log('Max reconnection attempts reached', 'error');
        this.setStatus('Connection failed', false);
      }
      this.device = null;
    }
  }
  
  /**
   * Drop the active crypto session. The device clears its session on BLE
   * disconnect; keeping authenticated/sessionKey here makes the client encrypt
   * with a dead session (or skip re-auth) after reconnect.
   * @param {boolean} [keepMasterKey=true] - retain PSK so reconnect can re-auth
   *   without prompting again
   */
  invalidateEncryptionSession(keepMasterKey = true) {
    const masterKey = keepMasterKey ? this.encryptionSession.masterKey : null;
    const authAttempts = this.encryptionSession.authAttempts;
    const lastAuthTime = this.encryptionSession.lastAuthTime;
    this.encryptionSession.authenticated = false;
    this.encryptionSession.masterKey = masterKey;
    this.encryptionSession.sessionKey = null;
    this.encryptionSession.sessionId = null;
    this.encryptionSession.nonceCounter = 0;
    this.encryptionSession.lastSeenCounter = 0;
    this.encryptionSession.replayWindow.fill(0);
    this.encryptionSession.sessionStartTime = 0;
    this.encryptionSession.lastActivity = 0;
    this.encryptionSession.integrityFailures = 0;
    this.encryptionSession.clientNonce = null;
    this.encryptionSession.serverNonce = null;
    this.encryptionSession.pendingServerNonce = null;
    this.encryptionSession.serverNonceTime = 0;
    this.encryptionSession.deviceId = null;
    this.encryptionSession.authAttempts = authAttempts;
    this.encryptionSession.lastAuthTime = lastAuthTime;
  }

  /**
   * Reset internal state
   */
  resetState() {
    this._firstAnswer?.stop();
    this._storeConnection = {};
    this._stores?.invalidate();
    clearTimeout(this.identState.timer);
    this.identState.active = false;
    this.identState.resolve?.(null);
    this.identState.resolve = null;
    this._identPending = null;
    this.gattServer = null;
    this.service = null;
    this.characteristic = null;
    this.isConnected = false;
    // Abort any in-flight built-in operation (must run before we clear the
    // configReadState fields below, since it inspects .active to settle callbacks).
    this.abortInFlightOperations(new Error('Disconnected'));
    this.configReadState.active = false;
    this.configReadState.chunks = {};
    this.configReadState.receivedLength = 0;
    this.configReadState.totalLength = 0;
    // The pipe-write probe is per-connection: a device that ignored 0x0080 (or a
    // reconnect to pipe-capable firmware) must be re-probed on the next transfer.
    this.pipeProbe = { probed: false, supported: false };
    this.pipePartialSupported = null;
    this.partialUnavailable = false;
    this.invalidateEncryptionSession(true);
    // SEC2 (ble-sec2.js): the session dies with the link; keys and the pin stay.
    if (this.sec2Link) this.sec2Link.onDisconnect();
  }

  /**
   * Attach a SEC2 link (ble-sec2.js) for this device. From now on commands are sealed by it
   * inside a session and the v1 encryption layer is never used for this connection.
   */
  attachSec2(link) {
    if (this.sec2Link !== link) this._stores?.invalidate();
    this.sec2Link = link || null;
    if (link) this.invalidateEncryptionSession(false);
  }
  /** A refusal that must end what is in flight at once (oversize, session gone, ...). */
  _onSec2Error(err, { fatal } = {}) {
    this.log('SEC2: ' + err.message, fatal ? 'error' : 'warning');
    if (err.code === 'session_gone') this._resendInNewSession(err);
    if (fatal) this.abortInFlightOperations(err);
    if (this.onSec2Error) this.onSec2Error(err, { fatal });
  }
  /**
   * SEC2: must a login come first? The display ends a session a fixed time after the login (one hour
   * by default), however busy the link is. Not while a transfer runs or a sealed reply is awaited: a
   * new session would break that off. So ask before a reply timer starts.
   */
  _loginDue(cmd = null) {
    return !!this.sec2Link?.loginDue?.(cmd) && !this._stores?.pending && !this.actionInfoRead
      && ![this.directWriteState, this.pipeWriteState, this.dfuState, this.configReadState, this.configWriteState,
        this.commandResponseState].some(s => s?.active);
  }
  /**
   * SEC2: the session ended under an upload. Log in and send the image once more, from its start. That
   * works if the display refused the start itself. With an image half sent it answers every login on
   * this connection with "busy": the upload fails, and the page connects again (Sec2Link.renew()).
   */
  _resendInNewSession(err) {
    const state = this.pipeWriteState || this.directWriteState;
    const prepared = state?.active && (state.legacyPrepared || state.prepared || state.fullFallback);
    if (!prepared || prepared.storeTarget || prepared.resent) return;
    prepared.resent = true;
    prepared.statusMessage = 'Secure connection renewed, sending the image again...';
    this._clearDirectWriteAckTimer();
    this._clearPipeTimer();
    state.active = false;
    this.directWriteState = this.pipeWriteState = null;
    this.sec2Link.renew({ patient: false }).then(
      () => this._startFullUpload(prepared).catch(e => this._abortDirectWrite(e)),
      () => prepared.onComplete?.(false, err));
  }
  /** Data bytes per direct-write frame for the current link (SEC2, v1 or open). */
  _directWriteChunkSize() {
    if (this.sec2Link) return this.sec2Link.directChunk(DIRECT_WRITE_CHUNK_UNENCRYPTED);
    return this.encryptionSession.authenticated ? MAX_ENCRYPTED_PACKET_SIZE - ENCRYPTION_OVERHEAD : DIRECT_WRITE_CHUNK_UNENCRYPTED;
  }
  _linkSealed() { return this.sec2Link ? this.sec2Link.sealed : this.encryptionSession.authenticated; }

  /**
   * Abort every in-flight built-in operation, settling its pending callback with
   * `err` and clearing state so a disconnect mid-transfer surfaces an error
   * instead of hanging silently, and so a later operation starts fresh. Only the
   * config-read state's callback was previously handled here; directWrite/dfu/
   * firmwareVersion were left active with their callbacks never invoked (and a
   * lingering directWriteState.active blocked the next sendCanvasToDisplay).
   */
  abortInFlightOperations(err) {
    this._stores?.abort(err);
    this.actionInfoRead?.finish(null);
    // Config read ("Read Toolbox").
    if (this.configReadState.active) {
      this._clearConfigReadTimer();
      const onComplete = this.configReadState.onComplete;
      this.configReadState.active = false;
      this.configReadState.onComplete = null;
      this.configReadState.onProgress = null;
      if (onComplete) onComplete(null, err);
    }

    // Direct write (canvas/image upload). _abortDirectWrite settles
    // onComplete(false, err) and drops directWriteState so the next
    // sendCanvasToDisplay starts fresh instead of throwing 'already in progress'.
    if (this.directWriteState && this.directWriteState.active) {
      this._abortDirectWrite(err);
    } else {
      this.directWriteState = null;
    }

    // Pipe write (sliding-window canvas/image upload). _abortPipeWrite settles
    // onComplete(false, err) and drops pipeWriteState, mirroring _abortDirectWrite.
    if (this.pipeWriteState && this.pipeWriteState.active) {
      this._abortPipeWrite(err);
    } else {
      this.pipeWriteState = null;
    }

    // DFU firmware upload.
    if (this.dfuState.active) {
      const onError = this.dfuState.onError;
      const onComplete = this.dfuState.onComplete;
      this.resetDFUState();
      this.dfuState.onProgress = null;
      this.dfuState.onComplete = null;
      this.dfuState.onError = null;
      if (onError) onError(err);
      else if (onComplete) onComplete(false, err);
    }

    // Firmware version read.
    if (this.firmwareVersionState.active) {
      const onComplete = this.firmwareVersionState.onComplete;
      this.firmwareVersionState.active = false;
      this.firmwareVersionState.onComplete = null;
      if (onComplete) onComplete(null, err);
    }
  }
  
  get stores() {
    const api = typeof module === 'object' && module.exports ? require('./od-stores.js') : globalThis.OpenDisplayStores;
    if (!this._stores && api) this._stores = new api.StoreClient(this);
    return this._stores;
  }
  /** Another client for the storage of this display (od-slots.js). */
  set stores(client) {
    this._stores?.invalidate();
    this._stores = client;
  }

  sendStoreCommand(cmd, context) {
    return this.sendCommand(cmd, { storeContext: context });
  }

  /**
   * Send command (Uint8Array)
   */
  async sendCommand(cmd, { storeContext = null } = {}) {
    if (!this.characteristic || !this.isConnected) {
      throw new Error('Not connected');
    }
    
    const checkStoreContext = () => {
      if (!this._stores?.sameContext(storeContext) || this.sec2Link?.tapActive > 0) {
        throw new Error('The storage connection or session changed.');
      }
    };
    if (storeContext) checkStoreContext();

    // Check if command should be encrypted
    let commandToSend = cmd;
    if (this.sec2Link) {
      // A storage command belongs to its session: that one stays.
      if (!storeContext && this._loginDue(cmd)) await this.sec2Link.renew();
      else if (this.sec2Link.renewing) {   // a command that needs no login lets a running one finish
        await this.sec2Link.renewing.catch(() => {});
        if (!this.isConnected) throw new Error('Not connected');
      }
      // SEC2: sealed inside a session, size-checked before anything is written.
      commandToSend = await this.sec2Link.outgoing(cmd);
    } else if (this.encryptionSession.authenticated && cmd.length >= 2) {
      const commandId = (cmd[0] << 8) | cmd[1];
      // Don't encrypt authentication and firmware version commands
      if (commandId !== 0x0050 && commandId !== 0x0043 && commandId !== 0x0046) {
        try {
          this.log(`Encrypting command 0x${commandId.toString(16).padStart(4, '0')} (${cmd.length} bytes)`, 'info');
          commandToSend = await this.encryptCommand(cmd);
          this.log(`Encrypted command: ${commandToSend.length} bytes`, 'info');
        } catch (error) {
          this.log(`Encryption failed: ${error.message}`, 'error');
          throw error;
        }
      }
    }
    
    if (storeContext) {
      checkStoreContext();
      return this.writeCommandValue(commandToSend, checkStoreContext);
    }

    let retries = 0;
    while (retries <= this.gattMaxRetries) {
      try {
        await this.writeCommandValue(commandToSend);
        return;
      } catch (error) {
        // SEC2: after the device refused commands that need a key it closes the link, and the
        // write error can come before the disconnect event. Report that, not a GATT error.
        if (this.sec2Link && this.sec2Link.session.refusedAway()) {
          const e = this.sec2Link.session.notAuthorisedError(error);
          this._onSec2Error(e, { fatal: true });
          throw e;
        }
        const msg = (error && error.message) ? error.message : '';
        const busy = error.name === 'NetworkError'
          && (msg.includes('GATT operation') || /gatt/i.test(msg));
        if (busy && retries < this.gattMaxRetries) {
          this.log(`GATT busy, retrying send (${retries + 1}/${this.gattMaxRetries})...`, 'info');
          await this.delay(this.gattRetryDelay);
          retries++;
        } else {
          throw error;
        }
      }
    }
  }

  /**
   * Write a value to the command characteristic.
   *
   * Prefers writeValueWithoutResponse() for throughput, but some engines —
   * notably WebKit/Bluefy on iOS — don't reliably support it, and a
   * characteristic may only advertise the "write" (with response) property.
   * Fall back to writeValueWithResponse() (and remember the choice so we don't
   * keep retrying the unsupported path). The firmware uses application-level
   * acks (0x41/0x42), so the ATT write type does not change protocol behaviour.
   */
  async writeCommandValue(data, checkContext = null) {
    const characteristic = this.characteristic;
    const props = characteristic.properties;
    const canWriteWithout =
      this._writeWithoutResponseUnsupported !== characteristic &&
      typeof characteristic.writeValueWithoutResponse === 'function' &&
      (!props || props.writeWithoutResponse !== false);

    if (canWriteWithout) {
      try {
        await characteristic.writeValueWithoutResponse(data);
        return;
      } catch (error) {
        // Only fall back on "not supported"; propagate transient errors
        // (e.g. NetworkError) so the caller's retry loop can handle them.
        const canFallback = typeof characteristic.writeValueWithResponse === 'function';
        if (error && error.name === 'NotSupportedError' && canFallback) {
          this._writeWithoutResponseUnsupported = characteristic;   // the next display may take it
          this.log('writeValueWithoutResponse unsupported; using writeValueWithResponse', 'warning');
        } else {
          throw error;
        }
      }
    }

    if (checkContext) checkContext();
    if (typeof characteristic.writeValueWithResponse === 'function') {
      await characteristic.writeValueWithResponse(data);
      return;
    }
    // Legacy engines expose only writeValue().
    await characteristic.writeValue(data);
  }
  
  /**
   * Readable reason for a 3.x upload-start NACK, or null. Firmware_Unified
   * shared/protocol/opendisplay_protocol.h:1338-1353: for 0x0070, 0x0076 and 0x0080,
   * 0x08 = NEEDS_MIGRATION and 0x09 = PANEL_BUSY; for 0x0085, 0x08 = DRIVE_PANEL_BUSY.
   */
  static uploadNackReason(opcode, err) {
    // QUARANTINED (firmware 3.5, SECURITY_V2 § 7.12): an unclaimed display after a failed claim.
    if (err === 0xFB) return 'This display left claim mode without being claimed less than 10 minutes ago, so it refuses images until then. Wait, or switch it off and on.';
    if (opcode === 0x70 || opcode === 0x76 || opcode === 0x80) {
      if (err === 0x08) return 'The display has no drive data for its panel. Open it in the Toolbox to add it, then send the image again.';
      if (err === 0x09) return 'The panel stayed busy. Wait a moment and send the image again.';
    }
    if (opcode === 0x85 && err === 0x08) return 'The panel stayed busy. Wait a moment and send the image again.';
    return null;
  }
  /**
   * True when the device replied [0x00][cmd_lo][0xFE] (authentication required).
   */
  static isAuthRequiredResponse(bytes) {
    return !!(bytes && bytes.length >= 3 && bytes[0] === 0x00 && bytes[2] === 0xFE);
  }

  /**
   * True when an Error indicates the device rejected a command for lack of auth.
   */
  static isAuthError(error) {
    const msg = (error && error.message ? String(error.message) : String(error || '')).toLowerCase();
    const name = (error && error.name ? String(error.name) : '').toLowerCase();
    return (
      // SEC2: the session is over, and no stored key has opened a new one yet.
      ['session_gone', 'no_key', 'exhausted'].includes(error && error.code) ||
      name.includes('security') ||
      msg.includes('auth') ||
      msg.includes('encrypt') ||
      msg.includes('encryption') ||
      msg.includes('not authorized') ||
      msg.includes('insufficient encryption') ||
      msg.includes('0xfe')
    );
  }

  _clearCommandResponseState() {
    this.commandResponseState.active = false;
    this.commandResponseState.expectedCmd = null;
    this.commandResponseState.fireAndForget = true;
    this.commandResponseState.resolve = null;
    this.commandResponseState.reject = null;
  }

  _rejectCommandResponse(error) {
    const reject = this.commandResponseState.reject;
    this._clearCommandResponseState();
    if (reject) reject(error);
  }

  _resolveCommandResponse() {
    const resolve = this.commandResponseState.resolve;
    this._clearCommandResponseState();
    if (resolve) resolve();
  }

  /**
   * Wait for a short command reply.
   * fireAndForget: timeout resolves (reboot). Otherwise timeout rejects and
   * [0x00][cmd] ACK / [0xFF][cmd] NACK settle the promise.
   */
  _waitForCommandResponse(expectedCmd, timeoutMs = 3000, options = {}) {
    const fireAndForget = options.fireAndForget !== false;
    this._clearCommandResponseState();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this._clearCommandResponseState();
        if (fireAndForget) resolve();
        else reject(new Error('Command response timeout'));
      }, timeoutMs);
      this.commandResponseState = {
        active: true,
        expectedCmd,
        fireAndForget,
        resolve: () => {
          clearTimeout(timer);
          this._clearCommandResponseState();
          resolve();
        },
        reject: (err) => {
          clearTimeout(timer);
          this._clearCommandResponseState();
          reject(err);
        }
      };
    });
  }

  _onAuthRequiredResponse(bytes) {
    this.encryptionSession.authenticated = false;
    const cmd = bytes[1];
    this.log(`Command 0x${cmd.toString(16).padStart(2, '0')} requires authentication (0xFE)`, 'error');
    if (this.commandResponseState.active && this.commandResponseState.expectedCmd === cmd) {
      this._rejectCommandResponse(new Error('Authentication required (0xFE)'));
    }
  }

  /**
   * Authenticate, prompting for the key when needed. Retries on wrong key until
   * success or the user cancels the prompt. getUrlKey() may return a Uint8Array(16)
   * to try once before prompting.
   */
  async ensureAuthenticated(getUrlKey = null) {
    // H4: a SEC2 device is never sent the v1 login; re-open its session instead (sec2-page.js).
    if (this.sec2Link && this.sec2Link.mode === 'sec2') {
      if (this.sec2Link.sealed) return;
      const r = typeof OpenDisplayBLE.secureOnConnect === 'function' ? await OpenDisplayBLE.secureOnConnect(this) : 'failed';
      if (r !== 'sec2' && r !== 'open') throw new Error('Encryption key required');
      return;
    }
    // M11: a display seen on SEC2 that did not answer SEC_STATUS now is never sent the v1 login.
    if (this.sec2Link && this.sec2Link.mode === 'refused') {
      throw new Error('This display uses secure sessions; this browser will not talk to it without one.');
    }
    if (this.encryptionSession.authenticated) return;

    let triedUrlKey = false;
    let triedCachedKey = false;
    while (true) {
      try {
        // Prefer an already-entered key (e.g. after disconnect/reconnect) so we
        // don't re-prompt when the PSK is still in memory.
        if (!triedCachedKey && this.encryptionSession.masterKey) {
          triedCachedKey = true;
          await this.authenticate();
          return;
        }
        if (!triedUrlKey && typeof getUrlKey === 'function') {
          triedUrlKey = true;
          const urlKey = getUrlKey();
          if (urlKey) {
            await this.setEncryptionKey(urlKey);
            await this.authenticate();
            return;
          }
        }
        await this.setEncryptionKey(null);
        await this.authenticate();
        return;
      } catch (error) {
        if (error && error.message === 'Encryption key required') throw error;
        this.encryptionSession.masterKey = null;
        this.encryptionSession.authenticated = false;
        this._lastAuthError = error.message;
        this.log(`Authentication failed: ${error.message} — try again`, 'error');
      }
    }
  }

  /**
   * Set encryption master key (asks the user if not provided).
   * A page can set `requestKey` to an async function(lastError) returning the key text (or null to cancel)
   * to ask in its own UI; without it, a browser prompt is used.
   */
  async setEncryptionKey(key = null) {
    if (key === null) {
      const lastError = this._lastAuthError || null;
      this._lastAuthError = null;
      const keyInput = typeof this.requestKey === 'function'
        ? await this.requestKey(lastError)
        : prompt('Enter encryption key (32 hex characters, e.g., 00112233445566778899AABBCCDDEEFF):');
      if (!keyInput) {
        throw new Error('Encryption key required');
      }
      // Parse hex string
      const hexStr = keyInput.replace(/[^0-9A-Fa-f]/g, '');
      if (hexStr.length !== 32) {
        throw new Error('Encryption key must be exactly 32 hex characters (16 bytes)');
      }
      key = new Uint8Array(16);
      for (let i = 0; i < 16; i++) {
        key[i] = parseInt(hexStr.substr(i * 2, 2), 16);
      }
    }
    
    // A key can also come as text (a remembered key, a link): 32 hex characters.
    if (typeof key === 'string') {
      const hexStr = key.replace(/[^0-9A-Fa-f]/g, '');
      if (hexStr.length !== 32) {
        throw new Error('Encryption key must be exactly 32 hex characters (16 bytes)');
      }
      key = new Uint8Array(16);
      for (let i = 0; i < 16; i++) {
        key[i] = parseInt(hexStr.substr(i * 2, 2), 16);
      }
    }

    // Check if key is all zeros (encryption disabled)
    const isZero = key.every(b => b === 0);
    //if (isZero) {
    //  this.log('Encryption key is all zeros - encryption disabled', 'warning');
    //  this.encryptionSession.masterKey = null;
    //  this.encryptionSession.authenticated = false;
    //  return false;
    //}
    
    this.encryptionSession.masterKey = key;
    this.encryptionSession.masterKeyFor = this.device?.id;
    this.log('Encryption key set, authentication required', 'info');
    return true;
  }
  
  /**
   * Authenticate with device (server-challenge protocol)
   */
  async authenticate() {
    if (!this.encryptionSession.masterKey) {
      throw new Error('Encryption key not set');
    }
    
    if (!this.isConnected) {
      throw new Error('Not connected');
    }
    
    // Check rate limiting
    const now = Date.now();
    if (this.encryptionSession.lastAuthTime > 0) {
      const timeSinceLastAuth = (now - this.encryptionSession.lastAuthTime) / 1000;
      if (timeSinceLastAuth < 60) {
        if (this.encryptionSession.authAttempts >= 10) {
          throw new Error('Authentication rate limit exceeded (10 attempts per minute)');
        }
      } else {
        this.encryptionSession.authAttempts = 0;
      }
    }
    
    this.encryptionSession.authAttempts++;
    this.encryptionSession.lastAuthTime = now;
    
    try {
      // Step 1: Request authentication
      this.log('Requesting authentication...', 'info');
      const authRequest = new Uint8Array([0x00, 0x50, 0x00]);
      // Arm the waiter BEFORE writing: the notification can fire before the write resolves.
      let challengeWait = this.waitForAuthResponse(5000);
      challengeWait.catch(() => {});  // handled where awaited; no unhandled rejection if the write throws
      await this.sendCommand(authRequest);
      
      // Wait for challenge response
      let challengeResponse = await challengeWait;
      if (!challengeResponse || challengeResponse.length < 3) {
        throw new Error('Invalid challenge response');
      }
      
      const status = challengeResponse[2];
      if (status === 0x02) {
        // Server says already authenticated, but client needs to establish a new session
        // with new keys. Force a new authentication by clearing server session first.
        this.log('Server has existing session, forcing new authentication...', 'info');
        // The server will clear the old session when we send a new auth request
        // Send another auth request to get a fresh challenge
        const authRequest2 = new Uint8Array([0x00, 0x50, 0x00]);
        challengeWait = this.waitForAuthResponse(5000);
        challengeWait.catch(() => {});  // handled where awaited; no unhandled rejection if the write throws
        await this.sendCommand(authRequest2);
        
        // Wait for new challenge response
        challengeResponse = await challengeWait;
        if (!challengeResponse || challengeResponse.length < 3) {
          throw new Error('Invalid challenge response');
        }
        
        const status2 = challengeResponse[2];
        if (status2 === 0x02) {
          // Still says already authenticated - this shouldn't happen, but handle it
          throw new Error('Server session persists, cannot establish new session');
        }
        if (status2 !== 0x00) {
          throw new Error(`Authentication failed: status 0x${status2.toString(16)}`);
        }
      }
      
      // At this point, challengeResponse should have status 0x00
      if (challengeResponse[2] !== 0x00) {
        throw new Error(`Authentication failed: status 0x${challengeResponse[2].toString(16)}`);
      }
      
      // Challenge response format: status (1) + server_nonce (16) + device_id (4) = 23 bytes
      // Support both old format (19 bytes) and new format (23 bytes) for backward compatibility
      if (challengeResponse.length < 19) {
        throw new Error('Challenge response too short');
      }
      
      // Extract server nonce
      const serverNonce = challengeResponse.slice(3, 19);
      
      // Extract device ID (if present, otherwise use default)
      let deviceId;
      if (challengeResponse.length >= 23) {
        deviceId = challengeResponse.slice(19, 23);
        this.log(`Device ID received: ${Array.from(deviceId).map(b => b.toString(16).padStart(2, '0')).join(' ')}`, 'info');
      } else {
        // Old format - use default device ID for backward compatibility
        deviceId = new Uint8Array([0x00, 0x00, 0x00, 0x01]);
        this.log('Using default device ID (old protocol format)', 'info');
      }
      this.encryptionSession.deviceId = deviceId;
      this.encryptionSession.pendingServerNonce = serverNonce;
      this.encryptionSession.serverNonceTime = now;
      
      this.log('Received authentication challenge', 'info');
      
      // Step 2: Generate client nonce and compute challenge response
      const clientNonce = crypto.getRandomValues(new Uint8Array(16));
      this.encryptionSession.clientNonce = clientNonce;
      
      // Build challenge input: server_nonce || client_nonce || device_id
      const challengeInput = new Uint8Array(36);
      challengeInput.set(serverNonce, 0);
      challengeInput.set(clientNonce, 16);
      challengeInput.set(deviceId, 32);
      
      // Compute AES-CMAC
      const challengeResponseMac = await this.aesCmac(this.encryptionSession.masterKey, challengeInput);
      
      // Send client response: client_nonce (16) || challenge_response (16)
      const clientResponse = new Uint8Array(34); // Header (2) + client_nonce (16) + challenge_response (16) = 34 bytes
      clientResponse[0] = 0x00;
      clientResponse[1] = 0x50;
      clientResponse.set(clientNonce, 2);
      clientResponse.set(challengeResponseMac, 18);
      
      const serverWait = this.waitForAuthResponse(5000);
      serverWait.catch(() => {});  // handled where awaited; no unhandled rejection if the write throws
      await this.sendCommand(clientResponse);
      
      // Wait for server response
      const serverResponse = await serverWait;
      if (!serverResponse || serverResponse.length < 3) {
        throw new Error('Invalid server response');
      }
      
      const serverStatus = serverResponse[2];
      if (serverStatus !== 0x00) {
        throw new Error(`Authentication failed: status 0x${serverStatus.toString(16)}`);
      }
      
      if (serverResponse.length < 19) {
        throw new Error('Server response too short');
      }
      
      // Extract server response MAC
      const serverResponseMac = serverResponse.slice(3, 19);
      
      // Derive session key first (needed for server response verification)
      await this.deriveSessionKey(clientNonce, serverNonce);
      
      // Verify server response (optional - for mutual authentication)
      // Server computes: CMAC(session_key, server_nonce || client_nonce || device_id)
      const serverInput = new Uint8Array(36);
      serverInput.set(serverNonce, 0);  // server_nonce (16 bytes)
      serverInput.set(clientNonce, 16); // client_nonce (16 bytes)
      serverInput.set(deviceId, 32);     // device_id (4 bytes)
      const expectedServerMac = await this.aesCmac(this.encryptionSession.sessionKey, serverInput);
      
      // Debug: log MACs for troubleshooting
      this.log(`Server response MAC: ${Array.from(serverResponseMac).map(b => b.toString(16).padStart(2, '0')).join(' ')}`, 'info');
      this.log(`Expected server MAC: ${Array.from(expectedServerMac).map(b => b.toString(16).padStart(2, '0')).join(' ')}`, 'info');
      
      if (!this.constantTimeCompare(serverResponseMac, expectedServerMac)) {
        this.log(`MAC mismatch - server sent ${serverResponseMac.length} bytes, expected ${expectedServerMac.length} bytes`, 'error');
        throw new Error('Server response verification failed');
      }
      
      // Store nonces before deriving session ID
      this.encryptionSession.serverNonce = serverNonce;
      
      // Derive session ID
      await this.deriveSessionId();
      
      // Debug: log session ID
      const sessionIdHex = Array.from(this.encryptionSession.sessionId).map(b => b.toString(16).padStart(2, '0')).join(' ');
      this.log(`Session ID derived: ${sessionIdHex}`, 'info');
      
      // Initialize session
      this.encryptionSession.authenticated = true;
      this.encryptionSession.nonceCounter = 0;
      this.encryptionSession.lastSeenCounter = 0;
      this.encryptionSession.integrityFailures = 0;
      this.encryptionSession.sessionStartTime = now;
      this.encryptionSession.lastActivity = now;
      this.encryptionSession.replayWindow.fill(0);
      
      this.log('Authentication successful', 'success');
      return true;
      
    } catch (error) {
      this.encryptionSession.authenticated = false;
      this.log(`Authentication failed: ${error.message}`, 'error');
      throw error;
    }
  }
  
  /**
   * Wait for authentication response
   */
  waitForAuthResponse(timeout = 5000) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.authResponseHandler = null;
        reject(new Error('Authentication response timeout'));
      }, timeout);
      
      this.authResponseHandler = (bytes) => {
        const command = (bytes[0] << 8) | bytes[1];
        if (command === 0x0050) {
          clearTimeout(timer);
          this.authResponseHandler = null;
          resolve(bytes);
        }
      };
    });
  }
  
  /**
   * AES-CMAC computation using Web Crypto API
   * Implements RFC 4493 AES-CMAC algorithm
   * Uses AES-CBC with zero IV as a workaround for AES-ECB (not supported in all browsers)
   */
  async aesCmac(key, message) {
    const blockSize = 16;
    
    // Import key for AES-CBC (ECB not available, use CBC with zero IV)
    const keyData = await crypto.subtle.importKey(
      'raw',
      key,
      { name: 'AES-CBC' },
      false,
      ['encrypt']
    );
    
    // Generate subkeys K1 and K2 using zero IV (acts like ECB)
    const zeroBlock = new Uint8Array(16);
    const zeroIV = new Uint8Array(16);
    const lEncrypted = await crypto.subtle.encrypt(
      { name: 'AES-CBC', iv: zeroIV },
      keyData,
      zeroBlock
    );
    const l = new Uint8Array(lEncrypted).slice(0, 16); // First block only
    
    // Generate K1
    const k1 = this.generateSubkey(l);
    
    // Generate K2
    const k2 = this.generateSubkey(k1);
    
    // Process message
    const n = Math.ceil(message.length / blockSize);
    let lastBlock;
    let useK2 = false;
    
    if (n === 0) {
      lastBlock = new Uint8Array(16);
      lastBlock[0] = 0x80;
      useK2 = true;
    } else {
      const lastBlockStart = (n - 1) * blockSize;
      const lastBlockLength = message.length - lastBlockStart;
      
      if (lastBlockLength === blockSize) {
        lastBlock = new Uint8Array(message.slice(lastBlockStart));
        useK2 = false;
      } else {
        lastBlock = new Uint8Array(16);
        lastBlock.set(message.slice(lastBlockStart));
        lastBlock[lastBlockLength] = 0x80;
        useK2 = true;
      }
    }
    
    // XOR with appropriate subkey
    const subkey = useK2 ? k2 : k1;
    for (let i = 0; i < 16; i++) {
      lastBlock[i] ^= subkey[i];
    }
    
    // CBC-MAC computation (using CBC with zero IV, which acts like ECB for single blocks)
    let c = new Uint8Array(16);
    for (let i = 0; i < n - 1; i++) {
      const block = message.slice(i * blockSize, (i + 1) * blockSize);
      for (let j = 0; j < 16; j++) {
        c[j] ^= block[j];
      }
      // Encrypt using CBC with zero IV (equivalent to ECB for single block)
      const encrypted = await crypto.subtle.encrypt(
        { name: 'AES-CBC', iv: zeroIV },
        keyData,
        c
      );
      c = new Uint8Array(encrypted).slice(0, 16);
    }
    
    // Final block
    for (let i = 0; i < 16; i++) {
      c[i] ^= lastBlock[i];
    }
    const finalEncrypted = await crypto.subtle.encrypt(
      { name: 'AES-CBC', iv: zeroIV },
      keyData,
      c
    );
    c = new Uint8Array(finalEncrypted).slice(0, 16);
    
    return c;
  }
  
  /**
   * Generate CMAC subkey from L
   */
  generateSubkey(l) {
    const k = new Uint8Array(16);
    const carry = (l[0] & 0x80) !== 0;
    
    // Left shift
    for (let i = 0; i < 15; i++) {
      k[i] = (l[i] << 1) | ((l[i + 1] >> 7) & 1);
    }
    k[15] = l[15] << 1;
    
    // XOR with Rb if carry
    if (carry) {
      k[15] ^= 0x87;
    }
    
    return k;
  }
  
  /**
   * AES-ECB encryption helper (using CBC with zero IV as workaround)
   */
  async aesEncryptECB(keyData, block) {
    const zeroIV = new Uint8Array(16);
    const encrypted = await crypto.subtle.encrypt(
      { name: 'AES-CBC', iv: zeroIV },
      keyData,
      block
    );
    return new Uint8Array(encrypted).slice(0, 16); // Return first block only
  }
  
  /**
   * Constant-time comparison
   */
  constantTimeCompare(a, b) {
    if (a.length !== b.length) return false;
    let result = 0;
    for (let i = 0; i < a.length; i++) {
      result |= a[i] ^ b[i];
    }
    return result === 0;
  }
  
  /**
   * Derive session key using AES-KDF (SP 800-108 Counter Mode)
   */
  async deriveSessionKey(clientNonce, serverNonce) {
    // Build context: "OpenDisplay session" || device_id || client_nonce || server_nonce
    const deviceId = this.encryptionSession.deviceId || new Uint8Array([0x00, 0x00, 0x00, 0x01]);
    const label = new TextEncoder().encode('OpenDisplay session');
    const context = new Uint8Array(label.length + 1 + deviceId.length + clientNonce.length + serverNonce.length + 2);
    let offset = 0;
    context.set(label, offset);
    offset += label.length;
    context[offset++] = 0x00; // Separator
    context.set(deviceId, offset);
    offset += deviceId.length;
    context.set(clientNonce, offset);
    offset += clientNonce.length;
    context.set(serverNonce, offset);
    offset += serverNonce.length;
    context[offset++] = 0x00; // Length high byte (128 bits = 0x0080)
    context[offset++] = 0x80; // Length low byte
    
    // Compute intermediate via CMAC
    const intermediate = await this.aesCmac(this.encryptionSession.masterKey, context);
    
    // Build final input: counter (8 bytes, value=1, big-endian) || intermediate (8 bytes)
    const finalInput = new Uint8Array(16);
    finalInput[0] = 0x00; // Counter = 1, big-endian
    finalInput[1] = 0x00;
    finalInput[2] = 0x00;
    finalInput[3] = 0x00;
    finalInput[4] = 0x00;
    finalInput[5] = 0x00;
    finalInput[6] = 0x00;
    finalInput[7] = 0x01;
    finalInput.set(intermediate.slice(0, 8), 8);
    
    // Derive session key via AES-ECB (using CBC with zero IV as workaround)
    const keyData = await crypto.subtle.importKey(
      'raw',
      this.encryptionSession.masterKey,
      { name: 'AES-CBC' },
      false,
      ['encrypt']
    );
    
    const encrypted = await this.aesEncryptECB(keyData, finalInput);
    this.encryptionSession.sessionKey = encrypted;
  }
  
  /**
   * Derive session ID from nonces
   */
  async deriveSessionId() {
    const input = new Uint8Array(32);
    input.set(this.encryptionSession.clientNonce, 0);
    input.set(this.encryptionSession.serverNonce, 16);
    
    const cmacOutput = await this.aesCmac(this.encryptionSession.sessionKey, input);
    this.encryptionSession.sessionId = cmacOutput.slice(0, 8); // Truncate to 8 bytes
  }
  
  /**
   * Get current nonce for encryption
   */
  getCurrentNonce() {
    const nonce = new Uint8Array(16);
    nonce.set(this.encryptionSession.sessionId, 0);
    
    // Convert counter to big-endian (64-bit)
    // JavaScript numbers are safe integers up to 2^53, which is plenty for counters
    // Use division/modulo instead of bitwise operations to avoid 32-bit limitations
    let counter = this.encryptionSession.nonceCounter;
    
    // Extract bytes from counter (big-endian) - least significant byte first
    for (let i = 7; i >= 0; i--) {
      nonce[8 + i] = counter % 256;
      counter = Math.floor(counter / 256);
    }
    
    return nonce;
  }
  
  /**
   * AES-CCM encryption (RFC 3610 implementation)
   * Note: Web Crypto API doesn't support CCM, so we implement it manually
   * nonce: 16 bytes (session_id: 8 bytes + counter: 8 bytes), but CCM uses 13 bytes
   */
  async aesCcmEncrypt(key, nonce16, ad, plaintext, tagLen = 12) {
    // RFC 3610 AES-CCM implementation
    // Step 1: Compute CBC-MAC (T) over B0, AD, and PLAINTEXT
    // Step 2: Generate keystream S_0, S_1, S_2, ...
    // Step 3: Tag = T XOR S_0[0:tagLen]
    // Step 4: Ciphertext = plaintext XOR S_1 || S_2 || ...
    const blockSize = 16;
    const nonce = nonce16.slice(3); // Extract 13-byte nonce (last 13 bytes)
    const nonceLen = 13;
    const q = 15 - nonceLen; // q = 2 (length field size)
    
    // Build B0 block (RFC 3610 Section 2.2)
    // Flags = 64*Adata + 8*M' + L', where M'=(tagLen-2)/2, L'=q-1
    const b0 = new Uint8Array(16);
    b0[0] = (ad.length > 0 ? 0x40 : 0x00) | (((tagLen - 2) / 2) << 3) | (q - 1);
    b0.set(nonce, 1);
    for (let i = 0; i < q; i++) {
      b0[16 - q + i] = (plaintext.length >> (8 * (q - 1 - i))) & 0xFF;
    }
    
    const keyData = await crypto.subtle.importKey('raw', key, { name: 'AES-CBC' }, false, ['encrypt']);
    
    // CBC-MAC: Start with B0
    let mac = await this.aesEncryptECB(keyData, b0);
    
    // CBC-MAC: Process additional data
    if (ad.length > 0) {
      let adLenBytes;
      if (ad.length < 0xFF00) {
        adLenBytes = new Uint8Array(2);
        adLenBytes[0] = (ad.length >> 8) & 0xFF;
        adLenBytes[1] = ad.length & 0xFF;
      } else {
        adLenBytes = new Uint8Array(6);
        adLenBytes[0] = 0xFF;
        adLenBytes[1] = 0xFE;
        adLenBytes[2] = (ad.length >> 24) & 0xFF;
        adLenBytes[3] = (ad.length >> 16) & 0xFF;
        adLenBytes[4] = (ad.length >> 8) & 0xFF;
        adLenBytes[5] = ad.length & 0xFF;
      }
      
      const adInput = new Uint8Array(adLenBytes.length + ad.length);
      adInput.set(adLenBytes, 0);
      adInput.set(ad, adLenBytes.length);
      
      const adPaddedLen = Math.ceil(adInput.length / blockSize) * blockSize;
      const adPadded = new Uint8Array(adPaddedLen);
      adPadded.set(adInput);
      
      for (let i = 0; i < adPaddedLen; i += blockSize) {
        const block = adPadded.slice(i, i + blockSize);
        for (let j = 0; j < blockSize; j++) {
          mac[j] ^= block[j];
        }
        mac = await this.aesEncryptECB(keyData, mac);
      }
    }
    
    // CBC-MAC: Process PLAINTEXT (not ciphertext - per RFC 3610)
    if (plaintext.length > 0) {
      const ptPaddedLen = Math.ceil(plaintext.length / blockSize) * blockSize;
      const ptPadded = new Uint8Array(ptPaddedLen);
      ptPadded.set(plaintext);
      
      for (let i = 0; i < ptPaddedLen; i += blockSize) {
        const block = ptPadded.slice(i, i + blockSize);
        for (let j = 0; j < blockSize; j++) {
          mac[j] ^= block[j];
        }
        mac = await this.aesEncryptECB(keyData, mac);
      }
    }
    
    // CTR mode: Build A_0 counter block (RFC 3610 Section 2.3)
    // Flags = L' = q - 1
    const ctr = new Uint8Array(16);
    ctr[0] = (q - 1) & 0x07;
    ctr.set(nonce, 1);
    // Counter starts at 0
    
    // Generate S_0 = AES(A_0) for tag encryption
    const s0 = await this.aesEncryptECB(keyData, ctr);
    
    // Tag = T XOR S_0[0:tagLen] (RFC 3610 Section 2.6)
    const tag = new Uint8Array(tagLen);
    for (let i = 0; i < tagLen; i++) {
      tag[i] = mac[i] ^ s0[i];
    }
    
    // Encrypt plaintext with S_1, S_2, ... (counter starts at 1)
    const ciphertext = new Uint8Array(plaintext.length);
    for (let i = 0; i < plaintext.length; i += blockSize) {
      // Increment counter
      let carry = 1;
      for (let j = 15; j >= 16 - q && carry > 0; j--) {
        const sum = ctr[j] + carry;
        ctr[j] = sum & 0xFF;
        carry = sum >> 8;
      }
      
      const keystream = await this.aesEncryptECB(keyData, ctr);
      const blockLen = Math.min(blockSize, plaintext.length - i);
      for (let j = 0; j < blockLen; j++) {
        ciphertext[i + j] = plaintext[i + j] ^ keystream[j];
      }
    }
    
    return { ciphertext, tag };
  }
  
  /**
   * AES-CCM decryption (RFC 3610 implementation)
   * nonce: 16 bytes (session_id: 8 bytes + counter: 8 bytes), but CCM uses 13 bytes
   */
  async aesCcmDecrypt(key, nonce16, ad, ciphertext, tag, tagLen = 12) {
    // RFC 3610 AES-CCM decryption
    // Step 1: Generate keystream S_0, S_1, S_2, ...
    // Step 2: Decrypt ciphertext using S_1, S_2, ...
    // Step 3: Compute CBC-MAC (T) over B0, AD, and decrypted PLAINTEXT
    // Step 4: Verify tag = T XOR S_0[0:tagLen]
    const blockSize = 16;
    const nonce = nonce16.slice(3); // Extract 13-byte nonce (last 13 bytes)
    const nonceLen = 13;
    const q = 15 - nonceLen; // q = 2
    
    const keyData = await crypto.subtle.importKey('raw', key, { name: 'AES-CBC' }, false, ['encrypt']);
    
    // CTR mode: Build A_0 counter block
    const ctr = new Uint8Array(16);
    ctr[0] = (q - 1) & 0x07;
    ctr.set(nonce, 1);
    
    // Generate S_0 for tag verification
    const s0 = await this.aesEncryptECB(keyData, ctr);
    
    // Decrypt ciphertext with S_1, S_2, ... (counter starts at 1)
    const plaintext = new Uint8Array(ciphertext.length);
    for (let i = 0; i < ciphertext.length; i += blockSize) {
      let carry = 1;
      for (let j = 15; j >= 16 - q && carry > 0; j--) {
        const sum = ctr[j] + carry;
        ctr[j] = sum & 0xFF;
        carry = sum >> 8;
      }
      
      const keystream = await this.aesEncryptECB(keyData, ctr);
      const blockLen = Math.min(blockSize, ciphertext.length - i);
      for (let j = 0; j < blockLen; j++) {
        plaintext[i + j] = ciphertext[i + j] ^ keystream[j];
      }
    }
    
    // Compute CBC-MAC over B0, AD, and decrypted PLAINTEXT (not ciphertext)
    const b0 = new Uint8Array(16);
    b0[0] = (ad.length > 0 ? 0x40 : 0x00) | (((tagLen - 2) / 2) << 3) | (q - 1);
    b0.set(nonce, 1);
    for (let i = 0; i < q; i++) {
      b0[16 - q + i] = (plaintext.length >> (8 * (q - 1 - i))) & 0xFF;
    }
    
    let mac = await this.aesEncryptECB(keyData, b0);
    
    // Process additional data
    if (ad.length > 0) {
      let adLenBytes;
      if (ad.length < 0xFF00) {
        adLenBytes = new Uint8Array(2);
        adLenBytes[0] = (ad.length >> 8) & 0xFF;
        adLenBytes[1] = ad.length & 0xFF;
      } else {
        adLenBytes = new Uint8Array(6);
        adLenBytes[0] = 0xFF;
        adLenBytes[1] = 0xFE;
        adLenBytes[2] = (ad.length >> 24) & 0xFF;
        adLenBytes[3] = (ad.length >> 16) & 0xFF;
        adLenBytes[4] = (ad.length >> 8) & 0xFF;
        adLenBytes[5] = ad.length & 0xFF;
      }
      
      const adInput = new Uint8Array(adLenBytes.length + ad.length);
      adInput.set(adLenBytes, 0);
      adInput.set(ad, adLenBytes.length);
      
      const adPaddedLen = Math.ceil(adInput.length / blockSize) * blockSize;
      const adPadded = new Uint8Array(adPaddedLen);
      adPadded.set(adInput);
      
      for (let i = 0; i < adPaddedLen; i += blockSize) {
        const block = adPadded.slice(i, i + blockSize);
        for (let j = 0; j < blockSize; j++) {
          mac[j] ^= block[j];
        }
        mac = await this.aesEncryptECB(keyData, mac);
      }
    }
    
    // Process decrypted plaintext for MAC
    if (plaintext.length > 0) {
      const ptPaddedLen = Math.ceil(plaintext.length / blockSize) * blockSize;
      const ptPadded = new Uint8Array(ptPaddedLen);
      ptPadded.set(plaintext);
      
      for (let i = 0; i < ptPaddedLen; i += blockSize) {
        const block = ptPadded.slice(i, i + blockSize);
        for (let j = 0; j < blockSize; j++) {
          mac[j] ^= block[j];
        }
        mac = await this.aesEncryptECB(keyData, mac);
      }
    }
    
    // Verify tag: computed = T XOR S_0[0:tagLen]
    const computedTag = new Uint8Array(tagLen);
    for (let i = 0; i < tagLen; i++) {
      computedTag[i] = mac[i] ^ s0[i];
    }
    
    if (!this.constantTimeCompare(computedTag, new Uint8Array(tag))) {
      throw new Error('Tag verification failed');
    }
    
    return plaintext;
  }
  
  /**
   * Encrypt command using AES-CCM
   */
  async encryptCommand(plaintext) {
    if (!this.encryptionSession.authenticated || !this.encryptionSession.sessionKey) {
      throw new Error('Not authenticated');
    }
    
    const nonce = this.getCurrentNonce();
    // Increment counter after getting nonce (nonce uses current value)
    this.encryptionSession.nonceCounter++;
    
    // Extract command header (2 bytes) as additional data
    const ad = plaintext.slice(0, 2);
    const payload = plaintext.slice(2);
    
    // Always include a 1-byte length field as part of the encrypted payload
    // This ensures CCM always has at least 1 byte to encrypt, even for zero-byte commands
    const payloadWithLength = new Uint8Array(1 + payload.length);
    payloadWithLength[0] = payload.length & 0xFF; // Length byte
    payloadWithLength.set(payload, 1); // Actual payload
    
    // Encrypt using AES-CCM
    const { ciphertext, tag } = await this.aesCcmEncrypt(
      this.encryptionSession.sessionKey,
      nonce,
      ad,
      payloadWithLength,
      12 // 12-byte tag
    );
    
    // Build encrypted command: header (2) || nonce (16) || encrypted_data || tag (12)
    const result = new Uint8Array(2 + 16 + ciphertext.length + 12);
    result.set(ad, 0);
    result.set(nonce, 2);
    result.set(ciphertext, 18);
    result.set(tag, 18 + ciphertext.length);
    
    this.encryptionSession.lastActivity = Date.now();
    return result;
  }
  
  /**
   * Decrypt response using AES-CCM
   */
  async decryptResponse(ciphertext) {
    if (!this.encryptionSession.authenticated || !this.encryptionSession.sessionKey) {
      throw new Error('Not authenticated');
    }
    
    if (ciphertext.length < 2 + 16 + 12) {
      throw new Error('Encrypted response too short');
    }
    
    const header = ciphertext.slice(0, 2);
    const nonce = ciphertext.slice(2, 18);
    const encryptedData = ciphertext.slice(18, ciphertext.length - 12);
    const tag = ciphertext.slice(ciphertext.length - 12);
    
    // Debug: log nonce and session info. If settings came without encryption, these are their first bytes.
    const nonceHex = header[0] === 0x00 && header[1] === 0x40 ? '...' : Array.from(nonce).map(b => b.toString(16).padStart(2, '0')).join(' ');
    const sessionIdHex = Array.from(this.encryptionSession.sessionId).map(b => b.toString(16).padStart(2, '0')).join(' ');
    this.log(`Decrypting response: nonce=${nonceHex}, sessionId=${sessionIdHex}`, 'info');
    
    // Verify nonce replay protection
    if (!this.verifyNonceReplay(nonce)) {
      this.log(`Nonce replay check failed: nonce session_id=${nonceHex.substring(0, 23)}, expected=${sessionIdHex}`, 'error');
      this.encryptionSession.integrityFailures++;
      if (this.encryptionSession.integrityFailures >= 3) {
        this.encryptionSession.authenticated = false;
        throw new Error('Too many integrity failures, session cleared');
      }
      throw new Error('Nonce replay check failed');
    }
    
    try {
      // Decrypt using AES-CCM
      const plaintextWithLength = await this.aesCcmDecrypt(
        this.encryptionSession.sessionKey,
        nonce,
        header,
        encryptedData,
        tag,
        12 // 12-byte tag
      );
      
      // Extract payload length (first byte)
      if (plaintextWithLength.length < 1) {
        throw new Error('Decrypted data too short (missing length byte)');
      }
      
      const payloadLength = plaintextWithLength[0];
      if (payloadLength > plaintextWithLength.length - 1) {
        throw new Error(`Invalid payload length: ${payloadLength} > ${plaintextWithLength.length - 1}`);
      }
      
      // Extract actual payload (skip length byte)
      const plaintext = plaintextWithLength.slice(1, 1 + payloadLength);
      
      // Build decrypted response: header || decrypted payload
      const result = new Uint8Array(2 + plaintext.length);
      result.set(header, 0);
      result.set(plaintext, 2);
      
      this.encryptionSession.integrityFailures = 0;
      this.encryptionSession.lastActivity = Date.now();
      return result;
      
    } catch (error) {
      this.encryptionSession.integrityFailures++;
      if (this.encryptionSession.integrityFailures >= 3) {
        this.encryptionSession.authenticated = false;
        throw new Error('Decryption failed, session cleared');
      }
      throw new Error('Decryption failed: ' + error.message);
    }
  }
  
  /**
   * Verify nonce replay protection
   */
  verifyNonceReplay(nonce) {
    // Extract session_id and counter
    const nonceSessionId = nonce.slice(0, 8);
    // Extract counter from bytes (big-endian) - use multiplication instead of bitwise shift
    // to avoid 32-bit integer limitations
    let nonceCounter = 0;
    for (let i = 0; i < 8; i++) {
      nonceCounter = nonceCounter * 256 + nonce[8 + i];
    }
    
    // Verify session_id matches
    if (!this.constantTimeCompare(nonceSessionId, this.encryptionSession.sessionId)) {
      this.log(`Replay check: Session ID mismatch (expected=${Array.from(this.encryptionSession.sessionId).map(b => b.toString(16).padStart(2, '0')).join(' ')})`, 'error');
      return false;
    }
    
    // Check if counter is within replay window
    const counterDiff = nonceCounter - this.encryptionSession.lastSeenCounter;
    if (counterDiff < -32 || counterDiff > 32) {
      this.log(`Replay check: Counter out of window (counter=${nonceCounter}, lastSeen=${this.encryptionSession.lastSeenCounter}, diff=${counterDiff})`, 'error');
      return false;
    }
    
    // Check if already seen (but allow counter 0 if lastSeenCounter is 0 and this is the first message)
    // The replay window is initialized with zeros, so we need to handle the first message specially
    const isFirstMessage = (this.encryptionSession.lastSeenCounter === 0 && 
                            nonceCounter === 0 &&
                            this.encryptionSession.replayWindow.every(v => v === 0));
    
    if (!isFirstMessage && this.encryptionSession.replayWindow.includes(nonceCounter)) {
      this.log(`Replay check: Counter already seen (counter=${nonceCounter}, lastSeen=${this.encryptionSession.lastSeenCounter}, isFirst=${isFirstMessage})`, 'error');
      return false;
    }
    
    // Update replay window
    if (nonceCounter > this.encryptionSession.lastSeenCounter) {
      this.encryptionSession.lastSeenCounter = nonceCounter;
    }
    
    // Add to replay window
    this.encryptionSession.replayWindow.shift();
    this.encryptionSession.replayWindow.push(nonceCounter);
    
    return true;
  }
  
  /**
   * Send command from hex string
   */
  async sendHexCommand(hexString) {
    if (hexString.length % 2 !== 0 || hexString.length < 2) {
      throw new Error(`Invalid hex command format: ${hexString}`);
    }
    
    // Auto-prepend response type if missing
    if (hexString.length === 2) {
      hexString = '00' + hexString;
    }
    
    if (hexString.length < 4 || hexString.length % 2 !== 0) {
      throw new Error(`Invalid command format: ${hexString}`);
    }
    
    const cmd = this.hexToBytes(hexString);
    const commandIdHex = hexString.substring(0, 4);
    const payloadHex = hexString.substring(4);
    // Settings (0041, 0042) hold the key and the Wi-Fi password: the log shows their length only.
    const shown = cmd[0] === 0x00 && (cmd[1] === 0x41 || cmd[1] === 0x42) ? 0 : 40;
    const logPayload = payloadHex.length > shown ? payloadHex.substring(0, shown) + '...' : payloadHex;
    this.log(`CMD> ${commandIdHex} Payload: ${logPayload} (${payloadHex.length / 2}B)`, 'info');
    
    await this.sendCommand(cmd);
  }
  
  /**
   * Handle notification from device
   */
  async handleNotification(event) {
    const value = event.target.value;
    if (!value || value.byteLength === 0) return;
    
    let bytes = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    if (this._firstAnswer && (bytes[0] === 0x00 || bytes[0] === 0xFF) && this._firstAnswer.takes.includes(bytes[1])) {
      this._firstAnswer.take(bytes);
      return;
    }
    const storeContext = this._stores?.sessionContext();
    let sealed = false;

    if (this.sec2Link) {
      sealed = bytes[0] === 0xe5;
      const plain = await this.sec2Link.incoming(bytes);
      if (!plain) return;
      bytes = Uint8Array.from(plain);
    }
    
    // Check if response is encrypted
    // Minimum encrypted response size: 2 (header) + 16 (nonce) + 1 (length byte) + 0 (min payload) + 12 (tag) = 31 bytes
    // If response is shorter than 31 bytes, it's definitely unencrypted. Using 30
    // let a 30-byte frame — which can never be valid ciphertext — reach
    // decryptResponse, where it fails and counts toward integrityFailures; three
    // such frames force-clear the authenticated session mid-operation.
    const MIN_ENCRYPTED_RESPONSE_SIZE = 31;
    const isPotentiallyEncrypted = bytes.length >= MIN_ENCRYPTED_RESPONSE_SIZE;
    
    if (!this.sec2Link && this.encryptionSession.authenticated && bytes.length >= 2 && isPotentiallyEncrypted) {
      const commandId = (bytes[0] << 8) | bytes[1];
      // Don't decrypt authentication and firmware version responses
      if (commandId !== 0x0050 && commandId !== 0x0043 && commandId !== 0x0046) {
        try {
          bytes = await this.decryptResponse(bytes);
          sealed = true;
        } catch (error) {
          this.log(`Decryption failed: ${error.message}`, 'error');
          // If decryption fails, the response might be unencrypted (e.g., error response)
          // Continue processing as unencrypted response
          this.log(`Treating response as unencrypted due to decryption failure`, 'info');
        }
      }
    }
    
    if (this._stores?.answers(bytes)) {
      if (this._stores.sameContext(storeContext)) this._stores.receive(bytes, sealed);
      return;
    }

    // Handle authentication responses
    if (this.authResponseHandler) {
      const commandId = (bytes[0] << 8) | bytes[1];
      if (commandId === 0x0050) {
        this.authResponseHandler(bytes);
        return;
      }
    }
    
    const hexString = this.bytesToHex(bytes.buffer);
    
    // Built-in config read handler
    if (this.configReadState.active && this.handleConfigReadNotification(bytes)) {
      return;
    }
    // Settings that come after the page stopped waiting for them.
    if (bytes[0] === 0x00 && bytes[1] === 0x40 && bytes.length > 4) {
      this.log(`BLE< 00 40 ... (${bytes.length}B)`, 'info');
      return;
    }
    
    // Built-in config write ACK handler
    if (this.configWriteState.active && this.handleConfigWriteNotification(bytes)) {
      return;
    }
    
    // Built-in firmware version handler
    if (this.firmwareVersionState.active && this.handleFirmwareVersionNotification(bytes)) {
      return;
    }

    // READ_IDENT (0x00 0x46 ...) reply; FF 46 = old firmware without IDENT (resolves null).
    if (this.identState.active && bytes.length >= 2 && (bytes[0] === 0x00 || bytes[0] === 0xFF) && bytes[1] === 0x46) {
      const st = this.identState;
      clearTimeout(st.timer);
      st.active = false;
      if (st.resolve) st.resolve(bytes[0] === 0x00 ? Uint8Array.from(bytes) : null);
      st.resolve = null;
      return;
    }
    
    if (this.actionInfoRead && bytes[1] === 0x4C && (bytes[0] === 0x00 || bytes[0] === 0xFF)) {
      this.actionInfoRead.finish(Uint8Array.from(bytes));
      return;
    }

    // MSD read (0x0044) response: 0x00 0x44 + 16 bytes
    if (this.msdReadState.active && this.handleMSDReadNotification(bytes)) {
      return;
    }
    
    const transfer = this.pipeWriteState || this.directWriteState;
    if (transfer?.qualifiedStore && bytes[1] >= 0x70 && bytes[1] <= 0x85) {
      if (!this._stores?.sameContext(storeContext) || !this._stores.sameContext(transfer.storeContext)) return;
      // Only a transfer in a secure session has sealed replies; an unclaimed display answers in plaintext.
      const { record, legacyKey } = transfer.storeContext;
      if ((record || legacyKey) && !sealed && bytes[0] !== 0xFF) return;
    }

    // Built-in pipe write (sliding-window) handler. Pipe and legacy direct-write
    // states are never simultaneously active, so this is checked before the
    // directWrite branch below.
    if (this.pipeWriteState && this.pipeWriteState.active && this.handlePipeWriteNotification(bytes, hexString)) {
      this.log(`BLE< ${hexString}`, 'info');
      return;
    }

    // Built-in direct write handler
    if (this.directWriteState && this.directWriteState.active && this.handleDirectWriteNotification(bytes, hexString)) {
      // Direct write notification was handled - log it for debugging
      this.log(`BLE< ${hexString}`, 'info');
      return;
    }
    
    // Built-in DFU handler
    if (this.dfuState.active && this.handleDFUNotification(bytes)) {
      return;
    }
    
    // Built-in generic command handlers
    if (this.handleGenericCommandNotification(bytes)) {
      return;
    }
    
    // Call custom notification handler
    if (this.onNotification) {
      this.onNotification(bytes, hexString, event);
    } else {
      this.log(`BLE< ${hexString}`, 'info');
    }
  }
  
  /**
   * Handle config read notifications (built-in handler)
   */
  handleConfigReadNotification(bytes) {
    if (bytes.length < 2) return false;
    
    const responseType = bytes[0];
    const command = bytes[1];
    
    // Authentication required error (0x00 0x40 0xFE) - check this first before length check
    if (responseType === 0x00 && command === 0x40 && bytes.length >= 3 && bytes[2] === 0xFE) {
      this.log('Config read requires authentication (0xFE)', 'error');
      this._finishConfigRead(null, new Error('Authentication required (0xFE)'));
      return true;
    }
    
    if (command === 0x40 && OpenDisplayBLE.isBusyReply(bytes)) {
      this._retryConfigRead();
      return true;
    }
    if (command === 0x40 && this.configReadState.busy) {   // the redraw is over
      this.configReadState.busy = 0;
      this.setStatus('Connected', true);
    }

    // Config read error (0xFF 0x40). FF 40 00 00 = no stored config (OpenDisplay § 11.1 MUST 5).
    if (responseType === 0xFF && command === 0x40) {
      const noConfig = bytes.length === 4 && bytes[2] === 0x00 && bytes[3] === 0x00;
      this.log(noConfig ? 'The device has no stored configuration' : 'Config read failed on device', noConfig ? 'warning' : 'error');
      this._finishConfigRead(null, OpenDisplayBLE.configReadError(noConfig));
      return true;
    }
    
    // Need at least 4 bytes for valid config read response
    if (bytes.length < 4) return false;
    
    // Config read response (0x00 0x40)
    if (responseType === 0x00 && command === 0x40) {
      const chunkNumber = bytes[2] | (bytes[3] << 8);
      
      if (chunkNumber === 0 && bytes.length >= 6 && (bytes[4] | (bytes[5] << 8)) === 0) {
        // total = 0: an empty config. Same meaning as FF 40 00 00 (OpenDisplay § 11.2 MUST 6).
        this.log('The device has no stored configuration (total 0)', 'warning');
        this._finishConfigRead(null, OpenDisplayBLE.configReadError(true));
        return true;
      }
      const dataStart = chunkNumber === 0 ? 6 : 4;
      const chunkData = Array.from(bytes.slice(dataStart));
      const prev = this.configReadState.chunks[chunkNumber];
      if (prev && prev.length === chunkData.length && prev.every((v, i) => v === chunkData[i])) {
        // An exact repeat (a retransmitted notification): drop it, do not count it twice.
        this.log(`Config read: chunk ${chunkNumber} repeated, ignored`, 'info');
        this._armConfigReadTimer();
        return true;
      }
      if (chunkNumber === 0) {
        // First chunk contains total length
        if (bytes.length >= 6) {
          this.configReadState.totalLength = bytes[4] | (bytes[5] << 8);
          const firstChunkDataSize = bytes.length - 6;
          // Firmware caps each config-read packet at 100 bytes (handleReadConfig),
          // leaving ~96 data bytes after the 4-byte response header.
          const subsequentChunkDataSize = 100 - 4;
          const remainingData = this.configReadState.totalLength - firstChunkDataSize;
          this.configReadState.expectedChunks = 1 + Math.ceil(remainingData / subsequentChunkDataSize);
          this.log(`Config read: ${this.configReadState.totalLength} bytes expected in ${this.configReadState.expectedChunks} chunks`, 'info');
        }
      }
      this.configReadState.chunks[chunkNumber] = chunkData;
      // Received = the bytes of the distinct chunks held, so a repeat or a replaced chunk
      // cannot finish the read early.
      this.configReadState.receivedLength = Object.values(this.configReadState.chunks)
        .reduce((n, c) => n + (c ? c.length : 0), 0);
      this._armConfigReadTimer();
      
      this.log(`Received chunk ${chunkNumber} (${bytes.length - (chunkNumber === 0 ? 6 : 4)} bytes)`, 'info');
      this.log(`Progress: ${this.configReadState.receivedLength}/${this.configReadState.totalLength} bytes`, 'info');
      
      // Progress callback
      if (this.configReadState.onProgress) {
        this.configReadState.onProgress(this.configReadState.receivedLength, this.configReadState.totalLength);
      }
      
      // Check if complete (chunk 0 carries the total, so nothing is complete without it)
      if (this.configReadState.chunks[0] && this.configReadState.receivedLength >= this.configReadState.totalLength) {
        this.log('All config chunks received, reconstructing...', 'info');
        this.reconstructConfig();
      }
      
      return true;
    }
    
    return false;
  }
  
  _clearConfigWriteTimer() {
    if (this.configWriteState.timeoutId) {
      clearTimeout(this.configWriteState.timeoutId);
      this.configWriteState.timeoutId = null;
    }
  }

  _resetConfigWriteAckWaiter() {
    this.configWriteState.expectedCommand = null;
    this.configWriteState.ackResolve = null;
    this.configWriteState.ackReject = null;
  }

  /**
   * Arm a promise that settles when the next config-write ack arrives.
   * Must be called BEFORE sending the chunk so a fast notification can't be
   * dropped while sendHexCommand's own await is still in flight.
   */
  _awaitConfigWriteAck(expectedCommand) {
    return new Promise((resolve, reject) => {
      this._clearConfigWriteTimer();
      this.configWriteState.expectedCommand = expectedCommand;
      this.configWriteState.ackResolve = resolve;
      this.configWriteState.ackReject = reject;
      this.configWriteState.timeoutId = setTimeout(() => {
        const rej = this.configWriteState.ackReject;
        this._resetConfigWriteAckWaiter();
        this.configWriteState.timeoutId = null;
        if (rej) {
          rej(new Error(`Config write ack timeout (command 0x${expectedCommand.toString(16)})`));
        }
      }, CONFIG_WRITE_ACK_TIMEOUT_MS);
    });
  }

  /**
   * Set up config-write state for a new transfer.
   */
  _beginConfigWrite(onComplete) {
    this._clearConfigWriteTimer();
    this.configWriteState.active = true;
    this.configWriteState.onComplete = onComplete || null;
    this._resetConfigWriteAckWaiter();
  }

  /**
   * Tear down config-write state and fire the optional callback.
   * onComplete convention: called with null on success, Error on failure.
   */
  _finishConfigWrite(err) {
    this._clearConfigWriteTimer();
    this._resetConfigWriteAckWaiter();
    this.configWriteState.active = false;
    if (!err) {
      this.partialUnavailable = false;
      this.resetPartialState();
    }
    const cb = this.configWriteState.onComplete;
    this.configWriteState.onComplete = null;
    if (cb) cb(err || null);
  }

  /**
   * Handle config write notifications (built-in handler).
   *
   * Matches the real firmware replies (communication.cpp): single-write / first
   * chunk uses command 0x41, subsequent/final chunks use command 0x42. Each ack
   * is 0x00 <cmd> 0x00 0x00 (ok) or 0xFF <cmd> 0x00 0x00 (error); the final 0x42
   * ack is the overall save result. A 3-byte 0x00 <cmd> 0xFE reply means auth is
   * required. Settles the pending ack waiter armed by _awaitConfigWriteAck.
   */
  handleConfigWriteNotification(bytes) {
    if (bytes.length < 2) return false;

    const responseType = bytes[0];
    const command = bytes[1];

    // Only 0x41 (single/first chunk) and 0x42 (subsequent/final chunk) are acks.
    if (command !== 0x41 && command !== 0x42) return false;

    const resolve = this.configWriteState.ackResolve;
    const reject = this.configWriteState.ackReject;
    // No pending waiter — stray or duplicate ack, let it fall through to logging.
    if (!resolve && !reject) return false;

    this._clearConfigWriteTimer();
    this._resetConfigWriteAckWaiter();

    // Authentication required (0x00 0x41 0xFE / 0x00 0x42 0xFE) — 3-byte reply. [FF][41|42][FE]
    // is the oversize refusal instead (Firmware_Unified shared/core/od_dispatch.c:149-176) and
    // goes to the failure branch below.
    if (responseType === 0x00 && bytes.length >= 3 && bytes[2] === 0xFE) {
      this.log('Config write requires authentication (0xFE)', 'error');
      if (reject) reject(new Error('Authentication required (0xFE)'));
      return true;
    }

    // Failure (0xFF 0x41 / 0xFF 0x42)
    if (responseType === 0xFF) {
      // 3.0 NACK bytes: 0x01 busy drawing (retry), 0x10 secrets need a claim, 0x11 other key.
      const code = bytes.length >= 3 ? bytes[2] : null;
      // 0x02 OD_ERR_CONFIG_READ_ONLY (OpenDisplay § 11.2 MUST 12): the configuration is read-only.
      const why = { 0x01: ' (display busy drawing; retry)', 0x02: ' (the configuration is read-only)',
        0x10: ' (claim the device first)', 0x11: ' (the config carries a different key)',
        0xFB: ' (the display left claim mode unclaimed less than 10 minutes ago; wait, or switch it off and on)',
        0xFE: ' (frame too long for the display)' }[code] || '';
      this.log('Config write failed on device' + why, 'error');
      const err = new Error('Config write failed' + why);
      err.nackFrame = Uint8Array.from(bytes);
      if (code === 0x02) err.configReadOnly = true;
      if (reject) reject(err);
      return true;
    }

    // Success ack (0x00 0x41 / 0x00 0x42)
    if (responseType === 0x00) {
      if (resolve) resolve();
      return true;
    }

    // Unexpected response type for a config-write command.
    if (reject) {
      reject(new Error(`Unexpected config write response (0x${responseType.toString(16)} 0x${command.toString(16)})`));
    }
    return true;
  }
  
  /**
   * Handle firmware version notifications (built-in handler)
   */
  handleFirmwareVersionNotification(bytes) {
    if (bytes.length < 2) return false;
    
    const responseType = bytes[0];
    const command = bytes[1];
    
    // Firmware version response (0x00 0x43)
    if (responseType === 0x00 && command === 0x43) {
      if (bytes.length < 6) {
        this.log('Firmware version response too short', 'error');
        this.firmwareVersionState.active = false;
        if (this.firmwareVersionState.onComplete) {
          this.firmwareVersionState.onComplete(null, new Error('Response too short'));
        }
        return true;
      }
      
      try {
        const major = bytes[2];
        const minor = bytes[3];
        const shaLength = bytes[4];
        let sha = '';
        // Trailing [patch] after SHA is optional (semver); old firmware omits it.
        let patch = null;

        if (shaLength > 0 && bytes.length >= 5 + shaLength) {
          const shaBytes = bytes.slice(5, 5 + shaLength);
          sha = Array.from(shaBytes).map(b => String.fromCharCode(b)).join('');
        }
        if (bytes.length > 5 + shaLength) {
          patch = bytes[5 + shaLength];
        }

        const versionInfo = {
          major: major,
          minor: minor,
          patch: patch,
          sha: sha
        };
        
        this.firmwareVersionState.active = false;
        if (this.firmwareVersionState.onComplete) {
          this.firmwareVersionState.onComplete(versionInfo, null);
        }
        if (this.onFirmwareVersion) {
          this.onFirmwareVersion(versionInfo);
        }
        return true;
      } catch (e) {
        this.log(`Error parsing firmware version: ${e.message}`, 'error');
        this.firmwareVersionState.active = false;
        if (this.firmwareVersionState.onComplete) {
          this.firmwareVersionState.onComplete(null, e);
        }
        return true;
      }
    }
    
    return false;
  }
  
  _clearMsdReadTimer() {
    if (this.msdReadState.timeoutId) {
      clearTimeout(this.msdReadState.timeoutId);
      this.msdReadState.timeoutId = null;
    }
  }

  /**
   * MSD read response (0x00 0x44 + 16 bytes manufacturer payload)
   */
  handleMSDReadNotification(bytes) {
    if (bytes.length < 2) return false;
    const responseType = bytes[0];
    const command = bytes[1];
    if (responseType !== 0x00 || command !== 0x44) return false;
    if (bytes.length >= 3 && bytes[2] === 0xFE) {
      this._clearMsdReadTimer();
      const cb = this.msdReadState.onComplete;
      this.msdReadState.onComplete = null;
      this.msdReadState.active = false;
      this.log('MSD read requires authentication (0xFE)', 'error');
      if (cb) cb(null, new Error('Authentication required (0xFE)'));
      return true;
    }
    this._clearMsdReadTimer();
    const cb = this.msdReadState.onComplete;
    this.msdReadState.onComplete = null;
    this.msdReadState.active = false;
    if (bytes.length < 18) {
      this.log('MSD read response too short', 'error');
      if (cb) cb(null, new Error('MSD response too short'));
      return true;
    }
    const msd = new Uint8Array(bytes.buffer, bytes.byteOffset + 2, 16);
    if (cb) cb(new Uint8Array(msd), null);
    return true;
  }
  
  /**
   * Read 16-byte MSD payload (same layout as BLE advertising manufacturer data body).
   * @param {function(null|Uint8Array, Error|null)=} onComplete
   * @returns {Promise<Uint8Array>}
   */
  async readMsd(onComplete) {
    if (!this.isConnected) {
      throw new Error('Not connected');
    }
    return new Promise((resolve, reject) => {
      this._clearMsdReadTimer();
      this.msdReadState.active = true;
      this.msdReadState.onComplete = (data, err) => {
        if (onComplete) onComplete(data, err);
        if (err) reject(err);
        else resolve(data);
      };
      this.msdReadState.timeoutId = setTimeout(() => {
        if (!this.msdReadState.active) return;
        this._clearMsdReadTimer();
        this.msdReadState.active = false;
        const cb = this.msdReadState.onComplete;
        this.msdReadState.onComplete = null;
        const e = new Error('MSD read timeout');
        if (cb) cb(null, e);
        reject(e);
      }, 8000);
      this.sendHexCommand('0044').catch((e) => {
        this._clearMsdReadTimer();
        this.msdReadState.active = false;
        const cb = this.msdReadState.onComplete;
        this.msdReadState.onComplete = null;
        if (cb) cb(null, e);
        reject(e);
      });
    });
  }
  
  /**
   * Handle generic command notifications (ACK, errors)
   */
  handleGenericCommandNotification(bytes) {
    if (bytes.length < 2) return false;
    
    const responseType = bytes[0];
    const command = bytes[1];

    // Generic auth-required reply: [0x00][cmd_lo][0xFE]
    if (OpenDisplayBLE.isAuthRequiredResponse(bytes)) {
      this._onAuthRequiredResponse(bytes);
      return true;
    }

    // Pending simple-command waiter (reboot, clear config, …)
    if (this.commandResponseState.active && command === this.commandResponseState.expectedCmd) {
      if (responseType === 0x00) {
        this._resolveCommandResponse();
        return true;
      }
      if (responseType === 0xFF) {
        this._rejectCommandResponse(new Error('Command rejected by device'));
        return true;
      }
    }
    
    // Command ACK (0x00 0x63)
    if (responseType === 0x00 && command === 0x63) {
      if (this.onCommandAck) {
        this.onCommandAck();
      }
      return true;
    }
    
    // General command error (0xFF 0xFF)
    if (responseType === 0xFF && command === 0xFF) {
      this.log('General command error (FFFF)', 'error');
      if (this.onCommandError) {
        this.onCommandError('FFFF');
      }
      return true;
    }
    
    return false;
  }
  
  /**
   * Handle DFU notifications (built-in handler)
   */
  handleDFUNotification(bytes) {
    if (bytes.length < 2) return false;
    
    const responseType = bytes[0];
    const command = bytes[1];
    
    // Block request (0x00 0xC6)
    if (responseType === 0x00 && command === 0xC6) {
      try {
        const hexString = this.bytesToHex(bytes.slice(2)).replace(/\s+/g, '');
        const blockRequest = new BlockRequest(hexString);
        blockRequest.display();
        
        this.dfuState.currentBlockId = blockRequest.blockId;
        if (this.dfuState.onProgress) {
          this.dfuState.onProgress(`Device requests Block ${blockRequest.blockId}`);
        }
        
        // Send ACK
        this.sendHexCommand("0002").then(() => {
          setTimeout(() => {
            this.sendDFUBlockData(blockRequest.blockId);
          }, 50);
        }).catch(error => {
          this.log(`DFU error: ${error.message}`, 'error');
          if (this.dfuState.onError) {
            this.dfuState.onError(error);
          }
        });
        return true;
      } catch (e) {
        this.log(`Error parsing Block Request (00C6): ${e.message}`, 'error');
        if (this.dfuState.onError) {
          this.dfuState.onError(e);
        }
        return true;
      }
    }
    
    // Part error (0x00 0xC4)
    if (responseType === 0x00 && command === 0xC4) {
      this.log(`Part Error Block ${this.dfuState.currentBlockId} Part ${this.dfuState.packetIndex}. Retrying...`, 'warning');
      if (this.dfuState.onProgress) {
        this.dfuState.onProgress(`Part Error Retry ${this.dfuState.packetIndex}...`);
      }
      setTimeout(() => this.sendNextDFUPart(), 100);
      return true;
    }
    
    // Part ACK (0x00 0xC5)
    if (responseType === 0x00 && command === 0xC5) {
      this.dfuState.packetIndex++;
      if (this.dfuState.packetIndex < this.dfuState.totalPackets) {
        this.sendNextDFUPart();
      } else {
        this.log(`Block ${this.dfuState.currentBlockId} ACKed. Waiting for next request...`, 'info');
        if (this.dfuState.onProgress) {
          this.dfuState.onProgress(`Block ${this.dfuState.currentBlockId} Sent.`);
        }
      }
      return true;
    }
    
    // Upload OK (0x00 0xC7)
    if (responseType === 0x00 && command === 0xC7) {
      this.log("Upload OK.", 'success');
      if (this.dfuState.onProgress) {
        this.dfuState.onProgress("Upload Complete.");
      }
      this.sendHexCommand("0003").catch(error => {
        this.log(`Error: ${error.message}`, 'error');
      });
      this.resetDFUState();
      if (this.dfuState.onComplete) {
        this.dfuState.onComplete(true, null);
      }
      return true;
    }
    
    // Data already present (0x00 0xC8)
    if (responseType === 0x00 && command === 0xC8) {
      this.log("Device: Data already present.", 'info');
      if (this.dfuState.onProgress) {
        this.dfuState.onProgress("Data already present.");
      }
      this.sendHexCommand("0003").catch(error => {
        this.log(`Error: ${error.message}`, 'error');
      });
      this.resetDFUState();
      if (this.dfuState.onComplete) {
        this.dfuState.onComplete(true, null);
      }
      return true;
    }
    
    // Firmware update successful (0x00 0xC9)
    if (responseType === 0x00 && command === 0xC9) {
      this.log("Firmware update successful ACK.", 'success');
      if (this.dfuState.onProgress) {
        this.dfuState.onProgress("FW Update OK.");
      }
      this.resetDFUState();
      if (this.dfuState.onComplete) {
        this.dfuState.onComplete(true, null);
      }
      return true;
    }
    
    return false;
  }
  
  /**
   * Reset DFU state
   */
  resetDFUState() {
    this.dfuState.active = false;
    this.dfuState.packets = [];
    this.dfuState.totalPackets = 0;
    this.dfuState.packetIndex = 0;
    this.dfuState.currentBlockId = 0;
    this.dfuState.imgArray = "";
    this.dfuState.imgArrayLen = 0;
  }
  
  /**
   * Send next DFU part
   */
  sendNextDFUPart() {
    if (this.dfuState.packetIndex >= this.dfuState.packets.length) {
      this.log("DFU: No more packets to send", 'error');
      return;
    }
    this.log(`Sending packet: ${this.dfuState.packets[this.dfuState.packetIndex]}`, 'info');
    this.sendCommand(this.hexToBytes("0065" + this.dfuState.packets[this.dfuState.packetIndex])).catch(error => {
      this.log(`Send Error: ${error.message}`, 'error');
      if (this.dfuState.onError) {
        this.dfuState.onError(error);
      }
    });
  }
  
  /**
   * Send DFU block data
   */
  async sendDFUBlockData(blockId, largeHexData = null) {
    const hexData = largeHexData || this.dfuState.imgArray;
    const blockSizeHex = (DFU_BLOCK_DATA_SIZE * 2);
    const totalBlocks = Math.ceil(hexData.length / blockSizeHex);
    
    if (blockId >= totalBlocks) {
      this.log(`Block ID ${blockId} exceeds total blocks (${totalBlocks}).`, 'error');
      if (this.dfuState.onError) {
        this.dfuState.onError(new Error(`Block ID ${blockId} exceeds total blocks`));
      }
      return;
    }
    
    const start = blockId * blockSizeHex;
    const end = start + blockSizeHex;
    const blockHexData = hexData.substring(start, end);
    this.log(`Processing block ${blockId + 1}/${totalBlocks}...`, 'info');
    
    // hexToByteArray creates a special format with length prefix and CRC
    const dataBytes = (() => {
      const byteArray = [];
      byteArray.push((blockHexData.length / 2) & 0xff);
      byteArray.push(((blockHexData.length / 2) >> 8) & 0xff);
      byteArray.push(0x00);
      byteArray.push(0x00);
      let theCrc = 0;
      for (let i = 0; i < blockHexData.length; i += 2) {
        theCrc += parseInt(blockHexData.substring(i, i + 2), 16);
        byteArray.push(parseInt(blockHexData.substring(i, i + 2), 16));
      }
      byteArray[2] = theCrc & 0xff;
      byteArray[3] = (theCrc >> 8) & 0xff;
      return byteArray;
    })();
    
    this.dfuState.packets = [];
    this.dfuState.totalPackets = Math.ceil(dataBytes.length / DFU_BLOCK_PART_DATA_SIZE);
    for (let i = 0; i < this.dfuState.totalPackets; i++) {
      const startIdx = i * DFU_BLOCK_PART_DATA_SIZE;
      const slice = dataBytes.slice(startIdx, startIdx + DFU_BLOCK_PART_DATA_SIZE);
      const packet = new BlockPart(blockId, i, slice);
      this.dfuState.packets.push(packet.toHexString());
    }
    this.dfuState.packetIndex = 0;
    this.sendNextDFUPart();
  }
  
  /**
   * Start DFU upload
   * @param {string} hexData - Hex string of firmware data
   * @param {Object} options - Options with onProgress, onComplete, onError callbacks
   */
  async startDFUUpload(hexData, options = {}) {
    if (!this.isConnected) {
      throw new Error('Not connected');
    }
    
    if (this.dfuState.active) {
      throw new Error('DFU upload already in progress');
    }
    
    this.dfuState.active = true;
    this.dfuState.imgArray = hexData;
    this.dfuState.imgArrayLen = hexData.length;
    this.dfuState.onProgress = options.onProgress || null;
    this.dfuState.onComplete = options.onComplete || null;
    this.dfuState.onError = options.onError || null;
    
    // DFU upload starts when device sends block request (0x00C6)
    // The handler will automatically process it
  }
  
  /**
   * Reconstruct config from chunks
   */
  reconstructConfig() {
    this._clearConfigReadTimer();
    const configBytes = [];
    // Get all chunk numbers and sort them
    const chunkNumbers = Object.keys(this.configReadState.chunks).map(Number).sort((a, b) => a - b);
    
    for (const chunkNum of chunkNumbers) {
      if (this.configReadState.chunks[chunkNum]) {
        configBytes.push(...this.configReadState.chunks[chunkNum]);
      }
    }
    
    this.log(`Reconstructed config: ${configBytes.length} bytes (expected: ${this.configReadState.totalLength}) from ${chunkNumbers.length} chunks`, 'info');
    
    if (configBytes.length !== this.configReadState.totalLength) {
      this.log(`WARNING: Length mismatch! Expected ${this.configReadState.totalLength}, got ${configBytes.length}`, 'warning');
    }
    
    // Call callback BEFORE resetting state
    if (this.configReadState.onComplete) {
      this.log(`Calling config read callback with ${configBytes.length} bytes`, 'info');
      try {
        this.configReadState.onComplete(configBytes, null);
      } catch (error) {
        this.log(`Error in config read callback: ${error.message}`, 'error');
      }
    } else {
      this.log('WARNING: Config read completed but no callback was set', 'warning');
    }
    
    // Reset state AFTER callback
    this.configReadState.active = false;
    this.configReadState.chunks = {};
    this.configReadState.receivedLength = 0;
    this.configReadState.totalLength = 0;
  }
  
  /**
   * Read config from device (built-in handler)
   */
  async readConfig(onComplete, onProgress = null) {
    if (!this.isConnected) {
      throw new Error('Not connected');
    }
    if (this._loginDue()) {
      try { await this.sec2Link.renew(); } catch (error) {
        if (onComplete) onComplete(null, error);
        return;
      }
    }
    
    this._clearConfigReadTimer();
    this.configReadState = {
      active: true,
      totalLength: 0,
      receivedLength: 0,
      chunks: {},
      expectedChunks: 0,
      onComplete: onComplete,
      onProgress: onProgress,
      timer: null
    };
    
    this.log('Reading current config from device...', 'info');
    this._armConfigReadTimer();
    await this.sendHexCommand('0040');
  }

  /** (Re)arm the config-read timer: each chunk must arrive within CONFIG_READ_CHUNK_TIMEOUT_MS. */
  _armConfigReadTimer() {
    const st = this.configReadState;
    if (!st || !st.active) return;
    if (st.timer) clearTimeout(st.timer);
    st.timer = setTimeout(() => {
      if (this.configReadState !== st || !st.active) return;
      this.log('Config read timed out (no reply from the device)', 'error');
      this._finishConfigRead(null, new Error('Config read timed out'));
    }, CONFIG_READ_CHUNK_TIMEOUT_MS);
  }
  /** The display is redrawing and refused the config read: ask again until it is done. */
  _retryConfigRead() {
    const st = this.configReadState;
    if (!st || !st.active) return;
    this._clearConfigReadTimer();
    st.busy = (st.busy || 0) + 1;
    if (st.busy > BUSY_RETRIES) {
      this._finishConfigRead(null, new Error('The display is still busy redrawing'));
      return;
    }
    if (st.busy === 1) this._sayRedrawing();
    st.timer = setTimeout(() => {
      if (this.configReadState !== st || !st.active) return;
      this._armConfigReadTimer();
      this.sendHexCommand('0040').catch(e => {
        if (this.configReadState === st && st.active) this._finishConfigRead(null, e);
      });
    }, BUSY_RETRY_MS);
  }
  _clearConfigReadTimer() {
    const st = this.configReadState;
    if (st && st.timer) { clearTimeout(st.timer); st.timer = null; }
  }
  /** End a config read with an error (or null bytes) and drop its state. */
  _finishConfigRead(bytes, err) {
    this._clearConfigReadTimer();
    const st = this.configReadState;
    st.active = false;
    if (st.busy && this.isConnected) this.setStatus('Connected', true);
    const cb = st.onComplete;
    st.chunks = {};
    st.receivedLength = 0;
    st.totalLength = 0;
    if (cb) cb(bytes, err || null);
  }
  /** The error a config read ends with: `noConfig` marks "the device stores no config" (FF 40 00 00 or total 0). */
  static configReadError(noConfig) {
    const e = new Error(noConfig ? 'The device has no stored configuration' : 'Config read failed');
    if (noConfig) e.noConfig = true;
    return e;
  }
  
  /**
   * Error handler
   */
  handleError(error) {
    // Enhanced error logging with all available details
    const errorDetails = {
      name: error.name || 'Unknown',
      message: error.message || 'No error message',
      code: error.code !== undefined ? error.code : 'N/A',
      stack: error.stack || 'No stack trace'
    };
    
    this.log(`Error: ${errorDetails.name} - ${errorDetails.message}`, 'error');
    this.log(`Error code: ${errorDetails.code}`, 'error');
    
    // Log additional context
    if (this.device) {
      this.log(`Device: ${this.device.name || this.device.id}`, 'error');
      this.log(`GATT connected: ${this.device.gatt?.connected || false}`, 'error');
    }
    if (this.gattServer) {
      this.log(`GATT Server connected: ${this.gattServer.connected || false}`, 'error');
    }
    if (this.service) {
      this.log(`Service available: true`, 'error');
    }
    if (this.characteristic) {
      this.log(`Characteristic available: true`, 'error');
    }
    
    // Log full error details for debugging
    this.log(`Full error details: ${JSON.stringify(errorDetails, null, 2)}`, 'error');
    
    this.setStatus(`Error: ${errorDetails.message}`, false);
    
    if (this.onError) {
      this.onError(error);
    }
  }
  
  /**
   * Utility: Convert hex string to Uint8Array
   */
  hexToBytes(hexString) {
    if (typeof hexString !== 'string') hexString = '';
    const cleanHex = hexString.replace(/[^0-9a-fA-F]/g, '');
    if (cleanHex.length % 2 !== 0) {
      this.log('Odd hex string length, padding with 0', 'warning');
      return new Uint8Array(0);
    }
    const bytes = new Uint8Array(cleanHex.length / 2);
    for (let i = 0; i < bytes.length; i++) {
      bytes[i] = parseInt(cleanHex.substr(i * 2, 2), 16);
    }
    return bytes;
  }
  
  /**
   * Utility: Convert ArrayBuffer/Uint8Array to hex string (space-separated)
   */
  bytesToHex(buffer) {
    const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
    return Array.from(bytes).map(b => b.toString(16).padStart(2, '0').toUpperCase()).join(' ');
  }
  
  /**
   * Convert hex string to Uint8Array (continuous hex, no spaces)
   */
  hexToUint8Array(hex) {
    if (typeof hex !== 'string') {
      return new Uint8Array(0);
    }
    const cleanHex = hex.replace(/[^0-9a-fA-F]/g, '');
    if (cleanHex.length % 2 !== 0) {
      this.log('Odd hex string length', 'warning');
      return new Uint8Array(0);
    }
    const byteLength = Math.floor(cleanHex.length / 2);
    const bytes = new Uint8Array(byteLength);
    for (let i = 0; i < byteLength; i++) {
      const byteHex = cleanHex.substr(i * 2, 2);
      bytes[i] = parseInt(byteHex, 16);
      if (isNaN(bytes[i])) {
        this.log(`Invalid hex byte "${byteHex}" at position ${i * 2}`, 'warning');
        bytes[i] = 0;
      }
    }
    return bytes;
  }
  
  /**
   * Parse Uint8 from hex string (little-endian, 2 hex chars)
   */
  fromHexUint8(hex) {
    return parseInt(hex.substring(0, 2), 16);
  }
  
  /**
   * Parse Uint16 from hex string (little-endian, 4 hex chars)
   */
  fromHexUint16LE(hex) {
    return parseInt(hex.substring(2, 4) + hex.substring(0, 2), 16);
  }
  
  /**
   * Parse Uint32 from hex string (little-endian, 8 hex chars)
   */
  fromHexUint32LE(hex) {
    return parseInt(hex.substring(6, 8) + hex.substring(4, 6) + hex.substring(2, 4) + hex.substring(0, 2), 16) >>> 0;
  }
  
  /**
   * Get packet size for a given packet ID (from YAML)
   */
  getPacketSize(packetId) {
    // If YAML hasn't loaded yet, log warning
    if (Object.keys(this.packetSizes).length === 0) {
      if (this.configYAML === null) {
        this.log(`Packet size lookup for 0x${packetId.toString(16)}: YAML not loaded yet, packet sizes unavailable`, 'warning');
      } else {
        this.log(`Packet size lookup for 0x${packetId.toString(16)}: YAML loaded but no packet sizes calculated (parsing may have failed)`, 'warning');
      }
      return null;
    }
    
    // Burned lab-draft ids 0x2E-0x31 (fixed sizes, never reused; config.yaml burned_packet_ids):
    // stepped over so the drive packets after them are still found.
    const BURNED = { 0x2e: 157, 0x2f: 541, 0x30: 116, 0x31: 36 };
    if (BURNED[packetId] != null && this.packetSizes[packetId] === undefined) return BURNED[packetId];
    const size = this.packetSizes[packetId];
    if (size === undefined) {
      this.log(`Packet size lookup for 0x${packetId.toString(16)} (${packetId}): Unknown packet type. Available: ${Object.keys(this.packetSizes).map(k => '0x' + parseInt(k).toString(16) + '(' + k + ')').join(', ') || 'none'}`, 'warning');
    }
    return size || null;
  }
  
  /**
   * Get field offset for a packet type and field name (from YAML)
   */
  getFieldOffset(packetId, fieldName) {
    const offsets = this.packetFieldOffsets[packetId];
    if (!offsets) return null;
    return offsets[fieldName] !== undefined ? offsets[fieldName] : null;
  }
  
  /**
   * Parse display packet fields from raw bytes (using YAML-defined offsets)
   * @param {Uint8Array} packetData - The display packet payload (starting after packet number and ID)
   * @returns {Object|null} Parsed display config or null if invalid
   */
  parseDisplayPacketFields(packetData) {
    if (!packetData || packetData.length < 22) {
      return null;
    }
    
    const packetId = 0x20; // Display packet ID
    const offsets = this.packetFieldOffsets[packetId];
    if (!offsets) {
      this.log('Display packet offsets not available from YAML', 'warning');
      return null;
    }
    
    const getOffset = (fieldName) => offsets[fieldName];
    const readUint16 = (offset) => packetData[offset] | (packetData[offset + 1] << 8);
    
    const result = {
      instanceNumber: packetData[getOffset('instance_number')],
      displayTechnology: packetData[getOffset('display_technology')],
      panelIcType: readUint16(getOffset('panel_ic_type')),
      pixelWidth: readUint16(getOffset('pixel_width')),
      pixelHeight: readUint16(getOffset('pixel_height')),
      activeWidthMm: readUint16(getOffset('active_width_mm')),
      activeHeightMm: readUint16(getOffset('active_height_mm')),
      tagType: readUint16(getOffset('legacy_tagtype')),
      rotation: packetData[getOffset('rotation')],
      resetPin: packetData[getOffset('reset_pin')],
      busyPin: packetData[getOffset('busy_pin')],
      dcPin: packetData[getOffset('dc_pin')],
      csPin: packetData[getOffset('cs_pin')],
      dataPin: packetData[getOffset('data_pin')],
      partialUpdateSupport: packetData[getOffset('partial_update_support')],
      colorScheme: packetData[getOffset('color_scheme')],
      transmissionModes: packetData[getOffset('transmission_modes')],
      clkPin: packetData[getOffset('clk_pin')]
    };
    
    // full_update_mC is optional (may not be in all packets)
    const fullUpdateMcOffset = getOffset('full_update_mC');
    if (fullUpdateMcOffset !== null && packetData.length >= fullUpdateMcOffset + 2) {
      result.fullUpdateMc = readUint16(fullUpdateMcOffset);
    } else {
      result.fullUpdateMc = null;
    }
    // Frame layout (structs 2.5, firmware 3.2): offsets 33-41, reserved 42-45. Read at fixed
    // offsets so an older config.yaml cannot hide them. 0 everywhere = the linear frame.
    result.frameLayout = packetData.length >= 46 ? {
      frame_split: packetData[33], frame_scan: packetData[34],
      part_width: readUint16(35), part_stride: readUint16(37),
      plane_invert: packetData[39], pixel_pack: packetData[40], row_order: packetData[41],
      reserved: Array.from(packetData.slice(42, 46))
    } : null;
    
    return result;
  }
  
  /**
   * Parse power option packet fields from raw bytes (using YAML-defined offsets)
   * @param {Uint8Array} packetData - The power option packet payload (starting after packet number and ID)
   * @returns {Object|null} Parsed power option config or null if invalid
   */
  parsePowerOptionPacketFields(packetData) {
    if (!packetData || packetData.length < 18) {
      return null;
    }
    
    const packetId = 0x04; // Power option packet ID
    const offsets = this.packetFieldOffsets[packetId];
    if (!offsets) {
      this.log('Power option packet offsets not available from YAML', 'warning');
      return null;
    }
    
    const getOffset = (fieldName) => offsets[fieldName];
    const readUint16 = (offset) => packetData[offset] | (packetData[offset + 1] << 8);
    const readUint24 = (offset) => packetData[offset] | (packetData[offset + 1] << 8) | (packetData[offset + 2] << 16);
    const readUint32 = (offset) => packetData[offset] | (packetData[offset + 1] << 8) | (packetData[offset + 2] << 16) | (packetData[offset + 3] << 24);
    
    const batteryCapacityOffset = getOffset('battery_capacity_mah');
    const deepSleepCurrentOffset = getOffset('deep_sleep_current_ua');
    const capacityEstimatorOffset = getOffset('capacity_estimator');
    const screenTimeoutOffset = getOffset('screen_timeout_seconds');
    const minWakeTimeOffset = getOffset('min_wake_time_seconds');

    const result = {
      powerMode: packetData[getOffset('power_mode')],
      batteryCapacity: batteryCapacityOffset !== null ? readUint24(batteryCapacityOffset) : null,
      capacityEstimator: capacityEstimatorOffset !== null ? packetData[capacityEstimatorOffset] : null,
      deepSleepCurrent: deepSleepCurrentOffset !== null && packetData.length >= deepSleepCurrentOffset + 4 ? 
                       readUint32(deepSleepCurrentOffset) : null,
      minWakeTimeSeconds: minWakeTimeOffset !== undefined && packetData.length >= minWakeTimeOffset + 2
                          ? readUint16(minWakeTimeOffset) : null,
      screenTimeoutSeconds: screenTimeoutOffset !== undefined && packetData.length > screenTimeoutOffset
                            ? packetData[screenTimeoutOffset] : null
    };
    
    return result;
  }
  
  /**
   * Utility: Delay promise
   */
  delay(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
  }
  
  /**
   * Calculate CRC16-CCITT checksum
   */
  crc16ccitt(buf) {
    let crc = 0xFFFF;
    const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
    for (let b of bytes) {
      crc ^= (b << 8);
      for (let i = 0; i < 8; i++) {
        if (crc & 0x8000) {
          crc = ((crc << 1) ^ 0x1021) & 0xFFFF;
        } else {
          crc = (crc << 1) & 0xFFFF;
        }
      }
    }
    return crc & 0xFFFF;
  }

  /**
   * CRC-16/CCITT-FALSE over an outer config container body, with the first
   * two (length) bytes treated as zero. Matches the toolbox writer and the
   * firmware's config_toolbox_outer_crc16: the toolbox computes the CRC while
   * the length bytes are still 0,0 and writes the real length afterward, so
   * read-back must zero those bytes to agree. Advisory only.
   */
  crc16ccittOuter(body) {
    const b = body instanceof Uint8Array ? body : new Uint8Array(body);
    if (b.length < 2) return this.crc16ccitt(b);
    const tmp = new Uint8Array(b.length);
    tmp[0] = 0;
    tmp[1] = 0;
    tmp.set(b.subarray(2), 2);
    return this.crc16ccitt(tmp);
  }

  /**
   * Convert number to little-endian byte array
   */
  numToBytesLE(num, size) {
    const out = [];
    for (let i = 0; i < size; i++) {
      out.push(num & 0xFF);
      num = num >> 8;
    }
    return out;
  }
  
  /**
   * Write config to device (non-chunked, for small configs).
   *
   * Resolves only once the device acks the write (0x00 0x41), rejects with a
   * descriptive Error on failure (0xFF 0x41) or auth-required (0x00 0x41 0xFE),
   * and rejects on timeout so a dead connection can't hang forever. The optional
   * onComplete callback is still called with null on success / Error on failure.
   */
  async writeConfig(configBytes, onComplete) {
    if (!this.isConnected) {
      throw new Error('Not connected');
    }
    if (this._loginDue()) await this.sec2Link.renew();

    this._stores?.invalidate();
    if (configBytes.length > 200) {
      // Use chunked write for large configs (it owns the write-state lifecycle).
      return await this.writeConfigChunked(configBytes, onComplete);
    }

    this._beginConfigWrite(onComplete);
    try {
      // Small config - send in one command (0x0041). Arm the ack waiter first.
      const hexPayload = this.bytesToHex(configBytes).replace(/\s+/g, '');
      const ackPromise = this._awaitConfigWriteAck(0x41);
      await this.sendHexCommand('0041' + hexPayload);
      await ackPromise;
      this.log('Config write successful', 'success');
      this._finishConfigWrite(null);
    } catch (err) {
      this._finishConfigWrite(err);
      throw err;
    }
  }
  
  /**
   * READ_IDENT (0x0046): [0x00][0x46][proto_minor][target][count] then count x
   * {ic:u16, w:u16, h:u16, scheme} and, on firmware that has it, one flags byte
   * (bit0 config-driven, bit1 needs migration). Pre-auth. Firmware that does not know the
   * opcode stays silent, so this resolves null after timeoutMs -- only ask 3.x devices.
   * Resolves the raw reply bytes; parse with OpenDisplayV3.parseReadIdent().
   */
  readIdent(timeoutMs = READ_IDENT_TIMEOUT_MS) {
    if (!this.isConnected) return Promise.resolve(null);
    // One reply slot: a second caller while a read is in flight shares it instead of
    // overwriting the first caller's resolver (which would then only time out).
    if (this._identPending) return this._identPending;
    const p = new Promise(resolve => {
      const st = this.identState;
      st.active = true;
      st.resolve = resolve;
      st.timer = setTimeout(() => { st.active = false; st.resolve = null; resolve(null); }, timeoutMs);
      this.sendHexCommand('0046').catch(() => { clearTimeout(st.timer); st.active = false; st.resolve = null; resolve(null); });
    });
    this._identPending = p;
    const clear = () => { if (this._identPending === p) this._identPending = null; };
    p.then(clear, clear);
    return p;
  }

  // Return the reply as sent so the caller can distinguish a refusal from a missing reply.
  readActionInfo(timeoutMs = READ_IDENT_TIMEOUT_MS, login = this._loginDue()) {
    if (!this.isConnected) return Promise.resolve(null);
    if (this.actionInfoRead) return this.actionInfoRead.promise;
    if (login) return this.sec2Link.renew().then(() => this.readActionInfo(timeoutMs, false), () => null);
    const read = {};
    read.promise = new Promise(resolve => {
      const timer = setTimeout(() => read.finish(null), timeoutMs);
      read.finish = bytes => {
        if (this.actionInfoRead !== read) return;
        clearTimeout(timer);
        this.actionInfoRead = null;
        resolve(bytes);
      };
    });
    this.actionInfoRead = read;
    this.sendHexCommand('004C').catch(() => read.finish(null));
    return read.promise;
  }

  /**
   * Read firmware version from device
   */
  async readFirmwareVersion(onComplete) {
    if (!this.isConnected) {
      throw new Error('Not connected');
    }
    
    const st = this.firmwareVersionState;
    if (st.timer) clearTimeout(st.timer);
    let settled = false;
    const done = (info, err) => {
      if (settled) return;
      settled = true;
      clearTimeout(st.timer);
      st.timer = null;
      if (onComplete) onComplete(info, err);
    };
    st.active = true;
    st.onComplete = done;
    // Never wait forever (OpenDisplay § 11.2 MUST 3): a silent or refusing device ends the read.
    st.timer = setTimeout(() => {
      if (st.onComplete !== done || !st.active) return;
      st.active = false;
      done(null, new Error('No firmware version reply'));
    }, FIRMWARE_VERSION_TIMEOUT_MS);
    
    await this.sendHexCommand('0043');
  }
  
  /**
   * Write config to device (chunked, for large configs).
   *
   * Paces on the device's per-chunk acks instead of a blind delay: sends the
   * first chunk (0x0041 + 2-byte LE total size + data) and awaits its 0x41 ack,
   * then sends each subsequent chunk (0x0042 + data) and awaits its 0x42 ack.
   * The final 0x42 ack is the overall save result. Any failure or auth-required
   * (0xFE) reply aborts the transfer and rejects. Resolves only on the final ack.
   */
  async writeConfigChunked(configBytes, onComplete) {
    if (!this.isConnected) {
      throw new Error('Not connected');
    }

    this._stores?.invalidate();
    this._beginConfigWrite(onComplete);
    try {
      const chunkSize = 200;
      const totalChunks = Math.ceil(configBytes.length / chunkSize);

      this.log(`Sending ${configBytes.length} bytes in ${totalChunks} chunks (${chunkSize} bytes each)...`, 'info');

      // First chunk with total size (command 0x0041). Arm the ack waiter first.
      const firstChunk = configBytes.slice(0, chunkSize);
      const totalSizeBytes = new Uint8Array(2);
      totalSizeBytes[0] = configBytes.length & 0xFF;
      totalSizeBytes[1] = (configBytes.length >> 8) & 0xFF;
      const firstChunkWithSize = new Uint8Array(2 + firstChunk.length);
      firstChunkWithSize.set(totalSizeBytes, 0);
      firstChunkWithSize.set(firstChunk, 2);
      const hexPayload = this.bytesToHex(firstChunkWithSize).replace(/\s+/g, '');
      const firstAck = this._awaitConfigWriteAck(0x41);
      await this.sendHexCommand('0041' + hexPayload);
      await firstAck;

      // Subsequent chunks (command 0x0042), paced on each chunk's ack.
      for (let i = 1; i < totalChunks; i++) {
        const start = i * chunkSize;
        const end = Math.min(start + chunkSize, configBytes.length);
        const chunk = configBytes.slice(start, end);
        const chunkHex = this.bytesToHex(chunk).replace(/\s+/g, '');
        const ack = this._awaitConfigWriteAck(0x42);
        await this.sendHexCommand('0042' + chunkHex);
        await ack;
      }

      this.log('Config write successful', 'success');
      this._finishConfigWrite(null);
    } catch (err) {
      this._finishConfigWrite(err);
      throw err;
    }
  }
  
  /**
   * Parse config bytes into structured format
   * Returns: { length, version, crcGiven, crcCheck, packets: [...] }
   * Note: This is a simplified parser that extracts packet structure without schema dependency
   */
  parseConfigBytes(configBytes) {
    const view = configBytes instanceof Uint8Array ? configBytes : new Uint8Array(configBytes);
    
    if (view.length < 3) {
      throw new Error('Config data too short');
    }
    
    const len = view[0] | (view[1] << 8);
    const version = view[2];
    
    if (len !== view.length) {
      this.log(`Length mismatch: claimed ${len}, actual ${view.length}`, 'warning');
    }
    
    const crcGiven = view[view.length - 2] | (view[view.length - 1] << 8);
    const body = view.slice(0, view.length - 2);
    const crcCheck = this.crc16ccittOuter(body);
    
    const result = {
      length: len,
      version: version,
      crcGiven: crcCheck === crcGiven,
      crcValue: crcGiven,
      crcCalculated: crcCheck,
      packets: []
    };
    
    // Parse packets using YAML-defined sizes
    let offset = 3;
    const dataEnd = view.length - 2; // Exclude CRC
    
    while (offset < dataEnd) {
      // Need at least 2 bytes for packet number and ID
      if (offset + 2 > dataEnd) {
        this.log(`Not enough bytes for packet header at offset ${offset} (need 2, have ${dataEnd - offset})`, 'warning');
        break;
      }
      
      const packetNumber = view[offset];
      const packetId = view[offset + 1];

      // LENGTH-PREFIXED range (structs 2.2): ids 0x80+ carry [length:2 LE]
      // after the header, so ANY of them -- known (0xAE-0xB1 drive data) or
      // not -- parses without a schema entry and an unknown one no longer
      // abandons the tail.
      if (packetId >= 0x80) {
        if (offset + 4 > dataEnd) {
          this.log(`Packet 0x${packetId.toString(16)} at ${offset}: truncated length header`, 'warning');
          break;
        }
        const exLen = view[offset + 2] | (view[offset + 3] << 8);
        if (offset + 4 + exLen > dataEnd) {
          this.log(`Packet 0x${packetId.toString(16)}: body ${exLen} B runs past the CRC`, 'warning');
          break;
        }
        result.packets.push({
          number: packetNumber,
          id: packetId,
          idHex: '0x' + packetId.toString(16).padStart(2, '0').toUpperCase(),
          data: Array.from(view.slice(offset + 4, offset + 4 + exLen)),
          dataLength: exLen,
          lengthPrefixed: true
        });
        offset += 4 + exLen;
        continue;
      }

      // Get packet payload size from YAML schema (does not include header)
      const payloadSize = this.getPacketSize(packetId);

      if (payloadSize === null) {
        // Unknown packet type - skip it and stop parsing
        this.log(`Unknown packet type 0x${packetId.toString(16).padStart(2, '0')}, skipping`, 'warning');
        this.log(`Packet size lookup for 0x${packetId.toString(16)} (${packetId}): Unknown packet type. Available: ${Object.keys(this.packetSizes).map(k => `0x${parseInt(k).toString(16)}(${k})`).join(', ')}`, 'warning');
        break;
      }
      
      // Total packet size = header (2 bytes) + payload size
      const totalPacketSize = 2 + payloadSize;
      
      // Check if we have enough bytes for the complete packet (header + payload)
      if (offset + totalPacketSize > dataEnd) {
        this.log(`Packet 0x${packetId.toString(16)} at offset ${offset}: need ${totalPacketSize} bytes (2 header + ${payloadSize} payload), have ${dataEnd - offset} remaining`, 'warning');
        break;
      }
      
      // Move past packet header (number + ID) to read payload
      offset += 2;
      
      const packetData = view.slice(offset, offset + payloadSize);
      
      const packetInfo = {
        number: packetNumber,
        id: packetId,
        idHex: '0x' + packetId.toString(16).padStart(2, '0').toUpperCase(),
        data: Array.from(packetData),
        dataLength: packetData.length
      };
      
      // Extract structured data for known packet types
      if (packetId === 0x20) {
        // Display packet (0x20) - extract all fields
        const displayFields = this.parseDisplayPacketFields(packetData);
        if (displayFields) {
          packetInfo.displayConfig = displayFields;
        } else {
          this.log(`Display packet (0x20) parsing failed: ${packetData.length} bytes`, 'warning');
        }
      } else if (packetId === 0x04) {
        // Power option packet (0x04) - extract key fields
        const powerFields = this.parsePowerOptionPacketFields(packetData);
        if (powerFields) {
          packetInfo.powerOption = powerFields;
        }
      }
      
      result.packets.push(packetInfo);
      
      // Move past the payload (header was already skipped above with offset += 2)
      offset += payloadSize;
    }
    
    return result;
  }
  
  /**
   * Extract display configuration from parsed config
   * Returns the first display config found (instance 0) or null
   */
  extractDisplayConfig(parsedConfig) {
    if (!parsedConfig || !parsedConfig.packets) {
      return null;
    }
    
    // Find the first display packet (0x20), prefer instance 0
    let displayPacket = null;
    for (const packet of parsedConfig.packets) {
      if (packet.id === 0x20 && packet.displayConfig) {
        if (packet.displayConfig.instanceNumber === 0) {
          return packet.displayConfig;
        }
        if (!displayPacket) {
          displayPacket = packet.displayConfig;
        }
      }
    }
    
    return displayPacket;
  }
  
  /**
   * Reboot device
   */
  async reboot() {
    if (!this.isConnected) {
      throw new Error('Not connected');
    }
    this._stores?.invalidate();
    if (this._loginDue()) await this.sec2Link.renew();
    const responsePromise = this._waitForCommandResponse(0x0F, 3000);
    await this.sendHexCommand('000F');
    await responsePromise;
  }

  /**
   * Clear stored configuration (CMD 0x0045)
   */
  async clearConfig() {
    if (!this.isConnected) {
      throw new Error('Not connected');
    }
    this._stores?.invalidate();
    if (this._loginDue()) await this.sec2Link.renew();
    const responsePromise = this._waitForCommandResponse(0x45, 8000, { fireAndForget: false });
    await this.sendHexCommand('0045');
    await responsePromise;
  }

  /**
   * Power off via D-FF latch (CMD 0x0052). Fire-and-forget: success ACK may not
   * arrive before the rail is cut; NACK means no latch hardware on this target.
   */
  async powerOff() {
    if (!this.isConnected) {
      throw new Error('Not connected');
    }
    if (this._loginDue()) await this.sec2Link.renew();
    const responsePromise = this._waitForCommandResponse(0x52, 2000);
    await this.sendHexCommand('0052');
    await responsePromise;
  }

  /**
   * Request Silicon Labs OTA Apploader / bootloader (CMD 0x0051). Disables auto-reconnect
   * so the browser does not hammer the app GATT while the radio stack is in DFU mode.
   */
  async rebootToBootloader() {
    if (!this.isConnected) {
      throw new Error('Not connected');
    }
    this.autoReconnectEnabled = false;
    await this.sendHexCommand('0051');
  }

  /**
   * Detect color from RGB values based on color scheme
   * @param {number} r - Red component (0-255)
   * @param {number} g - Green component (0-255)
   * @param {number} b - Blue component (0-255)
   * @param {number} colorScheme - Color scheme (0-8)
   * @returns {string} Color name ('black', 'white', 'red', 'yellow', 'green', 'blue', 'orange')
   */
  detectColor(r, g, b, colorScheme) {
    if (colorScheme === 6) {
      const y = 0.299 * r + 0.587 * g + 0.114 * b;
      const lev = Math.min(15, Math.max(0, Math.round((y * 15) / 255)));
      if (lev <= 2) return 'black';
      if (lev >= 13) return 'white';
      return 'gray_mid';
    }
    if (colorScheme === 5) {
      const gray = (r + g + b) / 3;
      if (gray < 64) return 'black';
      if (gray < 128) return 'gray1';
      if (gray < 192) return 'gray2';
      return 'white';
    }
    
    const colorWhite = [255, 255, 255];
    const colorBlack = [0, 0, 0];
    const colorRed = [255, 0, 0];
    const colorYellow = [255, 255, 0];
    const colorGreen = [0, 255, 0];
    const colorBlue = [0, 0, 255];
    const colorOrange = [255, 128, 0];
    const availableColors = [];
    
    availableColors.push({ color: colorBlack, name: 'black' });
    availableColors.push({ color: colorWhite, name: 'white' });
    if (colorScheme === 1 || colorScheme === 3 || colorScheme === 4 || colorScheme === 7 || colorScheme === 8) {
      availableColors.push({ color: colorRed, name: 'red' });
    }
    if (colorScheme === 2 || colorScheme === 3 || colorScheme === 4 || colorScheme === 7 || colorScheme === 8) {
      availableColors.push({ color: colorYellow, name: 'yellow' });
    }
    if (colorScheme === 4 || colorScheme === 7 || colorScheme === 8) {
      availableColors.push({ color: colorGreen, name: 'green' });
      availableColors.push({ color: colorBlue, name: 'blue' });
    }
    if (colorScheme === 7) {
      availableColors.push({ color: colorOrange, name: 'orange' });
    }
    
    let minDist = Infinity;
    let nearestColor = 'white';
    for (const colorInfo of availableColors) {
      const dist = Math.sqrt(
        Math.pow(r - colorInfo.color[0], 2) +
        Math.pow(g - colorInfo.color[1], 2) +
        Math.pow(b - colorInfo.color[2], 2)
      );
      if (dist < minDist) {
        minDist = dist;
        nearestColor = colorInfo.name;
      }
    }
    return nearestColor;
  }

  /**
   * Find nearest color RGB array for dithering
   * @param {number} r - Red component (0-255)
   * @param {number} g - Green component (0-255)
   * @param {number} b - Blue component (0-255)
   * @param {number} colorScheme - Color scheme (0-8)
   * @returns {Array} RGB array [r, g, b] of nearest color
   */
  findNearestColor(r, g, b, colorScheme) {
    if (colorScheme === 6) {
      const y = 0.299 * r + 0.587 * g + 0.114 * b;
      const lev = Math.min(15, Math.max(0, Math.round((y * 15) / 255)));
      const v = Math.round((lev * 255) / 15);
      return [v, v, v];
    }
    if (colorScheme === 5) {
      const gray = (r + g + b) / 3;
      if (gray < 64) {
        return [0, 0, 0];
      } else if (gray < 128) {
        return [85, 85, 85];
      } else if (gray < 192) {
        return [170, 170, 170];
      } else {
        return [255, 255, 255];
      }
    }
    const colorWhite = [255, 255, 255];
    const colorBlack = [0, 0, 0];
    const colorRed = [255, 0, 0];
    const colorYellow = [255, 255, 0];
    const colorGreen = [0, 255, 0];
    const colorBlue = [0, 0, 255];
    const colorOrange = [255, 128, 0];
    const availableColors = [];
    availableColors.push({ color: colorBlack, name: 'black' });
    availableColors.push({ color: colorWhite, name: 'white' });
    if (colorScheme === 1 || colorScheme === 3 || colorScheme === 4 || colorScheme === 7 || colorScheme === 8) {
      availableColors.push({ color: colorRed, name: 'red' });
    }
    if (colorScheme === 2 || colorScheme === 3 || colorScheme === 4 || colorScheme === 7 || colorScheme === 8) {
      availableColors.push({ color: colorYellow, name: 'yellow' });
    }
    if (colorScheme === 4 || colorScheme === 7 || colorScheme === 8) {
      availableColors.push({ color: colorGreen, name: 'green' });
      availableColors.push({ color: colorBlue, name: 'blue' });
    }
    if (colorScheme === 7) {
      availableColors.push({ color: colorOrange, name: 'orange' });
    }
    let minDist = Infinity;
    let nearestColor = colorWhite;
    for (const colorInfo of availableColors) {
      const dist = Math.sqrt((r - colorInfo.color[0]) ** 2 + (g - colorInfo.color[1]) ** 2 + (b - colorInfo.color[2]) ** 2);
      if (dist < minDist) {
        minDist = dist;
        nearestColor = colorInfo.color;
      }
    }
    return nearestColor;
  }

  /**
   * Apply dithering to a canvas context using the epaper-dithering WASM core.
   * @param {CanvasRenderingContext2D} ctx - Canvas 2D context
   * @param {number} width - Canvas width
   * @param {number} height - Canvas height
   * @param {number} colorScheme - Color scheme (0-8)
   * @param {string} ditheringType - Mode value from OpenDisplayDither.MODES, or 'auto'
   * @param {object} [options] - panelIcType, paletteId, realistic and pre-dither adjustments
   * @returns {Promise<object>} Dither result including palette indices for encoding
   */
  async applyDithering(ctx, width, height, colorScheme, ditheringType, options = {}) {
    const lib = await OpenDisplayBLE.ditherReady();
    const imageData = ctx.getImageData(0, 0, width, height);
    const result = lib.dither(imageData, {
      ...options,
      scheme: colorScheme,
      mode: ditheringType,
    });
    lib.paint(ctx, width, height, result.indices, result.preview);
    return result;
  }

  /**
   * Build one wire value per pixel, in canvas order.
   * Prefers palette indices produced by applyDithering; otherwise matches canvas RGB
   * the way this encoder always has.
   * @param {Uint8ClampedArray} pixels - RGBA pixel data
   * @param {number} count - Pixel count
   * @param {number} colorScheme - Color scheme (0-8)
   * @param {number|null} panelIcType - Panel IC type, for the 4-gray LUT
   * @param {Uint8Array|null} ditherIndices - Palette index per pixel
   * @param {number[]|null} ditherWireMap - Palette index to wire value
   * @returns {Uint8Array}
   */
  buildWireCodes(pixels, count, colorScheme, panelIcType, ditherIndices, ditherWireMap, codeMap4 = null, unitCodes = null) {
    const codes = new Uint8Array(count);
    // Firmware 3.x with a measured single-pass palette (0xB0, od-calibration.js unitPalette()):
    // unitCodes[i] is the STORED panel code of the scheme's colour i (black, white, [yellow],
    // [red]). 0xB0 codes are panel codes already past code_map, so they go on the wire as they
    // are: neither codeMap4 (0xB1) nor the 2.x yellow/red swap may touch them
    // (Firmware_Unified shared/protocol/opendisplay_structs.h, DisplayCalibrationEntry).
    const UNIT_NAMES = { 0: ['black', 'white'], 1: ['black', 'white', 'red'],
      2: ['black', 'white', 'yellow'], 3: ['black', 'white', 'yellow', 'red'] }[colorScheme];
    if (unitCodes && UNIT_NAMES && unitCodes.length === UNIT_NAMES.length) {
      if (ditherIndices && ditherIndices.length === count) {
        for (let i = 0; i < count; i++) codes[i] = unitCodes[ditherIndices[i]] ?? 0;
        return codes;
      }
      for (let i = 0; i < count; i++) {
        const p = i * 4;
        const at = UNIT_NAMES.indexOf(this.detectColor(pixels[p], pixels[p + 1], pixels[p + 2], colorScheme));
        codes[i] = unitCodes[at < 0 ? 0 : at] ?? 0;
      }
      return codes;
    }
    // Firmware 3.x (config-driven): the 4-colour panel codes come from the device's 0xB1
    // code_map (logical index black/white/yellow/red -> panel code), applied here and nowhere
    // else -- the per-panel-id yellow/red swap of 2.x (dither.js wireMap) must not stack on it.
    // Callers pass codeMap4 only for 3.x devices; 2.x keeps the code below unchanged.
    if (colorScheme === 3 && codeMap4 && codeMap4.length === 4) {
      if (ditherIndices && ditherIndices.length === count) {
        for (let i = 0; i < count; i++) codes[i] = codeMap4[ditherIndices[i] & 3] ?? 0;
        return codes;
      }
      const logical = { black: 0, white: 1, yellow: 2, red: 3 };
      for (let i = 0; i < count; i++) {
        const p = i * 4;
        codes[i] = codeMap4[logical[this.detectColor(pixels[p], pixels[p + 1], pixels[p + 2], colorScheme)] ?? 0];
      }
      return codes;
    }
    // GRAY4 (scheme 5) with a code map on the wire (OpenDisplay § 11.6): codeMap4[level] is the
    // 2-bit code of grey level 0 (black) .. 3 (white). Callers pass it for scheme 5 only when
    // 0xB1 panel_flags bit 2 (OD_PANEL_FLAG_GRAY4_MAP) is set; otherwise the fallback tables
    // below apply ((3,2,1,0) for panel_ic 0x0028/0x0048, (3,1,2,0) for every other panel).
    if (colorScheme === 5 && codeMap4 && codeMap4.length === 4) {
      if (ditherIndices && ditherIndices.length === count) {
        for (let i = 0; i < count; i++) codes[i] = codeMap4[ditherIndices[i] & 3] ?? 0;
        return codes;
      }
      for (let i = 0; i < count; i++) {
        const p = i * 4;
        const gray = (pixels[p] + pixels[p + 1] + pixels[p + 2]) / 3;
        codes[i] = codeMap4[gray < 64 ? 0 : gray < 128 ? 1 : gray < 192 ? 2 : 3];
      }
      return codes;
    }
    if (ditherIndices && ditherWireMap && ditherIndices.length === count) {
      for (let i = 0; i < count; i++) codes[i] = ditherWireMap[ditherIndices[i]] ?? 0;
      return codes;
    }

    if (colorScheme === 4 || colorScheme === 7 || colorScheme === 8) {
      // Schemes 4/8 (Spectra 6) and scheme 7 (ACeP) use different nibble codes for the same
      // colors, so the table is selected per scheme rather than shared. Scheme 7
      // keeps Spectra 6's yellow=2/red=3 but moves blue and green down to 4/5 to
      // free 6 for orange.
      const nibbleFor = colorScheme === 7
        ? { black: 0, white: 1, yellow: 2, red: 3, blue: 4, green: 5, orange: 6 }
        : { black: 0, white: 1, yellow: 2, red: 3, blue: 5, green: 6 };
      for (let i = 0; i < count; i++) {
        const p = i * 4;
        codes[i] = nibbleFor[this.detectColor(pixels[p], pixels[p + 1], pixels[p + 2], colorScheme)] ?? 0;
      }
    } else if (colorScheme === 6) {
      for (let i = 0; i < count; i++) {
        const p = i * 4;
        const y = 0.299 * pixels[p] + 0.587 * pixels[p + 1] + 0.114 * pixels[p + 2];
        codes[i] = Math.min(15, Math.max(0, Math.round((y * 15) / 255)));
      }
    } else if (colorScheme === 5) {
      // Host applies the panel gray LUT (u8Colors_4gray / u8Colors_4gray_v2) so the
      // stored code can be split into plane bits below.
      const GRAY4_LUT = [3, 1, 2, 0];
      const GRAY4_LUT_V2 = [3, 2, 1, 0];
      const panelId = panelIcType != null ? Number(panelIcType) : NaN;
      const grayLut = (panelId === 0x28 || panelId === 40 || panelId === 0x48 || panelId === 72)
        ? GRAY4_LUT_V2
        : GRAY4_LUT;
      for (let i = 0; i < count; i++) {
        const p = i * 4;
        const gray = (pixels[p] + pixels[p + 1] + pixels[p + 2]) / 3;
        let level;
        if (gray < 64) level = 0;
        else if (gray < 128) level = 1;
        else if (gray < 192) level = 2;
        else level = 3;
        codes[i] = grayLut[level];
      }
    } else if (colorScheme === 1 || colorScheme === 2) {
      for (let i = 0; i < count; i++) {
        const p = i * 4;
        const color = this.detectColor(pixels[p], pixels[p + 1], pixels[p + 2], colorScheme);
        if (color === 'white') codes[i] = 1;
        else if (color === 'red') codes[i] = 3;
        else if (color === 'yellow') codes[i] = 2;
        else codes[i] = 0;
      }
    } else if (colorScheme === 3) {
      for (let i = 0; i < count; i++) {
        const p = i * 4;
        const color = this.detectColor(pixels[p], pixels[p + 1], pixels[p + 2], colorScheme);
        if (color === 'white') codes[i] = 1;
        else if (color === 'yellow') codes[i] = 2;
        else if (color === 'red') codes[i] = 3;
        else codes[i] = 0;
      }
    } else {
      for (let i = 0; i < count; i++) {
        const p = i * 4;
        codes[i] = ((pixels[p] + pixels[p + 1] + pixels[p + 2]) / 3) > 128 ? 1 : 0;
      }
    }
    return codes;
  }

  /**
   * Encode canvas to byte array for display
   * @param {HTMLCanvasElement} canvas - Canvas element
   * @param {number} colorScheme - Color scheme (0-8)
   * @param {number} rotation - Display rotation (0=0°, 1=90°, 2=180°, 3=270°)
   * @param {number} originalWidth - Original width before rotation
   * @param {number} originalHeight - Original height before rotation
   * @param {number|null} panelIcType - Panel IC type for panel-specific 4-gray LUT (optional)
   * @param {Uint8Array|null} ditherIndices - Palette index per pixel from applyDithering (optional)
   * @param {number[]|null} ditherWireMap - Palette index to wire value (optional)
   * @returns {Array} Byte array representing the image
   */
  /**
   * Encode a canvas for a MULTI-PASS drive mode (colour scheme 10, bwry16).
   *
   * A multi-pass mode drives the panel several times with DIFFERENT pixel data;
   * a pixel's colour is set by its code in ALL passes. So this emits one 2bpp
   * frame per pass, concatenated, which is exactly what CMD_DRIVE_WRITE_START
   * expects in a single session.
   *
   * The palette MUST come from the device (config packet 0xB0: per-pass codes
   * plus the CIELAB they measured as). It is deliberately not bundled here:
   * these colours are per-unit -- two same-part-number 2.9in panels differ by
   * dE00 6.40, and a palette tuned on one measured 19% worse on the other.
   *
   * @param {HTMLCanvasElement} canvas
   * @param {{codes: number[][], lab: number[][]}} palette - from 0xB0
   * @param {number[]} codeMap - IGNORED for a measured palette; see above
   * @param {number} rotation
   * @returns {number[]} concatenated frames, passes * frameBytes
   */
  /**
   * Send already-packed multi-pass frames, bypassing every encoding stage.
   *
   * No canvas, no quantiser, no dithering, no palette remap -- the caller has
   * already produced the exact per-pass code bytes. This exists for diagnostics:
   * it is the only upload whose expected panel output is known exactly, so a
   * wrong colour can only be the encoder-independent part of the chain (the
   * command, the transport, the device or the panel).
   *
   * Compression is deliberately NOT used: a flat swatch grid compresses to
   * almost nothing, which would also hide any size/boundary bug in the
   * uncompressed streaming path that a real image would hit.
   *
   * @param {Uint8Array} payload - passes * frameBytes, already packed
   * @param {number} driveModeIndex
   */
  async sendRawMultipass(payload, driveModeIndex, options = {}) {
    const passes = Math.max(1, options.passes || 1);
    if (!this.isConnected) throw new Error('Not connected');
    if (this._loginDue()) await this.sec2Link.renew();
    if (this.directWriteState && this.directWriteState.active) {
      throw new Error('Direct write already in progress');
    }
    const { driveModeInfo = null, onProgress = null, onComplete = null, onStatusChange = null } = options;
    this.resetPartialState();
    // These are computed per call, not module constants: sendCanvasToDisplay
    // derives them locally and an ENCRYPTED session needs the smaller frame.
    // Referencing its locals from here was a ReferenceError at runtime.
    const chunkSize = this._directWriteChunkSize();
    const chunks = this._prepareDirectWriteChunks(Array.from(payload), chunkSize);
    const hdr = [driveModeIndex & 0xFF, 0x00, 0x00, 0x00, 0x00];  // refresh 0, no flags
    const startCommandHex = '0085' + this.bytesToHex(new Uint8Array(hdr)).replace(/\s+/g, '');
    this.log(`Raw multi-pass upload: mode ${driveModeIndex}, ${payload.length} B, `
      + `${chunks.length} x ${chunkSize} B chunks, uncompressed`
      + (this._linkSealed() ? ' (encrypted session)' : ''), 'info');
    return this._activateFullDirectWrite({
      compressed: false,
      chunks,
      chunkIndex: 0,
      onProgress,
      onComplete,
      onStatusChange,
      useFastRefresh: false,
      chunkSize,
      pipelineSize: 1,
      trackPartial: false,
      newEtag: null,
      startCommandHex,
      driveModeInfo,
      frameBytes: passes > 1 ? Math.floor(payload.length / passes) : 0,
      statusMessage: `Uploading raw test pattern: ${chunks.length} chunks`
    });
  }

  /**
   * Map a device's colour_scheme to the one the 4-colour image path should use.
   *
   * Scheme 10 (bwry16) is NOT a panel pixel format. The panel is BWRY: 2bpp,
   * four inks. 16 colours come from driving it three times with different data,
   * which is a property of a drive MODE -- its pass count in packet 0xAE plus
   * the measured palette in 0xB0 -- discovered via extractDriveModes(). A
   * device whose DisplayConfig says 10 still packs single-pass frames as BWRY,
   * so that is what the drawing palette, preview and dither must use.
   *
   * This exists because an unmapped 10 does not fail loudly. The display tool's
   * clampScheme() floors unknown values at 6, which silently turned a BWRY
   * panel into a 16-level greyscale one; the designer assigns the value to a
   * <select> that has no option 10, which collapses to 0 (mono). Both look like
   * a working upload.
   */
  baseColorScheme(cs) {
    const n = parseInt(cs, 10);
    if (Number.isNaN(n)) return 0;
    return n === 10 ? 3 : n;   // bwry16 -> bwry
  }

  /**
   * Pull the drive modes, palettes and panel properties out of a parsed config.
   *
   * Reads packets 0xAE (display_mode), 0xB0 (display_calibration: per-pass codes
   * + measured CIELAB) and 0xB1 (display_panel: colour code map) straight from
   * the raw packet list, so nothing new has to be threaded through the walk.
   *
   * A mode with passes > 1 is a MULTI-PASS mode: it drives the panel once per
   * pass with different pixel data, which is how 16 colours are reached. A mode
   * is only offerable for upload if it has a measured palette, because the
   * colours are per-unit and there is no safe default.
   *
   * @returns {{modes: Array, codeMap: number[]|null}}
   */
  extractDriveModes(parsedConfig) {
    const out = { modes: [], codeMap: null, panelFlags: null, gray4Map: null };
    if (!parsedConfig || !Array.isArray(parsedConfig.packets)) return out;
    const calByMode = new Map();

    for (const pkt of parsedConfig.packets) {
      const d = pkt.data;
      if (pkt.id === 0xB1 && d.length >= 11) {
        out.codeMap = d.slice(7, 11);
        // panel_flags bit 2 OD_PANEL_FLAG_GRAY4_MAP: code_map is also the GRAY4 level map.
        out.panelFlags = d[1];
        out.gray4Map = (d[1] & 0x04) ? Array.from(d.slice(7, 11)) : null;
      } else if (pkt.id === 0xB0 && d.length >= 4) {
        // 4-byte head [inst, mode_index, cal_flags, entry_count] + 8 B/entry:
        // codes:u16 LE (pass p in bits [2p+1:2p], LSB-first -- structs 2.2; with cal_flags
        // bit1 CODES_3BIT, 3-bit codes, pass p in bits [3p+2:3p], at most 5 passes -- 2.4; with
        // bit2 CODES_4BIT, 4-bit codes, pass p in bits [4p+3:4p], at most 4 passes -- 2.10,
        // the measured GRAY16 palettes of IT8951 native modes)
        // + CIELAB x100 as 3 x int16 LE, under D50/2 deg (Firmware_Unified #106). Adapted to
        // D65 here, once, because every reader (the quantiser, od-calibration.js, the swatch
        // previews) works in sRGB's D65 Lab.
        const n = Math.min(d[3], Math.floor((d.length - 4) / 8));
        const codeBits = (d[2] & 0x04) ? 4 : (d[2] & 0x02) ? 3 : 2;
        const maxPasses = codeBits === 4 ? 4 : codeBits === 3 ? 5 : 8;
        const codes = [], lab = [];
        const rd = (k) => { const u = d[k] | (d[k + 1] << 8); return (u > 32767 ? u - 65536 : u) / 100; };
        for (let i = 0; i < n; i++) {
          const o = 4 + i * 8;
          const cw = d[o] | (d[o + 1] << 8);
          const triple = [];
          for (let p = 0; p < maxPasses; p++) triple.push((cw >> (codeBits * p)) & ((1 << codeBits) - 1));
          codes.push(triple);
          lab.push(this._d50LabToD65([rd(o + 2), rd(o + 4), rd(o + 6)]));
        }
        calByMode.set(d[1], { codes, lab, measured: (d[2] & 1) === 1, codeBits });
      }
    }
    for (const pkt of parsedConfig.packets) {
      if (pkt.id !== 0xAE) continue;
      const d = pkt.data;
      if (d.length < 37) continue;
      let name = '';
      for (let i = 2; i < 14 && d[i]; i++) name += String.fromCharCode(d[i]);
      const modeIndex = d[1];
      const passes = d[15];
      const cal = calByMode.get(modeIndex) || null;
      if (cal) {
        // The stored code words cover 8 passes; the encoder wants exactly
        // this mode's pass count per triple.
        cal.codes = cal.codes.map((t) => t.slice(0, passes));
      }
      // 0xAE tail v1 after seq (structs 2.9): [ext_version=1][mode_flags]...; bit0 EXPERIMENTAL,
      // bit1 AREA, bit2 FAST (od-v3.js parseModeBody reads the same bytes).
      const seqLen = (d[35] | (d[36] << 8)) & 0x7FFF;
      const tailAt = 37 + seqLen;
      const tailV1 = d.length > tailAt + 1 && d[tailAt] === 1;
      const modeFlags = tailV1 ? d[tailAt + 1] : 0;
      // [4] hold_mask (bit n = code n leaves a pixel as it is; 0x00 or 0xFF none) and
      // [5] held_k_code (0xFF none); a tail that ends earlier has neither.
      const rawHold = tailV1 && d.length > tailAt + 4 ? d[tailAt + 4] : 0;
      const rawHeldK = tailV1 && d.length > tailAt + 5 ? d[tailAt + 5] : 0xFF;
      // 2-bit codes pack as BWRY pass frames, 3-bit codes (Spectra 6) as the display's own 4 bpp
      // frame per pass; 4-bit codes are single-pass IT8951 palettes.
      const multiOk = !!cal && (cal.codeBits === 2 || cal.codeBits === 3);
      // A mode without a sequence draws with the waveform lut_slot[0] of a built-in controller
      // (NATIVE_WAVEFORMS in od-v3.js).
      const waveform = seqLen === 0 ? d[19] : null;
      // Modes for the firmware alone, a picture sent with one is not shown: 'partial' (a reserved
      // name) takes two pictures, the old and the new one, waveform 0 only clears the panel, and
      // 0xFE only tells the display what it shows.
      const internal = name.toLowerCase() === 'partial' || waveform === 0 || waveform === 0xFE;
      out.modes.push({
        experimental: (modeFlags & 0x01) !== 0, area: (modeFlags & 0x02) !== 0, fastFlag: (modeFlags & 0x04) !== 0,
        holdMask: rawHold === 0xFF ? 0 : rawHold, heldKCode: rawHeldK === 0xFF ? null : rawHeldK,
        instanceNumber: d[0], modeIndex, name: name || `mode ${modeIndex}`, passes,
        colorScheme: d[14],
        tempMinC: d[16] > 127 ? d[16] - 256 : d[16],
        tempMaxC: d[17] > 127 ? d[17] - 256 : d[17],
        tempPolicy: d[18],
        palette: cal,
        // Colour count is a property of the PALETTE, not of the pass count --
        // 3 passes give 64 possible code triples, of which a measured palette
        // uses far fewer. An unmeasured single-pass mode has those of its scheme (below),
        // except DU4 (7): four of the 16 greys.
        colours: cal ? cal.codes.length : waveform === 7 ? 4 : null,
        internal,
        // A multi-pass mode without a measured palette cannot be uploaded to:
        // the per-unit colours would have to be guessed. Nor can one whose palette has
        // 3-bit codes (Spectra 6): encodeCanvasMultipass packs 2-bit pass frames only.
        uploadable: !internal && (passes === 1 || multiOk),
        needs: passes === 1 || multiOk ? null
          : (cal ? cal.codeBits + '-bit codes (not supported here yet)' : 'needs calibration')
      });
    }
    // The display's standard mode cannot draw the frame of a mode with a colour scheme of its own
    // ("gray4" on a black and white display).
    const display = this.extractDisplayConfig(parsedConfig);
    const schemeColours = { 0: 2, 1: 3, 2: 3, 3: 4, 4: 6, 5: 4, 6: 16, 7: 7, 8: 6 };
    for (const m of out.modes) {
      m.ownScheme = !!display && m.colorScheme !== 0xFF && m.colorScheme !== this.baseColorScheme(display.colorScheme);
      if (m.colours === null && m.passes === 1) {
        const scheme = m.colorScheme !== 0xFF ? m.colorScheme : display && this.baseColorScheme(display.colorScheme);
        m.colours = schemeColours[scheme] ?? null;
      }
    }
    out.modes.sort((a, b) => a.modeIndex - b.modeIndex);
    return out;
  }

  /** od-frame-layout.js (window.OpenDisplayFrameLayout, or require() under node). */
  static frameLayoutLib() {
    const g = typeof globalThis !== 'undefined' ? globalThis : {};
    const lib = g.OpenDisplayFrameLayout || (typeof window !== 'undefined' && window.OpenDisplayFrameLayout)
      || (typeof require === 'function' ? require('./od-frame-layout.js') : null);
    if (!lib) throw new Error('od-frame-layout.js is not loaded: this firmware 3.2 panel needs it to pack the frame');
    return lib;
  }

  encodeCanvasMultipass(canvas, palette, codeMap = null, rotation = 0, frameLayout = null, frameScheme = null, ditherIndices = null) {
    if (!palette || !Array.isArray(palette.codes) || !palette.codes.length) {
      throw new Error(
        'bwry16 needs the measured palette from the device (config packet 0xB0). ' +
        'Without the per-pass codes a frame cannot be encoded, and the colours ' +
        'are per-unit so there is no safe default to fall back to.'
      );
    }
    if (palette.codeBits === 4) {
      throw new Error('This mode\'s palette has 4-bit panel codes; multi-pass frames are encoded with 2- or 3-bit codes only.');
    }
    // 3-bit codes (cal_flags CODES_3BIT, structs 2.4; Spectra 6 colour20/colour24): each pass is an
    // ordinary frame of the display's own scheme (BWGBRY nibbles, its 0x20 frame layout), the code
    // the panel value (Firmware_Unified docs/REFRESH_MODES.md "Multi-pass Spectra 6").
    const threeBit = palette.codeBits === 3;
    if (threeBit && !(frameScheme != null && OpenDisplayBLE.frameLayoutLib().SCHEME_BITS[Number(frameScheme)] >= 3)) {
      throw new Error('A mode with 3-bit panel codes needs the display\'s colour scheme (4 bits per pixel) for its pass frames.');
    }
    if (palette.lab && palette.lab.length !== palette.codes.length) {
      throw new Error(
        `palette has ${palette.codes.length} code entries but ${palette.lab.length} ` +
        `measurements -- they index the same palette and must match`
      );
    }
    // The page has already chosen the entry of every pixel: send what it shows.
    if (ditherIndices && ditherIndices.length === canvas.width * canvas.height) {
      return this.packMultipassFrames(ditherIndices, canvas.width, canvas.height, palette, codeMap, rotation, frameLayout, frameScheme);
    }
    const passes = palette.codes[0].length;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
    const w = img.width, h = img.height;
    const px = img.data;

    // Flat graphics (the designer): the nearest entry in CIELAB, nothing is spread
    // to the neighbours. White and black of the panel are never exactly those of
    // the canvas, so the difference would add up to dots on the paper and shadows
    // beside dark areas. A photo needs dithering: dither.js, then ditherIndices.
    const labPal = palette.lab && palette.lab.length
      ? palette.lab
      : palette.codes.map(() => [50, 0, 0]);
    const idx = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = y * w + x, o = i * 4;
        const lab = this._srgbToLabTriple(px[o], px[o + 1], px[o + 2]);
        let best = 0, bestD = Infinity;
        for (let k = 0; k < labPal.length; k++) {
          const dL = lab[0] - labPal[k][0], dA = lab[1] - labPal[k][1], dB = lab[2] - labPal[k][2];
          const d = dL * dL + dA * dA + dB * dB;
          if (d < bestD) { bestD = d; best = k; }
        }
        idx[i] = best;
      }
    }

    return this.packMultipassFrames(idx, w, h, palette, codeMap, rotation, frameLayout, frameScheme);
  }

  /**
   * The pass frames of a multi-pass mode, concatenated, from one palette entry per pixel
   * (`idx`, w x h in canvas order). Shared by encodeCanvasMultipass and the raw test swatches.
   */
  packMultipassFrames(idx, w, h, palette, codeMap = null, rotation = 0, frameLayout = null, frameScheme = null) {
    if (palette.codeBits === 4) {
      throw new Error('This mode\'s palette has 4-bit panel codes; multi-pass frames are encoded with 2- or 3-bit codes only.');
    }
    const threeBit = palette.codeBits === 3;
    if (threeBit && !(frameScheme != null && OpenDisplayBLE.frameLayoutLib().SCHEME_BITS[Number(frameScheme)] >= 3)) {
      throw new Error('A mode with 3-bit panel codes needs the display\'s colour scheme (4 bits per pixel) for its pass frames.');
    }
    const passes = palette.codes[0].length;
    // Pack one frame per pass. NO code map: a palette entry's per-pass
    // values are ALREADY panel codes. code_map (0xB1) turns a LOGICAL
    // BWRY colour into a panel code for the 4-colour path; applying it to codes
    // that are already panel codes would remap them a second time.
    const out = [];
    for (let p = 0; p < passes; p++) {
      const codes = new Uint8Array(w * h);
      for (let i = 0; i < w * h; i++) {
        codes[i] = palette.codes[idx[i]][p] & (threeBit ? 7 : 3);
      }
      if (threeBit) {
        const FL = OpenDisplayBLE.frameLayoutLib();
        const r = this._rotateCodes(codes, w, h, rotation);
        const frame = FL.packFrame(r.codes, r.w, r.h, Number(frameScheme), frameLayout || FL.IDENTITY, { white: 1 });
        for (let i = 0; i < frame.length; i++) out.push(frame[i]);
        continue;
      }
      // Each pass is packed with the device's frame layout (3.x), passes concatenated as before.
      const frame = frameLayout
        ? this._layOutRotated2bpp(codes, w, h, rotation, frameLayout, codeMap && codeMap.length === 4 ? codeMap[1] : 1)
        : this.packWireCodes2bpp(codes, w, h, rotation);
      for (let i = 0; i < frame.length; i++) out.push(frame[i]);
    }
    return out;
  }

  /**
   * CIELAB under D50 -> CIELAB under D65 (Bradford), for 0xB0 entries.
   *
   * 0xB0 stores D50/2 deg media-relative Lab (paper white = L* 100, a* 0, b* 0).
   * The D50 white maps to the D65 white, so paper white stays exactly that.
   */
  _d50LabToD65([L, a, b]) {
    const D50 = [0.96422, 1.0, 0.82521], D65 = [0.95047, 1.0, 1.08883];
    // Bradford D50 -> D65, in XYZ (Lindbloom).
    const M = [
      [0.9555766, -0.0230393, 0.0631636],
      [-0.0282895, 1.0099416, 0.0210077],
      [0.0122982, -0.0204830, 1.3299098]
    ];
    const e = 216 / 24389, k = 24389 / 27;
    const fy = (L + 16) / 116, fx = fy + a / 500, fz = fy - b / 200;
    const inv = (f) => (f * f * f > e ? f * f * f : (116 * f - 16) / k);
    const xyz = [inv(fx) * D50[0], inv(fy) * D50[1], inv(fz) * D50[2]];
    const t = M.map((row, i) => (row[0] * xyz[0] + row[1] * xyz[1] + row[2] * xyz[2]) / D65[i]);
    const g = t.map((v) => (v > e ? Math.cbrt(v) : (k * v + 16) / 116));
    return [116 * g[1] - 16, 500 * (g[0] - g[1]), 200 * (g[1] - g[2])];
  }

  /** sRGB byte triple -> CIELAB (D65), the space the quantiser compares in. */
  _srgbToLabTriple(r, g, b) {
    const lin = (v) => {
      v /= 255;
      return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
    };
    const R = lin(r), G = lin(g), B = lin(b);
    const X = (0.4124564 * R + 0.3575761 * G + 0.1804375 * B) / 0.95047;
    const Y = (0.2126729 * R + 0.7151522 * G + 0.0721750 * B) / 1.0;
    const Z = (0.0193339 * R + 0.1191920 * G + 0.9503041 * B) / 1.08883;
    const d = 6 / 29;
    const f = (t) => (t > d * d * d ? Math.cbrt(t) : t / (3 * d * d) + 4 / 29);
    const fx = f(X), fy = f(Y), fz = f(Z);
    return [116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz)];
  }

  /** Per-pixel codes rotated as packWireCodes2bpp does: {codes, w, h}. */
  _rotateCodes(codes, w, h, rotation) {
    if (rotation === 1 || rotation === 3) {
      const src = new Uint8Array(w * h);
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          const nx = rotation === 1 ? h - 1 - y : y;
          const ny = rotation === 1 ? x : w - 1 - x;
          src[ny * h + nx] = codes[y * w + x];
        }
      }
      return { codes: src, w: h, h: w };
    }
    if (rotation === 2) {
      const src = new Uint8Array(w * h);
      for (let i = 0; i < w * h; i++) src[i] = codes[w * h - 1 - i];
      return { codes: src, w, h };
    }
    return { codes, w, h };
  }

  /**
   * The warning shown before an EXPERIMENTAL drive mode (0xAE tail bit0) is used. Those modes come
   * from lab work: checked on a few panels, by eye.
   */
  static experimentalModeWarning(mode) {
    return `"${mode.name}" is an experimental drive mode. It was checked on a few panels only, by eye. `
      + 'It can leave ghosting or faded colours, and a later normal refresh may be needed to clean the panel. '
      + (/partial|changed/i.test(mode.name)
        ? 'This page sends it a whole new frame; it does not yet mark unchanged pixels to be held. '
        : '')
      + 'Outside its temperature range the display uses its standard mode instead. Use it?';
  }

  /** Rotate like packWireCodes2bpp, then lay the 2-bit codes out with a 3.2 frame layout. */
  _layOutRotated2bpp(codes, w, h, rotation, frameLayout, white) {
    const r = this._rotateCodes(codes, w, h, rotation);
    return OpenDisplayBLE.frameLayoutLib().layOutPlane(r.codes, r.w, r.h, 2, frameLayout, { white });
  }


  /** Pack per-pixel 2-bit codes MSB-first, 4 pixels per byte, with rotation. */
  packWireCodes2bpp(codes, w, h, rotation = 0) {
    let src = codes, sw = w, sh = h;
    if (rotation === 1 || rotation === 3) {
      const rot = new Uint8Array(w * h);
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          const nx = rotation === 1 ? h - 1 - y : y;
          const ny = rotation === 1 ? x : w - 1 - x;
          rot[ny * h + nx] = codes[y * w + x];
        }
      }
      src = rot; sw = h; sh = w;
    } else if (rotation === 2) {
      const rot = new Uint8Array(w * h);
      for (let i = 0; i < w * h; i++) rot[i] = codes[w * h - 1 - i];
      src = rot;
    }
    const perRow = Math.ceil(sw / 4);
    const out = new Uint8Array(perRow * sh);
    for (let y = 0; y < sh; y++) {
      for (let x = 0; x < sw; x++) {
        const v = src[y * sw + x] & 3;
        const bi = y * perRow + (x >> 2);
        out[bi] |= v << (6 - 2 * (x & 3));
      }
    }
    return out;
  }

  encodeCanvasToByteData(canvas, colorScheme, rotation = 0, originalWidth = null, originalHeight = null, panelIcType = null, ditherIndices = null, ditherWireMap = null, codeMap4 = null, unitCodes = null, frameLayout = null) {
    // Firmware 3.2 frame layout (DisplayConfig 0x20 offsets 33-41, od-frame-layout.js). Pass it
    // for 3.x devices only (null on 2.x, whose firmware ignores those bytes and still knows
    // scheme 8). Checked before any pixel work so a refused layout fails fast.
    const FL = frameLayout ? OpenDisplayBLE.frameLayoutLib() : null;
    if (FL && Number(colorScheme) === 8) throw new FL.FrameLayoutError(FL.RETIRED_SPLIT_REASON);
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    const imageData = ctx.getImageData(0, 0, canvas.width, canvas.height);
    let imageWidth = imageData.width;
    let imageHeight = imageData.height;

    // Resolve every pixel to its wire value first, then rotate one byte per pixel
    // instead of four.
    let codes = this.buildWireCodes(
      imageData.data,
      imageWidth * imageHeight,
      colorScheme,
      panelIcType,
      ditherIndices,
      ditherWireMap,
      codeMap4,
      unitCodes
    );

    if (rotation === 1 || rotation === 3) {
      const origWidth = originalWidth || imageHeight;
      const origHeight = originalHeight || imageWidth;
      const rotated = new Uint8Array(origWidth * origHeight);
      for (let y = 0; y < imageHeight; y++) {
        for (let x = 0; x < imageWidth; x++) {
          let dstX, dstY;
          if (rotation === 1) {
            dstX = imageHeight - 1 - y;
            dstY = x;
          } else {
            dstX = y;
            dstY = imageWidth - 1 - x;
          }
          rotated[dstY * origWidth + dstX] = codes[y * imageWidth + x];
        }
      }
      codes = rotated;
      imageWidth = origWidth;
      imageHeight = origHeight;
    } else if (rotation === 2) {
      const origWidth = originalWidth || imageWidth;
      const origHeight = originalHeight || imageHeight;
      const rotated = new Uint8Array(origWidth * origHeight);
      for (let y = 0; y < imageHeight; y++) {
        for (let x = 0; x < imageWidth; x++) {
          const dstX = imageWidth - 1 - x;
          const dstY = imageHeight - 1 - y;
          rotated[dstY * origWidth + dstX] = codes[y * imageWidth + x];
        }
      }
      codes = rotated;
      imageWidth = origWidth;
      imageHeight = origHeight;
    }

    if (FL) {
      // One packer for every 3.x frame: an all-zero layout gives the linear frame below, byte
      // for byte. Columns a part covers past the panel's edge carry the scheme's white code.
      const white = this.buildWireCodes(new Uint8ClampedArray([255, 255, 255, 255]), 1, colorScheme,
        panelIcType, null, null, codeMap4, unitCodes)[0];
      return Array.from(FL.packFrame(codes, imageWidth, imageHeight, colorScheme, frameLayout, { white }));
    }

    const byteData = [];

    if (colorScheme === 4 || colorScheme === 6 || colorScheme === 7 || colorScheme === 8) {
      // 4bpp, 2 pixels per byte: even x = high nibble, odd x = low. Scheme 8 (bwgbry_split)
      // packs the left half-plane first (all rows' left bytes), then the right half-plane,
      // so dual-CS panels can stream CS1 then CS2 with no framebuffer.
      //
      // Rows are padded to a byte boundary: flush the pending high nibble so each row
      // starts a new byte. Matches encode_4bpp's per-row padding on the Python sender
      // and the row-padded firmware. For even widths this is a no-op.
      const packRowMajor = (x0, x1) => {
        let currentByte = 0;
        let nibblePosition = 1;
        for (let y = 0; y < imageHeight; y++) {
          for (let x = x0; x < x1; x++) {
            const colorValue = codes[y * imageWidth + x];
            if (nibblePosition === 1) {
              currentByte = (colorValue << 4);
              nibblePosition = 0;
            } else {
              currentByte |= colorValue;
              byteData.push(currentByte);
              currentByte = 0;
              nibblePosition = 1;
            }
          }
          if (nibblePosition === 0) {
            byteData.push(currentByte);
            currentByte = 0;
            nibblePosition = 1;
          }
        }
      };
      if (colorScheme === 8) {
        const mid = Math.floor(imageWidth / 2);
        packRowMajor(0, mid);
        packRowMajor(mid, imageWidth);
      } else {
        packRowMajor(0, imageWidth);
      }
    } else if (colorScheme === 1 || colorScheme === 2 || colorScheme === 5) {
      // Two concatenated 1bpp planes, MSB-first, each row padded to a byte boundary
      // (matches np.packbits(axis=1) on the Python sender and the row-padded firmware,
      // PR #82). Without the padding, panels whose width isn't a multiple of 8
      // (e.g. 122-wide EP213) would carry pixels of the next row into a shared byte.
      // Scheme 5 splits the panel's stored 4-gray code the same way (bbepSetPixel4Gray).
      const bytesPerRow = Math.ceil(imageWidth / 8);
      const plane0 = new Uint8Array(bytesPerRow * imageHeight);
      const plane1 = new Uint8Array(bytesPerRow * imageHeight);
      for (let y = 0; y < imageHeight; y++) {
        for (let x = 0; x < imageWidth; x++) {
          const stored = codes[y * imageWidth + x];
          const byteIdx = y * bytesPerRow + (x >> 3);
          const bitIdx = 7 - (x & 7);
          if (stored & 1) plane0[byteIdx] |= 1 << bitIdx;
          if (stored & 2) plane1[byteIdx] |= 1 << bitIdx;
        }
      }
      byteData.push(...plane0, ...plane1);
    } else if (colorScheme === 3) {
      // 2bpp, 4 pixels per byte. Rows are padded to a byte boundary (ceil(w/4) bytes/row),
      // matching encode_2bpp on the Python sender. No-op for w%4==0.
      let currentByte = 0;
      let pixelInByte = 0;
      for (let y = 0; y < imageHeight; y++) {
        for (let x = 0; x < imageWidth; x++) {
          currentByte |= (codes[y * imageWidth + x] << (6 - pixelInByte * 2));
          pixelInByte++;
          if (pixelInByte >= 4) {
            byteData.push(currentByte);
            currentByte = 0;
            pixelInByte = 0;
          }
        }
        if (pixelInByte > 0) {
          byteData.push(currentByte);
          currentByte = 0;
          pixelInByte = 0;
        }
      }
    } else {
      // Monochrome: 1bpp MSB-first, rows padded to a byte boundary (ceil(w/8) bytes/row).
      let currentByte = 0;
      let bitPosition = 7;
      for (let y = 0; y < imageHeight; y++) {
        for (let x = 0; x < imageWidth; x++) {
          if (codes[y * imageWidth + x]) currentByte |= (1 << bitPosition);
          bitPosition--;
          if (bitPosition < 0) {
            byteData.push(currentByte);
            currentByte = 0;
            bitPosition = 7;
          }
        }
        if (bitPosition !== 7) {
          byteData.push(currentByte);
          currentByte = 0;
          bitPosition = 7;
        }
      }
    }

    return byteData;
  }

  resetPartialState() {
    this.partialState = { etag: 0, lastPalette: null, width: 0, height: 0 };
    this.driveFrameState = null;
  }

  /**
   * The test-swatch grid: one entry index per pixel (w x h, row-major), entries in a
   * ceil(sqrt(n))-column grid of equal cells. The edge remainder takes the nearest cell's
   * entry; empty cells of the last row are entry 0.
   */
  static swatchGrid(w, h, entries) {
    const n = Math.max(1, entries | 0);
    const cols = Math.ceil(Math.sqrt(n)), rows = Math.ceil(n / cols);
    const cw = Math.max(1, Math.floor(w / cols)), ch = Math.max(1, Math.floor(h / rows));
    const idx = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) {
      const r = Math.min(Math.floor(y / ch), rows - 1);
      for (let x = 0; x < w; x++) {
        const c = Math.min(Math.floor(x / cw), cols - 1);
        const e = r * cols + c;
        idx[y * w + x] = e < n ? e : 0;
      }
    }
    return idx;
  }

  /**
   * The message for a drive write the device refused at its temperature. `info` is
   * { name, min, max } of the mode (null when unknown), `tempC` the last panel temperature a
   * START reported (null/undefined when none has).
   */
  static driveTempRefusal(info, tempC, substituted) {
    const name = info && info.name ? `"${info.name}"` : 'This drive mode';
    const range = info && info.min != null && info.max != null && !(info.min === 0 && info.max === 0)
      ? ` works between ${info.min} and ${info.max} °C` : ' has a temperature range';
    const now = tempC != null ? ` (it last read ${tempC} °C)` : '';
    return `${name}${range}, and the display is outside it${now}. `
      + (substituted ? 'It would run its standard mode instead, which takes one frame, so it refused the upload and nothing was drawn. ' : 'Nothing was drawn. ')
      + 'Choose the standard drive mode, or send again when the display is in range.';
  }

  /** What a single-pass drive frame is packed as: two frames compare code for code only when equal. */
  static driveFrameKey(scheme, canvas, frameLayout) {
    const l = frameLayout || {};
    const f = ['frame_split', 'frame_scan', 'part_width', 'part_stride', 'plane_invert', 'pixel_pack', 'row_order']
      .map(k => l[k] || 0).join('.');
    return `drive:${scheme}:${canvas.width}x${canvas.height}:${f}`;
  }

  /**
   * `frame` with every pixel unchanged since `prior` (driveFrameState) replaced by a hold code, or
   * null when it must go out whole: no prior or another encoding, a two-plane scheme, inverted
   * planes or nibble-packed cells (a cell is then not the code), or a changed pixel needs a code
   * the mode only holds.
   */
  _holdAgainstPrior(frame, prior, key, scheme, frameLayout, holdMask, heldKCode) {
    if (!prior || !prior.etag || prior.key !== key || !prior.frame || prior.frame.length !== frame.length) {
      this.log('No last frame to compare with: this update draws the whole frame', 'info');
      return null;
    }
    const lib = OpenDisplayBLE.frameLayoutLib();
    const bits = lib.SCHEME_BITS[scheme];
    const l = frameLayout || {};
    if (!bits || (lib.SCHEME_PLANES[scheme] || 1) !== 1 || l.plane_invert || l.pixel_pack) return null;
    const held = OpenDisplayBLE.holdUnchanged(Uint8Array.from(frame), prior.frame, holdMask, heldKCode, bits);
    if (held.conflict) {
      this.log(`${held.conflict} changed pixel(s) need a colour this mode only holds: drawing the whole frame`, 'warning');
      return null;
    }
    return held;
  }

  /**
   * Hold codes (0xAE tail hold_mask): every pixel of `frame` that equals `prior` is sent as the
   * lowest hold code, or as heldKCode where the prior code is 0 (black), so only changed pixels
   * are driven. Both are packed frames of `bits`-bit cells from the same encoder; cells compare
   * one by one, so their order does not matter (py-opendisplay encoding/hold.py).
   * @returns {{frame: Uint8Array, changed: number, conflict: number}} conflict > 0: that many
   *   changed pixels need a code the mode only holds, so it cannot draw the update (frame null)
   */
  static holdUnchanged(frame, prior, holdMask, heldKCode, bits) {
    const hold = [];
    for (let c = 0; c < 8; c++) if (holdMask & (1 << c)) hold.push(c);
    if (!hold.length) throw new Error('the mode declares no hold codes');
    if (frame.length !== prior.length) throw new Error(`frame is ${frame.length} B but the prior is ${prior.length} B`);
    if (![1, 2, 4, 8].includes(bits)) throw new Error(`no ${bits}-bit cells`);
    const mask = (1 << bits) - 1;
    const out = new Uint8Array(frame.length);
    let changed = 0, conflict = 0;
    for (let i = 0; i < frame.length; i++) {
      const n = frame[i], o = prior[i];
      let b = 0;
      for (let sh = 8 - bits; sh >= 0; sh -= bits) {
        const nc = (n >> sh) & mask, oc = (o >> sh) & mask;
        let c;
        if (nc !== oc) {
          changed++;
          if (holdMask & (1 << nc)) conflict++;
          c = nc;
        } else {
          c = (heldKCode != null && oc === 0) ? heldKCode : hold[0];
        }
        b |= (c & mask) << sh;
      }
      out[i] = b;
    }
    return { frame: conflict ? null : out, changed, conflict };
  }

  generateEtag() {
    let value;
    do {
      value = (Math.floor(Math.random() * 0x100000000)) >>> 0;
    } while (value === 0);
    return value;
  }

  _getRotatedCanvasPixels(canvas, rotation, originalWidth, originalHeight) {
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    let imageData = ctx.getImageData(0, 0, canvas.width, canvas.height);
    let pixels = imageData.data;
    let imageWidth = imageData.width;
    let imageHeight = imageData.height;

    if (rotation === 1 || rotation === 3) {
      const origWidth = originalWidth || imageHeight;
      const origHeight = originalHeight || imageWidth;
      const rotatedPixels = new Uint8ClampedArray(origWidth * origHeight * 4);
      for (let y = 0; y < imageHeight; y++) {
        for (let x = 0; x < imageWidth; x++) {
          const srcIndex = (y * imageWidth + x) * 4;
          let dstX, dstY;
          if (rotation === 1) {
            dstX = imageHeight - 1 - y;
            dstY = x;
          } else {
            dstX = y;
            dstY = imageWidth - 1 - x;
          }
          const dstIndex = (dstY * origWidth + dstX) * 4;
          rotatedPixels[dstIndex] = pixels[srcIndex];
          rotatedPixels[dstIndex + 1] = pixels[srcIndex + 1];
          rotatedPixels[dstIndex + 2] = pixels[srcIndex + 2];
          rotatedPixels[dstIndex + 3] = pixels[srcIndex + 3];
        }
      }
      pixels = rotatedPixels;
      imageWidth = origWidth;
      imageHeight = origHeight;
    } else if (rotation === 2) {
      const origWidth = originalWidth || imageWidth;
      const origHeight = originalHeight || imageHeight;
      const rotatedPixels = new Uint8ClampedArray(origWidth * origHeight * 4);
      for (let y = 0; y < imageHeight; y++) {
        for (let x = 0; x < imageWidth; x++) {
          const srcIndex = (y * imageWidth + x) * 4;
          const dstX = imageWidth - 1 - x;
          const dstY = imageHeight - 1 - y;
          const dstIndex = (dstY * origWidth + dstX) * 4;
          rotatedPixels[dstIndex] = pixels[srcIndex];
          rotatedPixels[dstIndex + 1] = pixels[srcIndex + 1];
          rotatedPixels[dstIndex + 2] = pixels[srcIndex + 2];
          rotatedPixels[dstIndex + 3] = pixels[srcIndex + 3];
        }
      }
      pixels = rotatedPixels;
      imageWidth = origWidth;
      imageHeight = origHeight;
    }
    return { pixels, imageWidth, imageHeight };
  }

  extractMonoPaletteFromCanvas(canvas, rotation = 0, originalWidth = null, originalHeight = null) {
    const { pixels, imageWidth, imageHeight } = this._getRotatedCanvasPixels(
      canvas, rotation, originalWidth, originalHeight
    );
    const palette = new Uint8Array(imageWidth * imageHeight);
    for (let y = 0; y < imageHeight; y++) {
      for (let x = 0; x < imageWidth; x++) {
        const i = (y * imageWidth + x) * 4;
        const gray = (pixels[i] + pixels[i + 1] + pixels[i + 2]) / 3;
        palette[y * imageWidth + x] = gray > 128 ? 1 : 0;
      }
    }
    return { palette, width: imageWidth, height: imageHeight };
  }

  computeBoundingRect(oldPalette, newPalette, width, height) {
    if (oldPalette.length !== newPalette.length) return null;
    let minX = width, maxX = -1, minY = height, maxY = -1;
    for (let y = 0; y < height; y++) {
      const rowOff = y * width;
      let rowChanged = false;
      for (let x = 0; x < width; x++) {
        if (oldPalette[rowOff + x] !== newPalette[rowOff + x]) {
          if (x < minX) minX = x;
          if (x > maxX) maxX = x;
          rowChanged = true;
        }
      }
      if (rowChanged) {
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
    if (maxX < 0) return null;
    return [minX, minY, maxX + 1, maxY + 1];
  }

  alignPartialRect(x0, y0, x1, y1, displayWidth, pixelsPerByte) {
    const alignedX0 = Math.floor(x0 / pixelsPerByte) * pixelsPerByte;
    let alignedX1 = x1;
    if (alignedX1 % pixelsPerByte) {
      alignedX1 += pixelsPerByte - (alignedX1 % pixelsPerByte);
    }
    if (alignedX1 > displayWidth) {
      alignedX1 = displayWidth;
      const misalign = (alignedX1 - alignedX0) % pixelsPerByte;
      if (misalign) {
        return [Math.max(0, alignedX0 - (pixelsPerByte - misalign)), y0, alignedX1 - alignedX0, y1 - y0];
      }
    }
    return [alignedX0, y0, alignedX1 - alignedX0, y1 - y0];
  }

  encodeMonoSegmentWire(palette, x, y, w, h, imageWidth) {
    const bytesPerRow = Math.ceil(w / 8);
    const output = new Uint8Array(bytesPerRow * h);
    for (let row = 0; row < h; row++) {
      for (let col = 0; col < w; col++) {
        if (palette[(y + row) * imageWidth + (x + col)] > 0) {
          const byteIdx = row * bytesPerRow + (col >> 3);
          output[byteIdx] |= 0x80 >> (col & 7);
        }
      }
    }
    return output;
  }

  computePartialRegion(palette, width, height, partialUpdateSupport = PARTIAL_UPDATE_NONE) {
    const state = this.partialState;
    if (!state.etag || !state.lastPalette || state.width !== width || state.height !== height) {
      return 'fallback_full';
    }
    if (state.lastPalette.length !== palette.length) return 'fallback_full';

    const bbox = this.computeBoundingRect(state.lastPalette, palette, width, height);
    if (!bbox) return 'no_change';
    if (this.partialUnavailable) return 'fallback_full';

    const [rx, ry, rw, rh] = this.alignPartialRect(bbox[0], bbox[1], bbox[2], bbox[3], width, 8);
    if (rw === 0 || rh === 0) return 'fallback_full';

    if (partialUpdateSupport === PARTIAL_UPDATE_FULL_FRAME) {
      // Firmware white-fills controller RAM at partial start; on FULL_FRAME panels
      // (e.g. EP426 / Seeed EN05) the partial waveform erases everything the
      // stream does not cover (OpenDisplay/Firmware#80).
      return { rx: 0, ry: 0, rw: width, rh: height };
    }

    return { rx, ry, rw, rh };
  }

  buildDirectWriteEndHex(refreshMode, etag = null) {
    const payload = [refreshMode & 0xFF];
    if (etag != null) {
      payload.push(
        (etag >>> 24) & 0xFF,
        (etag >>> 16) & 0xFF,
        (etag >>> 8) & 0xFF,
        etag & 0xFF
      );
    }
    return '0072' + this.bytesToHex(payload).replace(/\s+/g, '');
  }

  _commitPartialState(etag, palette, width, height) {
    this.partialState.etag = etag;
    this.partialState.lastPalette = palette.slice();
    this.partialState.width = width;
    this.partialState.height = height;
  }

  _prepareDirectWriteChunks(dataArray, chunkSize) {
    const chunks = [];
    for (let i = 0; i < dataArray.length; i += chunkSize) {
      chunks.push(dataArray.slice(i, i + chunkSize));
    }
    return chunks;
  }

  _activateFullDirectWrite(prepared) {
    const state = {
      active: true,
      mode: 'full',
      compressed: prepared.compressed,
      chunks: prepared.chunks,
      chunkIndex: prepared.chunkIndex || 0,
      pendingAcks: 0,
      uploadStartTime: Date.now(),
      uploadEndTime: null,
      refreshStartTime: null,
      onProgress: prepared.onProgress,
      onComplete: prepared.onComplete,
      onStatusChange: prepared.onStatusChange,
      useFastRefresh: prepared.useFastRefresh,
      chunkSize: prepared.chunkSize,
      pipelineSize: prepared.pipelineSize,
      trackPartial: prepared.trackPartial,
      newEtag: prepared.newEtag,
      paletteBuffer: prepared.paletteBuffer,
      paletteWidth: prepared.paletteWidth,
      paletteHeight: prepared.paletteHeight,
      // 0 for a single-pass upload, which disables the boundary logic entirely.
      frameBytes: prepared.frameBytes || 0,
      passes: prepared.passes || 1,
      passesDone: 0,
      // Which mode 0x0085 was told to use, so the ACK handler can warn when
      // the device substitutes a different, temperature-legal one. Null on a
      // legacy 0x0070 upload, where no mode was ever requested.
      requestedDriveMode: prepared.requestedDriveMode ?? null,
      driveModeInfo: prepared.driveModeInfo || null,
      keepsDriveFrame: !!prepared.keepsDriveFrame,
      driveFrame: prepared.driveFrame || null,
      driveKey: prepared.driveKey || null,
      onEtagMismatch: prepared.onEtagMismatch || null,
      heldCodes: !!prepared.onEtagMismatch,
      // Set once END named newEtag: only then does the device record it (an auto-END does not).
      driveEtagEndSent: false,
      // OpenDisplay § 11.2: a client that compresses retries once uncompressed on FF 70.
      prepared,
      qualifiedStore: !!prepared.storeTarget,
      startAcked: false,
      retriedUncompressed: !!prepared.retriedUncompressed
    };
    this.directWriteState = state;
    if (prepared.onStatusChange) {
      prepared.onStatusChange(prepared.statusMessage || `Starting upload: ${prepared.chunks.length} chunks`);
    }
    if (state.qualifiedStore) {
      return this._sendQualifiedStoreStart(state, prepared, prepared.startCommandHex, this._abortDirectWrite);
    }
    const sendPromise = this.sendHexCommand(prepared.startCommandHex);
    if (prepared.startCarriesData) {
      this._armDirectWriteAckTimer('drive start', driveStartAckTimeoutMs(state.passes));
    } else {
      this._armDirectWriteAckTimer('start');
    }
    return sendPromise;
  }

  async _sendQualifiedStoreStart(state, prepared, startHex, abort) {
    const { info, slot, guard } = prepared.storeTarget;
    const startCmd = parseInt(startHex.slice(0, 4), 16);
    const startBody = Uint8Array.from(startHex.slice(4).match(/../g) || [], byte => parseInt(byte, 16));
    const isPipe = startCmd === 0x80;
    const current = () => (isPipe ? this.pipeWriteState : this.directWriteState) === state;
    try {
      state.storeContext = this.stores.sessionContext();
      state.storeStartPending = true;
      const body = await this.stores.writeStart(info, slot, { guard, startCmd, startBody });
      if (!current()) return;
      state.storeStartPending = false;
      state.storeAccepted = true;
      if (isPipe) {
        this._processPipeStartAck(Uint8Array.of(0, startCmd, ...body));
      } else {
        state.startAcked = true;
        this.sendNextDirectWriteChunk();
      }
    } catch (err) {
      state.storeStartPending = err.kind === 'ambiguous';
      if (current()) abort.call(this, err);
    }
  }

  _sendUploadFrame(state, hex) {
    return state.qualifiedStore
      ? this.sendStoreCommand(this.hexToBytes(hex), state.storeContext)
      : this.sendHexCommand(hex);
  }

  _startQualifiedStoreUpload(prepared, storeTarget, driveModeIndex, passes) {
    const { FLAG } = OpenDisplayStores;
    const { info } = storeTarget;
    const { rawUncompressed, rawData, useCompressed, uncompressedSize } = prepared;
    const named = passes > 1;
    if (named && (!(info.flags & FLAG.WRITE_NAMED) || passes > 8 || driveModeIndex === 0)) {
      throw new Error('This store cannot save images in the selected drive mode.');
    }
    if (!named && (driveModeIndex || uncompressedSize !== info.frameBytes)) {
      throw new Error('This store requires a standard-mode image that matches its frame size.');
    }

    prepared.storeTarget = storeTarget;
    prepared.statusMessage = 'Starting storage upload…';
    if (!named && (info.flags & FLAG.WRITE_PIPE)
        && (prepared.transmissionModes & TRANSMISSION_MODE_PIPE_WRITE)) {
      return this._activatePipeWrite(prepared);
    }
    if (!named && !(info.flags & FLAG.WRITE_DIRECT)) {
      throw new Error('This store has no compatible image transfer.');
    }

    let start = new Uint8Array(useCompressed ? 4 : 0);
    if (useCompressed) new DataView(start.buffer).setUint32(0, uncompressedSize, true);
    if (named) {
      const body = new Uint8Array(9 + start.length);
      body.set([driveModeIndex, 0, useCompressed ? 0x21 : 0x20, storeTarget.slot.slot, passes]);
      body.set(start, 5);
      let crc = 0xFFFFFFFF;
      for (const byte of rawUncompressed) {
        crc ^= byte;
        for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xEDB88320 : 0);
      }
      new DataView(body.buffer).setUint32(body.length - 4, (crc ^ 0xFFFFFFFF) >>> 0, true);
      start = body;
    }
    prepared.startCommandHex = (named ? '0085' : '0070') + this.bytesToHex(start).replace(/\s+/g, '');
    prepared.chunks = this._prepareDirectWriteChunks(rawData, prepared.chunkSize);
    prepared.compressed = !!useCompressed;
    return this._activateFullDirectWrite(prepared);
  }

  _beginPartialDirectWrite(region, palette, imageWidth, imageHeight, prepared) {
    const oldRect = this.encodeMonoSegmentWire(
      this.partialState.lastPalette, region.rx, region.ry, region.rw, region.rh, imageWidth
    );
    const newRect = this.encodeMonoSegmentWire(
      palette, region.rx, region.ry, region.rw, region.rh, imageWidth
    );
    const logicalStream = new Uint8Array(oldRect.length + newRect.length);
    logicalStream.set(oldRect, 0);
    logicalStream.set(newRect, oldRect.length);

    let streamBytes = logicalStream;
    let partialCompressed = false;
    if (prepared.supportsCompression && typeof pako !== 'undefined') {
      try {
        const compressed = pako.deflate(logicalStream, {
          level: 6,
          windowBits: prepared.STREAMING_ZLIB_WINDOW_BITS
        });
        if (compressed.length < logicalStream.length) {
          streamBytes = compressed;
          partialCompressed = true;
        }
      } catch (e) {
        this.log('Partial compression failed, using uncompressed: ' + e.message, 'warning');
      }
    }

    const partialNewEtag = this.generateEtag();
    // Keep `prepared` intact for full-frame fallback (pipe/0x76 NACK → full upload).
    // Partial wire bytes ride only on these dedicated fields.
    const partialPrepared = {
      ...prepared,
      statusMessage:
        `Partial update ${region.rw}x${region.rh} at (${region.rx},${region.ry})`,
      partialRegion: region,
      partialOldEtag: this.partialState.etag,
      partialNewEtag,
      partialStreamBytes: streamBytes,
      partialLogicalStream: logicalStream,
      partialCompressed,
      // Palette to commit on partial success (slice so later canvas edits don't mutate).
      partialPalette: palette.slice(),
      partialPaletteWidth: imageWidth,
      partialPaletteHeight: imageHeight
    };

    // Pipe-first (parity with py-opendisplay _maybe_upload_partial): ride the
    // sliding window when the device advertises PIPE_WRITE and has not rejected
    // pipe-partial this connection. Falls through to legacy 0x76 otherwise.
    if (
      this._pipeEligible(partialPrepared) &&
      this.pipePartialSupported !== false
    ) {
      return this._activatePipeWrite(partialPrepared, /*partial=*/true);
    }

    return this._activateLegacyPartialWrite(partialPrepared);
  }

  /**
   * Legacy 0x76 / 0x71 / 0x72 stop-and-wait partial upload. Used when pipe is
   * ineligible or the device rejected / ignored a pipe-partial START.
   */
  _activateLegacyPartialWrite(prepared) {
    const region = prepared.partialRegion;
    const streamBytes = prepared.partialStreamBytes;
    const partialCompressed = prepared.partialCompressed;
    const partialNewEtag = prepared.partialNewEtag;
    const flags = partialCompressed ? 1 : 0;
    const fixed = new Uint8Array(17);
    fixed[0] = flags;
    fixed[1] = (prepared.partialOldEtag >>> 24) & 0xFF;
    fixed[2] = (prepared.partialOldEtag >>> 16) & 0xFF;
    fixed[3] = (prepared.partialOldEtag >>> 8) & 0xFF;
    fixed[4] = prepared.partialOldEtag & 0xFF;
    fixed[5] = (partialNewEtag >>> 24) & 0xFF;
    fixed[6] = (partialNewEtag >>> 16) & 0xFF;
    fixed[7] = (partialNewEtag >>> 8) & 0xFF;
    fixed[8] = partialNewEtag & 0xFF;
    fixed[9] = (region.rx >>> 8) & 0xFF;
    fixed[10] = region.rx & 0xFF;
    fixed[11] = (region.ry >>> 8) & 0xFF;
    fixed[12] = region.ry & 0xFF;
    fixed[13] = (region.rw >>> 8) & 0xFF;
    fixed[14] = region.rw & 0xFF;
    fixed[15] = (region.rh >>> 8) & 0xFF;
    fixed[16] = region.rh & 0xFF;

    const maxStartPayload = prepared.maxStartPayload;
    const maxInitial = maxStartPayload - 2 - 17;
    const initial = streamBytes.slice(0, Math.max(0, maxInitial));
    const remaining = streamBytes.slice(initial.length);
    const chunks = this._prepareDirectWriteChunks(Array.from(remaining), prepared.chunkSize);

    this.directWriteState = {
      active: true,
      mode: 'partial',
      awaitingPartialStart: true,
      compressed: partialCompressed,
      chunks,
      chunkIndex: 0,
      pendingAcks: 0,
      uploadStartTime: Date.now(),
      uploadEndTime: null,
      refreshStartTime: null,
      onProgress: prepared.onProgress,
      onComplete: prepared.onComplete,
      onStatusChange: prepared.onStatusChange,
      chunkSize: prepared.chunkSize,
      pipelineSize: prepared.pipelineSize,
      partialNewEtag,
      newPalette: prepared.partialPalette.slice(),
      paletteWidth: prepared.partialPaletteWidth,
      paletteHeight: prepared.partialPaletteHeight,
      fullFallback: prepared
    };

    const startHex = '0076' + this.bytesToHex(fixed).replace(/\s+/g, '') +
      this.bytesToHex(Array.from(initial)).replace(/\s+/g, '');
    if (prepared.onStatusChange) {
      prepared.onStatusChange(
        `Partial update ${region.rw}x${region.rh} at (${region.rx},${region.ry}), ${chunks.length + (initial.length ? 1 : 0)} chunks`
      );
    }
    this.log(`Partial update (0x76) rect=(${region.rx},${region.ry},${region.rw},${region.rh}) stream=${streamBytes.length}B`, 'info');
    const sendPromise = this.sendHexCommand(startHex);
    this._armDirectWriteAckTimer('partial start');
    return sendPromise;
  }

  _fallbackToFullDirectWrite(err) {
    const fallback = this.directWriteState && this.directWriteState.fullFallback;
    if (!fallback) {
      this.log('Partial fallback requested but no full upload prepared', 'error');
      if (this.directWriteState && this.directWriteState.onComplete) {
        this.directWriteState.onComplete(false, new Error('Partial update failed'));
      }
      this.directWriteState = null;
      return;
    }
    if (err === PARTIAL_START_NACK_UNSUPPORTED && !fallback.partialTempLimited) {
      this.partialUnavailable = true;
    }
    this._clearDirectWriteAckTimer();
    this.directWriteState = null;
    this.log('Falling back to full upload', 'info');
    fallback.statusMessage = 'Partial unavailable, uploading full frame...';
    // Route through _startFullUpload so a pipe-capable device uses the fast
    // sliding-window path for the full frame too.
    return this._startFullUpload(fallback).catch(e => {
      this._abortDirectWrite(e);
      if (this.pipeWriteState) this._abortPipeWrite(e);
    });
  }

  /**
   * Send canvas image to display via direct write
   * @param {HTMLCanvasElement} canvas - Canvas element
   * @param {number} colorScheme - Color scheme (0-6)
   * @param {Object} options - Options
   * @param {number} options.rotation - Display rotation (0-3)
   * @param {number} options.originalWidth - Original width before rotation
   * @param {number} options.originalHeight - Original height before rotation
   * @param {boolean} options.useFastRefresh - Use fast refresh
   * @param {number} options.partialUpdateSupport - 0=none, 1=region partial, 2=full-frame partial stream
   * @param {boolean} options.partialTempLimited - The config restricts partial updates by temperature
   * @param {number} options.transmissionModes - Transmission modes bitfield (bit 1 = ZIP compression support)
   * @param {Function} options.onProgress - Progress callback (progress, total)
   * @param {Function} options.onComplete - Completion callback (success, error)
   * @param {Function} options.onStatusChange - Status change callback (message)
   */
  async sendCanvasToDisplay(canvas, colorScheme, options = {}) {
    if (!this.isConnected) {
      throw new Error('Not connected');
    }

    // First of all: the chunk sizes below depend on the session.
    if (!options.storeTarget && this._loginDue()) {
      try {
        await this.sec2Link.renew();
      } catch (error) {
        if (options.onComplete) options.onComplete(false, error);
        throw error;
      }
    }
    
    if (this.directWriteState && this.directWriteState.active) {
      throw new Error('Direct write already in progress');
    }

    if (this.pipeWriteState && this.pipeWriteState.active) {
      throw new Error('Pipe write already in progress');
    }

    const {
      rotation = 0,
      originalWidth = null,
      originalHeight = null,
      useFastRefresh = false,
      partialUpdateSupport = PARTIAL_UPDATE_NONE,
      partialTempLimited = false,
      transmissionModes = null,
      panelIcType = null,
      ditherIndices = null,
      ditherWireMap = null,
      // 3.x only: 0xB1 code_map for the 4-colour path (see buildWireCodes). null on 2.x.
      codeMap4 = null,
      // 3.x only: stored panel codes of a measured single-pass 0xB0 palette, in scheme order.
      // Outranks codeMap4 and the 2.x swap (see buildWireCodes).
      unitCodes = null,
      // 3.x only: the device's 0x20 frame layout (od-frame-layout.js fromDisplayBody / fromFields).
      // null on 2.x. Every 3.x frame is packed through it; scheme 8 is refused (retired in 3.2).
      frameLayout = null,
      // Multi-pass (colour scheme 10 / bwry16). Both come from the DEVICE's own
      // config -- multipassPalette from 0xB0, driveModeIndex from 0xAE -- so the
      // website never has to carry a per-unit palette or guess a mode number.
      multipassPalette = null,
      driveModeIndex = null,
      // The display's own 0x20 colour scheme: the pass frame format of a 3-bit multi-pass mode.
      multipassFrameScheme = null,
      // Hold codes (0xAE tail [4] hold_mask, [5] held_k_code) of the single-pass mode
      // driveModeIndex names: only the pixels that changed since the last frame are driven.
      holdMask = 0,
      heldKCode = null,
      // The device checks a drive-write etag claim (READ_IDENT proto_minor >= 5): single-pass
      // drive writes then name their frame in END, and the next one can claim it.
      driveEtag = false,
      // Name the frame of a mode 0 write as well (in the END of a compressed PIPE upload, else
      // through 0x0085), so the first update in a hold-code mode after it already sends only
      // what changed.
      keepDriveFrame = false,
      // The selected mode's temperature window ({ min, max } in °C, from its 0xAE packet) and
      // name, for the message when the device refuses the write at its current temperature, and
      // ownScheme (extractDriveModes), for when it switches to its standard mode instead.
      driveModeInfo = null,
      // Internal: the encoded frame of a held write the device refused (etag mismatch), sent again
      // whole without a claim.
      _frameOverride = null,
      storeTarget = null,
      onProgress = null,
      onComplete = null,
      onStatusChange = null
    } = options;
    
    // ENCRYPTION_OVERHEAD / MAX_ENCRYPTED_PACKET_SIZE are module-scope (top of file).
    const DIRECT_WRITE_CHUNK_SIZE_UNENCRYPTED = DIRECT_WRITE_CHUNK_UNENCRYPTED;
    const DIRECT_WRITE_CHUNK_SIZE_ENCRYPTED = MAX_ENCRYPTED_PACKET_SIZE - ENCRYPTION_OVERHEAD;
    const DIRECT_WRITE_CHUNK_SIZE = this.sec2Link ? this._directWriteChunkSize()
      : (this.encryptionSession.authenticated ? DIRECT_WRITE_CHUNK_SIZE_ENCRYPTED : DIRECT_WRITE_CHUNK_SIZE_UNENCRYPTED);
    const DIRECT_WRITE_PIPELINE_SIZE = 1;
    const STREAMING_ZLIB_WINDOW_BITS = 9;
    let maxStartPayload = this.sec2Link ? Math.min(200, this._directWriteChunkSize())
      : (this.encryptionSession.authenticated ? MAX_ENCRYPTED_PACKET_SIZE - ENCRYPTION_OVERHEAD : 200);
    
    if (!this.sec2Link && this.encryptionSession.authenticated) {
      this.log(`Encryption enabled: Using reduced chunk size ${DIRECT_WRITE_CHUNK_SIZE} bytes (encrypted size: ${DIRECT_WRITE_CHUNK_SIZE + ENCRYPTION_OVERHEAD} bytes)`, 'info');
    }

    let partialMode = storeTarget ? PARTIAL_UPDATE_NONE : partialUpdateSupport === true
      ? PARTIAL_UPDATE_REGION
      : (Number(partialUpdateSupport) || PARTIAL_UPDATE_NONE);
    // A partial window is sent row-major and linear. With any frame layout other than the
    // identity that would land in the wrong place (or uninverted), so send the full frame.
    // (py-opendisplay falls back the same way; split partials are a later definition.)
    if (frameLayout && partialMode > PARTIAL_UPDATE_NONE && !OpenDisplayBLE.frameLayoutLib().isDefault(frameLayout)) {
      this.log('This panel takes its frame in a split or reordered layout: sending a full frame instead of a partial update.', 'info');
      partialMode = PARTIAL_UPDATE_NONE;
    }
    // A named drive mode other than 0 is a full write in that mode (0x0085); a partial update
    // (0x0076 / PIPE partial) cannot name one.
    const namedMode = driveModeIndex !== null && driveModeIndex !== undefined && (driveModeIndex & 0xFF) !== 0;
    // A single-pass drive write on firmware that checks etags names the frame it draws (END), and
    // the client keeps that frame: the next write in a mode with hold codes sends only what changed.
    const hasDriveMode = driveModeIndex !== null && driveModeIndex !== undefined;
    const keepsDriveFrame = !storeTarget && !!driveEtag && colorScheme !== 10 && hasDriveMode && (namedMode || !!keepDriveFrame);
    const trackPartial = partialMode > PARTIAL_UPDATE_NONE && colorScheme === 0 && !namedMode && !keepsDriveFrame;
    // Whatever happens now, the panel no longer surely shows the kept frame; a successful
    // etag-naming write records the new one.
    const priorDrive = this.driveFrameState;
    if (!storeTarget) this.driveFrameState = null;
    let paletteBuffer = null;
    let paletteWidth = 0;
    let paletteHeight = 0;
    if (trackPartial) {
      const extracted = this.extractMonoPaletteFromCanvas(canvas, rotation, originalWidth, originalHeight);
      paletteBuffer = extracted.palette;
      paletteWidth = extracted.width;
      paletteHeight = extracted.height;
    }
    
    try {
      if (storeTarget && DIRECT_WRITE_CHUNK_SIZE < 1) throw new Error('The connection cannot carry image data.');
      // Colour scheme 10 (bwry16) is multi-pass: one 2bpp frame PER PASS,
      // concatenated into a single session. Packing per frame is identical to
      // BWRY, so the difference is the frame COUNT, which comes from the
      // palette's code width -- not from the scheme value.
      const isMultipass = colorScheme === 10;
      if (isMultipass && driveModeIndex === null) {
        throw new Error(
          'bwry16 needs driveModeIndex: the device selects a drive mode by its ' +
          'position in the config (packet 0x2E), and guessing it here would pick ' +
          'a waveform at random'
        );
      }
      const fullFrame = _frameOverride ? Array.from(_frameOverride) : (isMultipass
        ? this.encodeCanvasMultipass(canvas, multipassPalette,
                                     multipassPalette && multipassPalette.codeMap, rotation, frameLayout, multipassFrameScheme, ditherIndices)
        : this.encodeCanvasToByteData(canvas, colorScheme, rotation, originalWidth, originalHeight, panelIcType, ditherIndices, ditherWireMap, codeMap4, unitCodes, frameLayout));
      const driveKey = keepsDriveFrame ? OpenDisplayBLE.driveFrameKey(colorScheme, canvas, frameLayout) : null;
      let byteData = fullFrame;
      let driveClaim = null;
      // The mode the device is asked for: a hold mode that cannot send only what changed (no
      // last frame, the panel shows another one, a conflict) draws a stock full refresh in mode 0
      // instead of driving every pixel in its own waveform; that write names the frame, so the
      // next update in the hold mode is partial (Home Assistant does the same).
      let sendMode = hasDriveMode ? (driveModeIndex & 0xFF) : 0;
      if (keepsDriveFrame && namedMode && holdMask) {
        const held = _frameOverride ? null
          : this._holdAgainstPrior(fullFrame, priorDrive, driveKey, colorScheme, frameLayout, holdMask, heldKCode);
        if (held && held.changed === 0) {
          this.driveFrameState = priorDrive;   // nothing was sent: the panel still shows it
          this.log('No pixel changed since the last frame: nothing sent', 'info');
          if (onStatusChange) onStatusChange('No pixel changes — upload skipped');
          if (onComplete) onComplete(true, null);
          return;
        }
        if (held) {
          byteData = Array.from(held.frame);
          driveClaim = priorDrive.etag;
          this.log(`Hold codes: driving ${held.changed} changed pixel(s), the rest keep the last frame`, 'info');
        } else {
          sendMode = 0;
          this.log('Drawing a full refresh in the standard mode first; the next update in this mode sends only what changed', 'info');
        }
      }
      const uncompressedSize = byteData.length;
      const byteDataUint8 = new Uint8Array(byteData);
      
      const supportsCompression = storeTarget ? (transmissionModes & 0x01) !== 0
        : transmissionModesSupportCompression(transmissionModes);
      
      let compressedBytes = null;
      if (supportsCompression && typeof pako !== 'undefined') {
        try {
          compressedBytes = pako.deflate(byteDataUint8, {
            level: 9,
            windowBits: STREAMING_ZLIB_WINDOW_BITS
          });
        } catch (e) {
          this.log('Compression failed, using uncompressed direct write: ' + e.message, 'warning');
        }
      } else if (!supportsCompression) {
        this.log('Device does not support compression (transmission_modes bits 0x01/0x02 clear), using uncompressed direct write', 'info');
      }

      const useCompressed = supportsCompression && compressedBytes;
      
      if (storeTarget) {
        const passes = isMultipass ? (multipassPalette.codes[0].length || 1) : 1;
        await this._startQualifiedStoreUpload({
          onProgress, onComplete, onStatusChange,
          chunkSize: DIRECT_WRITE_CHUNK_SIZE, pipelineSize: DIRECT_WRITE_PIPELINE_SIZE,
          rawUncompressed: byteDataUint8, rawData: useCompressed ? compressedBytes : byteDataUint8,
          useCompressed, uncompressedSize, transmissionModes
        }, storeTarget, sendMode, passes);
        return;
      }

      const dataToSend = useCompressed ? Array.from(compressedBytes) : byteData;
      const chunks = this._prepareDirectWriteChunks(dataToSend, DIRECT_WRITE_CHUNK_SIZE);
      const newEtag = (trackPartial || keepsDriveFrame) ? this.generateEtag() : null;

      let startCommandHex = '0070';
      let chunkIndex = 0;
      // CMD_DRIVE_WRITE_START 0x0085 names the drive mode up front, which 0x0070
      // cannot: the waveform is uploaded as part of the init sequence BEFORE the
      // frame, so the device must know the mode at START. 0x0072 END carries a
      // refresh byte but it arrives after the pixels are already in the panel.
      // The opcode and its fixed header are a PREFIX that the compressed branch
      // below appends to. An earlier version set startCommandHex to the 0x0085
      // form here and the compressed branch then rebuilt it as '0070', so a
      // multi-pass upload silently went out on the legacy opcode and the device
      // answered FF 70 -- it had been told nothing about the mode or the 3x size.
      // A single-pass mode other than 0 needs 0x0085 too: 0x0070 (and PIPE 0x0080) cannot name a
      // mode, so the device would draw mode 0 in the display's own colour scheme (an IT8951
      // panel's "gray16" sent that way came out as mode 0 "full", monochrome).
      // A mode 0 frame that only has to be named takes PIPE where it can: its END (0x0082) names
      // the frame too, while a 0x0085 write waits for an answer after every chunk. An
      // uncompressed PIPE upload ends by itself, without that END.
      const pipeNamesFrame = !!useCompressed && this._pipeEligible({ transmissionModes });
      const useDriveWrite = isMultipass || sendMode !== 0 || (keepsDriveFrame && !pipeNamesFrame);
      let startPrefixHex = '0070';
      let requestedDriveMode = null;
      if (useDriveWrite) {
        // bit1 PIPELINED is Firmware-only; bit3 ETAG: [old_etag:4 BE] follows the header (protocol 2.5).
        const flags = (useCompressed ? 0x01 : 0x00) | (driveClaim !== null ? 0x08 : 0x00);
        const hdr = [sendMode, useFastRefresh ? 1 : 0, flags, 0x00, 0x00];
        if (driveClaim !== null) {
          hdr.push((driveClaim >>> 24) & 0xFF, (driveClaim >>> 16) & 0xFF, (driveClaim >>> 8) & 0xFF, driveClaim & 0xFF);
          maxStartPayload = Math.max(0, maxStartPayload - 4);
        }
        startPrefixHex = '0085' + this.bytesToHex(new Uint8Array(hdr)).replace(/\s+/g, '');
        startCommandHex = startPrefixHex;
        // Remembered so the ACK handler can flag a temp_policy substitution
        // (the device may answer with a DIFFERENT, temperature-legal mode).
        // It rides on `prepared`, NOT on this.directWriteState: that object
        // does not exist yet here -- _activateFullDirectWrite builds it from
        // `prepared` further down, so assigning to it here threw
        // "Cannot set properties of null".
        requestedDriveMode = sendMode;
        // 0x0085's own header eats into the START budget.
        maxStartPayload = Math.max(0, maxStartPayload - 5);
      }
      if (useCompressed) {
        const startPayload = new Uint8Array(4 + compressedBytes.length);
        startPayload[0] = uncompressedSize & 0xFF;
        startPayload[1] = (uncompressedSize >> 8) & 0xFF;
        startPayload[2] = (uncompressedSize >> 16) & 0xFF;
        startPayload[3] = (uncompressedSize >> 24) & 0xFF;
        startPayload.set(compressedBytes, 4);
        if (startPayload.length <= maxStartPayload) {
          startCommandHex = startPrefixHex + this.bytesToHex(startPayload).replace(/\s+/g, '');
          chunkIndex = chunks.length;
        } else {
          const headerHex = this.bytesToHex(startPayload.slice(0, 4)).replace(/\s+/g, '');
          const maxCompressedInStart = maxStartPayload - 4;
          const firstChunkData = startPayload.slice(4, 4 + Math.min(maxCompressedInStart, DIRECT_WRITE_CHUNK_SIZE));
          startCommandHex = startPrefixHex + headerHex + this.bytesToHex(firstChunkData).replace(/\s+/g, '');
          const firstChunkBytesSent = firstChunkData.length;
          if (chunks.length > 0) {
            const firstChunkSize = chunks[0].length;
            if (firstChunkBytesSent >= firstChunkSize) {
              chunkIndex = 1;
            } else {
              chunks[0] = chunks[0].slice(firstChunkBytesSent);
              chunkIndex = 0;
            }
          }
        }
        this.log(`Using compressed upload: ${uncompressedSize} bytes uncompressed, ${compressedBytes.length} bytes compressed`, 'info');
      } else {
        this.log(`Using uncompressed upload: ${uncompressedSize} bytes`, 'info');
      }

      const prepared = {
        compressed: useCompressed,
        chunks,
        chunkIndex,
        onProgress,
        onComplete,
        onStatusChange,
        useFastRefresh,
        chunkSize: DIRECT_WRITE_CHUNK_SIZE,
        pipelineSize: DIRECT_WRITE_PIPELINE_SIZE,
        trackPartial,
        newEtag,
        // A single-pass write that names its frame in END; on success the client keeps
        // the frame (whole, before hold codes) as the prior of the next one.
        keepsDriveFrame,
        driveFrame: keepsDriveFrame ? new Uint8Array(fullFrame) : null,
        driveKey,
        // A held write claims the kept frame; when the device says the panel shows something
        // else (0x0085 NACK 0x09, before any panel I/O) the whole frame is sent without a claim.
        onEtagMismatch: driveClaim === null ? null : () => {
          this.log('The panel no longer shows the last frame; sending the whole frame', 'info');
          return this.sendCanvasToDisplay(canvas, colorScheme, Object.assign({}, options, { _frameOverride: fullFrame }));
        },
        paletteBuffer,
        paletteWidth,
        paletteHeight,
        startCommandHex,
        // Only meaningful for a multi-pass upload; 0 disables boundary handling.
        frameBytes: (isMultipass && byteData.length)
          ? Math.floor(byteData.length / (multipassPalette.codes[0].length || 1))
          : 0,
        // Pass count drives the end-ack budget: each pass owes a panel refresh.
        passes: isMultipass ? (multipassPalette.codes[0].length || 1) : 1,
        // A compressed 0x0085 START carries data: the device may feed it, pass refreshes
        // included, before it acks (Nordic: 23 s for two passes on the EN04).
        startCarriesData: useDriveWrite && !!useCompressed,
        // null for a legacy 0x0070 upload; the ACK handler skips the
        // substitution check unless the device was actually told a mode.
        requestedDriveMode,
        driveModeInfo,
        partialTempLimited,
        supportsCompression,
        STREAMING_ZLIB_WINDOW_BITS,
        maxStartPayload,
        // Pipe-write (0x0080) inputs. These leave every legacy field above
        // untouched so a START-silence fallback re-enters _activateFullDirectWrite
        // with zero recomputation. rawData is the compressed-or-raw byte stream the
        // pipe sender rechunks at its negotiated frame size; rawUncompressed backs
        // the one-shot uncompressed retry after a compressed START NACK (err 0x02).
        transmissionModes,
        rawData: useCompressed ? compressedBytes : byteDataUint8,
        rawUncompressed: byteDataUint8,
        uncompressedSize,
        useCompressed,
        statusMessage: `Starting upload: ${canvas.width}x${canvas.height} pixels, ${chunks.length} chunks`
      };

      if (trackPartial) {
        const regionResult = this.computePartialRegion(
          paletteBuffer, paletteWidth, paletteHeight, partialMode
        );
        if (regionResult === 'no_change') {
          if (onStatusChange) onStatusChange('No pixel changes — upload skipped');
          if (onComplete) onComplete(true, null);
          return;
        }
        if (regionResult !== 'fallback_full') {
          await this._beginPartialDirectWrite(regionResult, paletteBuffer, paletteWidth, paletteHeight, prepared);
          return;
        }
        this.log('Partial update unavailable; using full upload', 'info');
      }

      await this._startFullUpload(prepared);

    } catch (error) {
      this._clearDirectWriteAckTimer();
      this.directWriteState = null;
      if (onComplete) {
        onComplete(false, error);
      }
      throw error;
    }
  }

  /**
   * Send next direct write chunk (internal)
   */
  sendNextDirectWriteChunk() {
    if (!this.directWriteState || !this.directWriteState.active) return;
    
    const state = this.directWriteState;
    
    while (state.active &&
           state.chunkIndex < state.chunks.length &&
           state.pendingAcks < state.pipelineSize) {
      
      const chunk = state.chunks[state.chunkIndex];
      const chunkHex = this.bytesToHex(chunk).replace(/\s+/g, '');
      
      const progress = Math.floor((state.chunkIndex / state.chunks.length) * 100);
      if (state.chunkIndex % 10 === 0 || state.chunkIndex === state.chunks.length - 1) {
        if (state.onStatusChange) {
          state.onStatusChange(`Uploading: ${progress}% (${state.chunkIndex + 1}/${state.chunks.length} chunks)`);
        }
        if (state.onProgress) {
          state.onProgress(state.chunkIndex + 1, state.chunks.length);
        }
      }
      
      this._sendUploadFrame(state, '0071' + chunkHex).catch(err => {
        this.log('Error sending chunk: ' + err.message, 'error');
        // The send failed terminally (sendHexCommand already retries GATT-busy
        // errors). chunkIndex/pendingAcks advanced synchronously, so no 0x71 ACK
        // will ever arrive for this chunk and the upload would otherwise hang
        // forever with onComplete never called. Abort and surface the error.
        if (this.directWriteState === state) this._abortDirectWrite(err);
      });
      state.chunkIndex++;
      state.pendingAcks++;
    }

    // While chunk acks are still outstanding, keep the ack timer armed so a
    // stalled transfer (no more acks arriving) aborts rather than hanging.
    if (state.active && state.pendingAcks > 0) {
      // A MULTI-PASS BOUNDARY IS A REFRESH, NOT A STALL. When the bytes sent so
      // far complete a frame, the device finishes that pass -- power-on, display
      // refresh, BUSY wait -- before it can acknowledge anything. On this panel
      // pass 0 measures 20637 ms, far past the 15 s chunk timeout, so a working
      // transfer aborted with "ack timeout (chunk)" partway through.
      //
      // The host knows exactly where those boundaries fall (it declared
      // passes * frameBytes), so it widens the window only for the chunk that
      // crosses one and keeps the tight bound everywhere else -- a genuine stall
      // mid-frame still fails fast.
      //
      // A COMPRESSED STREAM HIDES THOSE BOUNDARIES. frameBytes counts
      // UNCOMPRESSED bytes (byteData.length / passes), but when the upload is
      // compressed the chunks carry deflate output, so sentBytes and frameBytes
      // are in different units. A 48384-byte 3-pass payload compresses to well
      // under one 16128-byte frame, so the quotient stayed 0 for the entire
      // transfer, atBoundary never fired, and the refresh hit the 15 s window:
      // "Direct write ack timeout (chunk)" on a transfer that was working --
      // the device's ack arrived ~21 s in, right after the pass-0 refresh.
      //
      // The device advances passes at DECOMPRESSED frame boundaries, which the
      // host cannot locate in its compressed output without flushing the
      // deflate stream at each frame. Until it does, a compressed multi-pass
      // transfer keeps the wide window throughout: a refresh can land on any
      // chunk, so no chunk can be assumed quick. The cost is that a genuine
      // stall takes the long timeout to surface instead of 15 s; aborting a
      // working upload is the worse failure.
      const multiPass = state.frameBytes > 0;
      const boundaryLocatable = multiPass && !state.compressed;
      const sentBytes = boundaryLocatable
        ? state.chunks.slice(0, state.chunkIndex).reduce((a, c) => a + c.length, 0)
        : 0;
      const atBoundary = boundaryLocatable
        && Math.floor(sentBytes / state.frameBytes) > state.passesDone;
      if (atBoundary) {
        state.passesDone = Math.floor(sentBytes / state.frameBytes);
        this.log(`Pass ${state.passesDone} complete; waiting for the panel to `
          + `refresh before the next frame`, 'info');
        if (state.onStatusChange) {
          state.onStatusChange(`Refreshing pass ${state.passesDone}...`);
        }
        this._armDirectWriteAckTimer('pass refresh', DIRECT_WRITE_PASS_ACK_TIMEOUT_MS);
      } else if (multiPass && !boundaryLocatable) {
        if (!state.warnedOpaqueBoundaries) {
          state.warnedOpaqueBoundaries = true;
          this.log('Multi-pass upload is compressed, so frame boundaries are not '
            + 'locatable in the compressed stream; allowing '
            + `${DIRECT_WRITE_PASS_ACK_TIMEOUT_MS / 1000}s per chunk ack so a pass `
            + 'refresh cannot be mistaken for a stall.', 'info');
        }
        this._armDirectWriteAckTimer('chunk (multi-pass)', DIRECT_WRITE_PASS_ACK_TIMEOUT_MS);
      } else {
        this._armDirectWriteAckTimer('chunk', DIRECT_WRITE_CHUNK_ACK_TIMEOUT_MS);
      }
    }

    if (state.chunkIndex >= state.chunks.length && state.pendingAcks === 0) {
      if (state.qualifiedStore) {
        if (state.storeEndSent) return;
        state.storeEndSent = true;
        state.onStatusChange?.('Verifying stored image…');
        this._armDirectWriteAckTimer('store END', DIRECT_WRITE_END_ACK_TIMEOUT_MS);
        this._sendUploadFrame(state, '007200').catch(err => {
          if (this.directWriteState === state) this._abortDirectWrite(err);
        });
        return;
      }
      state.uploadEndTime = Date.now();
      if (!state.refreshStartTime) {
        state.refreshStartTime = state.uploadEndTime;
      }
      const uploadTime = state.uploadStartTime
        ? ((state.uploadEndTime - state.uploadStartTime) / 1000).toFixed(2)
        : "?";
      this.log(`All chunks sent (upload took ${uploadTime}s), sending end command...`, 'info');
      if (state.onStatusChange) {
        state.onStatusChange(`Upload complete (${uploadTime}s), refreshing display...`);
      }
      
      if (state.mode === 'partial') {
        this.sendHexCommand(this.buildDirectWriteEndHex(REFRESH_PARTIAL));
      } else if (state.keepsDriveFrame && state.newEtag) {
        // A single-pass drive write names its frame, so the next one can claim it.
        this.sendHexCommand(this.buildDirectWriteEndHex(state.useFastRefresh ? 1 : 0, state.newEtag));
        state.driveEtagEndSent = true;
      } else if (state.trackPartial && state.newEtag) {
        // Send the etag-bearing end payload so the firmware stores displayed_etag
        // (handleDirectWriteEnd only stores it for payloads of length >= 5),
        // while preserving the fast-refresh mode. Previously a fast-refresh upload
        // sent a 1-byte end (007201, no etag) yet _commitPartialState still
        // recorded newEtag, so every subsequent partial update etag-mismatched and
        // fell back to full — partial updates never actually happened.
        const refreshMode = state.useFastRefresh ? 1 : 0;
        this.sendHexCommand(this.buildDirectWriteEndHex(refreshMode, state.newEtag));
      } else if (state.useFastRefresh) {
        this.sendHexCommand('007201');
      } else {
        // OpenDisplay § 11.2 MUST 10: END is 00 72 00 (refresh byte 0 = the default full refresh).
        this.sendHexCommand('007200');
      }
      // Bound the wait for the end-command ack (0x72). Once it arrives the refresh phase
      // gets its own timer (0x73/0x74 within DIRECT_WRITE_REFRESH_TIMEOUT_MS). Some firmware
      // acks only after refreshing, hence the longer bound.
      //
      // A multi-pass upload can owe MORE THAN ONE refresh at this point. When
      // the whole (compressed) payload fit in the START command there were no
      // chunk acks to absorb them, so every pass refreshes between START and
      // the end ack: 3 passes x 20637 ms measured is past the 60 s single-refresh
      // bound. Scale the budget by the pass count rather than assuming one.
      const endTimeout = state.passes > 1
        ? Math.max(DIRECT_WRITE_END_ACK_TIMEOUT_MS,
                   state.passes * PANEL_REFRESH_BUDGET_MS)
        : DIRECT_WRITE_END_ACK_TIMEOUT_MS;
      this._armDirectWriteAckTimer('end', endTimeout);
    }
  }

  /**
   * Clear the pending direct-write ack timer, if any.
   */
  _clearDirectWriteAckTimer() {
    if (this.directWriteState && this.directWriteState.ackTimeoutId) {
      clearTimeout(this.directWriteState.ackTimeoutId);
      this.directWriteState.ackTimeoutId = null;
    }
  }

  /**
   * (Re)arm the direct-write ack timer. Called each time we transmit something
   * (start/chunk/end) that expects a device response; the next recognized ack
   * re-arms it, so a stalled transfer aborts after DIRECT_WRITE_ACK_TIMEOUT_MS
   * of silence instead of hanging forever.
   */
  _armDirectWriteAckTimer(label, timeoutMs = DIRECT_WRITE_ACK_TIMEOUT_MS) {
    if (!this.directWriteState || !this.directWriteState.active) return;
    this._clearDirectWriteAckTimer();
    this.directWriteState.ackTimeoutId = setTimeout(() => {
      if (!this.directWriteState || !this.directWriteState.active) return;
      this.log(`Direct write ack timeout (${label})`, 'error');
      if (this.directWriteState.onStatusChange) {
        this.directWriteState.onStatusChange('Upload timed out (no response from device)');
      }
      this._abortDirectWrite(new Error(`Direct write ack timeout (${label})`));
    }, timeoutMs);
  }

  /**
   * A compressed 0x0070 START was refused (FF 70): send the same frame once more, uncompressed
   * (OpenDisplay § 11.2, compression extension). Not for the claim-mode refusal FF 70 FD, which an
   * uncompressed START draws as well. Returns true when the retry was started.
   */
  _retryDirectWriteUncompressed(err) {
    const state = this.directWriteState;
    if (!state || !state.active || !state.compressed || state.startAcked || state.retriedUncompressed) return false;
    const p = state.prepared;
    if (!p || !p.rawUncompressed || !/^0070/i.test(p.startCommandHex || '')) return false;
    if (err === 0xFD) return false;
    this.log(`Device refused the compressed START (FF 70${err ? ' ' + err.toString(16).padStart(2, '0') : ''}); retrying once uncompressed`, 'warning');
    this._clearDirectWriteAckTimer();
    state.active = false;
    this.directWriteState = null;
    const retry = Object.assign({}, p, {
      compressed: false,
      useCompressed: false,
      chunks: this._prepareDirectWriteChunks(Array.from(p.rawUncompressed), p.chunkSize),
      chunkIndex: 0,
      startCommandHex: '0070',
      startCarriesData: false,
      rawData: p.rawUncompressed,
      retriedUncompressed: true,
      statusMessage: 'Compressed upload refused, sending uncompressed...'
    });
    this._activateFullDirectWrite(retry).catch(e => this._abortDirectWrite(e));
    return true;
  }

  /**
   * Abort an in-flight direct write and surface the error to onComplete.
   */
  _abortDirectWrite(err) {
    const state = this.directWriteState;
    if (!state || !state.active) return;
    this._clearDirectWriteAckTimer();
    state.active = false;
    const onComplete = state.onComplete;
    this.directWriteState = null;
    this._finishUploadFailure(state, onComplete, err);
  }

  _finishUploadFailure(state, onComplete, err) {
    if (!state.storeAccepted && !state.storeStartPending) {
      onComplete?.(false, err);
      return;
    }
    const error = new Error('Storage upload could not be confirmed. Reconnect and inspect the original store. ' + err.message);
    if (!this.isConnected) {
      onComplete?.(false, error);
      return;
    }
    void this.disconnect().then(() => onComplete?.(false, error), () => onComplete?.(false, error));
  }

  /**
   * Handle direct write notification (call this from onNotification)
   * @param {Uint8Array} bytes - Notification bytes
   * @param {string} hexString - Hex string representation
   * @returns {boolean} True if handled
   */
  handleDirectWriteNotification(bytes, hexString) {
    if (!this.directWriteState || !this.directWriteState.active) {
      return false;
    }

    const state = this.directWriteState;
    if (state.qualifiedStore) {
      const opcode = bytes[1];
      if (opcode === 0x70 || opcode === 0x76 || opcode === 0x85) return true;
      if (!state.startAcked) return false;
      if (bytes[0] === 0 && opcode >= 0x71 && opcode <= 0x74
          && !OpenDisplayBLE.isAuthRequiredResponse(bytes)) {
        const lastDataSent = state.chunkIndex === state.chunks.length;
        if (bytes.length !== 2 || (opcode === 0x71 ? state.pendingAcks === 0
            : !lastDataSent || (opcode >= 0x73 && !state.storeEndAcked))) {
          this._abortDirectWrite(new Error('Unexpected storage transfer acknowledgement.'));
          return true;
        }
        if (opcode === 0x72) {
          state.storeEndAcked = true;
          state.onStatusChange?.('Verifying stored image…');
        } else if (opcode === 0x74) {
          this._abortDirectWrite(new Error('Image verification failed.'));
          return true;
        }
      } else if (bytes[0] !== 0xFF && !OpenDisplayBLE.isAuthRequiredResponse(bytes)) {
        return false;
      }
    }

    if (OpenDisplayBLE.isAuthRequiredResponse(bytes) &&
        (bytes[1] === 0x70 || bytes[1] === 0x71 || bytes[1] === 0x72 || bytes[1] === 0x76 ||
         bytes[1] === 0x85)) {
      this.encryptionSession.authenticated = false;
      this._abortDirectWrite(new Error('Authentication required (0xFE)'));
      return true;
    }
    
    if (bytes.length < 2) {
      this.log(`Direct write notification too short: ${bytes.length} bytes`, 'warning');
      return false;
    }
    
    // [FF][cmd][err][00]; for 0x0085 the fourth byte is the mode, not 0
    // (Firmware_Unified shared/core/od_cmd_drive.c:28 { RESP_NACK, RESP_DRIVE_WRITE_START, err, mode }).
    // Firmware 3.x also refuses with [FF][cmd] (od_xfer.c od_xfer_reply_simple_error) and, when a
    // reply cannot be sealed, [FF][cmd][00] (od_reply.c queue_hard_nack).
    const nackLen4 = bytes.length >= 4 && (bytes[3] === 0x00 || bytes[1] === 0x85);
    if ((nackLen4 || bytes.length === 2 || bytes.length === 3) && bytes[0] === 0xFF &&
        (bytes[1] === 0x70 || bytes[1] === 0x71 || bytes[1] === 0x72 || bytes[1] === 0x76 ||
         bytes[1] === 0x85)) {
      const opcode = bytes[1];
      const err = bytes.length > 2 ? bytes[2] : 0;
      if (opcode === 0x85 && err === DRIVE_START_NACK_BAD_MODE) {
        const name = this.directWriteState.driveModeInfo?.name;
        const e = new Error(`This display cannot use ${name ? `"${name}"` : 'this mode'}. A normal upload will work.`);
        e.code = 'drive_mode_unavailable';
        this._abortDirectWrite(e);
        return true;
      }
      // A drive mode the device does not run at its temperature. 0x06 TEMP_RANGE naming the
      // requested mode: temp_policy REJECT, or SUBSTITUTE where mode 0 does not cover it either.
      // 0x06 naming another mode (Firmware_Unified #172): under SUBSTITUTE the device would run
      // that mode, but a compressed START declared the requested mode's size, so it refused.
      // Older firmware answered that case 0x04 BAD_SIZE (od_epd_cfg_stream_init), recognised
      // here on a compressed multi-pass write.
      const requested = this.directWriteState.requestedDriveMode;
      const substituted = opcode === 0x85 && ((err === 0x06 && bytes.length >= 4 && requested != null
          && bytes[3] !== (requested & 0xFF))
        || (err === 0x04 && this.directWriteState.compressed && (this.directWriteState.passes || 1) > 1));
      if (opcode === 0x85 && (err === 0x06 || substituted)) {
        const e = new Error(OpenDisplayBLE.driveTempRefusal(this.directWriteState.driveModeInfo, this.lastPanelTempC, substituted));
        e.code = 'drive_temp_substituted';
        this.log(`Direct write NACK opcode 0x85 err 0x${err.toString(16)}: ${e.message}`, 'error');
        this._abortDirectWrite(e);
        return true;
      }
      // 0x0085 NACK 0x09 ETAG_MISMATCH: the panel does not show the claimed frame (a reboot, another
      // host's write). Checked before any panel I/O, so the whole frame goes out without a claim.
      if (opcode === 0x85 && err === 0x09 && this.directWriteState.onEtagMismatch) {
        const st = this.directWriteState;
        this._clearDirectWriteAckTimer();
        st.active = false;
        this.directWriteState = null;
        st.onEtagMismatch().catch(e => this.log('Whole-frame retry failed: ' + (e && e.message ? e.message : e), 'error'));
        return true;
      }
      // L4: a refusal no other upload path can get past (needs migration, panel busy) ends it
      // with the reason, instead of a fallback that is refused the same way or a bare hex code.
      const reason = OpenDisplayBLE.uploadNackReason(opcode, err);
      if (reason) {
        this.log(`Direct write NACK opcode 0x${opcode.toString(16)} err 0x${err.toString(16)}: ${reason}`, 'error');
        this._abortDirectWrite(new Error(reason));
        return true;
      }
      if (opcode === 0x70 && this._retryDirectWriteUncompressed(err)) {
        return true;
      }
      if (opcode === 0x76 && this.directWriteState.awaitingPartialStart) {
        this.log(`Partial start NACK 0x${err.toString(16)}`, 'warning');
        this._fallbackToFullDirectWrite(err);
        return true;
      }
      // Any other {0xFF, cmd, err, 0x00} NACK is a mid-stream rejection of the
      // transfer. Without this the frame matches no ACK pattern and pendingAcks
      // never drains, hanging the upload. Fail cleanly instead.
      this.log(`Direct write NACK opcode 0x${opcode.toString(16)} err 0x${err.toString(16)}`, 'error');
      this._abortDirectWrite(new Error(`Device rejected direct write (0x${opcode.toString(16)}, error 0x${err.toString(16)})`));
      return true;
    }

    // Two-byte {0xFF, 0xFF} compressed-error frame: the firmware signalled a
    // fatal error (e.g. decompression failure) with no opcode. Abort so the UI
    // doesn't stay stuck at "Uploading N%".
    if (bytes.length === 2 && bytes[0] === 0xFF && bytes[1] === 0xFF) {
      this.log('Direct write error frame {0xFF,0xFF}', 'error');
      this._abortDirectWrite(new Error('Device reported a direct write error'));
      return true;
    }

    // Parse command - handle both byte orders (00 70 and 70 00)
    const cmd1 = bytes[0];
    const cmd2 = bytes[1];
    let responseType = null;
    
    // Check for 00 XX format
    if (cmd1 === 0x00 && (cmd2 === 0x70 || cmd2 === 0x71 || cmd2 === 0x72 || cmd2 === 0x73 || cmd2 === 0x74 || cmd2 === 0x76 || cmd2 === 0x85)) {
      responseType = cmd2;
    }
    // Check for XX 00 format (reversed byte order)
    else if (cmd2 === 0x00 && (cmd1 === 0x70 || cmd1 === 0x71 || cmd1 === 0x72 || cmd1 === 0x73 || cmd1 === 0x74 || cmd1 === 0x76 || cmd1 === 0x85)) {
      responseType = cmd1;
    }
    
    // Also check hex string format (for compatibility with display page parsing)
    if (responseType === null && hexString) {
      const cleanHex = hexString.replace(/\s+/g, '').toUpperCase();
      if (cleanHex.length >= 4) {
        const cmdHex = cleanHex.substring(0, 4);
        if (cmdHex === '0070' || cmdHex === '0071' || cmdHex === '0072' || cmdHex === '0073' || cmdHex === '0074' || cmdHex === '0076') {
          responseType = parseInt(cmdHex.substring(2, 4), 16);
        }
        else if (cmdHex === '7000' || cmdHex === '7100' || cmdHex === '7200' || cmdHex === '7300' || cmdHex === '7400' || cmdHex === '7600') {
          responseType = parseInt(cmdHex.substring(0, 2), 16);
        } else if (cleanHex.startsWith('FF76') && cleanHex.length >= 8) {
          const err = parseInt(cleanHex.substring(4, 6), 16);
          if (this.directWriteState.awaitingPartialStart) {
            this.log(`Partial start NACK 0x${err.toString(16)}`, 'warning');
            this._fallbackToFullDirectWrite(err);
            return true;
          }
        }
      }
    }
    
    if (responseType === null) {
      return false;
    }
    
    // Handle direct write responses
    // CMD_DRIVE_WRITE_START (0x85) IS the START ack for a multi-pass upload.
    // Its ACK carries [mode][passes] rather than being bare, and without this
    // the frame matched no pattern: the device had accepted the transfer and
    // was waiting for data while the client sat on its start timer and gave up
    // with "Direct write ack timeout (start)".
    if (responseType === 0x85) {
      if (bytes.length >= 4) {
        // Protocol 2.3 ACK is [mode][passes][temp_c]: `mode` is the mode the
        // device ACTUALLY selected -- its temp_policy may have substituted a
        // temperature-legal one -- and temp_c is its estimate (int8, 0x7F =
        // unknown). A substitution matters to the user (different colours
        // may render), so say it loudly rather than burying it.
        const mode = bytes[2], passes = bytes[3];
        let tempTxt = '';
        if (bytes.length >= 5 && bytes[4] !== 0x7F) {
          this.lastPanelTempC = bytes[4] > 127 ? bytes[4] - 256 : bytes[4];
          tempTxt = ` at ${this.lastPanelTempC}°C`;
        }
        this.log(`Drive-write START accepted: mode ${mode}, ${passes} pass(es)${tempTxt}`, 'success');
        if (this.directWriteState.requestedDriveMode !== undefined &&
            this.directWriteState.requestedDriveMode !== null &&
            mode !== this.directWriteState.requestedDriveMode) {
          this.log(`Device substituted drive mode ${mode} for requested ` +
                   `${this.directWriteState.requestedDriveMode} (temperature policy)`, 'warning');
          // M6: under SUBSTITUTE the device now expects mode 0's frame (one pass, the 0x20 scheme;
          // Firmware_Unified docs/CONFIG_DRIVEN_DISPLAY.md "Fallback to mode 0"), not the
          // multi-pass frames prepared here. Streaming them on would overrun what it adopted.
          // A held frame is no frame for the standard mode either: it would draw the hold codes.
          // Nor is one in the mode's own colour scheme: of a gray4 frame it would draw the first
          // plane, as a black and white negative.
          if (passes !== (this.directWriteState.passes || 1) || this.directWriteState.heldCodes
              || this.directWriteState.driveModeInfo?.ownScheme) {
            const err = new Error(`The display is outside this drive mode's temperature range and switched to its standard mode (${mode}). ` +
              'Nothing more was sent. Choose the standard drive mode and send the image again.');
            err.code = 'drive_temp_substituted';
            err.substitutedMode = mode;
            this._abortDirectWrite(err);
            return true;
          }
        }
      }
      responseType = 0x70;
    }
    if (responseType === 0x70) {
      // Direct write started - device acknowledged the start command
      this.log('Direct write started, sending data chunks...', 'success');
      this.directWriteState.startAcked = true;
      this.directWriteState.pendingAcks = 0;
      // Now send chunks (or end command if all data was in start payload)
      this.sendNextDirectWriteChunk();
      return true;
    } else if (responseType === 0x76) {
      this.log('Partial direct write started, sending data chunks...', 'success');
      this.directWriteState.awaitingPartialStart = false;
      this.directWriteState.pendingAcks = 0;
      this.sendNextDirectWriteChunk();
      return true;
    } else if (responseType === 0x71) {
      // Chunk ACK
      if (this.directWriteState.active) {
        this.directWriteState.pendingAcks = Math.max(0, this.directWriteState.pendingAcks - 1);
        // Continue sending chunks
        this.sendNextDirectWriteChunk();
        return true;
      }
    } else if (responseType === 0x72) {
      // End command ACK (or an auto-END from old firmware, in place of the last 0x71): the
      // upload is delivered. Wait for 0x73/0x74, bounded on the client side too (OpenDisplay
      // § 11.2 MUST 3): never wait forever on a display that drops the result.
      const st = this.directWriteState;
      if (!st.refreshStartTime) {
        st.refreshStartTime = Date.now();
        if (!st.qualifiedStore) this.log('Display is refreshing...', 'info');
      }
      if (!st.refreshTimerArmed) {
        st.refreshTimerArmed = true;
        this._armDirectWriteAckTimer('refresh result',
          Math.max(DIRECT_WRITE_REFRESH_TIMEOUT_MS, (st.passes || 1) * PANEL_REFRESH_BUDGET_MS));
      }
      return true;
    } else if (responseType === 0x73) {
      // Refresh complete
      const state = this.directWriteState;
      const refreshEndTime = Date.now();
      let refreshTime = "?";
      if (state.refreshStartTime) {
        refreshTime = ((refreshEndTime - state.refreshStartTime) / 1000).toFixed(2);
      }
      const uploadTime = state.uploadEndTime && state.uploadStartTime
        ? ((state.uploadEndTime - state.uploadStartTime) / 1000).toFixed(2)
        : "?";
      const totalTime = state.uploadStartTime
        ? ((refreshEndTime - state.uploadStartTime) / 1000).toFixed(2)
        : "?";
      const modeLabel = state.mode === 'partial' ? 'Partial update' : 'Direct write';
      if (state.qualifiedStore) {
        state.onStatusChange?.('Image stored.');
      } else {
        this.log(`${modeLabel} completed! Upload: ${uploadTime}s, Refresh: ${refreshTime}s, Total: ${totalTime}s`, 'success');
        state.onStatusChange?.(`${modeLabel} completed! Upload: ${uploadTime}s, Refresh: ${refreshTime}s`);
      }

      if (state.mode === 'partial') {
        this._commitPartialState(state.partialNewEtag, state.newPalette, state.paletteWidth, state.paletteHeight);
      } else if (state.trackPartial && state.newEtag && state.paletteBuffer) {
        this._commitPartialState(state.newEtag, state.paletteBuffer, state.paletteWidth, state.paletteHeight);
      }
      if (state.keepsDriveFrame && state.driveEtagEndSent && state.driveFrame) {
        this.driveFrameState = { etag: state.newEtag, frame: state.driveFrame, key: state.driveKey };
      }

      const onComplete = state.onComplete;
      this._clearDirectWriteAckTimer();
      state.active = false;
      state.chunks = [];
      state.chunkIndex = 0;
      state.pendingAcks = 0;
      state.uploadStartTime = null;
      state.uploadEndTime = null;
      state.refreshStartTime = null;
      this.directWriteState = null;

      if (onComplete) {
        onComplete(true, null);
      }
      return true;
    } else if (responseType === 0x74) {
      // Refresh timeout
      this.log('Display refresh timed out', 'error');
      this._clearDirectWriteAckTimer();
      const wasActive = this.directWriteState.active;
      this.directWriteState.active = false;
      this.directWriteState.data = null;
      this.directWriteState.chunks = [];
      this.directWriteState.chunkIndex = 0;
      this.directWriteState.pendingAcks = 0;
      this.directWriteState.uploadStartTime = null;
      this.directWriteState.uploadEndTime = null;
      this.directWriteState.refreshStartTime = null;
      
      if (wasActive && this.directWriteState.onComplete) {
        this.directWriteState.onComplete(false, new Error('Display refresh timed out'));
      }
      return true;
    }

    return false;
  }

  // ─── PIPE_WRITE (sliding-window) upload ──────────────────────────────────
  //
  // A QUIC-style windowed transfer negotiated via 0x0080, streamed as 0x0081
  // DATA frames (up to `window` unacked in flight, selective-repeat ACKs), and
  // finished by an explicit 0x0082 END (compressed) or an unsolicited END_ACK
  // (uncompressed auto-complete). Gated on transmission_modes bit 4 plus the
  // per-connection probe (pipeProbe); a START that draws no response within 2s
  // marks the connection pipe-unsupported and falls back to the legacy 0x70 path
  // reusing the already-prepared data. Mirrors the python client (_negotiate_pipe
  // / _send_pipe_chunks) and firmware (display_service.cpp pipe handlers).

  /**
   * True when the device advertises PIPE_WRITE (config bit 4) and this connection
   * has not already probed the device as pipe-unsupported.
   */
  _pipeEligible(prepared) {
    // PIPE START cannot name a drive mode; an upload that does goes out on 0x0085.
    if (prepared.requestedDriveMode != null) return false;
    return prepared.transmissionModes != null &&
           (prepared.transmissionModes & TRANSMISSION_MODE_PIPE_WRITE) !== 0 &&
           !(this.pipeProbe.probed && !this.pipeProbe.supported);
  }

  /**
   * Start a full-frame upload via the fast pipe path when eligible, else the
   * legacy 0x70 direct-write path. Both accept the same `prepared` object.
   */
  _startFullUpload(prepared) {
    // Starting a full transfer can clear the device's etag even if the upload fails.
    this.resetPartialState();
    return this._pipeEligible(prepared)
      ? this._activatePipeWrite(prepared)
      : this._activateFullDirectWrite(prepared);
  }

  /**
   * Build a PIPE_WRITE_START (0x0080) command hex string.
   * Wire: [00][80][ver][flags][req_w][req_n][client_max_frame:2 LE][total_size:4 LE]
   *   + iff partial: [old_etag:4 LE][x:2 LE][y:2 LE][w:2 LE][h:2 LE]
   *
   * NOTE: this header is LITTLE-endian, unlike the legacy 0x70/0x76 START which packs
   * its size/geometry fields big-endian. The byte order is deliberately not reused —
   * see build_pipe_write_start_command in py-opendisplay commands.py.
   *
   * @param {boolean} compressed
   * @param {number} totalSize - decompressed byte total (partial: plane_size*2)
   * @param {number} reqW
   * @param {number} reqN
   * @param {number} clientMaxFrame
   * @param {{oldEtag:number,x:number,y:number,w:number,h:number}|null} partial
   */
  _buildPipeStartHex(compressed, totalSize, reqW, reqN, clientMaxFrame, partial = null) {
    let flags = compressed ? PIPE_FLAG_COMPRESSED : 0;
    if (partial) flags |= PIPE_FLAG_PARTIAL;
    const p = [
      PIPE_VERSION,
      flags & 0xFF,
      reqW & 0xFF,
      reqN & 0xFF,
      clientMaxFrame & 0xFF, (clientMaxFrame >>> 8) & 0xFF,
      totalSize & 0xFF, (totalSize >>> 8) & 0xFF, (totalSize >>> 16) & 0xFF, (totalSize >>> 24) & 0xFF
    ];
    if (partial) {
      const e = partial.oldEtag >>> 0;
      p.push(
        e & 0xFF, (e >>> 8) & 0xFF, (e >>> 16) & 0xFF, (e >>> 24) & 0xFF,
        partial.x & 0xFF, (partial.x >>> 8) & 0xFF,
        partial.y & 0xFF, (partial.y >>> 8) & 0xFF,
        partial.w & 0xFF, (partial.w >>> 8) & 0xFF,
        partial.h & 0xFF, (partial.h >>> 8) & 0xFF
      );
    }
    return '0080' + this.bytesToHex(p).replace(/\s+/g, '');
  }

  /**
   * Build a PIPE_WRITE_END (0x0082) command hex string.
   * Wire: [00][82][refresh:1] (+ [new_etag:4 BE] when provided).
   * The etag tail is BIG-endian, mirroring buildDirectWriteEndHex (legacy 0x72).
   */
  _buildPipeEndHex(refreshMode, etag = null) {
    const payload = [refreshMode & 0xFF];
    if (etag != null) {
      payload.push(
        (etag >>> 24) & 0xFF,
        (etag >>> 16) & 0xFF,
        (etag >>> 8) & 0xFF,
        etag & 0xFF
      );
    }
    return '0082' + this.bytesToHex(payload).replace(/\s+/g, '');
  }

  /**
   * Expand a QUIC-style DATA ACK into the set of absolute chunk indexes it
   * reports as received. Port of unpack_ack_ranges (py-opendisplay responses.py).
   *
   * `highestSeen` is a rolling mod-256 seq resolved against `windowBase` (the
   * lowest unacked absolute index); because the in-flight range is <= 32 « 256 the
   * resolution is unambiguous, including a stale ACK just below windowBase.
   * `ackMask` bit i (LSB first) marks chunk `highestSeen - 1 - i` as received.
   */
  _unpackPipeAckRanges(highestSeen, ackMask, windowBase) {
    const baseMod = windowBase % 256;
    let delta = (highestSeen - baseMod) % 256;
    if (delta < 0) delta += 256;       // JS % can be negative; force 0..255
    if (delta > 128) delta -= 256;     // highest_seen sits behind window_base (stale)
    const hAbs = windowBase + delta;

    const acked = new Set();
    if (hAbs >= 0) acked.add(hAbs);
    for (let i = 0; i < 32; i++) {
      // >>> keeps ackMask unsigned (bit 31 would otherwise read as negative).
      if (((ackMask >>> i) & 1) === 1) {
        const idx = hAbs - 1 - i;
        if (idx >= 0) acked.add(idx);
      }
    }
    return acked;
  }

  /**
   * Begin a pipe-write transfer: send the 0x0080 START and arm the probe timer.
   * The transfer stays in phase 'start' until the device ACKs (negotiation),
   * NACKs, or the timer fires (=> legacy fallback).
   *
   * @param {Object} prepared
   * @param {boolean} [partial=false] - when true, set PIPE_FLAG_PARTIAL + geometry
   *   and stream prepared.partialStreamBytes (not the full-frame rawData).
   */
  _activatePipeWrite(prepared, partial = false) {
    const region = prepared.partialRegion;
    const useCompressed = partial ? !!prepared.partialCompressed : !!prepared.useCompressed;
    const totalSize = partial ? prepared.partialLogicalStream.length : prepared.uncompressedSize;
    const payload = partial
      ? (useCompressed ? prepared.partialStreamBytes : prepared.partialLogicalStream)
      : prepared.rawData;
    const newEtag = partial ? prepared.partialNewEtag : prepared.newEtag;
    const paletteBuffer = partial ? prepared.partialPalette : prepared.paletteBuffer;
    const paletteWidth = partial ? prepared.partialPaletteWidth : prepared.paletteWidth;
    const paletteHeight = partial ? prepared.partialPaletteHeight : prepared.paletteHeight;

    const state = {
      active: true,
      phase: 'start',
      qualifiedStore: !!prepared.storeTarget,
      partial: !!partial,
      compressed: useCompressed,
      totalSize,
      payload,
      clientMaxFrame: this.sec2Link ? this.sec2Link.pipeClientMaxFrame(232) : (this.encryptionSession.authenticated ? 185 : 232),
      // Negotiated (post-min-rule) parameters, filled in _processPipeStartAck.
      window: 0,
      ackEvery: 0,
      frameEff: 0,
      selective: false,
      maxRetx: 0,
      chunks: [],
      // Sender bookkeeping.
      windowBase: 0,
      nextToSend: 0,
      acked: new Set(),
      retxQueue: [],
      pendingRetx: new Map(), // missing idx -> ACKs seen since it was last (re)sent
      retxCount: 0,
      ptoCount: 0,
      stallAcks: 0,
      bytesSent: 0,
      sending: false,
      retriedUncompressed: false,
      // Carried through so a START-silence / NACK fallback re-enters the legacy path.
      legacyPrepared: prepared,
      onProgress: prepared.onProgress,
      onComplete: prepared.onComplete,
      onStatusChange: prepared.onStatusChange,
      useFastRefresh: prepared.useFastRefresh,
      trackPartial: partial ? true : prepared.trackPartial,
      keepsDriveFrame: !!prepared.keepsDriveFrame,
      driveFrame: prepared.driveFrame || null,
      driveKey: prepared.driveKey || null,
      newEtag,
      paletteBuffer,
      paletteWidth,
      paletteHeight,
      uploadStartTime: Date.now(),
      uploadEndTime: null,
      refreshStartTime: null,
      ackTimeoutId: null
    };
    this.pipeWriteState = state;
    if (prepared.onStatusChange) {
      prepared.onStatusChange(prepared.statusMessage || 'Starting pipe upload...');
    }
    const partialGeom = partial && region
      ? {
          oldEtag: prepared.partialOldEtag,
          x: region.rx,
          y: region.ry,
          w: region.rw,
          h: region.rh
        }
      : null;
    const startHex = this._buildPipeStartHex(
      state.compressed, state.totalSize, PIPE_REQ_WINDOW, PIPE_REQ_ACK_EVERY,
      state.clientMaxFrame, partialGeom
    );
    if (state.qualifiedStore) {
      return this._sendQualifiedStoreStart(state, prepared, startHex, this._abortPipeWrite);
    }
    const kind = partial ? 'pipe-partial' : 'PIPE_WRITE';
    this.log(
      `${kind} probe: START compressed=${state.compressed} total=${state.totalSize}B` +
      (partialGeom
        ? ` rect=(${partialGeom.x},${partialGeom.y},${partialGeom.w},${partialGeom.h})`
        : ''),
      'info'
    );
    const sendPromise = this.sendHexCommand(startHex).catch(err => this._abortPipeWrite(err));
    this._armPipeTimer('start', PIPE_START_TIMEOUT_MS);
    return sendPromise;
  }

  /**
   * Fall back from a failed pipe START to the matching legacy path.
   * Full-frame → 0x70; partial → 0x76. When markUnsupported is set (START silence
   * / non-recoverable START NACK) the probe is cached negative so the rest of the
   * connection skips 0x0080.
   */
  _fallbackToLegacyFromPipe(markUnsupported) {
    const state = this.pipeWriteState;
    if (!state) return;
    this._clearPipeTimer();
    const prepared = state.legacyPrepared;
    const wasPartial = state.partial;
    this.pipeWriteState = null;
    if (markUnsupported) {
      this.pipeProbe = { probed: true, supported: false };
    }
    if (wasPartial) {
      this.log('Falling back to legacy 0x76 partial write', 'info');
      return this._activateLegacyPartialWrite(prepared).catch(err => {
        this._abortDirectWrite(err);
      });
    }
    // Often invoked from the START-silence timer, where nothing awaits the
    // returned promise — a failed legacy START must still settle onComplete.
    return this._activateFullDirectWrite(prepared).catch(err => {
      this._abortDirectWrite(err);
    });
  }

  /**
   * Pipe-partial START was rejected in a way that makes a 0x76 retry futile
   * (etag mismatch / bpp unsupported / bad rect). Clear local partial baseline
   * and fall through to a full-frame upload, mirroring python.
   */
  _fallbackPipePartialToFull(reason) {
    const state = this.pipeWriteState;
    if (!state) return;
    this._clearPipeTimer();
    const prepared = state.legacyPrepared;
    this.pipeWriteState = null;
    this.log(`${reason}; clearing partial state, falling back to full`, 'info');
    prepared.statusMessage = 'Partial unavailable, uploading full frame...';
    return this._startFullUpload(prepared).catch(err => {
      this._abortDirectWrite(err);
      if (this.pipeWriteState) this._abortPipeWrite(err);
    });
  }

  /** Clear the pending pipe ack/probe timer, if any. */
  _clearPipeTimer() {
    if (this.pipeWriteState && this.pipeWriteState.ackTimeoutId) {
      clearTimeout(this.pipeWriteState.ackTimeoutId);
      this.pipeWriteState.ackTimeoutId = null;
    }
  }

  /**
   * (Re)arm the pipe timer. In phase 'start' a timeout is the legacy-fallback
   * trigger; in the data/end phases it is a stall bound that dup-probes the oldest
   * unacked chunk before aborting.
   */
  _armPipeTimer(label, ms) {
    if (!this.pipeWriteState || !this.pipeWriteState.active) return;
    this._clearPipeTimer();
    const timeout = ms != null ? ms : PIPE_ACK_TIMEOUT_MS;
    this.pipeWriteState.ackTimeoutId = setTimeout(() => {
      this._onPipeTimeout(label);
    }, timeout);
  }

  /**
   * Arm the data-phase timer, using the short tail-flush delay when the only
   * outstanding frames are a sub-ackEvery tail with no known holes (that tail will
   * never earn a cadence ACK, so we dup-probe quickly instead of stalling 8s).
   */
  _armPipeDataTimer() {
    const state = this.pipeWriteState;
    if (!state || !state.active || state.phase !== 'data') return;
    const unacked = state.chunks.length - state.windowBase;
    const allSent = state.nextToSend >= state.chunks.length;
    const highestRecv = state.acked.size ? Math.max(...state.acked) : state.windowBase - 1;
    const noHoles = highestRecv < state.windowBase;
    const tailFlush = allSent && unacked > 0 && unacked < state.ackEvery && noHoles;
    this._armPipeTimer(tailFlush ? 'tail-flush' : 'data', tailFlush ? PIPE_TAIL_FLUSH_MS : PIPE_ACK_TIMEOUT_MS);
  }

  _onPipeTimeout(label) {
    const state = this.pipeWriteState;
    if (!state || !state.active) return;
    if (state.phase === 'start') {
      // Silence after 0x0080 START => stale config bit / pipe-less firmware.
      // Fall back to the matching legacy path and skip the probe for this connection.
      this.log(
        state.partial
          ? 'No pipe-partial START response; falling back to legacy 0x76'
          : 'No PIPE_WRITE START response within timeout; falling back to legacy direct write',
        'warning'
      );
      this._fallbackToLegacyFromPipe(true);
      return;
    }
    if (state.phase === 'refresh') {
      this._abortPipeWrite(new Error(state.qualifiedStore
        ? 'No storage verification result from the device.'
        : 'No refresh result (0x73/0x74) from the display'));
      return;
    }
    // Data/end stall: dup-probe the oldest unacked chunk (fresh nonce) to draw an
    // ACK, then abort after PIPE_MAX_PTO silent probes (mirrors _send_pipe_chunks).
    state.ptoCount++;
    if (state.ptoCount >= PIPE_MAX_PTO) {
      this._abortPipeWrite(new Error(`PIPE_WRITE stalled: no ACK after ${PIPE_MAX_PTO} probes (${label})`));
      return;
    }
    if (state.windowBase < state.chunks.length) {
      this.log(`PIPE_WRITE tail/PTO probe: resending chunk ${state.windowBase} (probe ${state.ptoCount})`, 'info');
      this._sendPipeChunk(state.windowBase);
      state.retxCount++;
      if (state.retxCount > state.maxRetx) {
        this._abortPipeWrite(new Error('PIPE_WRITE aborted: MAX_RETX exceeded (PTO)'));
        return;
      }
    }
    this._armPipeTimer(label, PIPE_TAIL_FLUSH_MS);
  }

  /** Abort an in-flight pipe write and surface the error to onComplete. */
  _abortPipeWrite(err) {
    const state = this.pipeWriteState;
    if (!state || !state.active) return;
    this._clearPipeTimer();
    state.active = false;
    const onComplete = state.onComplete;
    this.pipeWriteState = null;
    this.log(`PIPE_WRITE aborted: ${err && err.message ? err.message : err}`, 'error');
    if (state.onStatusChange) state.onStatusChange('Upload failed');
    this._finishUploadFailure(state, onComplete, err);
  }

  /** Send one 0x0081 DATA frame (fire-and-forget; used by the PTO dup-probe). */
  _sendPipeChunk(idx) {
    const state = this.pipeWriteState;
    if (!state || !state.active) return;
    // DATA frame: [00][81][seq mod 256][data]. Write-without-response; when
    // authenticated the CCM envelope wraps [seq][data] downstream via sendCommand.
    const seqHex = (idx % 256).toString(16).padStart(2, '0');
    const dataHex = this.bytesToHex(state.chunks[idx]).replace(/\s+/g, '');
    this._sendUploadFrame(state, '0081' + seqHex + dataHex).catch(err => {
      this.log('Error sending pipe data frame: ' + err.message, 'error');
      if (this.pipeWriteState === state) this._abortPipeWrite(err);
    });
  }

  /** Send one 0x0081 DATA frame and await the write (used by the pump loop). */
  async _sendPipeChunkAwait(idx) {
    const state = this.pipeWriteState;
    const seqHex = (idx % 256).toString(16).padStart(2, '0');
    const dataHex = this.bytesToHex(state.chunks[idx]).replace(/\s+/g, '');
    if (state.qualifiedStore && idx === state.chunks.length - 1) state.storeLastDataSent = true;
    await this._sendUploadFrame(state, '0081' + seqHex + dataHex);
  }

  /**
   * Dispatch an inbound frame during a pipe transfer. Returns true when handled.
   */
  handlePipeWriteNotification(bytes, hexString) {
    const state = this.pipeWriteState;
    if (!state || !state.active || bytes.length < 2) return false;
    const b0 = bytes[0], b1 = bytes[1];
    if (state.qualifiedStore) {
      if (b1 === 0x80) return true;
      if (!state.storeAccepted) return false;
      if (b0 === 0x00 && ((b1 === 0x81 && bytes.length !== 7)
          || ((b1 === 0x82 || b1 === 0x73 || b1 === 0x74) && bytes.length !== 2)
          || (b1 === 0x82 && (!state.storeLastDataSent || (state.compressed && state.phase === 'data')))
          || (b1 === 0x73 && state.phase !== 'refresh'))) {
        this._abortPipeWrite(new Error('Unexpected storage PIPE acknowledgement.'));
        return true;
      }
    }

    // START ACK: [00][80][ver][dev_w][dev_n][dev_frame:2 LE][flags] (>= 8B)
    if (b0 === 0x00 && b1 === 0x80) {
      if (state.phase !== 'start') return true; // stray echo after negotiation
      if (bytes.length < 8) {
        this.log('PIPE_WRITE START ACK too short; falling back to legacy', 'warning');
        this._fallbackToLegacyFromPipe(true);
        return true;
      }
      this.pipeProbe = { probed: true, supported: true };
      this._processPipeStartAck(bytes);
      return true;
    }

    // START NACK: [FF][80][err][00]
    if (b0 === 0xFF && b1 === 0x80) {
      if (state.phase !== 'start') return true;
      const err = bytes.length >= 3 ? bytes[2] : 0;
      const reason = OpenDisplayBLE.uploadNackReason(0x80, err);
      if (reason) {  // L4: the legacy path would be refused the same way
        this.log(`PIPE_WRITE START NACK (err 0x${err.toString(16)}): ${reason}`, 'error');
        this._abortPipeWrite(new Error(reason));
        return true;
      }
      // err 0x02 = compressed flag unsupported (or, on a second try / already-
      // uncompressed partial START, the partial flag itself is unknown): the
      // device answered 0x0080 (pipe works), so retry uncompressed once, or
      // disable pipe-partial and fall back to 0x76.
      if (err === PIPE_START_NACK_COMPRESSION && state.compressed && !state.retriedUncompressed) {
        this.pipeProbe = { probed: true, supported: true };
        this.log(
          state.partial
            ? 'Device rejected compressed pipe-partial (err 0x02); retrying uncompressed still-partial'
            : 'Device rejected compressed PIPE_WRITE (err 0x02); retrying uncompressed',
          'info'
        );
        state.retriedUncompressed = true;
        state.compressed = false;
        if (state.partial) {
          state.payload = state.legacyPrepared.partialLogicalStream;
          state.legacyPrepared.partialCompressed = false;
          state.legacyPrepared.partialStreamBytes = state.legacyPrepared.partialLogicalStream;
        } else {
          state.payload = state.legacyPrepared.rawData = state.legacyPrepared.rawUncompressed;
          state.legacyPrepared.useCompressed = false;
        }
        this._clearPipeTimer();
        const region = state.legacyPrepared.partialRegion;
        const partialGeom = state.partial && region
          ? {
              oldEtag: state.legacyPrepared.partialOldEtag,
              x: region.rx, y: region.ry, w: region.rw, h: region.rh
            }
          : null;
        const startHex = this._buildPipeStartHex(
          false, state.totalSize, PIPE_REQ_WINDOW, PIPE_REQ_ACK_EVERY,
          state.clientMaxFrame, partialGeom
        );
        this.sendHexCommand(startHex).catch(e => this._abortPipeWrite(e));
        this._armPipeTimer('start', PIPE_START_TIMEOUT_MS);
        return true;
      }
      if (state.partial) {
        this.pipeProbe = { probed: true, supported: true };
        if (err === PIPE_START_NACK_COMPRESSION) {
          // Second 0x02 / uncompressed 0x02 → partial flag unknown. Cache
          // negative and fall back to 0x76 (pipe itself still works for full).
          this.log('Device rejected the pipe-partial flag (err 0x02); disabling pipe-partial this connection', 'info');
          this.pipePartialSupported = false;
          this._fallbackToLegacyFromPipe(false);
          return true;
        }
        if (err === PIPE_START_NACK_ETAG_MISMATCH) {
          this._fallbackPipePartialToFull('pipe-partial etag mismatch (0x05)');
          return true;
        }
        if (err === PIPE_START_NACK_PARTIAL_UNSUPPORTED || err === PIPE_START_NACK_RECT_INVALID) {
          // The same refusal can mean the panel is outside the partial mode's temperature range.
          if (err === PIPE_START_NACK_PARTIAL_UNSUPPORTED && !state.legacyPrepared.partialTempLimited) {
            this.partialUnavailable = true;
          }
          this._fallbackPipePartialToFull(
            `pipe-partial rejected (err 0x${err.toString(16)})`
          );
          return true;
        }
        this.log(`pipe-partial START NACK (err 0x${err.toString(16)}); falling back to legacy 0x76`, 'info');
        this._fallbackToLegacyFromPipe(false);
        return true;
      }
      this.log(`PIPE_WRITE START NACK (err 0x${err.toString(16)}); falling back to legacy`, 'info');
      this._fallbackToLegacyFromPipe(true);
      return true;
    }

    // DATA ACK: [00][81][highest_seen][ack_mask:4 LE] (>= 7B)
    if (b0 === 0x00 && b1 === 0x81 && bytes.length >= 7) {
      const highestSeen = bytes[2];
      const mask = (bytes[3] | (bytes[4] << 8) | (bytes[5] << 16) | (bytes[6] << 24)) >>> 0;
      this._processPipeAck(highestSeen, mask);
      return true;
    }

    // DATA NACK (fatal): [FF][81][err][highest_seen][ack_mask:4 LE] (>= 8B)
    if (b0 === 0xFF && b1 === 0x81 && bytes.length >= 8) {
      const err = bytes[2];
      this._abortPipeWrite(new Error(`PIPE_WRITE data NACK err=0x${err.toString(16)} (fatal)`));
      return true;
    }

    // END_ACK: [00][82] — explicit reply (compressed) or unsolicited auto-complete
    // (uncompressed full-frame). Either way the data phase is done; wait for 0x73.
    if (b0 === 0x00 && b1 === 0x82) {
      if (state.phase !== 'refresh') this._onPipeEndAck();
      return true;
    }

    // END_NACK: [FF][82]
    if (b0 === 0xFF && b1 === 0x82) {
      this._abortPipeWrite(new Error('PIPE_WRITE END NACK (byte-total mismatch or incomplete transfer)'));
      return true;
    }

    // Refresh complete / timeout — shared opcodes with the legacy path.
    if (b0 === 0x00 && b1 === 0x73) {
      if (state.phase === 'refresh') this._onPipeRefreshComplete();
      return true;
    }
    if (b0 === 0x00 && b1 === 0x74) {
      this._abortPipeWrite(new Error(state.qualifiedStore ? 'Image verification failed.' : 'Display refresh timed out'));
      return true;
    }

    return false;
  }

  /**
   * Apply the negotiation min-rule from the START ACK, split the payload into
   * frames, and begin streaming. For pipe-partial, also verifies flags bit1 was
   * echoed back (older pipe-capable firmware ACKs without it → fall to 0x76).
   */
  _processPipeStartAck(bytes) {
    const state = this.pipeWriteState;
    if (!state || !state.active) return;
    const ver = bytes[2];
    const devMaxWindow = bytes[3];
    const devMaxAckEvery = bytes[4];
    const devMaxFrame = bytes[5] | (bytes[6] << 8); // LE
    const flags = bytes[7];

    if (state.partial && (flags & PIPE_FLAG_PARTIAL) === 0) {
      // Requested partial but the device did not confirm bit1 → older
      // pipe-capable firmware. Abandon the pipe attempt; the subsequent 0x76
      // START resets the orphaned firmware session.
      this.log('Device ACKed 0x0080 without the partial bit; pipe-partial unsupported this connection', 'info');
      this.pipePartialSupported = false;
      this._fallbackToLegacyFromPipe(false);
      return;
    }
    if (state.partial) this.pipePartialSupported = true;

    // Min-rule — computed identically to firmware and python _negotiate_pipe.
    const window = Math.max(1, Math.min(PIPE_REQ_WINDOW, devMaxWindow, 32));
    const ackEvery = Math.max(1, Math.min(PIPE_REQ_ACK_EVERY, devMaxAckEvery, window));
    const frameEff = Math.min(state.clientMaxFrame, devMaxFrame);
    const selective = (flags & 0x01) !== 0;

    // Chunk data cap: frame_eff - CCM envelope (31) - seq (1) when authenticated,
    // else frame_eff - cmd (2) - seq (1). Matches device._pipe_data_size.
    const dataSize = this.sec2Link ? this.sec2Link.pipeDataSize(frameEff)
      : (this.encryptionSession.authenticated ? (frameEff - 32) : (frameEff - 3));
    if (dataSize < 1) {
      this._abortPipeWrite(new Error(`Negotiated pipe frame ${frameEff} too small for a data byte`));
      return;
    }

    state.window = window;
    state.ackEvery = ackEvery;
    state.frameEff = frameEff;
    state.selective = selective;
    state.chunks = this._prepareDirectWriteChunks(state.payload, dataSize);
    // Always keep at least one (possibly empty) frame so the receiver's total
    // check + END handshake run even for an empty payload (mirrors legacy START/END).
    if (state.chunks.length === 0) state.chunks = [new Uint8Array(0)];
    // Retransmit budget for the whole transfer. A flat 3*window (the python
    // client's bound) is fine for a few hundred chunks but starves a large
    // upload: Chrome's writeValueWithoutResponse drops frames silently when the
    // controller buffer backs up, so a multi-thousand-chunk send legitimately
    // repairs more than 48 frames and would abort mid-transfer. Scale with the
    // transfer and keep a floor, so the bound still catches a runaway retx loop.
    state.maxRetx = Math.max(3 * window, Math.ceil(state.chunks.length * PIPE_MAX_RETX_FRACTION));
    state.phase = 'data';

    this.log(
      `${state.partial ? 'pipe-partial' : 'PIPE_WRITE'} negotiated: W=${window} N=${ackEvery} ` +
      `frame=${frameEff} selective=${selective} compressed=${state.compressed} ` +
      `(dev max ${devMaxWindow}/${devMaxAckEvery}/${devMaxFrame}, ver ${ver}), ` +
      `${state.chunks.length} chunks`,
      'info'
    );
    this._pumpPipeWindow();
  }

  /**
   * Sliding-window sender. Sends selective retransmits first, then advances the
   * window with fresh chunks while span-tokens are available. Re-entrancy-guarded
   * (state.sending): an ACK arriving mid-await updates state and re-pumps once this
   * loop yields. On completion checks for END and re-arms the data-phase timer.
   */
  async _pumpPipeWindow() {
    const state = this.pipeWriteState;
    if (!state || !state.active || state.phase !== 'data') return;
    if (state.sending) return; // an ACK will re-pump after the running loop yields
    state.sending = true;
    try {
      while (state.active && state.phase === 'data') {
        let idx = -1;
        let advance = false;
        // 1. Selective retransmits (drop stale entries already acked or below base).
        while (state.retxQueue.length > 0) {
          const cand = state.retxQueue.shift();
          if (cand >= state.windowBase && !state.acked.has(cand)) { idx = cand; break; }
        }
        // 2. Otherwise the next sequential chunk while a span-token is free.
        if (idx < 0 && state.nextToSend < state.chunks.length &&
            (state.nextToSend - state.windowBase) < state.window) {
          idx = state.nextToSend;
          advance = true;
        }
        if (idx < 0) break; // window full or nothing left to send; wait for ACKs
        await this._sendPipeChunkAwait(idx);
        if (this.pipeWriteState !== state || !state.active) return; // aborted mid-await
        if (advance) {
          state.nextToSend++;
          state.bytesSent += state.chunks[idx].length;
          if (idx % 10 === 0 || idx === state.chunks.length - 1) {
            if (state.onProgress) state.onProgress(idx + 1, state.chunks.length);
            if (state.onStatusChange) {
              const pct = Math.floor((idx / state.chunks.length) * 100);
              state.onStatusChange(`Uploading: ${pct}% (${idx + 1}/${state.chunks.length} chunks)`);
            }
          }
        }
      }
    } catch (err) {
      state.sending = false;
      if (this.pipeWriteState === state) this._abortPipeWrite(err);
      return;
    }
    state.sending = false;
    if (!state.active || state.phase !== 'data') return;
    this._checkPipeCompletion();
    if (this.pipeWriteState === state && state.active && state.phase === 'data') {
      this._armPipeDataTimer();
    }
  }

  /**
   * Process a DATA ACK: expand the SACK, advance windowBase over the contiguous
   * acked prefix, queue any holes below the highest received for retransmit (or
   * rewind when the device doesn't buffer out-of-order), then re-pump.
   */
  _processPipeAck(highestSeen, mask) {
    const state = this.pipeWriteState;
    if (!state || !state.active) return;
    if (state.phase !== 'data' && state.phase !== 'end') return; // stray after refresh
    state.ptoCount = 0;

    for (const idx of this._unpackPipeAckRanges(highestSeen, mask, state.windowBase)) {
      state.acked.add(idx);
    }
    const prevBase = state.windowBase;
    while (state.acked.has(state.windowBase)) {
      state.pendingRetx.delete(state.windowBase);
      state.windowBase++;
    }
    if (state.windowBase > prevBase) state.stallAcks = 0;

    // Everything acked. In 'data' this re-pumps into _checkPipeCompletion (sends
    // END or waits for auto-complete); in 'end' a tail-flush ACK preceding the
    // END_ACK is simply ignored.
    if (state.windowBase >= state.chunks.length) {
      if (state.phase === 'data') {
        this._clearPipeTimer();
        this._pumpPipeWindow();
      }
      return;
    }

    // Loss handling — holes below the highest received are definite losses.
    const highestRecv = state.acked.size ? Math.max(...state.acked) : state.windowBase - 1;
    const upper = Math.min(highestRecv, state.nextToSend);
    const missing = [];
    for (let i = state.windowBase; i < upper; i++) {
      if (!state.acked.has(i)) missing.push(i);
    }

    if (missing.length === 0) {
      state.stallAcks++;
      if (state.stallAcks > state.maxRetx) {
        this._abortPipeWrite(new Error(`PIPE_WRITE aborted: ${state.stallAcks} ACKs without progress`));
        return;
      }
    } else if (state.selective) {
      // Selective repeat, oldest first. pendingRetx counts the ACKs seen since a
      // chunk was last (re)sent: a retransmit needs roughly a round-trip (the
      // device ACKs every ackEvery frames) before its ACK can come back, so a
      // chunk still listed as missing in the very next ACK is almost always one
      // whose retransmit is simply still in flight. Resending it again there just
      // burns the retx budget, so wait PIPE_RETX_ACK_SPACING ACKs before repeating.
      for (const m of missing) {
        const seen = state.pendingRetx.get(m);
        if (seen === undefined) {
          state.pendingRetx.set(m, 0); // newly detected hole: send now
        } else {
          state.pendingRetx.set(m, seen + 1);
          if (seen + 1 < PIPE_RETX_ACK_SPACING) continue; // retransmit still in flight
          state.pendingRetx.set(m, 0);
        }
        if (!state.retxQueue.includes(m)) {
          state.retxQueue.push(m);
          state.retxCount++;
          if (state.retxCount > state.maxRetx) {
            this._abortPipeWrite(new Error(`PIPE_WRITE aborted: MAX_RETX (${state.maxRetx}) exceeded`));
            return;
          }
        }
      }
    } else {
      // Device doesn't buffer out-of-order (selective bit clear): rewind and
      // resend everything from window_base.
      state.nextToSend = state.windowBase;
      state.retxQueue = [];
      state.pendingRetx.clear();
      state.retxCount++;
      if (state.retxCount > state.maxRetx) {
        this._abortPipeWrite(new Error('PIPE_WRITE aborted: MAX_RETX exceeded (rewind)'));
        return;
      }
    }

    this._clearPipeTimer();
    this._pumpPipeWindow();
  }

  /**
   * All chunks acked. Compressed full-frame and ALL partial transfers send an
   * explicit 0x0082 END (partial never auto-completes — firmware requires the
   * END for refresh mode + new_etag). Uncompressed full-frame transfers AUTO-
   * complete — the firmware sends an unsolicited END_ACK once total_size is
   * reached, so we send NOTHING and just wait. Either way phase moves to 'end'.
   */
  _checkPipeCompletion() {
    const state = this.pipeWriteState;
    if (!state || !state.active || state.phase !== 'data') return;
    if (state.windowBase < state.chunks.length) return;
    state.phase = 'end';
    if (!state.uploadEndTime) state.uploadEndTime = Date.now();
    if (state.partial || state.compressed) {
      // Partial: always REFRESH_PARTIAL (2) + new_etag (required for etag commit).
      // Compressed full-frame: fast/full refresh + optional etag when tracking or keeping the frame.
      const refreshMode = state.partial ? REFRESH_PARTIAL : (state.useFastRefresh ? 1 : 0);
      const etag = state.partial
        ? state.newEtag
        : (state.trackPartial || state.keepsDriveFrame ? state.newEtag : null);
      if (state.partial && (etag == null || etag === 0)) {
        this._abortPipeWrite(new Error('PIPE_WRITE partial transfer requires a new_etag for the END commit'));
        return;
      }
      const endHex = this._buildPipeEndHex(refreshMode, etag);
      this.log(
        state.partial
          ? 'pipe-partial all chunks acked, sending explicit END (refresh=PARTIAL)'
          : 'PIPE_WRITE all chunks acked, sending explicit END',
        'info'
      );
      this._sendUploadFrame(state, endHex).catch(err => {
        if (this.pipeWriteState === state) this._abortPipeWrite(err);
      });
      this._armPipeTimer('end', PIPE_ACK_TIMEOUT_MS);
    } else {
      this.log('PIPE_WRITE all chunks acked (uncompressed); awaiting auto-complete END_ACK', 'info');
      this._armPipeTimer('auto-complete', PIPE_ACK_TIMEOUT_MS);
    }
  }

  /** END_ACK received (explicit or auto-complete): move into the refresh wait. */
  _onPipeEndAck() {
    const state = this.pipeWriteState;
    if (!state || !state.active) return;
    // Partial firmware must never auto-complete; an unsolicited END_ACK arriving
    // before we sent END would have refreshed FULL with no committed etag.
    if (state.partial && state.phase !== 'end' && state.phase !== 'refresh') {
      this._abortPipeWrite(new Error('PIPE_WRITE partial transfer auto-completed unexpectedly (unsolicited END_ACK)'));
      return;
    }
    state.phase = 'refresh';
    this._clearPipeTimer();
    if (!state.uploadEndTime) state.uploadEndTime = Date.now();
    if (!state.refreshStartTime) state.refreshStartTime = state.uploadEndTime;
    const uploadTime = state.uploadStartTime
      ? ((state.uploadEndTime - state.uploadStartTime) / 1000).toFixed(2)
      : '?';
    if (state.qualifiedStore) {
      state.onStatusChange?.('Verifying stored image…');
    } else {
      this.log('PIPE_WRITE data complete, display refreshing...', 'info');
      state.onStatusChange?.(`Upload complete (${uploadTime}s), refreshing display...`);
    }
    // The refresh phase (0x73/0x74) is bounded on the client too (OpenDisplay § 11.2 MUST 3).
    this._armPipeTimer('refresh', DIRECT_WRITE_REFRESH_TIMEOUT_MS);
  }

  /** 0x73 refresh-complete during a pipe transfer: finish and settle onComplete. */
  _onPipeRefreshComplete() {
    const state = this.pipeWriteState;
    if (!state || !state.active) return;
    const refreshEndTime = Date.now();
    const refreshTime = state.refreshStartTime
      ? ((refreshEndTime - state.refreshStartTime) / 1000).toFixed(2)
      : '?';
    const uploadTime = state.uploadEndTime && state.uploadStartTime
      ? ((state.uploadEndTime - state.uploadStartTime) / 1000).toFixed(2)
      : '?';
    const totalTime = state.uploadStartTime
      ? ((refreshEndTime - state.uploadStartTime) / 1000).toFixed(2)
      : '?';
    const label = state.partial ? 'pipe-partial' : 'PIPE_WRITE';
    if (state.qualifiedStore) {
      state.onStatusChange?.('Image stored.');
    } else {
      this.log(`${label} completed! Upload: ${uploadTime}s, Refresh: ${refreshTime}s, Total: ${totalTime}s`, 'success');
      state.onStatusChange?.(`${state.partial ? 'Partial' : 'Pipe'} upload completed! Upload: ${uploadTime}s, Refresh: ${refreshTime}s`);
    }

    // Partial-tracking interplay.
    // - Pipe-partial always sent new_etag on the explicit END → commit baseline.
    // - Compressed full-frame with trackPartial also carried the etag → commit.
    // - Uncompressed full-frame AUTO-completed with NO etag committed → reset so
    //   the next partial does a full frame instead of silently etag-mismatching.
    if (state.partial) {
      if (state.newEtag && state.paletteBuffer) {
        this._commitPartialState(state.newEtag, state.paletteBuffer, state.paletteWidth, state.paletteHeight);
      } else {
        this.resetPartialState();
      }
    } else if (state.trackPartial) {
      if (state.compressed && state.newEtag && state.paletteBuffer) {
        this._commitPartialState(state.newEtag, state.paletteBuffer, state.paletteWidth, state.paletteHeight);
      } else {
        this.resetPartialState();
      }
    }
    // The frame a hold-code mode builds on: only an END that went out named it.
    if (state.keepsDriveFrame && state.compressed) {
      this.driveFrameState = { etag: state.newEtag, frame: state.driveFrame, key: state.driveKey };
    }

    const onComplete = state.onComplete;
    this._clearPipeTimer();
    state.active = false;
    this.pipeWriteState = null;
    if (onComplete) onComplete(true, null);
  }
}

/**
 * DFU (Device Firmware Update) support classes and functions
 */

// DFU Constants
const DFU_BLOCK_DATA_SIZE = 4096;
const DFU_BLOCK_PART_DATA_SIZE = 230;
const DFU_BLOCK_REQ_PARTS_BYTES = 6;

/**
 * BlockRequest class for parsing DFU block requests
 */
class BlockRequest {
  constructor(hexString) {
    this.checksum = this.fromHex(hexString.substring(0, 2));
    this.ver = BigInt("0x" + this.reverseEndian(hexString.substring(2, 18)));
    this.blockId = this.fromHex(hexString.substring(18, 20));
    this.type = this.fromHex(hexString.substring(20, 22));
    const requestedPartsHex = hexString.substring(22, 22 + DFU_BLOCK_REQ_PARTS_BYTES * 2);
    this.requestedParts = this.hexToBitField(requestedPartsHex);
  }
  
  fromHex(hexStr) {
    return parseInt(hexStr, 16);
  }
  
  reverseEndian(hex) {
    const bytes = hex.match(/.{2}/g);
    return bytes ? bytes.reverse().join('') : '';
  }
  
  hexToBitField(hexStr) {
    const bitField = [];
    for (let i = 0; i < hexStr.length; i += 2) {
      const byte = parseInt(hexStr.substring(i, i + 2), 16);
      for (let bit = 7; bit >= 0; bit--) {
        bitField.push((byte >> bit) & 1);
      }
    }
    return bitField;
  }
  
  display() {
    console.log(`Checksum: ${this.checksum}, Version: ${this.ver.toString(16).toUpperCase()}, Block ID: ${this.blockId}, Type: ${this.type}, Requested Parts: ${this.requestedParts.join('')}`);
  }
}

/**
 * BlockPart class for creating DFU block part packets
 */
class BlockPart {
  constructor(blockId, blockPart, dataSlice) {
    this.blockId = blockId;
    this.blockPart = blockPart;
    this.data = dataSlice;
    this.buffer = new Uint8Array(3 + DFU_BLOCK_PART_DATA_SIZE);
    this.buffer[1] = blockId;
    this.buffer[2] = blockPart;
    for (let i = 0; i < DFU_BLOCK_PART_DATA_SIZE; i++) {
      this.buffer[3 + i] = dataSlice[i] || 0;
    }
    this.addCRC();
  }
  
  addCRC() {
    let total = 0;
    for (let i = 1; i < this.buffer.length; i++) {
      total += this.buffer[i];
    }
    this.buffer[0] = total & 0xFF;
  }
  
  toHexString() {
    return Array.from(this.buffer).map(byte => byte.toString(16).padStart(2, '0').toUpperCase()).join('');
  }
}

/**
 * Premade hardware presets as simple-config IDs (driver / display / power).
 * `stem` matches legacy toolbox preset filenames without .json for ?config= URLs.
 */
const PREMADE_SIMPLE_PRESETS = [
  { stem: 'nrf52840-en04', name: 'Seeed EN04 NRF 4.26', driverBoardId: 'en04', displayId: 'ep426-800x480', powerId: 'battery-2000' },
  { stem: 'nrf52840-en04-s6', name: 'Seeed EN04 NRF 7.3 Spectra6', driverBoardId: 'en04', displayId: 'ep73-spectra-800x480', powerId: 'battery-2000' },
  { stem: 'esp32-s3-ee04', name: 'Seeed EE04 ESP 4.26', driverBoardId: 'ee04', displayId: 'ep426-800x480', powerId: 'battery-2000' },
  { stem: 'esp32-s3-wspp', name: 'Waveshare ESP32-S3-PhotoPainter', driverBoardId: 'esp32-s3-wspp', displayId: 'ep73-spectra-800x480', powerId: 'battery-2000' },
  { stem: 'esp32-s3-bo', name: 'Seeed XIAO ESP32-S3 breakout 4.26', driverBoardId: 'esp32s3-xiao', displayId: 'ep426-800x480', powerId: 'battery-2000' },
  { stem: 'esp32-c6-bo', name: 'Seeed XIAO ESP32-C6 breakout 4.26', driverBoardId: 'esp32c6-xiao', displayId: 'ep426-800x480', powerId: 'battery-2000' },
  { stem: 'esp32-c3-bo', name: 'Seeed XIAO ESP32-C3 breakout 4.26', driverBoardId: 'esp32c3-xiao', displayId: 'ep426-800x480', powerId: 'battery-2000' },
  { stem: 'nrf52840-bo', name: 'Seeed XIAO NRF52840 breakout 4.26', driverBoardId: 'nrf52840-xiao', displayId: 'ep426-800x480', powerId: 'battery-2000' },
  { stem: 'xiao-75-c3', name: 'XIAO 75 C3', driverBoardId: 'xiao-75-c3', displayId: 'ep75-800x480', powerId: 'battery-2000' },
  { stem: 'xiao-75-s3-og', name: 'XIAO 75 S3 OG', driverBoardId: 'ee04', displayId: 'ep75-800x480', powerId: 'battery-2000' },
  { stem: 'reterminal-e1001', name: 'ReTerminal E1001', driverBoardId: 'reterminal-e1001', displayId: 'ep75-800x480', powerId: 'battery-2000' },
  { stem: 'reterminal-e1002', name: 'ReTerminal E1002', driverBoardId: 'reterminal-e1002', displayId: 'ep73-spectra-800x480', powerId: 'battery-2000' },
  { stem: 'reterminal-e1004', name: 'ReTerminal E1004', driverBoardId: 'reterminal-e1004', displayId: 'ep133a-spectra-1200x1600', powerId: 'battery-5000' },
  { stem: 'reterminal-e1003', name: 'ReTerminal E1003', driverBoardId: 'reterminal-e1003', displayId: 'seeed-ed103-1872x1404', powerId: 'battery-3000' },
  { stem: 'reterminal-sticky', name: 'ReTerminal Sticky', driverBoardId: 'reterminal-sticky', displayId: 'ep397-800x480', powerId: 'battery-650' },
  // The 4-gray display preset (panel 0x0046) is gone: 4-gray is an experimental gray4 mode of the
  // BW panel (0x0045) in firmware 3.x. Old links open the BW preset.
  { stem: 'reterminal-sticky-4gray', name: 'ReTerminal Sticky (4 gray)', driverBoardId: 'reterminal-sticky', displayId: 'ep397-800x480', powerId: 'battery-650' },
  { stem: '426kit', name: 'EN05 4.26" Mono E-Paper', driverBoardId: 'opendisplay-426-mono-kit', displayId: 'ep426-800x480', powerId: 'battery-2000' },
  { stem: '73kit', name: 'EN04 7.3" Color E-Paper', driverBoardId: 'opendisplay-73-color-kit', displayId: 'ep73-spectra-800x480', powerId: 'battery-2000' },
  { stem: '709kit', name: 'EE02 7.09" Color E-Paper', driverBoardId: 'ee02', displayId: 'ep709-spectra-1200x1600', powerId: 'battery-3000' },
  { stem: 'ee02', name: 'Seeed EE02', driverBoardId: 'ee02', displayId: 'ep133a-spectra-1200x1600', powerId: 'battery-2000' }
];

function extractLegacyPremadeConfigStem(configParam) {
  if (!configParam || typeof configParam !== 'string') return '';
  const t = configParam.trim();
  const base = t.split(/[/\\]/).pop() || t;
  return base.replace(/\.json$/i, '');
}

/**
 * Map a legacy ?config= preset name or path to simple-config triple, or null.
 */
function getPremadeLegacySimpleTriple(configParam) {
  const stem = extractLegacyPremadeConfigStem(configParam).toLowerCase();
  if (!stem) return null;
  const p = PREMADE_SIMPLE_PRESETS.find((x) => x.stem.toLowerCase() === stem);
  if (!p) return null;
  return {
    driverBoardId: p.driverBoardId,
    displayId: p.displayId,
    powerId: p.powerId
  };
}

/**
 * Preset list for pages that show the simple-config presets (designer, battery).
 */
function getPremadeSimplePresets() {
  return PREMADE_SIMPLE_PRESETS.map((p) => ({
    name: p.name,
    driverBoardId: p.driverBoardId,
    displayId: p.displayId,
    powerId: p.powerId
  }));
}

function parseSimpleConfigPixelDimension(value) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'number' && !Number.isNaN(value)) return value;
  const s = String(value).trim();
  if (s.startsWith('0x') || s.startsWith('0X')) {
    const n = parseInt(s, 16);
    return Number.isNaN(n) ? null : n;
  }
  const dec = parseInt(s, 10);
  return Number.isNaN(dec) ? null : dec;
}

/**
 * Read canvas size and color scheme for a display id from the presets
 * (OpenDisplaySimplePresets.toLightPresets of simple_config_presets.json).
 */
function getDisplayLayoutFromSimplePresetsDb(db, displayId) {
  if (!db || !db.displays || !displayId) return null;
  const d = db.displays.find((x) => x.id === displayId);
  if (!d || !d.config) return null;
  const w = parseSimpleConfigPixelDimension(d.config.pixel_width);
  const h = parseSimpleConfigPixelDimension(d.config.pixel_height);
  if (w === null || h === null) return null;
  const cs = parseInt(String(d.config.color_scheme != null ? d.config.color_scheme : '0'), 10);
  return {
    width: w,
    height: h,
    colorScheme: Number.isNaN(cs) ? 0 : cs
  };
}

/**
 * Browser/platform helpers for Web Bluetooth and USB firmware install.
 */
const OpenDisplayBrowser = {
  isIOS() {
    const ua = navigator.userAgent || '';
    return /iPad|iPhone|iPod/i.test(ua)
      || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  },
  isBluefy() {
    return /Bluefy/i.test(navigator.userAgent || '');
  },
  isAndroid() {
    return /Android/i.test(navigator.userAgent || '');
  },
  isFirefox() {
    return /Firefox|FxiOS/i.test(navigator.userAgent || '') && !this.isBluefy();
  },
  isEdge() {
    return /Edg\//.test(navigator.userAgent || '');
  },
  isChromium() {
    if (this.isBluefy()) return false;
    const ua = navigator.userAgent || '';
    return /Chrom(e|ium)|Edg\//.test(ua) && !/Firefox|FxiOS|Bluefy/i.test(ua);
  },
  isWebBluetoothSupported() {
    return !!(navigator.bluetooth && typeof navigator.bluetooth.requestDevice === 'function');
  },
  isUsbFirmwareInstallSupported() {
    if (this.isIOS()) return false;
    return !!(navigator.serial || navigator.usb);
  },
  canConfigureOverBle() {
    return this.isWebBluetoothSupported();
  },
  getWebBluetoothBlockReason() {
    if (this.isWebBluetoothSupported()) return null;
    if (this.isIOS() && !this.isBluefy()) return 'ios-safari';
    if (this.isFirefox()) return 'firefox';
    if (typeof window !== 'undefined' && !window.isSecureContext) return 'insecure';
    if (this.isChromium()) return 'chromium-disabled';
    return 'unsupported';
  },
  firefoxWebBluetoothMessage() {
    return 'Firefox does not support Web Bluetooth.\n\n'
      + 'Use Google Chrome, Microsoft Edge, or another Chromium-based browser on desktop or Android.\n'
      + 'On iPhone or iPad, use the Bluefy app from the App Store.';
  },
  chromiumBluetoothSettingsUrl() {
    return this.isEdge()
      ? 'edge://settings/content/bluetooth'
      : 'chrome://settings/content/bluetooth';
  },
  chromiumWebBluetoothDisabledMessage() {
    const browserName = this.isEdge() ? 'Microsoft Edge' : 'Google Chrome';
    const settingsUrl = this.chromiumBluetoothSettingsUrl();
    return 'Web Bluetooth is disabled or blocked in ' + browserName + '.\n\n'
      + 'To enable it:\n'
      + '1. Open Settings → Privacy and security → Site settings → Bluetooth\n'
      + '2. Choose “Sites can ask to connect to devices” (not “Don’t allow sites…”)\n'
      + '3. Turn on Bluetooth in your system settings\n\n'
      + 'Quick link (paste into the address bar):\n' + settingsUrl;
  },
  webBluetoothAdapterUnavailableMessage() {
    let msg = 'Bluetooth is not available on this device.\n\n'
      + 'Turn on Bluetooth in your system settings.';
    if (this.isChromium()) {
      msg += '\n\nIn ' + (this.isEdge() ? 'Edge' : 'Chrome')
        + ', also check Settings → Privacy and security → Site settings → Bluetooth.\n'
        + this.chromiumBluetoothSettingsUrl();
    }
    return msg;
  },
  webBluetoothUnsupportedMessage() {
    const reason = this.getWebBluetoothBlockReason();
    if (reason === 'ios-safari') {
      return 'Web Bluetooth is not supported in Safari.\n\n'
        + 'On iPhone or iPad, open this page in the Bluefy app from the App Store.';
    }
    if (reason === 'firefox') {
      return this.firefoxWebBluetoothMessage();
    }
    if (reason === 'insecure') {
      return 'Web Bluetooth requires a secure connection (HTTPS).\n\n'
        + 'Open this site with https:// in the address bar.';
    }
    if (reason === 'chromium-disabled') {
      return this.chromiumWebBluetoothDisabledMessage();
    }
    return 'Web Bluetooth is not supported in this browser.\n\n'
      + 'Use Chrome, Edge, or another Chromium-based browser on desktop or Android. '
      + 'On iPhone or iPad, open this page in the Bluefy app from the App Store.';
  },
  recommendedBrowserHint() {
    if (this.isBluefy()) {
      return 'Using Bluefy — Bluetooth configuration is supported.';
    }
    if (this.isIOS()) {
      return 'On iPhone or iPad, open this page in the Bluefy browser app for Bluetooth configuration. '
        + 'USB firmware install requires Chrome or Edge on a computer.';
    }
    if (this.isFirefox()) {
      return 'Firefox does not support Web Bluetooth — use Chrome, Edge, or Bluefy on iOS.';
    }
    if (this.getWebBluetoothBlockReason() === 'chromium-disabled') {
      return 'Web Bluetooth is disabled in your browser — enable it in site settings.';
    }
    return 'Use Chrome or Edge on desktop or Android. On iPhone or iPad, use Bluefy for Bluetooth.';
  },
  /**
   * Resolves false (after telling the user) when Web Bluetooth can't be used right now.
   * Pass { notify(message, reason) } to show it in the page's own UI; reason is 'unsupported' or
   * 'adapter-off'. Without it, a browser alert is used.
   */
  async ensureWebBluetoothAvailable(opts = {}) {
    const notify = typeof opts.notify === 'function' ? opts.notify : (message) => alert(message);
    if (!this.isWebBluetoothSupported()) {
      notify(this.webBluetoothUnsupportedMessage(), 'unsupported');
      return false;
    }
    // On iOS/Bluefy getAvailability() is unreliable — it can resolve false even
    // when Bluetooth works, which would wrongly block the device selector from
    // ever opening. Treat it as inconclusive there and go straight to
    // requestDevice; the picker itself surfaces any real adapter problem.
    if (!this.isIOS() && !this.isBluefy() && navigator.bluetooth.getAvailability) {
      try {
        const available = await navigator.bluetooth.getAvailability();
        if (!available) {
          notify(this.webBluetoothAdapterUnavailableMessage(), 'adapter-off');
          return false;
        }
      } catch (e) {
        // getAvailability unavailable or failed — proceed to requestDevice
      }
    }
    return true;
  }
};

if (typeof window !== 'undefined') {
  window.OpenDisplayBrowser = OpenDisplayBrowser;
}
