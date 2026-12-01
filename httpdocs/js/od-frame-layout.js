// DisplayConfig frame layout (protocol structs 2.5, firmware 3.2): the order a panel takes its
// frame bytes in. 0x20 offsets 33-41: frame_split, frame_scan, part_width, part_stride,
// plane_invert, pixel_pack, row_order; 42-45 reserved (must be 0).
//
// The device forwards uploaded bytes unchanged, so a panel whose controllers do not take one
// linear row-major stream needs the HOST to produce their order. This is a port of
// py-opendisplay's encoding/layout.py (lay_out_plane, resolve_layout), checked byte for byte
// against Firmware_Unified tests/vectors/frame_layout.inc (tests/frame-layout.test.js). Per plane:
//   1. frame_split cuts the columns into parts, one per controller (columns past the panel's
//      edge are sent as the scheme's white);
//   2. MIRROR_X / MIRROR_Y, then row_order (FOLD, INTERLEAVE), inside each part;
//   3. packing: the scheme's bits (or NIBBLE), MSB first (or LSB_FIRST), each row zero-padded to
//      a byte; COLUMN_MAJOR emits the packed bytes column by column; plane_invert XORs them.
// Semantics: Firmware_Unified docs/FRAME_LAYOUT_PROPOSAL.md. An all-zero layout is the linear
// frame every config had before 3.2.
'use strict';

