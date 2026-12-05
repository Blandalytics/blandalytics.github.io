// The Predictive Pull AIR chart: every batted ball of a hitter's season where it was fielded or
// landed, over his home park's outline, coloured by the ball's Predictive Pull AIR value. A square
// canvas in the site's PLPD figure style (the Swing Locations / xMiss frame: card ground, DM Sans,
// the Pitcher List Stats wordmark top right).
//
// The method (tools/pull_air_pred/METHODOLOGY.md): from the spray angle (pull side positive) and the
// launch angle alone,
//   s = clip(spray, -50, 50) / 45,  l = clip(LA, -50, 80) / 45,
//   value = 0.0885 + 0.2089 s + 0.2546 l + 0.0470 s l,
// and a hitter's projected Pull AIR% is the plain mean of his balls' values.
(() => {
  "use strict";

  const C = { surface: "#292C42", text: "#FFFFFF", header: "#00D4FF", subheader: "#8D96B3", chrome: "#8D96B3",
    major: "#7d84a3", minor: "#4f5574" };
  const FONT = '"DM Sans", "Segoe UI", "DejaVu Sans", sans-serif';
  const WORDMARK_URL = "/pitcher-cards/PitcherList_Stats_watermark_with_logo.webp";
  const SIZE = 1600;                 // canvas px, square; shown at up to 720 CSS px
  // the site's text floor: 1000 layout units show at SHOWN CSS px on a laptop-width page
  const SHOWN = 640, MIN_PX = 12, MIN = MIN_PX * 1000 / SHOWN;
  const atLeast = (size) => Math.max(size, MIN);
  // the header: sized so the longest name in the data (Christian Encarnacion-Strand) ends well
  // short of the wordmark; a longer one still shrinks to fit (NAME_MAX_W)
  const NAME_SIZE = 44, SUB_SIZE = 24, NAME_MAX_W = 640;

  // ---- the method ----------------------------------------------------------------------------------
  const COEF = [0.0885237427453838, 0.20886853797618243, 0.25457886039851557, 0.04697030492863058];
  const HX = 125.42, HY = 198.27, FT = 2.5;
  const clip = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
  // spray angle in degrees from Savant hit coordinates, pull side positive for either side
  function spray(hcx, hcy, side) {
    const phi = Math.atan2(hcx - HX, HY - hcy) * 180 / Math.PI;
    return side === "R" ? -phi : phi;
  }
  function value(sprayDeg, la) {
    const s = clip(sprayDeg, -50, 50) / 45, l = clip(la, -50, 80) / 45;
    return COEF[0] + COEF[1] * s + COEF[2] * l + COEF[3] * s * l;
  }

  // ---- colour: the pitcher card's scale, cyan low, white at the league's average ball, red high ----
  const SCALE = ["#55e8ff", "#adf6ff", "#FFFFFF", "#f7b8b9", "#f4707c"];
  const VMIN = 0, VMAX = 0.6;
  const hex = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
  const mix = (a, b, f) => "#" + hex(a).map((x, i) => Math.round(x + (hex(b)[i] - x) * f).toString(16).padStart(2, "0")).join("");
  // position 0..1 along SCALE: VMIN -> 0, the league value -> 0.5, VMAX -> 1
  function scalePos(v, lg) {
    v = clip(v, VMIN, VMAX);
    return v <= lg ? 0.5 * (v - VMIN) / (lg - VMIN) : 0.5 + 0.5 * (v - lg) / (VMAX - lg);
  }
  function colorAt(t) {
    const x = clip(t, 0, 1) * (SCALE.length - 1), k = Math.min(Math.floor(x), SCALE.length - 2);
    return mix(SCALE[k], SCALE[k + 1], x - k);
  }
  const color = (v, lg) => colorAt(scalePos(v, lg));

  // ---- parks -----------------------------------------------------------------------------------------
  let parksPromise = null;
  function loadParks() {
    if (!parksPromise) {
      parksPromise = fetch("parks.json?v=1").then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
        .then((j) => j.parks).catch((e) => { parksPromise = null; throw e; });
    }
    return parksPromise;
  }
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
  const pct1 = (v) => `${(v * 100).toFixed(1)}%`;
  const dec3 = (v) => v.toFixed(3).replace(/^(-?)0\./, "$1.");
  const MAJOR = new Set(["outfield_outer", "foul_lines", "home_plate", "infield_outer"]);
  const SEG_ORDER = ["outfield_inner", "infield_inner", "outfield_outer", "infield_outer", "foul_lines", "home_plate"];

  // Draw onto `canvas`. `d`: {name, short (initials), season, label ("as LHH" or null), park
  // ({key, name}), balls: [{x, y (feet), v}], pred, league (the season's mean value)}.
  async function draw(canvas, d) {
    await ensureFonts();
    const [mark, parks] = await Promise.all([loadWordmark(), loadParks()]);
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

    // ---- header: the player; what the chart is; season, park and sample ----
    const nameSize = Math.min(NAME_SIZE, NAME_SIZE * NAME_MAX_W / width(d.name, NAME_SIZE, 700));
    text(d.name, 50, 84, { size: nameSize, weight: 700, fill: C.header });
    text("Predictive Pull AIR Values", 50, 118, { size: SUB_SIZE, weight: 700 });
    text([String(d.season), d.label, d.park.name, `${d.balls.length.toLocaleString("en-US")} batted balls`].filter(Boolean).join(" - "),
      50, 147, { size: atLeast(19), fill: C.subheader });
    if (mark) {
      const w = 230, h = w * (mark.height / mark.width);
      ctx.drawImage(mark, (950 - w) * u, 46 * u, w * u, h * u);
    }

    // ---- the field: feet, Y from 95 ft behind home plate to 470 ft out, centred ----
    const box = { left: 30, right: 970, top: 160, bottom: 958 };
    const Y0 = -95, Y1 = 465, k = (box.bottom - box.top) / (Y1 - Y0);
    const SX = (X) => (500 + X * k) * u, SY = (Y) => (box.bottom - (Y - Y0) * k) * u;
    const outline = parks[d.park.key] || parks.generic;
    ctx.lineJoin = "round";
    ctx.lineCap = "round";
    SEG_ORDER.forEach((seg) => {
      const pts = outline[seg];
      if (!pts) return;
      const major = MAJOR.has(seg);
      ctx.strokeStyle = major ? C.major : C.minor;
      ctx.lineWidth = (major ? 1.6 : 1.1) * u;
      ctx.beginPath();
      pts.forEach(([X, Y], i) => (i ? ctx.lineTo(SX(X), SY(Y)) : ctx.moveTo(SX(X), SY(Y))));
      ctx.stroke();
    });

    // the balls, high values drawn last, each ringed in the ground colour
    ctx.save();
    ctx.beginPath();
    ctx.rect(box.left * u, box.top * u, (box.right - box.left) * u, (box.bottom - box.top) * u);
    ctx.clip();
    const R = 6.8;                                  // marker radius, layout units
    ctx.lineWidth = 1.5 * u;
    ctx.strokeStyle = C.surface;
    d.balls.slice().sort((a, b) => a.v - b.v).forEach((b) => {
      ctx.beginPath();
      ctx.arc(SX(b.x), SY(b.y), R * u, 0, 2 * Math.PI);
      ctx.fillStyle = color(b.v, d.league);
      ctx.fill();
      ctx.stroke();
    });
    ctx.restore();

    // ---- legend, bottom left: the colour scale, the league's average ball marked ----
    const L = { x: 50, w: 280, y: 912, h: 16 };
    const vx = (v) => L.x + L.w * (clip(v, VMIN, VMAX) - VMIN) / (VMAX - VMIN);
    const grad = ctx.createLinearGradient(L.x * u, 0, (L.x + L.w) * u, 0);
    for (let i = 0; i <= 24; i++) {
      const v = VMIN + (VMAX - VMIN) * i / 24;
      grad.addColorStop(i / 24, color(v, d.league));
    }
    ctx.fillStyle = grad;
    ctx.fillRect(L.x * u, L.y * u, L.w * u, L.h * u);
    ctx.fillStyle = C.surface;
    ctx.fillRect((vx(d.league) - 1.2) * u, L.y * u, 2.4 * u, L.h * u);
    ctx.strokeStyle = C.chrome;
    ctx.lineWidth = 1.2 * u;
    ctx.beginPath();
    [0, 0.2, 0.4, 0.6].forEach((v) => { ctx.moveTo(vx(v) * u, (L.y + L.h) * u); ctx.lineTo(vx(v) * u, (L.y + L.h + 6) * u); });
    ctx.moveTo(vx(d.league) * u, L.y * u); ctx.lineTo(vx(d.league) * u, (L.y - 10) * u);
    ctx.stroke();
    const TS = atLeast(19);
    [[0, "≤ 0"], [0.2, ".2"], [0.4, ".4"], [0.6, "≥ .6"]].forEach(([v, s], i) =>
      text(s, vx(v), L.y + L.h + 8 + TS, { size: TS, fill: C.subheader, align: i === 0 ? "left" : i === 3 ? "right" : "center" }));
    text(`Lg Avg ${dec3(d.league)}`, vx(d.league), L.y - 16, { size: TS, weight: 600, align: "center" });
    text("Ball value", L.x, L.y - 16 - TS - 8, { size: TS, fill: C.subheader });

    // ---- the hitter against the league, bottom right ----
    const colH = 950, colP = 950 - 150;
    text("Predicted Pull AIR%", colH, 870, { size: TS, fill: C.subheader, align: "right" });
    text(d.short, colP, 904, { size: atLeast(20), weight: 700, fill: C.header, align: "right" });
    text("League", colH, 904, { size: atLeast(20), weight: 600, fill: C.subheader, align: "right" });
    text(pct1(d.pred), colP, 946, { size: 32, weight: 700, align: "right" });
    text(pct1(d.league), colH, 946, { size: 28, fill: C.subheader, align: "right" });

    // ---- footer: the data credit alone, bottom left ----
    text("Data: Baseball Savant", 50, 982, { size: atLeast(15), fill: C.chrome });
    return canvas;
  }

  window.PullAirPlot = { draw, spray, value, color, colorAt, scalePos, SCALE, loadParks, HX, HY, FT };
})();
