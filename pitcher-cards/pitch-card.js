// The PLV Pitch Type Card: one of a pitcher's pitch types over a season, for the page beside
// it (pitch-type.html). It is built from the season cards' data and drawn with card.js's pieces, in
// its coordinate system (1500 units wide), under the Swing Locations header:
//
//   the header    the pitcher, the pitch type in its colour, the season and pitches thrown
//   the summary   the season's Str%, Chase%, SwStr%, CSW% and xSLGcon on it
//   the plots     its locations against each side around its movement and the arm angle:
//                 Movement as the season card's three KDE tiers, the locations as the inner
//                 two (each as its pitches when there are under 20)
//   the bars      its characteristics, each filled to its percentile among the season's
//                 pitch types of that kind (see `compare`), the dashed line their median
//
//   PitchCard.svg(card, {logo})        the SVG markup
//   PitchCard.draw(el, card, opts)     ...drawn into an element; returns the <svg>
//   PitchCard.compare(rows, row, min)  {n, ranked, ranks}: the percentiles behind the bars
//   PitchCard.filename(card)           the name to save its PNG under (PitcherCard.png draws it)
//   PitchCard.STATS                    the bars, in order
//
// `card`: {name, hand, season, title, level ({code, name}), code, n, values ({stat: value}),
// ranks (compare's), arm_angle, chart_lim, plots (SeasonRange.typeRegions, or null while they
// are worked out)}.