(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.OpenDisplayFrameLayout = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  const FIELDS = ['frame_split', 'frame_scan', 'part_width', 'part_stride', 'plane_invert', 'pixel_pack', 'row_order'];
  const SCAN = { COLUMN_MAJOR: 1, MIRROR_X: 2, MIRROR_Y: 4, LSB_FIRST: 8 };
  const SPLIT_HALVES = 1, PACK_NIBBLE = 1, ROW_FOLD = 1, ROW_INTERLEAVE = 2;
  // Bits per code and plane count of each scheme a frame is packed for (layout.py SCHEME_BITS).
  const SCHEME_BITS = { 0: 1, 1: 1, 2: 1, 3: 2, 4: 4, 5: 1, 6: 4, 7: 4 };
  const SCHEME_PLANES = { 1: 2, 2: 2, 5: 2 };
  const RETIRED_SPLIT_REASON = 'Colour scheme 8 (BWGBRY_SPLIT) is retired: firmware 3.2 refuses uploads to a '
    + 'device that stores it. Write the config again with colour scheme 4 (BWGBRY) and frame_split 1 (HALVES).';

  class FrameLayoutError extends Error {
    constructor(msg) { super(msg); this.name = 'FrameLayoutError'; }
  }

  const IDENTITY = Object.freeze({ frame_split: 0, frame_scan: 0, part_width: 0, part_stride: 0,
    plane_invert: 0, pixel_pack: 0, row_order: 0, reserved: [0, 0, 0, 0] });

  function toInt(v) {
    if (v == null || v === '') return 0;
    if (typeof v === 'number') return v;
    const s = String(v).trim();
    return /^0x/i.test(s) ? parseInt(s, 16) : parseInt(s, 10);
  }

  /** A layout from any field source: editor fields ('0x1'), a preset's frame_layout ({frame_split: 1}), or parsed 0x20. Missing = 0. */
  function fromFields(f) {
    const out = { reserved: [0, 0, 0, 0] };
    for (const k of FIELDS) {
      const camel = k.replace(/_(\w)/g, (_, c) => c.toUpperCase());
      out[k] = toInt(f ? (f[k] != null ? f[k] : f[camel]) : 0);
    }
    if (f && f.reserved != null && typeof f.reserved !== 'string' && typeof f.reserved !== 'number') out.reserved = Array.from(f.reserved);
    else if (f && f.reserved != null && toInt(f.reserved)) out.reserved = [toInt(f.reserved)];
    return out;
  }

  /** The layout fields of a 0x20 body (packet payload after number and id). */
  function fromDisplayBody(b) {
    const u = b instanceof Uint8Array ? b : Uint8Array.from(b || []);
    if (u.length < 46) return Object.assign({}, IDENTITY, { reserved: [0, 0, 0, 0] });
    return { frame_split: u[33], frame_scan: u[34], part_width: u[35] | (u[36] << 8), part_stride: u[37] | (u[38] << 8),
      plane_invert: u[39], pixel_pack: u[40], row_order: u[41], reserved: Array.from(u.subarray(42, 46)) };
  }

  function isDefault(l) {
    return !FIELDS.some(k => l && l[k]) && !(l && l.reserved && l.reserved.some(Boolean));
  }
  /** The layout moves pixels (split, scan, row order or packing). plane_invert alone does not. */
  function reorders(l) {
    return !!(l && (l.frame_split || l.frame_scan || l.row_order || l.pixel_pack));
  }

  /** Refuse undefined values, reserved bits and non-zero reserved bytes (layout.py check_defined). */
  function checkDefined(l) {
    for (const [k, max] of [['frame_split', 1], ['row_order', 2], ['pixel_pack', 1]]) {
      if (!Number.isInteger(l[k]) || l[k] < 0 || l[k] > max) throw new FrameLayoutError(`${k} ${l[k]} is not defined (protocol structs 2.5)`);
    }
    if (l.frame_scan & ~0x0F) throw new FrameLayoutError(`frame_scan 0x${l.frame_scan.toString(16).padStart(2, '0')} sets reserved bits 4-7`);
    if (l.plane_invert & ~0x03) throw new FrameLayoutError(`plane_invert 0x${l.plane_invert.toString(16).padStart(2, '0')} sets reserved bits 2-7`);
    if ((l.reserved || []).some(Boolean)) throw new FrameLayoutError('DisplayConfig reserved bytes must be 4 zero bytes');
    for (const k of ['part_width', 'part_stride']) {
      if (!Number.isInteger(l[k]) || l[k] < 0 || l[k] > 0xFFFF) throw new FrameLayoutError(`${k} ${l[k]} does not fit a uint16`);
    }
  }

  /**
   * Check a layout against a panel and work out one plane's wire geometry (layout.py resolve_layout).
   * @returns {{parts, partWidth, partStride, cellBits, height, bytesPerPart, planeBytes}}
   */
  function resolve(l, bits, width, height, planes = 1) {
    checkDefined(l);
    if ((l.plane_invert & 2) && planes < 2) throw new FrameLayoutError('plane_invert bit 1 names plane 1, which a one-plane scheme does not have');
    let cellBits = bits;
    if (l.pixel_pack === PACK_NIBBLE) {
      if (bits !== 2) throw new FrameLayoutError(`pixel_pack NIBBLE is for 2-bit codes, not ${bits}-bit`);
      cellBits = 4;
    }
    if (l.row_order === ROW_INTERLEAVE) {
      if (bits !== 2) throw new FrameLayoutError(`row_order INTERLEAVE is for 2-bit codes, not ${bits}-bit`);
      if (l.pixel_pack === PACK_NIBBLE) throw new FrameLayoutError('row_order INTERLEAVE cannot be combined with pixel_pack NIBBLE');
      if (height % 2) throw new FrameLayoutError(`row_order INTERLEAVE needs an even height, not ${height}`);
      if (l.frame_scan & SCAN.COLUMN_MAJOR) throw new FrameLayoutError('row_order INTERLEAVE cannot be combined with frame_scan COLUMN_MAJOR');
    }
    let parts, partWidth, partStride;
    if (l.frame_split !== SPLIT_HALVES) {
      if (l.part_width || l.part_stride) throw new FrameLayoutError('part_width and part_stride must be 0 when frame_split is NONE');
      parts = 1; partWidth = width; partStride = 0;
    } else {
      if (planes !== 1) throw new FrameLayoutError(`frame_split HALVES is for one-plane schemes; this scheme sends ${planes} planes`);
      parts = 2;
      partWidth = l.part_width || Math.floor(width / 2);
      partStride = l.part_stride || partWidth;
      if (partWidth <= 0) throw new FrameLayoutError(`part_width resolves to ${partWidth} on a ${width}-column panel`);
      if ((partWidth * cellBits) % 8) throw new FrameLayoutError(`part_width ${partWidth} at ${cellBits} bits per pixel does not end on a byte boundary`);
      if ((partStride * cellBits) % 8) throw new FrameLayoutError(`part_stride ${partStride} at ${cellBits} bits per pixel does not start on a byte boundary`);
      if (partStride >= width) throw new FrameLayoutError(`part_stride ${partStride} must be less than the panel width ${width}`);
    }
    // OpenDisplay § 11.5: these rows must end on a byte, or firmware and hosts disagree on the bytes.
    if (l.row_order === ROW_INTERLEAVE && (partWidth * 2) % 8) {
      throw new FrameLayoutError(`row_order INTERLEAVE needs a part width that is a multiple of 4, not ${partWidth}`);
    }
    if ((l.frame_scan & SCAN.COLUMN_MAJOR) && (partWidth * cellBits) % 8) {
      throw new FrameLayoutError(`frame_scan COLUMN_MAJOR needs rows that end on a byte boundary; ${partWidth} pixels at ${cellBits} bits do not`);
    }
    const streamRows = l.row_order === ROW_INTERLEAVE ? height / 2 : height;
    const streamCells = l.row_order === ROW_INTERLEAVE ? 2 * partWidth : partWidth;
    const rowBytes = Math.ceil(streamCells * cellBits / 8);
    const bytesPerPart = rowBytes * streamRows;
    return { parts, partWidth, partStride, cellBits, height, rowBytes, streamRows, bytesPerPart, planeBytes: parts * bytesPerPart };
  }

  function schemeGeometry(l, scheme, width, height) {
    const s = Number(scheme);
    if (s === 8) throw new FrameLayoutError(RETIRED_SPLIT_REASON);
    const bits = SCHEME_BITS[s];
    if (bits == null) throw new FrameLayoutError(`colour scheme ${scheme} has no frame packing`);
    return resolve(l, bits, width, height, SCHEME_PLANES[s] || 1);
  }
  /** Bytes of one laid-out frame of `scheme` on a width x height panel. */
  function frameSize(l, scheme, width, height) {
    return schemeGeometry(l, scheme, width, height).planeBytes * (SCHEME_PLANES[Number(scheme)] || 1);
  }

  function foldOrder(h) {
    const order = [];
    let lo = 0, hi = h - 1;
    while (lo <= hi) { order.push(hi); if (lo !== hi) order.push(lo); lo++; hi--; }
    return order;
  }

  /**
   * Lay out one plane of panel codes as wire bytes (layout.py lay_out_plane).
   * @param {Uint8Array|number[]} codes row-major, width x height, each < 2**bits
   * @param {number} width
   * @param {number} height
   * @param {number} bits bits per code of the scheme (1, 2 or 4)
   * @param {object} layout fromFields()/fromDisplayBody()
   * @param {{white?:number, plane?:number, planes?:number}} [o] white: code for columns past the edge
   * @returns {Uint8Array}
   */
  function layOutPlane(codes, width, height, bits, layout = IDENTITY, { white = 0, plane = 0, planes = 1 } = {}) {
    if (codes.length !== width * height) throw new Error(`codes has ${codes.length} entries, not ${width} x ${height}`);
    const g = resolve(layout, bits, width, height, planes);
    const scan = layout.frame_scan, cb = g.cellBits, per = 8 / cb, mask = (1 << cb) - 1;
    const lsb = !!(scan & SCAN.LSB_FIRST);
    const invert = (layout.plane_invert >> plane) & 1 ? 0xFF : 0;
    const out = new Uint8Array(g.planeBytes);
    const pw = g.partWidth, h = height;
    const rows = layout.row_order === ROW_FOLD ? foldOrder(h) : null;
    const block = new Uint8Array(pw * h);
    const stream = new Uint8Array(g.streamRows * (layout.row_order === ROW_INTERLEAVE ? 2 * pw : pw));
    const sCells = stream.length / g.streamRows;
    for (let part = 0; part < g.parts; part++) {
      const start = part * g.partStride;
      // Cut the part; columns past the edge are white. Mirror inside the part.
      for (let y = 0; y < h; y++) {
        const sy = (scan & SCAN.MIRROR_Y) ? h - 1 - y : y;
        for (let x = 0; x < pw; x++) {
          const sx = (scan & SCAN.MIRROR_X) ? pw - 1 - x : x;
          const col = start + sx;
          block[y * pw + x] = col < width ? codes[sy * width + col] : white;
        }
      }
      // Row order -> one code stream of streamRows x sCells.
      if (layout.row_order === ROW_INTERLEAVE) {
        for (let r = 0; r < g.streamRows; r++) {
          for (let x = 0; x < pw; x++) {
            stream[r * sCells + 2 * x] = block[(2 * r + 1) * pw + x];
            stream[r * sCells + 2 * x + 1] = block[(2 * r) * pw + x];
          }
        }
      } else {
        for (let r = 0; r < h; r++) stream.set(block.subarray((rows ? rows[r] : r) * pw, ((rows ? rows[r] : r) + 1) * pw), r * pw);
      }
      // Pack each stream row, padded to a byte.
      const packed = new Uint8Array(g.bytesPerPart);
      for (let r = 0; r < g.streamRows; r++) {
        for (let c = 0; c < sCells; c++) {
          const slot = c % per;
          const shift = (lsb ? slot : per - 1 - slot) * cb;
          packed[r * g.rowBytes + Math.floor(c / per)] |= (stream[r * sCells + c] & mask) << shift;
        }
      }
      const base = part * g.bytesPerPart;
      if (scan & SCAN.COLUMN_MAJOR) {
        let o = 0;
        for (let c = 0; c < g.rowBytes; c++) for (let r = 0; r < g.streamRows; r++) out[base + o++] = packed[r * g.rowBytes + c] ^ invert;
      } else {
        for (let i = 0; i < packed.length; i++) out[base + i] = packed[i] ^ invert;
      }
    }
    return out;
  }

  /**
   * One frame of `scheme` from per-pixel wire codes (what ble-common buildWireCodes returns):
   * two-plane schemes (BWR, BWY, 4-gray) split each code into plane 0 = bit 0, plane 1 = bit 1.
   * @param {object} o
   * @param {number} [o.white] the scheme's white code (padding columns); default 1 (15 for gray16)
   */
  function packFrame(codes, width, height, scheme, layout = IDENTITY, { white = null } = {}) {
    const s = Number(scheme);
    const g = schemeGeometry(layout, s, width, height);
    void g;
    const bits = SCHEME_BITS[s], planes = SCHEME_PLANES[s] || 1;
    const w = white != null ? white : (s === 6 ? 15 : 1);
    if (planes === 1) return layOutPlane(codes, width, height, bits, layout, { white: w });
    const out = [];
    for (let p = 0; p < planes; p++) {
      const plane = new Uint8Array(codes.length);
      for (let i = 0; i < codes.length; i++) plane[i] = (codes[i] >> p) & 1;
      out.push(layOutPlane(plane, width, height, 1, layout, { white: (w >> p) & 1, plane: p, planes }));
    }
    const all = new Uint8Array(out.reduce((n, a) => n + a.length, 0));
    let o = 0;
    for (const a of out) { all.set(a, o); o += a.length; }
    return all;
  }

  /** Editor field values (strings, as config.yaml names them) for a layout. */
  function toEditorFields(l) {
    const o = {};
    for (const k of FIELDS) o[k] = '0x' + (l[k] || 0).toString(16);
    return o;
  }

  return { FIELDS, SCAN, IDENTITY, SCHEME_BITS, SCHEME_PLANES, RETIRED_SPLIT_REASON, FrameLayoutError,
    fromFields, fromDisplayBody, isDefault, reorders, checkDefined, resolve, schemeGeometry, frameSize,
    layOutPlane, packFrame, toEditorFields };
});
