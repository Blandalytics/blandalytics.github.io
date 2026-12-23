// The PLV Pitcher Game Card, drawn from its card dict (tools/pitcher_card/build_data.py,
// versions 3 and 4) as one SVG, plus what a page needs to show it: the comparison layer, and the
// card as a PNG to copy or save. The Stuff, Location and PLV letters are given here, from
// the outing's means in the dict and GRADE_CUTS below, so a change of cuts reaches every
// card without a rebuild. Version 2 dicts, which carry the letters themselves, still draw.
//
// The card is drawn in the original figure's coordinate system (15 x 20 inches at 100 dpi,
// so 1500 x 2000 units): every panel keeps the matplotlib axes rectangle and data limits of
// the card it replaces, and text sizes are the original point sizes. Every comparison
// season's layer is drawn, tagged data-cmp="<year>" (data-cmp="0" is the no-comparison
// layer), and `show()` picks the one on display.
//
// This is the drawing tools/pitcher_card/render.py used to do, ported: for the same card it
// writes the same SVG byte for byte, which tools/pitcher_card/test/render.mjs holds it to.
// The dict carries numbers, so the formatting is Python's, reproduced exactly (see
// `fixed`). Constants and functions keep render.py's names so the history reads side by
// side.
//
//   PitcherCard.svg(card, {logo})        the SVG markup
//   PitcherCard.draw(el, card, opts)     ...drawn into an element, its pitches hoverable
//                                        (opts.interactive false: not); returns the <svg>
//   PitcherCard.show(el, year)           one comparison layer (0 for none)
//   PitcherCard.comparisonYear(card, y)  y if the card has that season, else its latest
//   PitcherCard.png(svgEl)               the card as a PNG blob, 3000 x 4000
//   PitcherCard.copyPng(svgEl, name)     ...onto the clipboard, else downloaded
//   PitcherCard.filename(card)           the name to save it under
//   PitcherCard.letter(value, grade)     the letter for a mean Stuff, Location or PLV
//   PitcherCard.skill(card, key)         a card's stuff, loc, plv, loc_vl or loc_vr letter
//   PitcherCard.statCell(code, stat, v)  a table stat's text and colour, as the card shows it
//                                        (a 4th argument, SEASON_TYPE_BINS, for the season scale)
//   PitcherCard.SEASON_SCALE, SEASON_TYPE_BINS, GRADE_COLORS, PITCH_NAMES, MARKER_COLORS, LETTERS
//   PitcherCard.kit                      the drawing pieces pitch-card.js builds its card from
//
// A season card (tools/pitcher_card/season.py: a dict with `season`, the year) draws the
// same card for a pitcher's whole season: its letters on SEASON_GRADE_CUTS, one Skills tile
// where the game card has Skills and Results, KDE tiers per pitch type in Movement and its
// 0.64-threshold KDE region against each side in the location plots, its table's Stuff+
// and PLV+ on the season scale (coloured on SEASON_TYPE_BINS), and no comparison season or
// hover.
//
// A classic <script> defines window.PitcherCard; require() returns the same object.