(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory(require("./card.js"));
  else root.PitchCard = factory(root.PitcherCard);
})(typeof self !== "undefined" ? self : this, (PC) => {
  "use strict";
  const { W, H, PT, Axes, text, line, rect, esc, fmt, thousands, isNum, textWidth, segments, frame, rings, ringLabels, armLines, armLabel,
    locationAxes, zone, seasonMarks, BACKGROUND, WHITE, TEXT, LINE_ALPHA, LOGO_ASPECT } = PC.kit;

  // ---- the layout, in the card's units from its top left ------------------------------
  const HEIGHT = 1660;
  const [LEFT, RIGHT] = [15, W - 15]; // the boxes' edges, the season card's
  const SUMMARY = 238; // the summary box's top (86 tall, as the season card's)
  const PLOTS = [372, 1022]; // the plots' box
  const PLOT = [378, 1018]; // ...and the room in it for them
  const SPLIT = [442, 1058]; // the rules either side of Movement
  const RING = 221; // Movement's outermost ring's radius, whatever its scale: clear of the side labels
  const BARS = [1072, 1645]; // the characteristics' box
  const LABELS = 1163; // the bars' labels' middle
  const RULE = 1229; // the rule under each
  const TRACK = [1287, 1627]; // the bars, top to bottom (the 100th percentile to 0)
  const BAR_W = 146; // a three-digit velocity's width (100.0mph, 134) and a little either side
  const OVERHANG = 10; // the median line's reach past a bar
  const TRACK_FILL = "#3d4159"; // card.js's LINE at 20% on the card

  // the bars: [value key, label, decimals, unit]
  const STATS = [
    ["Velo", "Velocity", 1, "mph"],
    ["Ext", "Release\nExtension", 1, "ft"],
    ["IVB", "Induced\nVertical\nBreak", 1, '"'],
    ["HB", "Arm-Side\nBreak", 1, '"'],
    ["HAVAA", "Adj. Vert.\nApproach\nAngle", 1, "°"],
    ["plvStuff+", "PLV\nStuff+", 0, ""],
    ["Loc+", "PLV\nLocation+", 0, ""],
    ["PLV+", "PLV+", 0, ""],
  ];
  // the summary line's, worded as the season card's are (34.9% K)
  const SUMMARY_STATS = [["Str%", "Str"], ["Chase%", "Chase"], ["SwStr%", "SwStr"], ["CSW%", "CSW"], ["xSLGcon", "xSLGcon"]];

  const colorOf = (code) => PC.MARKER_COLORS[code] || PC.MARKER_COLORS.UN;
  const nameOf = (code) => PC.PITCH_NAMES[code] || code;
  // a number as the season card rounds it; one that rounds to zero loses its sign
  const shown = (v, digits) => (digits ? PC.fixed(v, digits) : String(PC.pyRound(v))).replace(/^-(?=[0.]+$)/, "");

  // ---- the comparison ------------------------------------------------------------------
  // The percentile (0 to 1) of `row`'s value of each stat among the rows of its pitch type
  // with at least `min` pitches, and itself: its rank from the lowest, over how many there
  // are, tied values sharing their average rank. Null without a value, or with fewer than
  // MIN_POOL others to rank it against. `n` is how many threw that many, and `ranked` whether
  // there were enough of them.
  const MIN_POOL = 5;
  function compare(rows, row, min) {
    const pool = rows.filter((r) => r.code === row.code && r.id !== row.id && r.n >= min);
    const ranks = {};
    for (const [stat] of STATS) {
      const v = row[stat];
      const others = pool.map((r) => r[stat]).filter(isNum);
      const below = others.filter((o) => o < v).length;
      const tied = others.filter((o) => o === v).length;
      ranks[stat] = isNum(v) && others.length >= MIN_POOL ? (below + tied / 2 + 1) / (others.length + 1) : null;
    }
    return { n: pool.length + (row.n >= min ? 1 : 0), ranked: pool.length >= MIN_POOL, ranks };
  }

  // ---- pieces --------------------------------------------------------------------------
  // an axes from its left, top, right and bottom in the card's units
  const axes = (x1, y1, x2, y2, xlim, ylim) => new Axes([x1 / W, 1 - y2 / H, (x2 - x1) / W, (y2 - y1) / H], xlim, ylim, true);

  // a section's frame, as the season card rules them: its top edge open around each title
  // ([centre, width]), with a rule down at each of `splits`. One path, so nothing doubles
  // up where the lines meet.
  function box(y1, y2, titles, splits = []) {
    let d = `M${fmt(LEFT)},${fmt(y1)}`;
    for (const [x, width] of titles) d += `H${fmt(x - width / 2 - 20)}M${fmt(x + width / 2 + 20)},${fmt(y1)}`;
    d += `H${fmt(RIGHT)}V${fmt(y2)}H${fmt(LEFT)}V${fmt(y1)}`;
    for (const x of splits) d += `M${fmt(x)},${fmt(y1)}V${fmt(y2)}`;
    return `<path d="${d}" fill="none" stroke="${TEXT}" stroke-width="${fmt(3 * PT)}" stroke-linecap="round" ` +
      `stroke-linejoin="round" opacity="${PC.fixed(LINE_ALPHA, 2)}"/>`;
  }

  // ---- the header: the Swing Locations page's, in the season card's colours -------------
  function header(card, logo) {
    const w = 345;
    return [
      `<text x="45" y="97" font-size="54" fill="url(#name)">${esc(card.name)}</text>`,
      text(45, 142, nameOf(card.code), 33.9 / PT, { color: colorOf(card.code), ha: "left", va: "baseline" }),
      text(45, 182, `${card.season} - ${thousands(card.n)} ${card.n === 1 ? "Pitch" : "Pitches"}`, 28.2 / PT, { ha: "left", va: "baseline" }),
      `<image x="${fmt(W - 45 - w)}" y="52" width="${fmt(w)}" height="${fmt(w / LOGO_ASPECT)}" href="${esc(logo)}"/>`,
    ];
  }

  function summary(card) {
    const stats = SUMMARY_STATS.map(([k, label]) => {
      const v = card.values[k];
      if (!isNum(v)) return `- ${label}`;
      return k === "xSLGcon" ? `${PC.fixed(v, 3).replace(/^0+/, "")} ${label}` : `${PC.fixed(v, 1)}% ${label}`;
    });
    return [
      text(W / 2, SUMMARY - 26, card.title, 24),
      rect(LEFT, SUMMARY, RIGHT - LEFT, 86, { fill: BACKGROUND, stroke: TEXT, width: 3, alpha: LINE_ALPHA, rx: 15 }),
      ...segments(stats, SUMMARY - 234), // 234: the season card's box
    ];
  }

  // ---- the plots -----------------------------------------------------------------------
  const layers = (card, k) => (card.plots ? card.plots[k] : []);

  // the season card's note for a plot drawn as its pitches, in the plot's bottom corner
  function scatterNote(card, k, x, ha) {
    if (!layers(card, k).some((l) => l.points)) return [];
    const note = (o) => text(x, PLOT[1] - 8, `<${card.plots.min} pitches\nshown as\nscatter`, 12, { ha, va: "baseline", ...o });
    const knockout = ` stroke="${BACKGROUND}" stroke-width="${fmt(3 * PT)}" stroke-linejoin="round"`;
    return [note({ color: BACKGROUND, attrs: knockout }), note({ alpha: 0.5 })];
  }

  function movement(card) {
    const lim = card.chart_lim;
    // square, in the middle of the box; the outermost ring is at lim - 5 inches (chart_lim is
    // 29, 35, 41, ...)
    const [cx, cy, half] = [(SPLIT[0] + SPLIT[1]) / 2, (PLOT[0] + PLOT[1]) / 2, (RING * (lim + 2)) / (lim - 5)];
    const ax = axes(cx - half, cy - half, cx + half, cy + half, [-lim - 2, lim + 2], [-lim - 2, lim + 2]);
    const [right, left] = card.hand === "L" ? ["Glove\nSide", "Arm\nSide"] : ["Arm\nSide", "Glove\nSide"];
    const axis = { color: WHITE, width: 2, alpha: 0.5 };
    return [
      ax.clip("mv"), '<g clip-path="url(#mv)">',
      line(ax.x(0), ax.y(4 - lim), ax.x(0), ax.y(lim - 4), axis),
      line(ax.x(4 - lim), ax.y(0), ax.x(lim - 4), ax.y(0), axis),
      ...rings(ax, lim),
      ...seasonMarks(ax, layers(card, "movement"), { edge: 2.4 }),
      ...armLines(ax, card, lim),
      "</g>",
      ...ringLabels(ax, lim),
      text(cx + RING + 46, cy, right, 16),
      text(cx - RING - 46, cy, left, 16),
      text(cx, cy - RING - 28, "Rise", 16),
      text(cx, cy + RING + 28, "Drop", 16),
      ...armLabel(ax, card, lim),
      ...scatterNote(card, "movement", SPLIT[0] + 12, "left"),
    ];
  }

  // The locations' two regions, washed to the shades Movement's have around the same shares of
  // the pitches: 50% and 75% of the type's colour
  const LOCATION_WASHES = [0.5, 0.5];

  // The locations against one side, as the season card draws them: from the pitcher's view, at
  // its scale, over its zone and plate. The plot is in the middle of its box, and only the box
  // cuts it off.
  function location(card, side) {
    const [x1, x2] = side === "L" ? [LEFT, SPLIT[0]] : [SPLIT[1], RIGHT];
    const { width, height } = locationAxes(0, 0);
    const ax = locationAxes((x1 + x2 - width) / 2 / W, 1 - (PLOT[0] + PLOT[1] + height) / 2 / H);
    const [y, h] = [PLOTS[0], PLOTS[1] - PLOTS[0]];
    return [
      `<clipPath id="loc${side}"><rect x="${x1}" y="${y}" width="${x2 - x1}" height="${h}"/></clipPath>`,
      `<g clip-path="url(#loc${side})">`,
      ...zone(ax),
      ...seasonMarks(ax, layers(card, side), { unit: 1 / 12, alphas: LOCATION_WASHES, edge: 2.4 }),
      "</g>",
      ...(side === "L" ? scatterNote(card, side, x1 + 12, "left") : scatterNote(card, side, x2 - 12, "right")),
    ];
  }

  function plots(card) {
    const mid = (a, b) => (a + b) / 2;
    const titles = [ // [centre, title, its width: between the page's font and the share image's, a little wider]
      [mid(LEFT, SPLIT[0]), "Locations vs LHB", 290], [mid(...SPLIT), "Movement", 184], [mid(SPLIT[1], RIGHT), "Locations vs RHB", 292],
    ];
    return [
      ...location(card, "L"), ...movement(card), ...location(card, "R"),
      box(...PLOTS, titles.map(([x, , w]) => [x, w]), SPLIT),
      ...titles.map(([x, s]) => text(x, PLOTS[0], s, 26)),
    ];
  }

  // ---- the bars ------------------------------------------------------------------------
  // a bar from the track's foot up to `y`, its top corners rounded as the Usage bars' ends are
  function bar(x, y, fill) {
    const foot = TRACK[1];
    const r = Math.min(9, foot - y);
    return `<path d="M${fmt(x)},${fmt(foot)}V${fmt(y + r)}Q${fmt(x)},${fmt(y)} ${fmt(x + r)},${fmt(y)}` +
      `H${fmt(x + BAR_W - r)}Q${fmt(x + BAR_W)},${fmt(y)} ${fmt(x + BAR_W)},${fmt(y + r)}V${fmt(foot)}Z" fill="${fill}"/>`;
  }

  function bars(card) {
    const out = [box(...BARS, [[W / 2, 420]]), text(W / 2, BARS[0], "Pitch Characteristics", 30)];
    const step = (RIGHT - LEFT) / STATS.length;
    const median = (TRACK[0] + TRACK[1]) / 2;
    STATS.forEach(([stat, label, digits, unit], i) => {
      const x = LEFT + (i + 0.5) * step;
      const v = card.values[stat];
      const rank = card.ranks[stat];
      const top = TRACK[1] - (isNum(rank) ? rank : 0) * (TRACK[1] - TRACK[0]);
      out.push(text(x, LABELS, label, 20));
      out.push(line(x - BAR_W / 2, RULE, x + BAR_W / 2, RULE, { color: TEXT, width: 2, alpha: LINE_ALPHA }));
      out.push(bar(x - BAR_W / 2, TRACK[0], TRACK_FILL));
      const [value, y] = [isNum(v) ? shown(v, digits) + unit : "-", top - 21];
      if (isNum(rank)) {
        out.push(bar(x - BAR_W / 2, top, colorOf(card.code)));
        // The median line, in two halves drawn in from its ends. They stop well short of a value
        // that sits on it, where a dash would read as its minus sign.
        const gap = Math.abs(y - median) < 20 ? textWidth(value, 20) / 2 + 16 : 0;
        for (const side of [-1, 1]) {
          const end = BAR_W / 2 + OVERHANG;
          if (gap < end) out.push(line(x + side * end, median, x + side * gap, median, { width: 2, dashed: true }));
        }
      }
      out.push(text(x, y, value, 20));
    });
    return out;
  }

  // ---- the card ------------------------------------------------------------------------
  function svg(card, opts = {}) {
    const body = [
      rect(0, 0, W, HEIGHT, { fill: BACKGROUND }),
      ...header(card, opts.logo || PC.LOGO), ...summary(card), ...plots(card), ...bars(card),
    ];
    return frame(body, HEIGHT, `${card.name}'s ${card.season} ${nameOf(card.code)}`);
  }

  function draw(el, card, opts) {
    el.innerHTML = svg(card, opts);
    return el.querySelector("svg");
  }

  // Dylan_Cease_2026_Four-Seam_PLV_card.png, with the level's name below MLB
  function filename(card) {
    const level = card.level.code === "mlb" ? "" : `_${card.level.name.replace(/ /g, "-")}`;
    return `${card.name.replace(/ /g, "_")}_${card.season}${level}_${nameOf(card.code)}_PLV_card.png`;
  }

  return { svg, draw, compare, filename, STATS, HEIGHT };
});
