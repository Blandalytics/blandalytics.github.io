// The Swing Locations chart: where the ball passed the bat on each of a player's swings, as
// density bands around a drawn bat, on a square canvas in the site's PLPD figure style (the
// xMiss frame: card ground, DM Sans, the Pitcher List Stats wordmark top right).
//
// The method is the per-swing miss direction pipeline's chart (miss_contour.py): a Gaussian KDE
// of each swing's (x, z) in inches with Scott's bandwidth times 1.5, five filled bands holding
// the densest 90 / 70 / 50 / 30 / 10% of swings, faded in OKLab from the pitch's colour (densest)
// to the ground, lit as Tanaka contours from the upper left; a 34-inch, 271-model bat with
// Savant's +/-4" Centered zone outlined on the barrel; true scale, the view widened to hold the
// 90% band, mirrored for left-handed hitters so the barrel points away from the hitter.
//
// x runs along the bat (+ past the barrel end: flail; - in on the hands: tied up), z is the
// ball's height above the bat (+ the bat under the ball), both in inches as Savant signs them.
(() => {
  "use strict";

  const C = { surface: "#292C42", text: "#FFFFFF", header: "#00D4FF", subheader: "#8D96B3", chrome: "#8D96B3" };
  const FONT = '"DM Sans", "Segoe UI", "DejaVu Sans", sans-serif';
  const WORDMARK_URL = "/pitcher-cards/PitcherList_Stats_watermark_with_logo.webp";
  const SIZE = 1600;                 // canvas px, square; shown at up to 720 CSS px
  // the site's text floor: 1000 layout units show at SHOWN CSS px on a laptop-width page
  const SHOWN = 640, MIN_PX = 12, MIN = MIN_PX * 1000 / SHOWN;
  const atLeast = (size) => Math.max(size, MIN);
  // line widths: the pipeline gives them in px of its 1280-px chart, shown about full size; this
  // chart is shown at ~640 CSS px, so a design px is LINE layout units (about 1 CSS px)
  const LINE = 1.5;
  const MIN_SWINGS = 20;             // fewer located swings than this: no bands

  // the site's pitch palette (pitcher-cards/card.js MARKER_COLORS, the PLPD pitch-* colours)
  const MARKER_COLORS = {
    FF: "#ff839b", SI: "#ffc277", FS: "#83d6ff", FC: "#c59c9c", SL: "#ce66ff",
    ST: "#ffaaf7", CU: "#2a98ff", CH: "#6de95d", KN: "#a0a0a0", UN: "#c7c7c7",
    KC: "#2a98ff", CS: "#2a98ff", SV: "#2a98ff", FO: "#83d6ff", SC: "#6de95d",
    FA: "#ff839b", EP: "#a0a0a0",
  };
  const PITCH_NAMES = {
    FF: "Four-Seam", SI: "Sinker", FC: "Cutter", SL: "Slider", ST: "Sweeper", CU: "Curveball",
    CH: "Changeup", FS: "Splitter", KN: "Knuckleball", UN: "Unknown", KC: "Knuckle Curve",
    CS: "Slow Curve", SV: "Slurve", FO: "Forkball", SC: "Screwball", FA: "Fastball", EP: "Eephus",
  };
  // a hitter's pitch groups, as Statcast groups them (cutters are fastballs); a group takes the
  // colour of its usual pitch. Knuckleballs, eephus pitches and the unknown are in no group.
  // group colors from blandalytics/swing_timing (swing_locations.py group_colors)
  const GROUPS = {
    FB: { name: "Fastball", color: "#f4707c", codes: ["FF", "SI", "FC", "FA"] },
    BB: { name: "Breaking Ball", color: "#3da9f5", codes: ["SL", "ST", "CU", "KC", "CS", "SV"] },
    OS: { name: "Offspeed", color: "#34d399", codes: ["CH", "FS", "FO", "SC", "KN"] },
  };
  const ALL_COLOR = "#d4d4d4";       // every pitch: neutral grey, no group's color
  const color = (pt) => (pt === "all" ? ALL_COLOR : GROUPS[pt] ? GROUPS[pt].color : MARKER_COLORS[pt] || MARKER_COLORS.UN);
  const pitchName = (pt) => (pt === "all" ? "All Pitches" : GROUPS[pt] ? GROUPS[pt].name : PITCH_NAMES[pt] || pt);

  // ---- OKLab, for the bands' fade and the lit edges ------------------------------------------
  const lin = (c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  const gam = (c) => (c <= 0.0031308 ? 12.92 * c : 1.055 * Math.max(c, 0) ** (1 / 2.4) - 0.055);
  function toLab(hex) {
    const [r, g, b] = [1, 3, 5].map((i) => lin(parseInt(hex.slice(i, i + 2), 16) / 255));
    const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
    const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
    const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
    return [0.2104542553 * l + 0.7936177850 * m - 0.0040720468 * s,
      1.9779984951 * l - 2.4285922050 * m + 0.4505937099 * s,
      0.0259040371 * l + 0.7827717662 * m - 0.8086757660 * s];
  }
  function fromLab([L, A, B]) {
    const l = (L + 0.3963377774 * A + 0.2158037573 * B) ** 3;
    const m = (L - 0.1055613458 * A - 0.0638541728 * B) ** 3;
    const s = (L - 0.0894841775 * A - 1.2914855480 * B) ** 3;
    const rgb = [4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
      -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
      -0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s];
    return "#" + rgb.map((c) => Math.round(Math.min(1, Math.max(0, gam(c))) * 255).toString(16).padStart(2, "0")).join("");
  }
  // n colours from just above the ground (outermost band) to the peak (densest)
  function fadeRamp(peak, base, n) {
    const a = toLab(base), b = toLab(peak);
    return Array.from({ length: n }, (_, i) => fromLab(a.map((v, k) => v + (b[k] - v) * (i + 1) / n)));
  }
  function lighten(hex, dL) { const lab = toLab(hex); lab[0] = Math.min(1, lab[0] + dL); return fromLab(lab); }

  // ---- the density -------------------------------------------------------------------------------
  // scipy's gaussian_kde with its bandwidth times BW: the full bivariate kernel, Scott's factor
  // n^(-1/6) on the sample covariance (ddof 1), on a 0.25" grid over x -40..40, z -20..20 (the
  // pipeline's grid). Summed through the cross-term split batted-balls/chart.js uses:
  //   exp(-Q/2) = U[ix][i] * V[iz][i] * W[ix][iz], with coordinates centred on the mean.
  const BW = 1.5, STEP = 0.25, X0 = -40, Z0 = -20, NX = 321, NZ = 161, BLOCK = 512;
  const SHARES = [0.9, 0.7, 0.5, 0.3, 0.1];          // outer -> inner
  function kde(xs0, zs0) {
    const n = xs0.length;
    if (n < 3) return null;
    let mx = 0, mz = 0;
    for (let i = 0; i < n; i++) { mx += xs0[i]; mz += zs0[i]; }
    mx /= n; mz /= n;
    let sxx = 0, sxz = 0, szz = 0;
    for (let i = 0; i < n; i++) { const dx = xs0[i] - mx, dz = zs0[i] - mz; sxx += dx * dx; sxz += dx * dz; szz += dz * dz; }
    const f2 = n ** (-1 / 3) * BW * BW / (n - 1);
    sxx *= f2; sxz *= f2; szz *= f2;
    const det = sxx * szz - sxz * sxz;
    if (!(det > 1e-9)) return null;
    const a = szz / det, b = -sxz / det, c = sxx / det;
    const xs = new Float64Array(n), zs = new Float64Array(n);
    for (let i = 0; i < n; i++) { xs[i] = xs0[i] - mx; zs[i] = zs0[i] - mz; }
    const gx = (ix) => X0 + ix * STEP - mx, gz = (iz) => Z0 + iz * STEP - mz;
    const U = new Float64Array(NX * BLOCK), V = new Float64Array(NZ * BLOCK);
    const out = new Float64Array(NX * NZ);              // row-major by z, as d3 reads it
    for (let i0 = 0; i0 < n; i0 += BLOCK) {
      const m = Math.min(BLOCK, n - i0);
      for (let ix = 0; ix < NX; ix++) {
        const X = gx(ix), row = ix * BLOCK;
        for (let j = 0; j < m; j++) {
          const x = xs[i0 + j], z = zs[i0 + j], dx = X - x;
          U[row + j] = Math.exp(-0.5 * a * dx * dx + b * X * z - b * x * z);
        }
      }
      for (let iz = 0; iz < NZ; iz++) {
        const Z = gz(iz), row = iz * BLOCK;
        for (let j = 0; j < m; j++) {
          const dz = Z - zs[i0 + j];
          V[row + j] = Math.exp(-0.5 * c * dz * dz + b * xs[i0 + j] * Z);
        }
      }
      for (let iz = 0; iz < NZ; iz++) {
        const v = iz * BLOCK, o = iz * NX;
        for (let ix = 0; ix < NX; ix++) {
          const u = ix * BLOCK;
          let s = 0;
          for (let j = 0; j < m; j++) s += U[u + j] * V[v + j];
          out[o + ix] += s;
        }
      }
    }
    for (let iz = 0; iz < NZ; iz++) {
      const Z = gz(iz);
      for (let ix = 0; ix < NX; ix++) out[iz * NX + ix] *= Math.exp(-b * gx(ix) * Z);
    }
    return out;
  }
  // the density thresholds whose super-level sets hold each share of the grid's mass
  function hdrLevels(dens) {
    const z = Float64Array.from(dens).sort().reverse();
    const cum = new Float64Array(z.length);
    let t = 0;
    for (let i = 0; i < z.length; i++) { t += z[i]; cum[i] = t; }
    return SHARES.map((s) => {
      let lo = 0, hi = cum.length - 1;
      while (lo < hi) { const mid = (lo + hi) >> 1; if (cum[mid] / t < s) lo = mid + 1; else hi = mid; }
      return z[lo];
    });
  }

  // ---- the bat (inches; x along the bat, + toward the barrel end; the sweet spot at 0) ----------
  // A 271 turning model (2.5" barrel, 15/16" handle), the taper from Penn State Industries'
  // pro-style 33" ash bat chart stretched to 34", a ~2" knob, the barrel end rounded: diameter by
  // distance from the knob end, joined by a monotone (PCHIP) curve, as miss_contour.py draws it.
  const S = 34 / 33;
  const STATIONS = [[0, 1.84], [0.12, 2.0], [0.3, 2.0], [0.65, 1.75], [1.0, 1.46], [1.6, 1.22],
    [3 * S, 1.125], [6 * S, 0.9375], [9 * S, 0.9375], [12 * S, 0.9375],
    [15 * S, 1.0625], [18 * S, 1.25], [21 * S, 1.75], [24 * S, 2.125],
    [27 * S, 2.375], [30 * S, 2.5], [33.6, 2.5]];
  const BAT_LEN = 34, TIP_X = 6, END_R = 0.4, SWEET_HALF = 4, SWEET_INSET = 0.18, SWEET_CORNER = 0.25;
  // scipy's PchipInterpolator: Fritsch-Butland interior slopes, its three-point end slopes
  function pchip(xs, ys) {
    const n = xs.length, h = [], d = [], m = new Array(n).fill(0);
    for (let k = 0; k < n - 1; k++) { h[k] = xs[k + 1] - xs[k]; d[k] = (ys[k + 1] - ys[k]) / h[k]; }
    for (let k = 1; k < n - 1; k++) {
      if (d[k - 1] * d[k] <= 0) continue;
      const w1 = 2 * h[k] + h[k - 1], w2 = h[k] + 2 * h[k - 1];
      m[k] = (w1 + w2) / (w1 / d[k - 1] + w2 / d[k]);
    }
    const end = (h0, h1, d0, d1) => {
      let s = ((2 * h0 + h1) * d0 - h0 * d1) / (h0 + h1);
      if (Math.sign(s) !== Math.sign(d0)) s = 0;
      else if (Math.sign(d0) !== Math.sign(d1) && Math.abs(s) > 3 * Math.abs(d0)) s = 3 * d0;
      return s;
    };
    m[0] = end(h[0], h[1], d[0], d[1]);
    m[n - 1] = end(h[n - 2], h[n - 3], d[n - 2], d[n - 3]);
    return (x) => {
      let k = 0;
      while (k < n - 2 && x > xs[k + 1]) k++;
      const t = (x - xs[k]) / h[k], t2 = t * t, t3 = t2 * t;
      return (2 * t3 - 3 * t2 + 1) * ys[k] + (t3 - 2 * t2 + t) * h[k] * m[k]
        + (-2 * t3 + 3 * t2) * ys[k + 1] + (t3 - t2) * h[k] * m[k + 1];
    };
  }
  const radius = pchip(STATIONS.map((s) => s[0]), STATIONS.map((s) => s[1] / 2));
  function batOutline() {
    const top = [];
    for (let i = 0; i < 400; i++) {
      const s = (BAT_LEN - END_R) * i / 399;
      top.push([s - (BAT_LEN - TIP_X), radius(s)]);
    }
    const rEnd = radius(BAT_LEN - END_R), cx = TIP_X - END_R, cap = [];
    for (let i = 1; i < 16; i++) {
      const a = (Math.PI / 2) * i / 15;
      cap.push([cx + END_R * Math.sin(a), rEnd - END_R + END_R * Math.cos(a)]);
    }
    const capBot = cap.slice().reverse().map(([x, z]) => [x, -z]);
    return top.concat(cap, capBot, top.slice().reverse().map(([x, z]) => [x, -z]));
  }
  function sweetOutline() {
    const off = BAT_LEN - TIP_X, c = SWEET_CORNER, xl = -SWEET_HALF, xr = SWEET_HALF;
    const rad = (x) => radius(x + off) - SWEET_INSET;
    const top = [];
    for (let i = 0; i < 120; i++) { const x = xl + c + (xr - xl - 2 * c) * i / 119; top.push([x, rad(x)]); }
    const rL = rad(xl + c), rR = rad(xr - c);
    const arc = (cx, cz, a0, a1) => {
      const out = [];
      for (let i = 1; i < 11; i++) { const q = (a0 + (a1 - a0) * i / 11) * Math.PI / 180; out.push([cx + c * Math.cos(q), cz + c * Math.sin(q)]); }
      return out;
    };
    const right = arc(xr - c, rR - c, 90, 0).concat([[xr, rR - c], [xr, -(rR - c)]], arc(xr - c, -(rR - c), 0, -90));
    const bottom = top.slice().reverse().map(([x, z]) => [x, -z]);
    const left = arc(xl + c, -(rL - c), 270, 180).concat([[xl, -(rL - c)], [xl, rL - c]], arc(xl + c, rL - c, 180, 90));
    return top.concat(right, bottom, left);
  }
  const BAT = batOutline(), SWEET = sweetOutline();

  // ---- drawing ------------------------------------------------------------------------------------
  let wordmarkPromise = null;
  function loadWordmark() {
    if (!wordmarkPromise) {
      wordmarkPromise = fetch(WORDMARK_URL).then((r) => (r.ok ? r.blob() : Promise.reject(new Error(`HTTP ${r.status}`))))
        .then((b) => createImageBitmap(b)).catch(() => null);
    }
    return wordmarkPromise;
  }
  async function ensureFonts() {
    if (!document.fonts) return;
    try {
      await Promise.all([document.fonts.load(`700 40px ${FONT}`), document.fonts.load(`400 20px ${FONT}`)]);
    } catch (e) { /* the fallback face draws instead */ }
  }
  // densities by key, so flipping a filter back redraws without the KDE
  const cache = new Map();
  function density(key, xs, zs) {
    if (key && cache.has(key)) return cache.get(key);
    const dens = kde(xs, zs);
    const out = dens && { dens, levels: hdrLevels(dens) };
    if (key) { cache.set(key, out); if (cache.size > 30) cache.delete(cache.keys().next().value); }
    return out;
  }
  const pct = (v) => `${Math.round(v * 100)}%`;

  // Draw onto `canvas`. `d`: {name, season, pitch ("all", a group or a pitch code), vs (the
  // opponents, e.g. "RHP", or null for all), xs, zs (located swings, inches), n (scored swings),
  // rates: {missDist (inches, or null), over, linedup, under, tied, centered, flail}, lefty (mirror
  // for a left-handed hitter), key, dots ({xw, zw}: half-widths per located swing, inches) or null.
  async function draw(canvas, d) {
    await ensureFonts();
    const mark = await loadWordmark();
    canvas.width = SIZE;
    canvas.height = SIZE;
    const ctx = canvas.getContext("2d");
    const u = SIZE / 1000;
    ctx.fillStyle = C.surface;
    ctx.fillRect(0, 0, SIZE, SIZE);
    const text = (s, x, y, { size = 20, weight = 400, fill = C.text, align = "left", base = "alphabetic" } = {}) => {
      ctx.font = `${weight} ${size * u}px ${FONT}`;
      ctx.fillStyle = fill;
      ctx.textAlign = align;
      ctx.textBaseline = base;
      ctx.fillText(s, x * u, y * u);
    };
    const width = (s, size, weight = 400) => { ctx.font = `${weight} ${size * u}px ${FONT}`; return ctx.measureText(s).width / u; };

    // ---- header: the xMiss header (player; the pitch in its colour; season and sample) ----
    text(d.name, 50, 76, { size: 36, weight: 700, fill: C.header });
    const what = d.pitch === "all" ? "" : pitchName(d.pitch) + " ";
    if (what) text(what, 50, 106, { size: 22.6, weight: 700, fill: color(d.pitch) });
    text("Swing Locations", 50 + width(what, 22.6, 700), 106, { size: 22.6, weight: 700 });
    text([String(d.season), d.vs ? `vs ${d.vs}` : null, `${d.n.toLocaleString("en-US")} swings`].filter(Boolean).join(" - "),
      50, 132, { size: atLeast(13.3), fill: C.subheader });
    if (mark) {
      const w = 230, h = w * (mark.height / mark.width);
      ctx.drawImage(mark, (950 - w) * u, 46 * u, w * u, h * u);
    }
    // ---- legend, centred: the average miss distance (larger, its value bold), then the
    // vertical and the along-the-bat categories, each label muted and its share in bold white ----
    const LEG = [176, 216, 250];                   // baselines
    const run = (parts, y, size) => {              // [string, bold?] pieces, centred as one line
      const w = parts.reduce((s, [str, bold]) => s + width(str, size, bold ? 700 : 400), 0);
      let x = 500 - w / 2;
      parts.forEach(([str, bold, fill]) => {
        text(str, x, y, { size, weight: bold ? 700 : 400, fill: fill || (bold ? C.text : C.subheader) });
        x += width(str, size, bold ? 700 : 400);
      });
    };
    if (d.n) {
      const md = d.rates.missDist;
      run([["Avg. Miss Distance: ", false, C.text], [md == null ? "–" : `${md.toFixed(1)}"`, true]], LEG[0], atLeast(26));
      const row = (items) => items.flatMap(([k, v], i) => (i ? [[" | ", false]] : []).concat([[`${k}: `, false], [pct(v), true]]));
      const size = atLeast(20);
      run(row([["Over", d.rates.over], ["Lined Up", d.rates.linedup], ["Under", d.rates.under]]), LEG[1], size);
      run(row([["Tied Up", d.rates.tied], ["Centered", d.rates.centered], ["Flailed", d.rates.flail]]), LEG[2], size);
    }

    // ---- footer: the data credit alone, bottom left ----
    const FS = atLeast(15);
    text("Data: Baseball Savant", 50, 982, { size: FS, fill: C.chrome });

    // ---- plot box: true scale, the view widened to hold the 90% band plus 3", then padded
    // along its short side to fill the box ----
    const box = { left: 50, right: 950, top: LEG[2] + 22, bottom: 982 - FS - 18 };
    const located = d.xs.length;
    const dn = located >= MIN_SWINGS ? density(d.key, d.xs, d.zs) : null;
    let x0 = -15, x1 = 15, z0 = -7.5, z1 = 7.5;
    if (dn) {
      const t = dn.levels[0];
      let ax = Infinity, bx = -Infinity, az = Infinity, bz = -Infinity;
      for (let iz = 0; iz < NZ; iz++) for (let ix = 0; ix < NX; ix++) {
        if (dn.dens[iz * NX + ix] < t) continue;
        const x = X0 + ix * STEP, z = Z0 + iz * STEP;
        if (x < ax) ax = x; if (x > bx) bx = x; if (z < az) az = z; if (z > bz) bz = z;
      }
      x0 = Math.min(x0, ax - 3); x1 = Math.max(x1, bx + 3); z0 = Math.min(z0, az - 3); z1 = Math.max(z1, bz + 3);
    }
    const bw = box.right - box.left, bh = box.bottom - box.top, target = bh / bw;
    if ((z1 - z0) / (x1 - x0) < target) { const pad = (target * (x1 - x0) - (z1 - z0)) / 2; z0 -= pad; z1 += pad; }
    else { const pad = ((z1 - z0) / target - (x1 - x0)) / 2; x0 -= pad; x1 += pad; }
    const k = bw / (x1 - x0);
    const flip = !!d.lefty;
    const SX = (x) => (box.left + (flip ? x1 - x : x - x0) * k) * u;
    const SY = (z) => (box.top + (z1 - z) * k) * u;
    ctx.save();
    ctx.beginPath();
    ctx.rect(box.left * u, box.top * u, bw * u, bh * u);
    ctx.clip();

    if (dn) {
      const ramp = fadeRamp(color(d.pitch), C.surface, SHARES.length);       // outer -> inner
      const rings = d3.contours().size([NX, NZ]).thresholds(dn.levels)(dn.dens);
      // d3 puts sample i at coordinate i + 0.5
      const gxS = (g) => SX(X0 + (g - 0.5) * STEP), gzS = (g) => SY(Z0 + (g - 0.5) * STEP);
      rings.forEach((multi, i) => {
        ctx.fillStyle = ramp[i];
        ctx.beginPath();
        for (const polygon of multi.coordinates) for (const ring of polygon) {
          ring.forEach(([gx, gz], j) => { if (j === 0) ctx.moveTo(gxS(gx), gzS(gz)); else ctx.lineTo(gxS(gx), gzS(gz)); });
          ctx.closePath();
        }
        ctx.fill("evenodd");
      });
      tanaka(ctx, rings, dn.dens, ramp, gxS, gzS, flip, u);
    }

    // "Show swings": a dot per located swing over the bands, under the bat. A swing Savant gives
    // only as a bin (x, z its middle, xw / zw half its width) is spread across the bin by a fixed
    // pseudo-random draw, so the dots don't stack in rows and the image is the same every time.
    if (d.dots && located) {
      let seed = 0x9e3779b9;
      const rnd = () => { seed = (Math.imul(seed ^ (seed >>> 15), 0x2c1b3c6d) + 0x6d2b79f5) | 0; return ((seed >>> 0) / 4294967296) * 2 - 1; };
      const r = 2.6 * u;
      ctx.save();
      ctx.globalAlpha = 0.45;
      ctx.fillStyle = C.text;
      ctx.beginPath();
      for (let i = 0; i < located; i++) {
        const jx = rnd(), jz = rnd();
        const x = SX(d.xs[i] + jx * (d.dots.xw[i] || 0)), y = SY(d.zs[i] + jz * (d.dots.zw[i] || 0));
        ctx.moveTo(x + r, y);
        ctx.arc(x, y, r, 0, Math.PI * 2);
      }
      ctx.fill();
      ctx.restore();
    }

    // the bat over the bands: one outline, and the sweet spot (Savant's Centered zone) inside it
    const path = (pts) => { ctx.beginPath(); pts.forEach(([x, z], i) => (i ? ctx.lineTo(SX(x), SY(z)) : ctx.moveTo(SX(x), SY(z)))); ctx.closePath(); };
    ctx.lineJoin = "round";
    ctx.strokeStyle = C.text;
    ctx.globalAlpha = 0.6;
    ctx.lineWidth = 1.5 * LINE * u;
    path(SWEET); ctx.stroke();
    ctx.globalAlpha = 1;
    ctx.lineWidth = 2 * LINE * u;
    path(BAT); ctx.stroke();
    ctx.restore();

    if (!dn) {
      text(d.n ? `Too few located swings to draw (${located}; ${MIN_SWINGS} needed)` : "No swings with these filters",
        500, box.top + bh * 0.22, { size: atLeast(20), fill: C.subheader, align: "center" });
    }
    return canvas;
  }

  // Tanaka (illuminated) edges, light from the screen's upper left even when mirrored: an edge
  // whose downhill side faces the light is drawn a touch lighter than the band inside it, one
  // facing away in the ground colour, 0.5 to 1.5 design px wide by how squarely it faces.
  function tanaka(ctx, rings, dens, ramp, gxS, gzS, flip, u) {
    const sample = (gx, gz) => {
      const x = Math.min(Math.max(gx - 0.5, 0), NX - 1), z = Math.min(Math.max(gz - 0.5, 0), NZ - 1);
      const xa = Math.floor(x), za = Math.floor(z), xb = Math.min(xa + 1, NX - 1), zb = Math.min(za + 1, NZ - 1);
      const fx = x - xa, fz = z - za;
      return dens[za * NX + xa] * (1 - fx) * (1 - fz) + dens[za * NX + xb] * fx * (1 - fz)
        + dens[zb * NX + xa] * (1 - fx) * fz + dens[zb * NX + xb] * fx * fz;
    };
    const L = [-Math.SQRT1_2, Math.SQRT1_2];          // toward the light: screen left and up (z up)
    const sx = flip ? -1 : 1;
    ctx.lineCap = "round";
    rings.forEach((multi, i) => {
      const lit = lighten(ramp[i], 0.06);
      for (const polygon of multi.coordinates) for (const ring of polygon) {
        for (let j = 1; j < ring.length; j++) {
          const [ax, az] = ring[j - 1], [bx, bz] = ring[j];
          let nx = -(bz - az), nz = bx - ax;
          const len = Math.hypot(nx, nz);
          if (len < 1e-9) continue;
          nx /= len; nz /= len;
          const mx = (ax + bx) / 2, mz = (az + bz) / 2;
          // point the normal downhill
          if (sample(mx + nx * 0.5, mz + nz * 0.5) > sample(mx - nx * 0.5, mz - nz * 0.5)) { nx = -nx; nz = -nz; }
          const c = sx * nx * L[0] + nz * L[1];
          ctx.strokeStyle = c > 0 ? lit : C.surface;
          ctx.lineWidth = (0.5 + Math.abs(c)) * LINE * u;
          ctx.beginPath();
          ctx.moveTo(gxS(ax), gzS(az));
          ctx.lineTo(gxS(bx), gzS(bz));
          ctx.stroke();
        }
      }
    });
  }

  window.SwingLocPlot = { draw, color, pitchName, GROUPS, MARKER_COLORS, PITCH_NAMES, MIN_SWINGS, SIZE };
})();
