// Per-unit calibration (config packet 0xB0, display_calibration) for SINGLE-PASS uploads.
//
// extractDriveModes() (ble-common.js) parses 0xB0 for every mode; until now only multi-pass
// modes used it. This module turns a single-pass mode's measured palette into what the image
// pipeline needs:
//   - colours: absolute sRGB per entry, in the colour scheme's palette-index order (black,
//     white, [yellow], [red]), so everything downstream that indexes by scheme order (ink
//     compositing, the ideal preview, the readout) keeps working;
//   - codes: the entry's STORED panel code (pass 0), in the same order. 0xB0 codes are panel
//     codes already past code_map: neither the 0xB1 code_map nor the 2.x yellow/red swap
//     table (dither.js BWRY_PANELS_SWAPPED) is ever applied to them
//     (Firmware_Unified shared/protocol/opendisplay_structs.h, DisplayCalibrationEntry).
//
// Colour handling:
//   - The stored Lab is CIELAB D50 / 2 degree (i1Pro fleet reads). It is converted to sRGB
//     with a Bradford adaptation D50 -> D65.
//   - The values are ABSOLUTE (panel white is L* ~50-66). For DITHERING they are normalised to
//     the unit's own white, the way an eye adapted to the panel sees it: each linear sRGB
//     channel is divided by the white entry's, so the unit white becomes 255,255,255 and black,
//     yellow and red keep their contrast and hue relative to it. Measured on the fleet values
//     (ODF4DA34, ODBF064E, OD507E22) the absolute colours make the core map pure red to the
//     unit's yellow (red's L* 53 sits next to yellow's 52), at every tone setting short of
//     tone and gamut both 'off'; the normalised ones map black, white, yellow and red to
//     themselves at every setting. The REALISTIC preview shows the absolute colours.
//     (The 16-colour path, encodeCanvasMultipass and dither.js devicePalette, still matches
//     absolute values; see the report for that difference.)
//   - Entries are matched to the scheme's colours by colour (white-normalised Lab), not by
//     code and not by entry order, because the codes are what this module must not interpret.
'use strict';