(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.PitcherCard = factory();
})(typeof self !== "undefined" ? self : this, () => {
  "use strict";

  // the card dict this draws (and 2, whose grades are letters already; and 3, which is 4
  // without the level fields)
  const VERSION = 4;

  // ---- Python's number formatting ---------------------------------------------------
  // f"{v:.Nf}" and round() take the double's exact binary value to the nearest, ties to
  // even; toFixed and Math.round settle ties upward, so 32.5 would round to 33 where the
  // card says 32. A double is m * 2^e for integers m and e, so the digits are worked out
  // from those in BigInt, exactly.
  const F64 = new Float64Array(1);
  const U64 = new BigUint64Array(F64.buffer);

  function parts(v) {
    // [sign bit, m, e] with |v| = m * 2^e
    F64[0] = v;
    const bits = U64[0];
    const exp = Number((bits >> 52n) & 0x7ffn);
    const frac = bits & 0xfffffffffffffn;
    const neg = bits >> 63n === 1n;
    return exp === 0 ? [neg, frac, -1074] : [neg, frac | (1n << 52n), exp - 1075];
  }

  function scaled(m, e, n) {
    // the integer nearest m * 2^e * 10^n, ties to even
    const num = m * 10n ** BigInt(n);
    if (e >= 0) return num << BigInt(e);
    const d = BigInt(-e);
    const q = num >> d;
    const r = num - (q << d);
    const half = 1n << (d - 1n);
    return r > half || (r === half && (q & 1n) === 1n) ? q + 1n : q;
  }

  // f"{v:.{n}f}": the sign kept even when it rounds to zero, as Python keeps it
  function fixed(v, n) {
    if (!Number.isFinite(v)) return Number.isNaN(v) ? "nan" : v > 0 ? "inf" : "-inf";
    const [neg, m, e] = parts(v);
    const digits = scaled(m, e, n).toString().padStart(n + 1, "0");
    const cut = digits.length - n;
    return (neg ? "-" : "") + digits.slice(0, cut) + (n ? "." + digits.slice(cut) : "");
  }

  // round(v): an int, so no negative zero
  function pyRound(v) {
    const [neg, m, e] = parts(v);
    const q = Number(scaled(m, e, 0));
    return neg && q ? -q : q;
  }

  const fmt = (v) => fixed(v, 1); // render.py's _fmt
  const thousands = (n) => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ","); // f"{n:,}"
  const isNum = (v) => typeof v === "number" && v === v; // NaN never arrives; None does

  // html.escape(s, quote=True)
  function esc(s) {
    return String(s)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#x27;");
  }

  // dict.get: own keys only, so a pitch type can never find Object.prototype's
  const get = (o, k, d) => (o != null && Object.prototype.hasOwnProperty.call(o, k) ? o[k] : d);

  // ---- palette ----------------------------------------------------------------------
  const BACKGROUND = "#292C42";
  const WHITE = "#FFFFFF";
  const TEXT = "#55e8ff"; // the frames: PLPD brand-brand-cyan
  const LINE = "#8D96B3";
  const HIGHLIGHT = "#ffc277"; // A+: PLPD brand-brand-amber
  const LINE_TEXT = "#bae2ff"; // the box-score line under the title
  const NAME_GRADIENT = ["#55e8ff", "#37a2b7"]; // PLPD cyan-400 to cyan-600

  // the PLPD design system's pitch-* colors (KN: pitch-knuckle-eephus); Unknown has no token
  const MARKER_COLORS = {
    FF: "#ff839b", SI: "#ffc277", FS: "#83d6ff", FC: "#c59c9c", SL: "#ce66ff",
    ST: "#ffaaf7", CU: "#2a98ff", CH: "#6de95d", KN: "#a0a0a0", UN: "#c7c7c7",
  };

  const rgb = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));

  function mix(a, b, t) {
    const x = rgb(a);
    const y = rgb(b);
    return "#" + x.map((xi, i) => pyRound(xi + (y[i] - xi) * t).toString(16).padStart(2, "0")).join("");
  }

  // seaborn.blend_palette: n colours linearly interpolated through the stops
  function blend(stops, n) {
    const steps = stops.length - 1;
    const out = [];
    for (let i = 0; i < n; i++) {
      const pos = (i / (n - 1)) * steps;
      const k = Math.min(Math.trunc(pos), steps - 1);
      out.push(mix(stops[k], stops[k + 1], pos - k));
    }
    return out;
  }

  // the five steps, worst -> best, from the PLPD primitives: cyan-400 and cyan-200 below
  // average, white at it, red-200 and red-400 above (red-400 is the strongest red that
  // reads at 4.5:1 on the card), with A+ in amber above them all. Every step reads at
  // 4.8:1 or more on BACKGROUND.
  const SCALE = ["#55e8ff", "#adf6ff", "#FFFFFF", "#f7b8b9", "#f4707c"];
  const DIVERGE = SCALE; // stat colours (PLV+, plvStuff+, Velo, SwStr%, CSW%, xSLGcon), worst -> best
  const VELO_DIFF = blend(SCALE, 13); // velo change vs the comparison season

  const LETTERS = ["F", "D-", "D", "D+", "C-", "C", "C+", "B-", "B", "B+", "A-", "A", "A+"];
  // a letter's colour is its family's (D-, D and D+ share one), A+ gets the highlight
  const GRADE_COLORS = { "-": WHITE, "A+": HIGHLIGHT };
  ["F", "D", "C", "B", "A"].forEach((g, i) => (GRADE_COLORS[g] = SCALE[i]));
  LETTERS.forEach((g) => (GRADE_COLORS[g] = GRADE_COLORS[g] || GRADE_COLORS[g[0]]));

  // Cut points for the Stuff, Location and PLV letters, on the 100 +/- 15 scale: an
  // outing's mean at or below a cut takes the letter below it. tools/pitcher_card/
  // grade_cuts.py fits them: every 2020-26 MLB pitcher-game, weighted by its pitches, to
  // the modeled grade distribution of 2022-2025 starts (F 6.2% ... A+ 3.4%). Location's
  // also grade each side of the plate.
  const GRADE_CUTS = {
    stuff: [79.2, 83, 86.4, 89.2, 91.6, 94.7, 97.8, 101.6, 105.8, 110.9, 117.2, 129.4],
    loc: [75.2, 82.5, 87.6, 91.2, 93.9, 97.1, 100, 103.1, 106.4, 110, 114.1, 122.4],
    plv: [77, 83, 87.5, 90.8, 93.3, 96.4, 99.3, 102.5, 106, 110.2, 115, 125.6],
  };
  // The same for a season's means, which spread far less than an outing's: `season.py
  // --cuts` fits them to the same distribution, every 2026 MLB pitcher's regular season
  // weighted by his pitches.
  const SEASON_GRADE_CUTS = {
    stuff: [80.8, 84, 86, 88, 89.9, 92.4, 94.9, 97.7, 101.2, 105.2, 110, 118.9],
    loc: [92.2, 94.1, 96.1, 97.4, 98.6, 99.9, 101.5, 102.9, 104.5, 106.5, 108.5, 111.3],
    plv: [88.7, 91.1, 92, 93.3, 94.3, 95.6, 96.7, 98, 99.6, 102, 104.5, 108.1],
  };

  // the letter for an outing's mean (grade: "stuff", "loc" or "plv"), or a season's on
  // SEASON_GRADE_CUTS; "-" when it has none
  function letter(value, grade, table = GRADE_CUTS) {
    if (value == null) return "-";
    const cuts = table[grade];
    let i = 0;
    while (i < cuts.length && cuts[i] < value) i++;
    return LETTERS[i];
  }

  // one of a card's skill letters: stuff, loc, plv, loc_vl or loc_vr
  function skill(card, key) {
    if (card.version === 2) return card.grades[key];
    return letter(card.skills[key], key.startsWith("loc") ? "loc" : key, card.season ? SEASON_GRADE_CUTS : GRADE_CUTS);
  }

  const PITCH_NAMES = {
    FF: "Four-Seam", SI: "Sinker", FC: "Cutter", SL: "Slider", ST: "Sweeper",
    CU: "Curveball", CH: "Changeup", FS: "Splitter", KN: "Knuckleball", UN: "Unknown",
  };

  // ---- benchmark bins ---------------------------------------------------------------
  // Inner cut points of five bins per stat, by pitch type: the coloured stats on the card
  // take the colour of the bin they fall in. Omitted stats stay white. plvStuff+ and PLV+
  // are the 10th, 30th, 70th and 90th percentiles of that pitch type's 2026 pitcher-games
  // (unweighted, on the pitcher_game_pitch_type plus scale; models of Oct 2026).
  const TYPE_BINS = {
    FF: {
      Velo: [90.2, 93.2, 95.6, 98.2], IVB: [10, 14.3, 16.9, 19.2],
      IVB_acc: [66.9, 91.7, 107.5, 121.6], HB: [1.6, 5.9, 9.6, 13.7],
      HB_acc: [9.7, 36, 59, 84.7], HAVAA: [0.13, 0.72, 1.2, 1.74],
      "SwStr%": [1, 5.9, 13, 22.8], "CSW%": [0, 20, 100 / 3, 50],
      xSLGcon: [0.125, 0.390, 0.725, 1.385], "plvStuff+": [73.3, 84.4, 99.7, 110.9],
      "PLV+": [72.8, 90.5, 107.5, 119.6],
    },
    SI: {
      Velo: [89.1, 92.4, 95.1, 97.7], IVB: [0.5, 6.3, 10.5, 15.1],
      IVB_acc: [7.3, 37, 61.3, 88], HB: [9.5, 13.9, 16.4, 18.5],
      HB_acc: [62.5, 86, 100.6, 116], HAVAA: [-0.27, 0.33, 0.83, 1.42],
      "SwStr%": [1, 2.8, 7.8, 16.6], "CSW%": [0, 100 / 6, 100 / 3, 50],
      xSLGcon: [0.15, 0.340, 0.585, 1.095], "plvStuff+": [75.2, 84.2, 95.9, 105.5],
      "PLV+": [72.6, 92.4, 110.3, 123.3],
    },
    FC: {
      Velo: [85, 88, 90.7, 93.8], IVB: [1.95, 6.2, 9.3, 13.2],
      IVB_acc: [15.7, 36.5, 54.5, 77.8], HB: [-6.1, -3.6, -0.8, 2.7],
      HB_acc: [-35.8, -20.8, -7.3, 9.9], HAVAA: [-0.9, -0.216, 0.41, 1.12],
      "SwStr%": [1, 6.3, 15, 25], "CSW%": [0, 100 / 6, 100 / 3, 50],
      xSLGcon: [0.115, 0.320, 0.62, 1.29], "plvStuff+": [92.2, 100.6, 111.9, 120],
      "PLV+": [73.5, 92.1, 109.6, 121.7],
    },
    SL: {
      Velo: [80.9, 84.6, 87.3, 90], IVB: [-4.2, -0.2, 3.6, 7.6],
      HB: [-11.9, -5.9, -2.8, 0], "SwStr%": [5, 11.1, 20, 32],
      "CSW%": [0, 20, 100 / 3, 50], xSLGcon: [0.105, 0.315, 0.6, 1.265],
      "plvStuff+": [99, 106.3, 117.3, 126.1], "PLV+": [75.2, 92.2, 109, 122],
    },
    ST: {
      Velo: [77.3, 80.8, 83.4, 86.2], IVB: [-5.4, -0.9, 3, 7.3],
      HB: [-19.1, -15.5, -12.2, -8.4], "SwStr%": [5, 10, 18.9, 31],
      "CSW%": [0, 20, 100 / 3, 50], xSLGcon: [0.08, 0.275, 0.575, 1.275],
      "plvStuff+": [94.4, 102.7, 116.2, 127.5], "PLV+": [72.5, 89.5, 106.9, 120.2],
    },
    CU: {
      Velo: [73.8, 78.2, 81.7, 85.8], IVB: [-16.6, -12.6, -7.4, -1.5],
      HB: [-16.3, -11.1, -6.2, -1.3], "SwStr%": [4, 9.1, 18.7, 31.2],
      "CSW%": [0, 100 / 6, 40, 200 / 3], xSLGcon: [0.105, 0.290, 0.585, 1.25],
      "plvStuff+": [85.2, 91.7, 102.8, 111.3], "PLV+": [68.1, 85.3, 102.8, 116.3],
    },
    CH: {
      Velo: [80.3, 84.8, 88.1, 91], IVB: [-1.5, 3.1, 7.4, 12.1],
      HB: [8.8, 13.2, 15.9, 18.3], "SwStr%": [5, 11.5, 21, 33.3],
      "CSW%": [0, 10, 30, 50], xSLGcon: [0.115, 0.285, 0.53, 1.085],
      "plvStuff+": [74.9, 87, 102, 112.4], "PLV+": [69.1, 87.2, 105.7, 118.7],
    },
    FS: {
      Velo: [82, 84.9, 88.1, 92.3], IVB: [-2, 1.5, 5.4, 10.3],
      HB: [4.3, 8.8, 12.7, 15.9], "SwStr%": [6, 11.6, 22.2, 35.2],
      "CSW%": [0, 10, 100 / 3, 50], xSLGcon: [0.12, 0.290, 0.56, 1.15],
      "plvStuff+": [84.9, 96.1, 111.7, 123.8], "PLV+": [70.4, 89.4, 107.8, 120.9],
    },
  };
  Object.values(TYPE_BINS).forEach((bins) => (bins.Ext = [5.75, 6.25, 6.66, 7.13]));
  // A season card's Stuff+ and PLV+ are on the pitcher_season_pitch_type scale instead
  // (season.py's SEASON_SCALE, which the card names as plus_scale), so its table colours
  // them on these: the same percentiles of that pitch type's 2026 pitcher-seasons, weighted
  // by their pitches (season.py --cuts). Its other stats keep TYPE_BINS.
  const SEASON_SCALE = "pitcher_season_pitch_type";
  const SEASON_PLUS_BINS = {
    FF: { "plvStuff+": [74, 86, 99, 107], "PLV+": [79, 89, 105, 116] },
    SI: { "plvStuff+": [76, 83, 92, 101], "PLV+": [82, 93, 105, 113] },
    FC: { "plvStuff+": [96, 103, 113, 118], "PLV+": [88, 97, 107, 114] },
    SL: { "plvStuff+": [102, 108, 117, 123], "PLV+": [86, 95, 107, 115] },
    ST: { "plvStuff+": [97, 104, 114, 122], "PLV+": [80, 89, 101, 110] },
    CU: { "plvStuff+": [88, 93, 103, 110], "PLV+": [71, 82, 94, 101] },
    CH: { "plvStuff+": [78, 88, 101, 110], "PLV+": [76, 88, 102, 111] },
    FS: { "plvStuff+": [86, 98, 110, 125], "PLV+": [81, 92, 106, 114] },
  };
  const SEASON_TYPE_BINS = Object.fromEntries(
    Object.entries(TYPE_BINS).map(([code, bins]) => [code, { ...bins, ...SEASON_PLUS_BINS[code] }]),
  );
  // lower is better for expected slugging, so its colour scale runs the other way
  const INVERTED = new Set(["xSLGcon"]);

  // which right-closed bin a value falls in: bisect_left, 0 for <= cuts[0]
  function binIndex(value, cuts) {
    let i = 0;
    while (i < cuts.length && cuts[i] < value) i++;
    return i;
  }

  // Colour for a stat value on the benchmark scale of its pitch type, white if unknown;
  // `key` picks other cut points than the stat's own (the fastball panel colours movement
  // by its acceleration bins).
  //
  // `asFloat32` is for the fastball panel. Its velocity, extension, IVB and HAVAA columns
  // are float32 in the pipeline, and the Python compared them as numpy float32 scalars,
  // which numpy does in float32: the cut is rounded to float32 first. So a 1.2 that is
  // float32's 1.2000000476837158 sits at the cut of 1.2, not above it. A value that is a
  // float32 is compared that way here; anything else (a float64 column, or a dict built
  // from doubles) compares as doubles, as the table's cells always did. `bins` is
  // TYPE_BINS, or SEASON_TYPE_BINS for a season-scale card's table.
  function statColor(pitchType, stat, value, key, asFloat32 = false, bins = TYPE_BINS) {
    let cuts = get(get(bins, pitchType, {}), key || stat);
    if (cuts === undefined || !isNum(value)) return WHITE;
    if (asFloat32 && Math.fround(value) === value) cuts = cuts.map(Math.fround);
    const idx = binIndex(value, cuts);
    return DIVERGE[INVERTED.has(stat) ? 4 - idx : idx];
  }

  // ---- display text -----------------------------------------------------------------
  const SUFFIX = { Ext: "'", IVB: '"', HB: '"', HAVAA: "°", "Str%": "%", "SwStr%": "%", "CSW%": "%" };
  const COLOURED = new Set(["Velo", "SwStr%", "CSW%", "xSLGcon", "PLV+", "plvStuff+"]);
  const WHOLE = new Set(["Str%", "SwStr%", "CSW%", "PLV+", "plvStuff+"]); // shown as integers
  const FASTBALL_PANEL = ["Velo", "Ext", "IVB", "HB", "HAVAA"];
  const VELO_DIFF_CUTS = [-2, -1, -0.5, 0.5, 1, 2];

  // display text and colour for one stat of one pitch type, on `bins` (see statColor)
  function cell(code, stat, value, bins = TYPE_BINS) {
    if (!isNum(value)) return { text: "-", color: WHITE };
    const color = COLOURED.has(stat) ? statColor(code, stat, value, undefined, false, bins) : WHITE;
    if (stat === "xSLGcon") return { text: fixed(value, 3).replace(/^0+/, ""), color };
    const suffix = get(SUFFIX, stat, "");
    if (WHOLE.has(stat)) return { text: pyRound(value) + suffix, color };
    return { text: fixed(value, 1) + suffix, color };
  }

  // the primary fastball's shape, coloured against its pitch type's benchmarks
  function fastballStats(fb) {
    return FASTBALL_PANEL.map((stat) => {
      const key = stat === "IVB" || stat === "HB" ? `${stat}_acc` : stat;
      const v = fb.values[stat];
      const shown = isNum(v) ? fixed(v, 1) + get(SUFFIX, stat, "") : "-";
      return { label: stat, text: shown, color: statColor(fb.code, stat, fb.values[key], key, true) };
    });
  }

  // the change in velocity against a comparison season, or null when there is none
  function veloDiff(diff) {
    if (!isNum(diff)) return null;
    const s = fixed(diff, 1);
    const color = VELO_DIFF[2 * binIndex(diff, VELO_DIFF_CUTS)];
    return { text: ` (${s[0] === "-" ? s : "+" + s})`, color };
  }

  // ---- geometry ---------------------------------------------------------------------
  const W = 1500;
  const H = 2000;
  const PT = 100 / 72; // matplotlib points -> pixels at the figure's 100 dpi
  const LINE_ALPHA = 2 / 3;
  const MARKER_R = (Math.sqrt(300) * PT) / 2; // scatter s=300 (points squared) -> radius
  const ANCHOR = { left: "start", center: "middle", right: "end" };
  // baseline shift (em) that lands the first line where matplotlib's alignment would
  const SHIFT = { center: 0.28, bottom: -0.2, top: 0.72, baseline: 0.0 };
  const SPREAD = { center: 0.5, baseline: 1, bottom: 1 }; // how far extra lines push it up
  const LINE_HEIGHT = 1.2;
  const DASH = [3.7, 1.6]; // matplotlib's '--' pattern, in multiples of the line width

  const fx = (x) => x * W;
  const fy = (y) => (1 - y) * H;

  // A matplotlib-style axes: a rectangle in figure fractions plus data limits, mapping data
  // coordinates to page pixels. `equal` shrinks the box to the data's aspect ratio,
  // anchored bottom-left, as aspect=1 with the SW anchor does.
  class Axes {
    constructor(box, xlim, ylim, equal = false) {
      const [x0, y0, w, h] = box;
      let width = w * W;
      let height = h * H;
      const dx = xlim[1] - xlim[0];
      const dy = ylim[1] - ylim[0];
      if (equal) {
        const scale = Math.min(width / Math.abs(dx), height / Math.abs(dy));
        width = Math.abs(dx) * scale;
        height = Math.abs(dy) * scale;
      }
      this.left = fx(x0);
      this.bottom = fy(y0);
      this.width = width;
      this.height = height;
      this.xlim = xlim;
      this.ylim = ylim;
      this.sx = width / dx;
      this.sy = height / dy;
    }

    x(v) {
      return this.left + (v - this.xlim[0]) * this.sx;
    }

    y(v) {
      return this.bottom - (v - this.ylim[0]) * this.sy;
    }

    get top() {
      return this.bottom - this.height;
    }

    clip(name) {
      return (
        `<clipPath id="${name}"><rect x="${fmt(this.left)}" y="${fmt(this.top)}" ` +
        `width="${fmt(this.width)}" height="${fmt(this.height)}"/></clipPath>`
      );
    }

    // an SVG transform taking data coordinates to pixels (for paths in data units)
    transform() {
      return `translate(${fmt(this.x(0))},${fmt(this.y(0))}) scale(${fixed(this.sx, 4)},${fixed(-this.sy, 4)})`;
    }
  }

  // ---- primitives -------------------------------------------------------------------
  const opacityAttr = (alpha) => (alpha != null ? ` opacity="${fixed(alpha, 2)}"` : "");
  const dashAttr = (w) => ` stroke-dasharray="${fixed(DASH[0] * w, 1)} ${fixed(DASH[1] * w, 1)}"`;

  // a text element; `size` in points, alignment as matplotlib's ha / va
  function text(x, y, s, size, { color = WHITE, ha = "center", va = "center", alpha = null, attrs = "" } = {}) {
    const lines = String(s).split("\n");
    const shift = SHIFT[va] - (lines.length - 1) * LINE_HEIGHT * get(SPREAD, va, 0);
    const spans = lines
      .map((ln, i) => `<tspan x="${fmt(x)}" dy="${fixed(i === 0 ? shift : LINE_HEIGHT, 2)}em">${esc(ln)}</tspan>`)
      .join("");
    return (
      `<text x="${fmt(x)}" y="${fmt(y)}" font-size="${fixed(size * PT, 1)}" fill="${color}" ` +
      `text-anchor="${ANCHOR[ha]}"${opacityAttr(alpha)}${attrs}>${spans}</text>`
    );
  }

  function line(x1, y1, x2, y2, { color = WHITE, width = 1.5, alpha = null, dashed = false, attrs = "" } = {}) {
    const w = width * PT;
    return (
      `<line x1="${fmt(x1)}" y1="${fmt(y1)}" x2="${fmt(x2)}" y2="${fmt(y2)}" ` +
      `stroke="${color}" stroke-width="${fixed(w, 1)}" stroke-linecap="round"` +
      `${dashed ? dashAttr(w) : ""}${opacityAttr(alpha)}${attrs}/>`
    );
  }

  // one of the card's section rules, in figure fractions
  function border(x1, x2, y1, y2) {
    return line(fx(x1), fy(y1), fx(x2), fy(y2), { color: TEXT, width: 3, alpha: LINE_ALPHA });
  }

  function circle(cx, cy, r, { fill = "none", stroke = null, width = 1.0, alpha = null, dashed = false } = {}) {
    const w = width * PT;
    const strokeAttr = stroke ? ` stroke="${stroke}" stroke-width="${fixed(w, 1)}"` : "";
    return (
      `<circle cx="${fmt(cx)}" cy="${fmt(cy)}" r="${fmt(r)}" fill="${fill}"` +
      `${strokeAttr}${dashed ? dashAttr(w) : ""}${opacityAttr(alpha)}/>`
    );
  }

  function rect(x, y, w, h, { fill = "none", stroke = null, width = 1.0, alpha = null, rx = 0.0, ry = null } = {}) {
    const strokeAttr = stroke ? ` stroke="${stroke}" stroke-width="${fixed(width * PT, 1)}"` : "";
    const radius = rx ? ` rx="${fmt(rx)}" ry="${fmt(ry === null ? rx : ry)}"` : "";
    return (
      `<rect x="${fmt(x)}" y="${fmt(y)}" width="${fmt(w)}" height="${fmt(h)}" ` +
      `fill="${fill}"${strokeAttr}${radius}${opacityAttr(alpha)}/>`
    );
  }

  // the pitches on a plot: one shared marker, placed per pitch and coloured per type, each
  // tagged with its index in card.pitches (see `indexed`) for the hover
  function markers(ax, pitches, xkey, ykey) {
    return [...new Set(pitches.map((p) => p.t))].map((code) => {
      const uses = pitches
        .filter((p) => p.t === code)
        .map((p) => `<use href="#m" x="${fmt(ax.x(p[xkey]))}" y="${fmt(ax.y(p[ykey]))}" data-i="${p.i}"/>`)
        .join("");
      return `<g fill="${get(MARKER_COLORS, code, MARKER_COLORS.UN)}">${uses}</g>`;
    });
  }

  // the card's pitches with their index, which a plot's filter would otherwise lose
  const indexed = (card) => card.pitches.map((p, i) => ({ ...p, i }));

  // A band behind one row of a panel, lit by the hover: `key` is u:<stand>:<type> for a
  // Usage row's side, m:<type> for a metrics row. Invisible until then, so a card drawn
  // without the hover (or exported) looks as it always has.
  function band(key, x1, y1, x2, y2) {
    return (
      `<rect data-hl="${key}" x="${fmt(x1)}" y="${fmt(y1)}" width="${fmt(x2 - x1)}" height="${fmt(y2 - y1)}" ` +
      'rx="8" fill="#FFFFFF" opacity="0" pointer-events="none"/>'
    );
  }

  // ---- the header -------------------------------------------------------------------
  const BORDERS = [
    [0.01, 0.11, 0.815, 0.815], [0.205, 0.315, 0.815, 0.815], [0.01, 0.01, 0.715, 0.813],
    [0.305, 0.305, 0.715, 0.813], [0.01, 0.4325, 0.713, 0.713], [0.01, 0.01, 0.59, 0.688],
    [0.435, 0.435, 0.59, 0.813], [0.7725, 0.99, 0.815, 0.815], [0.425, 0.6525, 0.815, 0.815],
    [0.99, 0.99, 0.59, 0.813], [0.01, 0.99, 0.588, 0.588], [0.01, 0.12, 0.565, 0.565],
    [0.325, 0.505, 0.565, 0.565], [0.6425, 0.7825, 0.565, 0.565], [0.92, 0.99, 0.565, 0.565],
    [0.435, 0.435, 0.28, 0.563], [0.7125, 0.7125, 0.28, 0.563], [0.01, 0.01, 0.28, 0.563],
    [0.99, 0.99, 0.28, 0.563], [0.01, 0.99, 0.278, 0.278], [0.01, 0.35, 0.255, 0.255],
    [0.65, 0.99, 0.255, 0.255], [0.01, 0.01, 0.017, 0.253], [0.99, 0.99, 0.017, 0.253],
    [0.01, 0.99, 0.015, 0.015],
  ];

  // the Pitcher List mark; absolute, as the card is drawn into pages on other origins
  const LOGO = "https://blandalytics.com/pitcher-cards/PitcherList_Stats_watermark_with_logo.webp";
  const LOGO_ASPECT = 928 / 178;

  // the mark, filling the width of the original's logo axes and sitting on its bottom
  // edge as the image did
  function logo(href) {
    const w = fx(0.29);
    const h = w / LOGO_ASPECT;
    return (
      `<image x="${fmt(fx(0.69))}" y="${fmt(fy(0.93) - h)}" width="${fmt(w)}" ` +
      `height="${fmt(h)}" href="${esc(href)}"/>`
    );
  }

  // name, bio line, the game and its box-score line, and the Pitcher List mark
  function header(card, logoHref) {
    const size = Math.min(150.0, 1230 / [...card.name].length); // the original sized the name by length
    return [
      `<text x="45" y="130.8" font-size="${fixed(size, 1)}" fill="url(#name)">${esc(card.name)}</text>`,
      text(57, fy(0.91), card.bio, 20, { color: LINE, ha: "left" }),
      text(fx(0.5), fy(0.896), card.title, 24),
      rect(fx(0.01), fy(0.883), fx(0.98), 86, { fill: BACKGROUND, stroke: TEXT, width: 3, alpha: LINE_ALPHA, rx: 15 }),
      ...(card.summary ? segments(card.summary) : [text(fx(0.5), fy(0.8425 + 0.037 / 2), card.line, 30, { color: LINE_TEXT })]),
      logo(logoHref),
    ];
  }

  // A season's summary line: its stats across the box in segments sized to their text, the
  // same room either side of every one, ruled between in the box's colour. A text's width
  // is the sum of DM Sans Bold's advances at this size, in em, as Chromium sets the variable
  // font the page loads (its optical size follows the font size); kerning moves a segment's
  // by a pixel or so. A character not listed counts as 0.6. `down` moves the line down the
  // page by that much, for a card that has its box elsewhere (pitch-card.js).
  const SEGMENT_SIZE = 28;
  const ADVANCE = {
    0: 0.694, 1: 0.318, 2: 0.539, 3: 0.567, 4: 0.621, 5: 0.563, 6: 0.593, 7: 0.528, 8: 0.59, 9: 0.593,
    ".": 0.236, "%": 0.887, "-": 0.579, " ": 0.202, I: 0.228, P: 0.581, E: 0.539, R: 0.581, A: 0.676,
    W: 0.995, H: 0.669, K: 0.615, s: 0.482, B: 0.605, C: 0.722, S: 0.565,
    G: 0.756, L: 0.506, a: 0.544, c: 0.56, e: 0.558, h: 0.575, m: 0.9, n: 0.57, o: 0.563, r: 0.362, t: 0.367, w: 0.79, x: 0.548,
  };
  const textWidth = (s, sizePt) => [...s].reduce((w, c) => w + get(ADVANCE, c, 0.6), 0) * sizePt * PT;
  function segments(stats, down = 0) {
    const widths = stats.map((st) => textWidth(st, SEGMENT_SIZE));
    const room = (fx(0.98) - widths.reduce((a, w) => a + w, 0)) / stats.length;
    const top = fy(0.883) + down;
    const out = [];
    let x = fx(0.01);
    stats.forEach((st, i) => {
      if (i) out.push(line(x, top + 16, x, top + 86 - 16, { color: TEXT, width: 2, alpha: LINE_ALPHA }));
      out.push(text(x + (widths[i] + room) / 2, fy(0.8425 + 0.037 / 2) + down, st, SEGMENT_SIZE, { color: LINE_TEXT }));
      x += widths[i] + room;
    });
    return out;
  }

  // the Skills (model) and Results (box score) grades
  function skills(card) {
    const ax = new Axes([0.01, 0.705, 0.295, 0.1], [0, 1], [0, 1]);
    const sg = new Axes([0.305, 0.705, 0.13, 0.1], [0, 1], [0, 1]);
    const g = card.grades;
    const out = [text(fx(0.1575), fy(0.815), "Skills", 30), text(fx(0.37), fy(0.815), "Results", 25)];
    for (const [x, label, key, size] of [[0.175, "Stuff", "stuff", 22], [0.5, "Locations", "loc", 20], [0.825, "PLV", "plv", 22]]) {
      const grade = skill(card, key);
      out.push(text(ax.x(x), ax.y(0.8), label, size, { color: LINE }));
      out.push(text(ax.x(x), ax.y(0.4), grade, 60, { color: GRADE_COLORS[grade] }));
    }
    out.push(text(sg.x(0.5), sg.y(0.8), card.label, 20, { color: LINE }));
    out.push(text(sg.x(0.5), sg.y(0.4), g.game, 60, { color: GRADE_COLORS[g.game] }));
    return out;
  }

  // the primary fastball and its shape, coloured against its type's benchmarks
  function fastball(card) {
    const fb = card.fastball;
    const name = fb ? PITCH_NAMES[fb.code] : "None";
    const color = fb ? MARKER_COLORS[fb.code] : MARKER_COLORS.UN;
    // the rule around the label leaves a gap sized to the fastball's name
    const [lx, nx, l1, l2] = name === "Four-Seam" ? [0.06, 0.25, 0.04, 0.41] : [0.093, 0.283, 0.073, 0.375];
    const out = [
      text(fx(lx), fy(0.69), "Primary Fastball:", 24, { ha: "left" }),
      text(fx(nx), fy(0.69), name, 28, { color, ha: "left" }),
      border(0.01, l1, 0.69, 0.69),
      border(l2, 0.4325, 0.69, 0.69),
    ];
    const ax = new Axes([0.01, 0.6, 0.425, 0.082], [-0.75, 4.75], [0, 1]);
    (fb ? fastballStats(fb) : []).forEach((stat, i) => {
      out.push(text(ax.x(i), ax.y(0.3), stat.text, 30, { color: stat.color }));
      out.push(text(ax.x(i), ax.y(0.55), stat.label, 24, { color: LINE, va: "bottom" }));
    });
    return out;
  }

  // ---- usage ------------------------------------------------------------------------
  function pct(v) {
    if (v == null) return "-";
    return v > 0.5 || v === 0 ? `${fixed(v, 0)}%` : "< 1%";
  }

  // One usage arrow per comparison season, as tspans shown one at a time. `shift` centres
  // them, for the element that has no label to carry the shift. Every arrow gets it rather
  // than just the first: one is displayed at a time, so it has to be on whichever that
  // turns out to be.
  function arrowSpans(card, code, key, shift = false) {
    const dy = shift ? ` dy="${SHIFT.center}em"` : "";
    return card.comparisons
      .map((c) => `<tspan data-cmp="${c.year}"${dy}>${esc(get(get(c.types, code, {}), key, ""))}</tspan>`)
      .join("");
  }

  // a usage share with its arrows trailing it, as the original annotated them
  function share(x, y, label, color, ha, spans) {
    // an empty leading tspan carries no glyphs, so its dy is never applied; the arrows
    // bring their own shift in that case
    const lead = label ? `<tspan dy="${SHIFT.center}em">${esc(label)}</tspan>` : "";
    return (
      `<text x="${fmt(x)}" y="${fmt(y)}" font-size="${fixed(20 * PT, 1)}" fill="${color}" ` +
      `text-anchor="${ANCHOR[ha]}">${lead}${spans}</text>`
    );
  }

  // Shapes cut to a vertical band. Painting over them instead would leave a hairline where
  // the two edges meet, which shows as a band once the card is scaled.
  function clipped(name, x, width, marks) {
    return (
      `<clipPath id="${name}"><rect x="${fmt(x)}" y="0" width="${fmt(width)}" ` +
      `height="${H}"/></clipPath><g clip-path="url(#${name})">${marks.join("")}</g>`
    );
  }

  // One side's usage bars, each running from the centre outward so the clip can cut it at
  // the gap's edge. A side the pitcher never faced gets no bar: a zero-width one would have
  // its own edge on the clip's, which is what leaves a hairline. Each is square at the centre
  // (clipped anyway) and rounded at its outer end, by the share, as Model Drilldown's bars are
  // (r = the smaller of 9, half its height and its width).
  function bars(ax, types, shares, fw, sign) {
    const out = [];
    const h = 0.8 * -ax.sy;
    types.forEach((t, i) => {
      if (!shares[i]) return;
      const width = (shares[i] + fw) * ax.sx;
      const y0 = ax.y(i - 0.4);
      const y1 = y0 + h;
      const r = Math.min(9, h / 2, width);
      const inner = ax.x(0);
      const outer = inner + sign * width;
      const bend = outer - sign * r;
      const d =
        `M${fmt(inner)},${fmt(y0)}H${fmt(bend)}Q${fmt(outer)},${fmt(y0)} ${fmt(outer)},${fmt(y0 + r)}` +
        `V${fmt(y1 - r)}Q${fmt(outer)},${fmt(y1)} ${fmt(bend)},${fmt(y1)}H${fmt(inner)}Z`;
      out.push(`<path d="${d}" fill="${get(MARKER_COLORS, t.code, MARKER_COLORS.UN)}"/>`);
    });
    return out;
  }

  // Pitch mix against each side of the plate: bars out from the middle, the type and its
  // overall usage in the gap, arrows against the comparison season.
  function usage(card) {
    const types = card.types;
    const compared = card.comparisons.length > 0;
    const n = types.length;
    const vsR = types.map((t) => t.vsR || 0);
    const vsL = types.map((t) => t.vsL || 0);
    const barLim = (Math.max(...vsR, ...vsL) * 4) / 3;
    const fw = barLim / 3;
    const lo = -(Math.max(...vsL) + fw);
    const hi = Math.max(...vsR) + fw;
    const xl = ((Math.max(-lo, hi) + 0.05 * (hi - lo)) * 4) / 3;
    const ax = new Axes([0.445, 0.598, 0.535, 0.19], [-xl, xl], [n - 0.5, -0.5]);
    const out = [
      text(fx(0.7125), fy(0.815), "Usage", 30),
      text(fx(0.6525), fy(0.798), `vs LHB (${thousands(card.n_vl)})`, 20, { color: LINE, ha: "right" }),
      text(fx(0.7725), fy(0.798), `vs RHB (${thousands(card.n_vr)})`, 20, { color: LINE, ha: "left" }),
    ];
    types.forEach((t, i) => {
      const color = get(MARKER_COLORS, t.code, MARKER_COLORS.UN);
      const size = n > 1 ? (Math.min(t.usage || 0, 33) / 33) * 12 + 16 : 25;
      out.push(text(ax.x(0), ax.y(i + 0.05), `${t.code} ${fixed(t.usage, 0)}%`, size, { color }));
      const xr = ax.x(vsR[i] + barLim / 2.75);
      out.push(share(xr, ax.y(i), pct(t.vsR), color, "left", arrowSpans(card, t.code, "vsR_arrow")));
      // the left share is right-aligned, so its arrows sit in their own element after it
      const xli = ax.x(-(vsL[i] + barLim / (compared ? 2.2 : 2.5)));
      out.push(share(xli, ax.y(i), pct(t.vsL), color, "right", ""));
      out.push(share(xli, ax.y(i), "", color, "left", arrowSpans(card, t.code, "vsL_arrow", true)));
    });
    // the bars go under the labels, which sit in the gap, and are clipped to their own side
    // of it rather than having the gap painted over them; the hover's bands go under both
    const bands = types.flatMap((t, i) => [
      band(`u:L:${t.code}`, fx(0.445), ax.y(i - 0.5), ax.x(-fw), ax.y(i + 0.5)), // to the bar's base, clear of the
      band(`u:R:${t.code}`, ax.x(fw), ax.y(i - 0.5), fx(0.98), ax.y(i + 0.5)), // type's label in the gap
    ]);
    out.splice(
      3,
      0,
      ...bands,
      clipped("ubr", ax.x(fw), W - ax.x(fw), bars(ax, types, vsR, fw, 1)),
      clipped("ubl", 0, ax.x(-fw), bars(ax, types, vsL, fw, -1)),
    );
    for (const c of card.comparisons) {
      const note = `Arrows are vs\n${c.year} Usage`;
      out.push(text(fx(0.98), fy(0.595), note, 12, { ha: "right", va: "baseline", alpha: 0.5, attrs: ` data-cmp="${c.year}"` }));
    }
    return out;
  }

  // ---- movement ---------------------------------------------------------------------
  // concentric inch rings: dashed minor rings on the sixes, solid major on the twelves
  function rings(ax, lim) {
    const out = [];
    for (let k = 1; k <= Math.trunc((lim + 6) / 12); k++) {
      out.push(circle(ax.x(0), ax.y(0), (12 * k - 6) * ax.sx, { stroke: WHITE, width: 2, alpha: 0.1, dashed: true }));
    }
    for (let k = 1; k <= Math.trunc(lim / 12); k++) {
      out.push(circle(ax.x(0), ax.y(0), 12 * k * ax.sx, { stroke: WHITE, width: 2, alpha: 0.5 }));
    }
    return out;
  }

  // each major ring's radius, on both axes
  function ringLabels(ax, lim) {
    const out = [];
    for (let k = 1; k <= Math.trunc(lim / 12); k++) {
      const d = 12 * k;
      const label = `${d}"`;
      const yLabel = d - 0.25 - 0.25 * Math.trunc((lim + 6) / 12);
      const spots = [[d - 0.25, -0.5, "right", "top"], [-d + 0.5, -0.5, "left", "top"],
        [0.5, yLabel, "left", "top"], [0.5, -d + 0.75, "left", "bottom"]];
      for (const [x, y, ha, va] of spots) {
        out.push(text(ax.x(x), ax.y(y), label, 14, { color: WHITE, ha, va, alpha: 0.75 }));
      }
    }
    return out;
  }

  // where the arm-angle ray ends, in data units, or null without an arm angle
  function armRay(card, lim) {
    if (card.arm_angle == null) return null;
    const a = card.arm_angle * (Math.PI / 180); // math.radians
    const sign = card.hand === "R" ? 1 : -1;
    return [Math.cos(a) * sign * lim, Math.sin(a) * lim];
  }

  // the arm-angle ray, stopping short of its label, mirrored faintly through the origin
  function armLines(ax, card, lim) {
    const end = armRay(card, lim);
    if (end === null) return [];
    const [xv, yv] = end;
    const short = 4 / lim; // leave room for the label at the tip
    return [
      line(ax.x(0), ax.y(0), ax.x(xv * (1 - short)), ax.y(yv * (1 - short)), { color: WHITE, width: 1.5, dashed: true }),
      line(ax.x(0), ax.y(0), ax.x(-xv), ax.y(-yv), { color: WHITE, width: 1.5, alpha: 0.1, dashed: true }),
    ];
  }

  function armLabel(ax, card, lim) {
    const end = armRay(card, lim);
    if (end === null) return [];
    const label = `${fixed(card.arm_angle, 0)}°`;
    const size = 16 * PT;
    const w = (0.6 * [...label].length + 0.7) * size;
    const h = 1.5 * size;
    return [
      rect(ax.x(end[0]) - w / 2, ax.y(end[1]) - h / 2, w, h, { fill: BACKGROUND, stroke: WHITE, width: 1, alpha: 0.75, rx: 6 }),
      text(ax.x(end[0]), ax.y(end[1]), label, 16),
    ];
  }

  // The comparison seasons' movement regions, one group per season. The opacity is on each
  // path, not the group: seaborn draws a type at a time, so where two types overlap the
  // colours composite and darken. Group opacity would flatten the types together first and
  // composite once, hiding whatever the last type covers.
  function shapes(ax, card) {
    return card.comparisons.map((c) => {
      const paths = Object.entries(c.shapes)
        .flatMap(([code, ds]) => ds.map((d) => `<path d="${d}" fill="${get(MARKER_COLORS, code, MARKER_COLORS.UN)}" fill-opacity="0.25"/>`))
        .join("");
      return `<g data-cmp="${c.year}" transform="${ax.transform()}">${paths}</g>`;
    });
  }

  // Horizontal against induced vertical break, with the comparison season's regions. Marks
  // are clipped to the plot as matplotlib clips them; text is not, as it does not.
  function movement(card) {
    const lim = card.chart_lim;
    const ax = new Axes([0.03, 0.275, 0.423, 0.287], [-lim - 2, lim + 2], [-lim - 2, lim + 2], true);
    let [right, left] = ["Arm\nSide", "Glove\nSide"];
    if (card.hand === "L") [right, left] = [left, right];
    const marks = [
      line(ax.x(0), ax.y(-(lim - 4)), ax.x(0), ax.y(lim - 4), { color: WHITE, width: 2, alpha: 0.5 }),
      line(ax.x(-(lim - 4)), ax.y(0), ax.x(lim - 4), ax.y(0), { color: WHITE, width: 2, alpha: 0.5 }),
      ...rings(ax, lim),
      ...(card.season
        ? seasonMarks(ax, card.plots.movement, { edge: 2.4 })
        : [...shapes(ax, card), ...markers(ax, indexed(card).filter((p) => p.hb != null), "hb", "ivb")]),
      ...armLines(ax, card, lim),
    ];
    const labels = [
      ...ringLabels(ax, lim),
      text(ax.x(lim), ax.y(0), right, 16),
      text(ax.x(-lim), ax.y(0), left, 16),
      text(ax.x(0), ax.y(lim - 2), "Rise", 16),
      text(ax.x(0), ax.y(-(lim - 2)), "Drop", 16),
      ...armLabel(ax, card, lim),
    ];
    const notes = card.comparisons.map((c) =>
      text(fx(0.02), fy(0.285), `Shaded Regions are\n${c.year} Shapes translated\nto current Velo`, 12,
        { ha: "left", va: "baseline", alpha: 0.5, attrs: ` data-cmp="${c.year}"` }));
    const title = text(fx(0.2225), fy(0.565), "Movement", 30);
    return [title, ax.clip("mv"), '<g clip-path="url(#mv)">', ...marks, "</g>", ...labels, ...notes];
  }

  // ---- locations --------------------------------------------------------------------
  const SZ_BOT = 19.5 / 12;
  const SZ_TOP = 40.5 / 12;
  const PLATE_Y = -0.25;
  const PLATE = [ // the five edges of home plate, in feet
    [-8.5 / 12, PLATE_Y, 8.5 / 12, PLATE_Y],
    [-8.5 / 12, PLATE_Y, -8.25 / 12, PLATE_Y + 0.15],
    [8.5 / 12, PLATE_Y, 8.25 / 12, PLATE_Y + 0.15],
    [8.28 / 12, PLATE_Y + 0.15, 0, PLATE_Y + 0.25],
    [-8.28 / 12, PLATE_Y + 0.15, 0, PLATE_Y + 0.25],
  ];

  // the strike zone in thirds, each line shadowed in the background colour, and the plate
  function zone(ax) {
    const third = (SZ_TOP - SZ_BOT) / 3;
    const out = [];
    for (const [color, width, hx, dy] of [[BACKGROUND, 3.5, 8 / 12, 0.05], [WHITE, 2, 8.5 / 12, 0.025]]) {
      const vw = color === BACKGROUND ? width : 3;
      for (const k of [1, 2]) {
        const y = ax.y(SZ_BOT + k * third);
        out.push(line(ax.x(-hx), y, ax.x(hx), y, { color, width, alpha: 0.5 }));
      }
      for (const x of [8.5 / 36, -8.5 / 36]) {
        out.push(line(ax.x(x), ax.y(SZ_BOT + dy), ax.x(x), ax.y(SZ_TOP - dy), { color, width: vw, alpha: 0.5 }));
      }
    }
    const w = (17 / 12) * ax.sx;
    const h = (21 / 12) * ax.sy;
    out.push(rect(ax.x(-8.5 / 12), ax.y(SZ_TOP), w, h, { stroke: BACKGROUND, width: 3, alpha: 0.5 }));
    out.push(rect(ax.x(-8.5 / 12), ax.y(SZ_TOP), w, h, { stroke: WHITE, width: 2, alpha: 0.5 }));
    for (const [x1, y1, x2, y2] of PLATE) out.push(line(ax.x(x1), ax.y(y1), ax.x(x2), ax.y(y2), { color: WHITE, width: 2 }));
    return out;
  }

  // a location plot's axes in feet, from its bottom left corner (figure fractions): the one size
  // and scale of every card's
  const locationAxes = (x0, y0) => new Axes([x0, y0, 0.2675, 0.287], [-2, 2], [-0.5, 5.5], true);

  // pitch locations against one side of the plate, on the standardised zone
  function location(card, stand, x0, gradeX0, grade, count) {
    const ax = locationAxes(x0, 0.275);
    const name = `loc${stand}`;
    const out = [ax.clip(name), `<g clip-path="url(#${name})">`, ...zone(ax)];
    if (card.season) {
      // inches; each type's one region (season.py's LOCATION_LEVELS) as a 25% wash
      out.push(...seasonMarks(ax, card.plots[stand], { unit: 1 / 12, alphas: [0.25] }), "</g>", ...minNote(card, stand));
    } else {
      const shown = indexed(card).filter((p) => p.stand === stand && p.x != null);
      out.push(...markers(ax, shown, "x", "z"), "</g>");
    }
    if (count) {
      const g = new Axes([gradeX0, 0.48, 0.1, 0.1], [0, 1], [0, 1]);
      out.push(text(g.x(0.5), g.y(0.7), "Locations", 15, { color: LINE }));
      out.push(text(g.x(0.5), g.y(0.45), grade, 50, { color: GRADE_COLORS[grade] }));
    }
    return out;
  }

  function locations(card) {
    return [
      text(fx(0.57375), fy(0.565), "vs LHB", 30),
      text(fx(0.85125), fy(0.565), "vs RHB", 30),
      ...location(card, "L", 0.445, 0.435, skill(card, "loc_vl"), card.n_vl),
      ...location(card, "R", 0.7225, 0.7125, skill(card, "loc_vr"), card.n_vr),
    ];
  }

  // ---- the metrics table ------------------------------------------------------------
  const HEADERS = [
    [0.085, "Type"], [0.235, "#"], [0.42, "IVB"], [0.49, "HB"], [0.57, "Str%"], [0.645, "SwStr%"],
    [0.7225, "CSW%"], [0.8025, "xSLGcon"], [0.8825, "plvStuff+"], [0.955, "PLV+"],
  ];
  // the Velo column's centre in table coordinates: midway between the # and IVB columns
  const VELO_X = 0.15;
  const WIDTHS = [["Velo", 0], ["IVB", 0.9], ["HB", 0.65], ["Str%", 0.75], ["SwStr%", 0.75],
    ["CSW%", 0.75], ["xSLGcon", 0.75], ["plvStuff+", 0.75], ["PLV+", 0.7]];
  // A season card spaces its numbers evenly instead: # to PLV+ at equal steps between the game
  // card's first and last (figure fractions).
  const EVEN_STATS = WIDTHS.map(([stat]) => stat);
  const evenX = (i) => 0.235 + (i * (0.955 - 0.235)) / EVEN_STATS.length;

  // The velocity cell: coloured on its own, white with the coloured change beside it when
  // a comparison season is showing.
  function veloCell(card, t, ax, x, y) {
    const c0 = cell(t.code, "Velo", t.values.Velo);
    const out = [text(ax.x(x), y, c0.text, 20, { color: c0.color, attrs: ' data-cmp="0"' })];
    for (const c of card.comparisons) {
      const diff = veloDiff(get(get(c.types, t.code, {}), "velo_diff", null));
      const span = diff ? `<tspan font-size="${fixed(16 * PT, 1)}" fill="${diff.color}">${esc(diff.text)}</tspan>` : "";
      out.push(
        `<text x="${fmt(ax.x(x))}" y="${fmt(y)}" font-size="${fixed(20 * PT, 1)}" ` +
        `fill="${WHITE}" text-anchor="middle" data-cmp="${c.year}">` +
        `<tspan dy="${SHIFT.center}em">${esc(c0.text)}</tspan>${span}</text>`,
      );
    }
    return out;
  }

  // one row per pitch type: the colour swatch, name and count, then the stats
  function metrics(card) {
    const types = card.types;
    const n = types.length;
    const out = [text(fx(0.5), fy(0.255), "Pitch Type Metrics", 30)];
    // not on a season card: over a season nearly every pitcher has some pitches missing data
    if (card.missing_data && !card.season) {
      out.push(text(fx(0.632), fy(0.2575), "*", 18, { alpha: 0.5 }));
      out.push(text(fx(0.97), fy(0.005), "*Some pitches missing data", 12, { ha: "right", alpha: 0.5 }));
    }
    const hdr = new Axes([0.01, 0.015, 0.25, 0.205], [0, 1], [n - 0.5, -0.5]);
    const tbl = new Axes([0.26, 0.015, 0.73, 0.205], [-0.5, 6.5], [n - 0.5, -0.5]);
    if (card.season) {
      out.push(text(fx(HEADERS[0][0]), fy(0.23), HEADERS[0][1], 16, { color: LINE }));
      out.push(...["#", ...EVEN_STATS].map((label, i) => text(fx(evenX(i)), fy(0.23), label, 16, { color: LINE })));
    } else {
      out.push(...HEADERS.map(([x, label]) => text(fx(x), fy(0.23), label, 16, { color: LINE })));
      const veloX = tbl.x(VELO_X); // the header sits over its own values, not beside them
      out.push(text(veloX, fy(0.23), "Velo", 16, { color: LINE, attrs: ' data-cmp="0"' }));
      for (const c of card.comparisons) {
        out.push(text(veloX, fy(0.23), `Velo (vs '${String(c.year).slice(-2)})`, 16, { color: LINE, attrs: ` data-cmp="${c.year}"` }));
      }
    }
    const bw = Math.max(0.5, Math.min(0.8, 2 / n));
    out.push(...types.map((t, i) => band(`m:${t.code}`, fx(0.01), hdr.y(i - 0.5), fx(0.99), hdr.y(i + 0.5))));
    types.forEach((t, i) => {
      const color = get(MARKER_COLORS, t.code, MARKER_COLORS.UN);
      const y = hdr.y(i);
      out.push(rect(hdr.x(0.1), hdr.y(i - bw / 2), 0.075 * hdr.sx, bw * -hdr.sy, { fill: color, rx: 4 }));
      out.push(text(hdr.x(0.225), y, get(PITCH_NAMES, t.code, t.code), 20, { color, ha: "left" }));
      if (card.season) {
        const bins = card.plus_scale === SEASON_SCALE ? SEASON_TYPE_BINS : TYPE_BINS;
        out.push(text(fx(evenX(0)), y, thousands(t.n), 20));
        EVEN_STATS.forEach((stat, j) => {
          const c = cell(t.code, stat, t.values[stat], bins);
          out.push(text(fx(evenX(j + 1)), y, c.text, 20, { color: c.color }));
        });
        return;
      }
      out.push(text(hdr.x(0.9), y, thousands(t.n), 20));
      let x = VELO_X;
      for (const [stat, width] of WIDTHS) {
        x += width;
        if (stat === "Velo") {
          out.push(...veloCell(card, t, tbl, x, y));
        } else {
          const c = cell(t.code, stat, t.values[stat]);
          out.push(text(tbl.x(x), y, c.text, 20, { color: c.color }));
        }
      }
    });
    return out;
  }

  // ---- the season card --------------------------------------------------------------
  // A season plot's layers, one per pitch type, in the order they're drawn (season.py's:
  // Movement's rarer types on top, a location plot's most thrown to its side): a type's KDE
  // tiers (the regions holding its densest pitches, outermost first: season.py says how
  // many), or its pitches, drawn as the game card draws them but each at half opacity, so
  // where they pile up shows. Every tier is the same light wash of the type's colour, so
  // the cores darken where the tiers stack, and the outermost carries the type's outline.
  // Tiers and points are in the plot's data units. A type's n tiers show at 1/(n+1), 2/(n+1) ... of full, outermost to
  // innermost (one tier at 50%; three at 25%, 50% and 75%): they nest, so each is washed at
  // the opacity that takes the one under it to its level.
  function tierAlphas(n) {
    const level = (k) => (k < 0 ? 0 : (k + 1) / (n + 1));
    return Array.from({ length: n }, (_, k) => 1 - (1 - level(k)) / (1 - level(k - 1)));
  }
  // `unit` is a path or point unit in the plot's data units; `alphas` overrides the tiers'
  // washes; `edge` is the outermost tier's outline width in the card's own units, so it scales
  // with the card: the page at any width and the 3000 x 4000 Share image draw it alike.
  function seasonMarks(ax, layers, { unit = 1, alphas = null, edge = 4.8 } = {}) {
    const scale = unit === 1 ? "" : ` scale(${fixed(unit, 6)})`;
    return layers.map((l) => {
      const color = get(MARKER_COLORS, l.code, MARKER_COLORS.UN);
      if (!l.tiers) {
        const uses = l.points.map(([x, y]) => `<use href="#m" x="${fmt(ax.x(x * unit))}" y="${fmt(ax.y(y * unit))}" opacity="0.5"/>`).join("");
        return `<g fill="${color}">${uses}</g>`;
      }
      // given washes, only as many tiers as there are washes (the outermost first)
      const alpha = alphas || tierAlphas(l.tiers.length);
      const width = fixed(edge / (ax.sx * unit), 4); // in the paths' units: the group scales them by sx * unit
      const paths = l.tiers.slice(0, alpha.length).flatMap((ds, k) => ds.map((d) => {
        const stroke = k === 0 ? ` stroke="${color}" stroke-width="${width}"` : "";
        return `<path d="${d}" fill-opacity="${fixed(alpha[k], 3)}"${stroke}/>`;
      }));
      return `<g fill="${color}" transform="${ax.transform()}${scale}">${paths.join("")}</g>`;
    });
  }

  // A season location plot that draws a type thrown to its side too seldom for regions as
  // its pitches says which are scatter, in its bottom corner away from the other plot
  // (left against lefties, right against righties), set as the Movement plot's comparison
  // note is, in three lines so each clears the plate. A copy in the background colour,
  // outlined, goes under it to clear any pitch there.
  function minNote(card, stand) {
    if (!card.plots.scattered[stand].length) return [];
    const [x, ha] = stand === "L" ? [0.44, "left"] : [0.985, "right"];
    const note = (opts) => text(fx(x), fy(0.285), `<${card.plots.min} pitches\nshown as\nscatter`, 12, { ha, va: "baseline", ...opts });
    const knockout = ` stroke="${BACKGROUND}" stroke-width="${fixed(3 * PT, 1)}" stroke-linejoin="round"`;
    return [note({ color: BACKGROUND, attrs: knockout }), note({ alpha: 0.5 })];
  }

  // a season's Skills: its three letters across the room of the game card's Skills and
  // Results tiles, ruled between as the summary line is, the rules running as far past the
  // labels and letters as the summary's run past its stats
  function seasonSkills(card) {
    const ax = new Axes([0.01, 0.705, 0.425, 0.1], [0, 1], [0, 1]);
    const out = [text(fx(0.2225), fy(0.815), "Skills", 30)];
    for (const x of [1 / 3, 2 / 3]) {
      out.push(line(ax.x(x), ax.y(0.93), ax.x(x), ax.y(0.22), { color: TEXT, width: 2, alpha: LINE_ALPHA }));
    }
    for (const [x, label, key, size] of [[1 / 6, "Stuff", "stuff", 22], [0.5, "Locations", "loc", 20], [5 / 6, "PLV", "plv", 22]]) {
      const grade = skill(card, key);
      out.push(text(ax.x(x), ax.y(0.8), label, size, { color: LINE }));
      out.push(text(ax.x(x), ax.y(0.4), grade, 60, { color: GRADE_COLORS[grade] }));
    }
    return out;
  }

  // the season card's rules: without the Results tile, the rule between it and Skills goes
  // and the top edge's gap for a title moves to the middle of the one tile
  const SEASON_BORDERS = [
    [0.01, 0.175, 0.815, 0.815], [0.27, 0.6525, 0.815, 0.815],
    ...BORDERS.filter((_, i) => ![0, 1, 3, 8].includes(i)), // Skills' and Results' top edges, the rule between
  ];

  // ---- the card ---------------------------------------------------------------------
  // the whole card as one SVG; opts.logo is the Pitcher List mark's URL
  function svg(card, opts = {}) {
    if (![2, 3, VERSION].includes(card.version)) {
      throw new Error(`card.js draws card dict versions 2 to ${VERSION}, not ${card.version}`);
    }
    const body = [
      rect(0, 0, W, H, { fill: BACKGROUND }),
      ...header(card, opts.logo || LOGO),
      ...(card.season ? seasonSkills(card) : skills(card)),
      ...fastball(card),
      ...usage(card),
      ...movement(card),
      ...locations(card),
      ...metrics(card),
      ...(card.season ? SEASON_BORDERS : BORDERS).map((b) => border(...b)),
    ];
    return frame(body, H, `PLV pitcher ${card.season ? "season" : "game"} card`);
  }

  // a card's marks in its <svg>, `height` units tall, with the font, the name's gradient and
  // the pitch marker they use
  function frame(body, height, label) {
    return (
      `<svg id="card" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${height}" ` +
      `role="img" aria-label="${esc(label)}">` +
      "<style>text{font-family:'DM Sans',system-ui,sans-serif;font-weight:700}</style>" +
      '<defs><linearGradient id="name" x1="0" y1="1" x2="0" y2="0">' +
      `<stop offset="0" stop-color="${NAME_GRADIENT[0]}"/>` +
      `<stop offset="1" stop-color="${NAME_GRADIENT[1]}"/></linearGradient>` +
      `<circle id="m" r="${fmt(MARKER_R)}" stroke="${BACKGROUND}" stroke-width="${fixed(0.5 * PT, 1)}"/>` +
      "</defs>" + body.join("") + "</svg>"
    );
  }

  // ---- on a page --------------------------------------------------------------------
  // the card drawn into `el` (replacing what was there), its pitches hoverable unless
  // opts.interactive is false (a season card has none to hover); returns its <svg>
  function draw(el, card, opts = {}) {
    el.innerHTML = svg(card, opts);
    const svgEl = el.querySelector("svg");
    if (opts.interactive !== false && !card.season) interactive(el, svgEl, card);
    return svgEl;
  }

  // ---- the hover --------------------------------------------------------------------
  // the feed's pitch codes (details.code), as Gameday words them
  const RESULTS = {
    B: "Ball", "*B": "Ball in Dirt", P: "Pitchout", I: "Intentional Ball", V: "Automatic Ball",
    C: "Called Strike", S: "Swinging Strike", W: "Swinging Strike (Blocked)", T: "Foul Tip",
    F: "Foul", L: "Foul Bunt", M: "Missed Bunt", O: "Foul Tip Bunt", R: "Foul Pitchout",
    Q: "Swinging Pitchout", K: "Automatic Strike", H: "Hit By Pitch",
    X: "In Play, Out(s)", D: "In Play, No Out", E: "In Play, Run(s)",
  };
  const IN_PLAY = new Set(["X", "D", "E"]);
  const LIT = "0.07"; // a lit band's white: a light wash, the row still reading as before
  const SEP = `  <span style="color:${LINE}">|</span>  `; // between a tooltip line's stats, muted
  const words = (s) => s.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());

  // a pitch's `on`, the runners as bits (1st 1, 2nd 2, 3rd 4)
  const BASES = [
    "Bases Empty", "Runner on 1st", "Runner on 2nd", "Runners on 1st & 2nd", "Runner on 3rd",
    "Runners on 1st & 3rd", "Runners on 2nd & 3rd", "Bases Loaded",
  ];

  // what happened on the pitch: the call, or for a ball in play the plate appearance's event
  // (a card built before the event's name was kept has the feed's code, "field_out")
  function result(p) {
    if (!p.d) return null;
    if (IN_PLAY.has(p.d) && p.e) return words(p.e);
    return get(RESULTS, p.d, null);
  }

  // The tooltip: the pitch, its Stuff+ and PLV+, its velo and movement, the count and batter,
  // the half inning with the runners and outs, and the outcome with a batted ball's exit
  // velocity, launch angle and xSLGcon. An older card lacks some of these (one built before the hover
  // had only the type and movement), and what is absent is left out.
  function tipLines(card, p) {
    const color = get(MARKER_COLORS, p.t, MARKER_COLORS.UN);
    const whole = (v) => (isNum(v) ? pyRound(v) : "-");
    const n1 = (v) => (isNum(v) ? fixed(v, 1) : "-");
    const hb = isNum(p.hb) ? p.hb * (card.hand === "L" ? -1 : 1) : null; // the table's sign
    const name = `<b style="color:${color};font-weight:700">${esc(get(PITCH_NAMES, p.t, p.t))}</b>`;
    const grades = "plvStuff+" in p ? `  Stuff+ ${whole(p["plvStuff+"])}${SEP}PLV+ ${whole(p["PLV+"])}` : "";
    const lines = [name + grades]; // the grades in the tooltip's white, beside the coloured name
    lines.push([...("velo" in p ? [`Velo ${n1(p.velo)}mph`] : []), `IVB ${n1(p.ivb)}"`, `HB ${n1(hb)}"`].join(SEP));
    if (p.c && p.bat) lines.push(esc(`${p.c} vs ${p.bat}`));
    if (isNum(p.inn)) {
      const outs = isNum(p.outs) ? `${p.outs} Out${p.outs === 1 ? "" : "s"}` : "";
      lines.push(esc(`${p.top ? "Top" : "Bot"} ${p.inn} - ${[get(BASES, p.on, ""), outs].filter(Boolean).join(", ")}`));
    }
    const res = result(p);
    const xslg = isNum(p.xSLGcon) ? ` -> ${fixed(p.xSLGcon, 3).replace(/^0+/, "")} xSLG` : "";
    const hit = isNum(p.ev) && isNum(p.la) ? `: ${fixed(p.ev, 1)} mph @ ${pyRound(p.la)}°${xslg}` : "";
    if (res) lines.push(`<b style="font-weight:700">${esc(res)}</b>${hit}`);
    return lines;
  }

  // Hovering (or tapping) a pitch: its tooltip by it, its type's bands lit (Usage on the
  // side it was thrown to, and the metrics row), and the pitch ringed in every plot it is in,
  // drawn again on top so others do not hide it. The nearest pitch within reach is the one
  // picked, as a dot is only a few pixels across on a phone.
  function interactive(el, svgEl, card) {
    if (typeof document === "undefined" || !svgEl || !card.pitches || !card.pitches.length) return;
    if (getComputedStyle(el).position === "static") el.style.position = "relative";
    const dots = [].map.call(svgEl.querySelectorAll("use[data-i]"), (u) => ({
      i: +u.getAttribute("data-i"), x: +u.getAttribute("x"), y: +u.getAttribute("y"), el: u,
    }));
    const layer = document.createElementNS(SVG_NS, "g");
    layer.setAttribute("data-hover", "");
    layer.setAttribute("pointer-events", "none");
    svgEl.appendChild(layer);
    const tip = document.createElement("div");
    tip.setAttribute("role", "tooltip");
    tip.hidden = true;
    Object.assign(tip.style, {
      position: "absolute", zIndex: "5", pointerEvents: "none", whiteSpace: "pre", // keeps the separators' double spaces
      padding: "8px 11px", borderRadius: "8px", background: "rgba(19,21,42,.96)",
      border: "1px solid rgba(118,138,190,.45)", boxShadow: "0 8px 20px rgba(0,0,0,.35)",
      color: "#f0f1f5", font: "500 13px/1.5 'DM Sans', system-ui, sans-serif",
    });
    el.appendChild(tip);
    let on = null;

    function clear() {
      on = null;
      tip.hidden = true;
      layer.innerHTML = "";
      svgEl.querySelectorAll(`[data-hl][opacity="${LIT}"]`).forEach((b) => b.setAttribute("opacity", "0"));
    }
    function light(i) {
      clear();
      on = i;
      const p = card.pitches[i];
      svgEl.querySelectorAll(`[data-hl="u:${p.stand}:${p.t}"],[data-hl="m:${p.t}"]`).forEach((b) => b.setAttribute("opacity", LIT));
      const color = get(MARKER_COLORS, p.t, MARKER_COLORS.UN);
      layer.innerHTML = dots.filter((d) => d.i === i).map((d) =>
        `<use href="#m" x="${d.x}" y="${d.y}" fill="${color}"/>` +
        `<circle cx="${d.x}" cy="${d.y}" r="${fmt(MARKER_R + 5)}" fill="none" stroke="${WHITE}" stroke-width="3"/>`).join("");
      tip.innerHTML = tipLines(card, p).join("<br>");
      tip.style.borderColor = color; // framed in its pitch type's colour
      tip.hidden = false;
    }
    function nearest(e) {
      const m = svgEl.getScreenCTM();
      if (!m) return null;
      const pt = new DOMPoint(e.clientX, e.clientY).matrixTransform(m.inverse());
      const reach = Math.max(MARKER_R * 1.25, 14 / m.a); // at least 14 screen pixels
      let best = null;
      let dist = reach * reach;
      for (const d of dots) {
        const dd = (d.x - pt.x) ** 2 + (d.y - pt.y) ** 2;
        if (dd <= dist) { dist = dd; best = d; }
      }
      return best;
    }
    function place(d) {
      const r = d.el.getBoundingClientRect();
      const box = el.getBoundingClientRect();
      const cx = r.left + r.width / 2 - box.left;
      const cy = r.top + r.height / 2 - box.top;
      let left = cx + 14;
      if (left + tip.offsetWidth > box.width - 4) left = cx - 14 - tip.offsetWidth;
      let top = cy + 14;
      if (top + tip.offsetHeight > box.height - 4) top = cy - 14 - tip.offsetHeight;
      tip.style.left = `${Math.max(4, left)}px`;
      tip.style.top = `${Math.max(4, top)}px`;
    }
    function pick(e) {
      const d = nearest(e);
      if (!d) {
        if (on !== null) clear();
        svgEl.style.cursor = "";
        return;
      }
      if (d.i !== on) light(d.i);
      place(d);
      svgEl.style.cursor = "pointer";
    }
    svgEl.addEventListener("pointermove", pick);
    svgEl.addEventListener("pointerdown", pick); // a tap, on a phone
    svgEl.addEventListener("pointerleave", (e) => { if (e.pointerType === "mouse") clear(); });
  }

  // `year` if the card has that comparison season (0 asks for none), else its most recent
  // (or none, without one); null or undefined asks for the default
  function comparisonYear(card, year) {
    const years = card.comparisons.map((c) => c.year);
    const y = year == null ? years[0] || 0 : +year;
    return y && years.indexOf(y) < 0 ? years[0] || 0 : y;
  }

  // show one comparison season's layers under `el` and hide the rest; 0 for none
  function show(el, year) {
    const y = String(year || 0);
    el.querySelectorAll("[data-cmp]").forEach((node) => {
      node.style.display = node.getAttribute("data-cmp") === y ? "" : "none";
    });
  }

  const FONT = "https://fonts.googleapis.com/css2?family=DM+Sans:wght@700&display=swap";
  const SVG_NS = "http://www.w3.org/2000/svg";

  function b64(buf) {
    let s = "";
    const b = new Uint8Array(buf);
    for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode.apply(null, b.subarray(i, i + 0x8000));
    return btoa(s);
  }

  // the font's stylesheet with the font files inlined: an SVG drawn to a canvas loads nothing
  function fontCss() {
    return fetch(FONT)
      .then((r) => r.text())
      .then((css) => {
        const urls = css.match(/url\([^)]+\)/g) || [];
        return Promise.all(urls.map((u) => fetch(u.slice(4, -1).replace(/["']/g, ""))
          .then((r) => r.arrayBuffer())
          .then((buf) => { css = css.replace(u, `url(data:font/woff2;base64,${b64(buf)})`); })))
          .then(() => css);
      })
      .catch(() => "");
  }

  // an SVG drawn to a canvas cannot load external images either, so embed the logo too
  function inlineImages(el) {
    return Promise.all([].map.call(el.querySelectorAll("image"), (im) =>
      fetch(im.getAttribute("href"))
        .then((r) => r.blob())
        .then((blob) => new Promise((resolve) => {
          const reader = new FileReader();
          reader.onload = () => { im.setAttribute("href", reader.result); resolve(); };
          reader.readAsDataURL(blob);
        }))
        .catch(() => im.remove())));
  }

  // a card's <svg> as a PNG blob at twice its viewBox (3000 x 4000 for a game or season
  // card), with the layer that is showing
  function png(svgEl) {
    const clone = svgEl.cloneNode(true);
    clone.querySelectorAll("[data-cmp]").forEach((node) => {
      if (node.style.display === "none") node.remove();
    });
    clone.querySelectorAll("[data-hover],[data-hl]").forEach((node) => node.remove()); // the hover's marks
    return Promise.all([fontCss(), inlineImages(clone)]).then(([css]) => {
      const style = document.createElementNS(SVG_NS, "style");
      style.textContent = css + " text{font-family:'DM Sans',sans-serif;font-weight:700}";
      clone.insertBefore(style, clone.firstChild);
      const [w, h] = svgEl.getAttribute("viewBox").split(" ").slice(2).map(Number);
      clone.setAttribute("width", w);
      clone.setAttribute("height", h);
      const xml = new XMLSerializer().serializeToString(clone);
      const url = URL.createObjectURL(new Blob([xml], { type: "image/svg+xml;charset=utf-8" }));
      return new Promise((resolve, reject) => {
        const img = new Image();
        img.onload = () => {
          const c = document.createElement("canvas");
          c.width = 2 * w;
          c.height = 2 * h;
          c.getContext("2d").drawImage(img, 0, 0, c.width, c.height);
          URL.revokeObjectURL(url);
          c.toBlob((blob) => (blob ? resolve(blob) : reject(new Error("no PNG"))), "image/png");
        };
        img.onerror = reject;
        img.src = url;
      });
    });
  }

  function download(blob, name) {
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  }

  // The card onto the clipboard, else downloaded; resolves with what to report. Call it
  // inside the click: clipboard.write is handed a promise rather than a blob, and started
  // straight away, because rendering at 3000x4000 outlives the click's user activation and
  // a write begun after that has lapsed is refused.
  function copyPng(svgEl, name) {
    const blob = png(svgEl);
    const saved = () => blob.then((b) => download(b, name)).then(() => "Saved PNG");
    const clip = typeof navigator !== "undefined" && navigator.clipboard;
    if (typeof ClipboardItem === "undefined" || !clip || !clip.write) return saved();
    return clip.write([new ClipboardItem({ "image/png": blob })]).then(() => "Copied", saved);
  }

  // what the PNG is saved as: Name_Surname_2026-09-27_LAA_SEA_PLV_card.png
  function filename(card) {
    if (card.season) {
      // below MLB the level's name (Triple-A), so a pitcher's season at each level saves apart
      const level = card.level && card.level.code !== "mlb" ? `_${card.level.name.replace(/ /g, "-")}` : "";
      // a date range's (season-range.js) by its dates, so it saves apart from the whole season's
      const r = card.range && (card.range.from || card.range.to) ? `_${card.range.from || "start"}_to_${card.range.to || "end"}` : "";
      return `${card.name.replace(/ /g, "_")}_${card.season}${level}${card.stint ? `_${card.team}` : ""}${r}_season_PLV_card.png`;
    }
    return `${card.name.replace(/ /g, "_")}_${card.date}_${card.team}_${card.opp}_PLV_card.png`;
  }

  return {
    VERSION, LOGO, GRADE_CUTS, SEASON_GRADE_CUTS, svg, draw, show, comparisonYear, png, download, copyPng, filename, letter,
    skill, statCell: cell, SEASON_SCALE, SEASON_TYPE_BINS, GRADE_COLORS, PITCH_NAMES, MARKER_COLORS, LETTERS, fixed, pyRound,
    kit: {
      W, H, PT, Axes, text, line, rect, circle, esc, fmt, thousands, isNum, textWidth, segments, frame, rings, ringLabels, armLines, armLabel,
      locationAxes, zone, seasonMarks, BACKGROUND, WHITE, TEXT, LINE, LINE_ALPHA, LOGO_ASPECT,
    },
  };
});