(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.OpenDisplayCalibration = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  // Schemes whose wire value is a 2-bit panel code (what a 0xB0 code word holds per pass),
  // with the palette-index order of the epaper-dithering library (getPalette(scheme).colors).
  const SCHEME_NAMES = {
    0: ['black', 'white'],
    1: ['black', 'white', 'red'],
    2: ['black', 'white', 'yellow'],
    3: ['black', 'white', 'yellow', 'red'],
  };
  // Ideal colours in CIELAB D65 (sRGB primaries), for matching only.
  const IDEAL_LAB = {
    black: [0, 0, 0],
    white: [100, 0, 0],
    yellow: [97.14, -21.56, 94.48],
    red: [53.24, 80.09, 67.2],
  };
  const D50 = [0.96422, 1.0, 0.82521];
  // Bradford D50 -> D65 (Lindbloom).
  const BRADFORD_D50_D65 = [
    [0.9555766, -0.0230393, 0.0631636],
    [-0.0282895, 1.0099416, 0.0210077],
    [0.0122982, -0.0204830, 1.3299098],
  ];
  const XYZ_TO_SRGB = [
    [3.2404542, -1.5371385, -0.4985314],
    [-0.9692660, 1.8760108, 0.0415560],
    [0.0556434, -0.2040259, 1.0572252],
  ];
  const mul = (m, v) => m.map(r => r[0] * v[0] + r[1] * v[1] + r[2] * v[2]);

  /** CIELAB (D50, absolute) -> XYZ D50, Y relative to the perfect diffuser. */
  function labToXyz([L, a, b], white) {
    const fy = (L + 16) / 116, fx = fy + a / 500, fz = fy - b / 200;
    const e = 6 / 29;
    const inv = t => (t > e ? t * t * t : 3 * e * e * (t - 4 / 29));
    return [white[0] * inv(fx), white[1] * inv(fy), white[2] * inv(fz)];
  }
  /** CIELAB D50 -> sRGB bytes (D65) via Bradford. Out-of-gamut channels are clipped. */
  function labD50ToSrgb(lab) {
    const lin = labD50ToLinear(lab);
    const enc = v => {
      v = Math.min(1, Math.max(0, v));
      const c = v <= 0.0031308 ? v * 12.92 : 1.055 * Math.pow(v, 1 / 2.4) - 0.055;
      return Math.round(c * 255);
    };
    const [r, g, b] = lin.map(enc);
    return { r, g, b };
  }
  /** CIELAB D50 -> linear sRGB (D65, Bradford), unclipped. */
  function labD50ToLinear(lab) {
    return mul(XYZ_TO_SRGB, mul(BRADFORD_D50_D65, labToXyz(lab, D50)));
  }
  /** sRGB bytes of `lab` relative to the unit's `white` (both CIELAB D50): white -> 255. */
  function labD50ToSrgbRelative(lab, white) {
    const w = labD50ToLinear(white), v = labD50ToLinear(lab);
    const enc = x => {
      x = Math.min(1, Math.max(0, x));
      const c = x <= 0.0031308 ? x * 12.92 : 1.055 * Math.pow(x, 1 / 2.4) - 0.055;
      return Math.round(c * 255);
    };
    const [r, g, b] = v.map((x, i) => enc(w[i] > 0 ? x / w[i] : x));
    return { r, g, b };
  }

  function permutations(n) {
    if (n === 0) return [[]];
    const out = [];
    for (const p of permutations(n - 1)) {
      for (let i = 0; i <= p.length; i++) out.push([...p.slice(0, i), n - 1, ...p.slice(i)]);
    }
    return out;
  }

  /**
   * Order measured entries by the scheme's colours. White-normalised Lab: the lightest entry
   * is the unit's white, the darkest its black; L* is stretched to 0..100 between them and
   * a*, b* scaled by the same factor, so a dark absolute white still matches 'white'.
   * @returns {number[]} entry index per scheme position
   */
  function matchEntries(lab, names) {
    const Ls = lab.map(v => v[0]);
    const lo = Math.min(...Ls), hi = Math.max(...Ls);
    const k = hi > lo ? 100 / (hi - lo) : 1;
    const rel = lab.map(([L, a, b]) => [(L - lo) * k, a * k, b * k]);
    let best = null, bestD = Infinity;
    for (const p of permutations(names.length)) {
      let d = 0;
      for (let s = 0; s < names.length; s++) {
        const t = IDEAL_LAB[names[s]], v = rel[p[s]];
        d += (t[0] - v[0]) ** 2 + (t[1] - v[1]) ** 2 + (t[2] - v[2]) ** 2;
      }
      if (d < bestD) { bestD = d; best = p; }
    }
    return best;
  }

  /**
   * The measured palette of a SINGLE-PASS drive mode, ready for the dither core.
   *
   * @param {object|null} mode one entry of extractDriveModes().modes
   * @param {number} scheme the panel's colour scheme (DisplayConfig.color_scheme)
   * @returns {null | {ok:false, reason:string} | {ok:true, label:string, names:string[],
   *   colors:{r,g,b}[], absolute:{r,g,b}[], codes:number[], lab:number[][]}}
   *   colors: normalised to the unit's white, for the dither core; absolute: for the realistic
   *   preview.
   *   null: the mode carries no 0xB0 palette (nothing to report). ok:false: there is one but it
   *   is not used, with the reason to show.
   */
  function unitPalette(mode, scheme) {
    if (!mode || !mode.palette) return null;
    if (mode.passes !== 1) return null;   // multi-pass has its own path (encodeCanvasMultipass)
    const pal = mode.palette;
    const names = SCHEME_NAMES[Number(scheme)];
    const where = `mode '${mode.name}'`;
    if (!names) {
      return { ok: false, reason: `The palette measured on this unit (${where}) is not used: colour scheme ${scheme} has no 2-bit panel codes.` };
    }
    if (pal.codeBits === 3) {
      return { ok: false, reason: `The palette measured on this unit (${where}) has 3-bit panel codes; colour scheme ${scheme} uses 2-bit codes, so it is not used.` };
    }
    if (!pal.measured) {
      return { ok: false, reason: `The palette stored on this unit (${where}) is not marked as measured, so it is not used.` };
    }
    const n = Array.isArray(pal.codes) ? pal.codes.length : 0;
    if (n !== names.length || !Array.isArray(pal.lab) || pal.lab.length !== n) {
      return { ok: false, reason: `The palette measured on this unit (${where}) has ${n} entries; this colour scheme has ${names.length} colours, so it is not used.` };
    }
    const codes0 = pal.codes.map(c => (Array.isArray(c) ? c[0] : c) & 3);
    if (new Set(codes0).size !== n) {
      return { ok: false, reason: `The palette measured on this unit (${where}) gives two colours the same code, so it is not used.` };
    }
    const order = matchEntries(pal.lab, names);
    const white = pal.lab[order[names.indexOf('white')]];
    return {
      ok: true,
      label: 'measured on this unit',
      names: names.slice(),
      colors: order.map(i => labD50ToSrgbRelative(pal.lab[i], white)),
      absolute: order.map(i => labD50ToSrgb(pal.lab[i])),
      codes: order.map(i => codes0[i]),
      lab: order.map(i => pal.lab[i].slice()),
    };
  }

  return { unitPalette, labD50ToSrgb, labD50ToSrgbRelative, matchEntries, SCHEME_NAMES };
});
