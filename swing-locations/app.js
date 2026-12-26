// Swing Locations page: a hitter's swings, or the swings against a pitcher, for a season, filtered
// by the opponent's hand and by pitch type (a pitcher's own pitch types; a hitter's pitch groups).
// Data, from tools/swing_locations/build.py: the bucket's swing-locations/index.json (read at an
// hourly ?v=), <season>/players.json, <season>/rates.json (the league's rates, for the percentiles)
// and <season>/<b|p>/<id % 64>.json, all at ?v=<index v>.
// The URL hash holds the state: #<season>/<b|p>/<player>/<A|L|R>/<pitch>[/dots], pitch "all", a pitch
// code (pitchers) or a group FB / BB / OS (hitters), e.g. #2026/b/592450/R/BB/dots ("Show swings" on).
(function () {
  "use strict";
  // ?data=<url> swaps the bucket for a local build, on a local server only (testing a build)
  const LOCAL = /^(localhost|127\.0\.0\.1)$/.test(location.hostname);
  const LOCAL_DATA = LOCAL && new URLSearchParams(location.search).get("data");
  const BASE = (LOCAL_DATA || (location.hostname === "localhost" ? "https://data.blandalytics.com/" : location.origin + "/data/")) + "swing-locations/";
  const SHARDS = 64;
  const $ = (id) => document.getElementById(id);
  const playerQ = $("playerQ"), playerList = $("playerList"), playerLabel = $("playerLabel"), seasonSel = $("season");
  const roleBox = $("role"), handBox = $("hand"), pitchBox = $("pitch"), status = $("status"), results = $("results");
  const fig = $("fig"), vals = $("vals"), rankText = $("rankText"), mixTable = $("mix"), png = $("png"), dotsBox = $("dots"), dotsField = $("dotsField");
  const P = window.SwingLocPlot;

  let index = null;
  const cache = {};
  let state = { season: null, role: "b", player: null, hand: "A", pitch: "all", dots: false };
  const lastPlayer = { b: null, p: null };       // each role's last player, kept across a role switch
  let roster = null;                             // the season's players.json
  let byId = {};
  let shown = null;                              // what the chart shows now, for the share image
  let drawSeq = 0;

  // ---- helpers ------------------------------------------------------------------------------------
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  const thousands = (n) => Number(n).toLocaleString("en-US");
  const pct = (v) => (v == null || !isFinite(v) ? "–" : `${Math.round(v * 100)}%`);
  function getJson(url) {
    if (!(url in cache)) {
      cache[url] = fetch(url).then((r) => { if (!r.ok) throw new Error(`${r.status} ${url}`); return r.json(); })
        .catch((e) => { delete cache[url]; throw e; });
    }
    return cache[url];
  }
  const v = () => `?v=${index.v}`;
  const playersFile = (season) => getJson(`${BASE}${season}/players.json${v()}`);
  const shardFile = (season, role, id) => getJson(`${BASE}${season}/${role}/${id % SHARDS}.json${v()}`);
  // the percentiles are extra: without their file the page still charts
  const ratesFile = (season) => getJson(`${BASE}${season}/rates.json${v()}`).catch(() => null);
  const roleWord = (role) => (role === "b" ? "Hitter" : "Pitcher");
  // the opponents' hand, as the chart and chips name it
  const vsName = (role, hand) => (hand === "A" ? null : role === "b" ? `${hand}HP` : `${hand}HH`);

  // ---- URL state ------------------------------------------------------------------------------------
  function writeHash() {
    const h = `#${state.season}/${state.role}/${state.player}/${state.hand}/${state.pitch}` + (state.dots ? "/dots" : "");
    if (location.hash !== h) history.replaceState(null, "", location.pathname + location.search + h);
  }
  function readHash() {
    const [season, role, player, hand, pitch, extra] = decodeURIComponent(location.hash.slice(1)).split("/");
    if (!season) return null;
    return { season: +season || null, role: role === "p" ? "p" : role === "b" ? "b" : null, player: +player || null,
      hand: /^[ALR]$/.test(hand || "") ? hand : null, pitch: pitch || null, dots: extra === "dots" };
  }

  // ---- one player's swings, filtered ------------------------------------------------------------------
  // the swings that pass the hand filter; then the pitch filter
  function opponentHand(doc, i) { return state.role === "b" ? doc.h[i] : doc.s[i]; }
  function inPitch(doc, i, pitch) {
    if (pitch === "all") return true;
    const code = doc.types[doc.t[i]];
    return P.GROUPS[pitch] ? P.GROUPS[pitch].codes.includes(code) : code === pitch;
  }
  function select(doc, hand, pitch) {
    const out = [];
    for (let i = 0; i < doc.n; i++) {
      if (hand !== "A" && opponentHand(doc, i) !== hand) continue;
      if (inPitch(doc, i, pitch)) out.push(i);
    }
    return out;
  }
  function summary(doc, idx) {
    const n = idx.length, share = (col, ch) => (n ? idx.filter((i) => doc[col][i] === ch).length / n : null);
    // the average miss distance: Statcast's, which only swinging strikes carry (Savant's leaderboard figure)
    let mdSum = 0, mdN = 0;
    if (doc.md) idx.forEach((i) => { if (doc.md[i] != null) { mdSum += doc.md[i] / 10; mdN++; } });
    return {
      n, whiff: share("c", "w"), missDist: mdN ? mdSum / mdN : null,
      centered: share("xc", "1"), tied: share("xc", "0"), flail: share("xc", "2"),
      linedup: share("zc", "1"), over: share("zc", "0"), under: share("zc", "2"),
      ontime: share("yc", "1"), late: share("yc", "0"), early: share("yc", "2"),
    };
  }
  // where the shown player's rates sit in the season among everyone in the same role with enough swings
  // in the same view (opponent hand; a hitter's pitch group, a pitcher's pitch type). High is good for
  // the player shown: a pitcher wants fewer swings centered, lined up and on time, so those are flipped.
  function ranks(rates, s) {
    const pool = rates && ((rates.pools[state.role] || {})[state.hand] || {})[state.pitch];
    if (!pool) return null;
    if (s.n < rates.min) return { few: true, min: rates.min };
    const rank = (list, rate) => {
      const mine = Math.round(rate * 1e4) / 1e4;
      let below = 0, same = 0;
      list.forEach((r) => { if (r < mine) below++; else if (r === mine) same++; });
      const p = 100 * (below + same / 2) / list.length;
      return Math.min(99, Math.max(1, Math.round(state.role === "p" ? 100 - p : p)));
    };
    const of = (list, rate) => ({ p: rank(list, rate), list, rate });
    return { min: rates.min, of: pool[0].length,
      centered: of(pool[0], s.centered), linedup: of(pool[1], s.linedup), ontime: of(pool[2], s.ontime) };
  }
  // a view is offered only with enough located swings to chart (P.MIN_SWINGS)
  const MIN = P.MIN_SWINGS;
  const isLocated = (doc, i) => doc.x[i] != null && doc.z[i] != null;
  const locatedIn = (doc, hand, pitch) => select(doc, hand, pitch).filter((i) => isLocated(doc, i)).length;
  // every pitch key this player has under the hand filter, with its located swings: a pitcher's pitch
  // types (most swings first), a hitter's pitch groups
  function pitchCounts(doc) {
    const idx = select(doc, state.hand, "all");
    const keys = state.role === "b" ? Object.keys(P.GROUPS) : doc.types;
    return keys.map((k) => [k, idx.filter((i) => inPitch(doc, i, k) && isLocated(doc, i)).length]).filter(([, n]) => n > 0);
  }

  // ---- controls -------------------------------------------------------------------------------------
  function fillSeasons() {
    seasonSel.innerHTML = index.seasons.map((s) => `<option value="${s}">${s}</option>`).join("");
    seasonSel.value = String(state.season);
    seasonSel.disabled = index.seasons.length < 2;
  }
  seasonSel.addEventListener("change", () => go({ season: +seasonSel.value }));
  roleBox.addEventListener("click", (ev) => {
    const b = ev.target.closest("button[data-role]");
    if (!b) return;
    const role = b.getAttribute("data-role");
    if (role === state.role) return;
    go({ role, player: lastPlayer[role] || state.player, pitch: "all" });
  });
  function fillRole() {
    [].forEach.call(roleBox.children, (b) => b.setAttribute("aria-pressed", String(b.getAttribute("data-role") === state.role)));
    playerLabel.textContent = roleWord(state.role);
  }
  function fillHands(hands) {
    const items = [["A", "All"], ["L", `vs ${vsName(state.role, "L")}`], ["R", `vs ${vsName(state.role, "R")}`]]
      .filter(([h]) => hands.includes(h));
    handBox.innerHTML = items.map(([h, label]) =>
      `<button type="button" class="plpd-chip" data-hand="${h}" aria-pressed="${h === state.hand}">${esc(label)}</button>`).join("");
  }
  handBox.addEventListener("click", (ev) => {
    const b = ev.target.closest("button[data-hand]");
    if (b) go({ hand: b.getAttribute("data-hand") });
  });
  function fillPitches(choices) {
    const items = [["all", "All Pitches", null]].concat(choices.map(([k]) => [k, P.pitchName(k), P.color(k)]));
    pitchBox.innerHTML = items.map(([k, label, col]) =>
      `<button type="button" class="plpd-chip" data-pitch="${k}" aria-pressed="${k === state.pitch}">`
      + (col ? `<i class="dot" style="background:${col}"></i>` : "") + `${esc(label)}</button>`).join("");
  }
  // "Show swings": off by default; it stays on across players and filters
  dotsBox.addEventListener("change", () => go({ dots: dotsBox.checked }));
  pitchBox.addEventListener("click", (ev) => {
    const b = ev.target.closest("button[data-pitch]");
    if (b) go({ pitch: b.getAttribute("data-pitch") });
  });

  // ---- tiles and table --------------------------------------------------------------------------------
  const ordinal = (n) => n + (n % 100 >= 11 && n % 100 <= 13 ? "th" : ["th", "st", "nd", "rd"][n % 10] || "th");
  // the fill's color: gold for good, teal for bad, white in the middle (Model Drilldown's scale)
  const shade = (p) => `color-mix(in oklab, ${p >= 50 ? "#ffc277" : "#55e8ff"} ${Math.abs(p - 50) * 2}%, #FFFFFF)`;
  // the league's rates as a density curve (Gaussian KDE, Scott's bandwidth), filled from the bad end up
  // to the player's own rate, so the filled share is the percentile. Good is on the right for both
  // roles: a pitcher's axis runs from high rates to low.
  const KDE_W = 200, KDE_H = 40, KDE_STEPS = 120;
  function kdePlot({ p, list, rate }) {
    const n = list.length, bw = Math.max(d3.deviation(list) * n ** -0.2, 0.005);
    const lo = Math.max(0, list[0] - 2 * bw), hi = Math.min(1, list[n - 1] + 2 * bw);
    const flip = state.role === "p";
    const dens = (v) => { let t = 0; for (const r of list) t += Math.exp(-0.5 * ((v - r) / bw) ** 2); return t; };
    const at = (f) => (flip ? hi - f * (hi - lo) : lo + f * (hi - lo));       // 0 (bad end) to 1 -> a rate
    const mine = (flip ? hi - rate : rate - lo) / (hi - lo);
    const stops = d3.range(KDE_STEPS + 1).map((i) => i / KDE_STEPS);
    const top = d3.max(stops, (f) => dens(at(f)));
    const pt = (f) => `${(f * KDE_W).toFixed(2)},${(KDE_H - 1 - (KDE_H - 4) * dens(at(f)) / top).toFixed(2)}`;
    const area = (fs) => `M${(fs[0] * KDE_W).toFixed(2)},${KDE_H}L${fs.map(pt).join("L")}L${(fs[fs.length - 1] * KDE_W).toFixed(2)},${KDE_H}Z`;
    const x = (mine * KDE_W).toFixed(2);
    return `<svg class="kde" viewBox="0 0 ${KDE_W} ${KDE_H}" preserveAspectRatio="none" aria-hidden="true">`
      + `<path class="all" d="${area(stops)}"/><path d="${area(stops.filter((f) => f < mine).concat(mine))}" fill="${shade(p)}"/>`
      + `<path class="line" d="M${stops.map(pt).join("L")}"/><path class="mark" d="M${x},0V${KDE_H}"/></svg>`;
  }
  function tile(label, value, note, r) {
    return `<div class="val"><span>${esc(label)}</span><b>${value}</b>${note ? `<i>${esc(note)}</i>` : ""}`
      + (r ? `<div class="rank">${kdePlot(r)}${ordinal(r.p)} percentile</div>` : "")
      + "</div>";
  }
  // who the percentiles compare with, and which way is good
  function rankNote(r) {
    if (!r) return "";
    if (r.few) return `Percentiles need ${r.min} swings in the view.`;
    const what = state.pitch === "all" ? "" : state.role === "b" ? ` at ${GROUP_PLURAL[state.pitch]}` : ` on the ${P.pitchName(state.pitch)}`;
    const vs = vsName(state.role, state.hand);
    return `Percentiles are among the ${r.of} ${roleWord(state.role).toLowerCase()}s with ${r.min}+ swings${what}${vs ? ` vs ${vs}` : ""} in ${state.season}. `
      + (state.role === "b" ? "Higher is better: more swings Centered, Lined Up or On Time." : "Higher is better for the pitcher: fewer swings Centered, Lined Up or On Time, so these curves run from high rates on the left to low on the right.");
  }
  const GROUP_PLURAL = { FB: "fastballs", BB: "breaking balls", OS: "offspeed pitches" };
  function fillVals(s, r) {
    const rank = r && !r.few ? r : {};
    rankText.textContent = rankNote(r);
    rankText.hidden = !r;
    vals.innerHTML = [
      tile("Swings", thousands(s.n), s.n ? `${pct(s.whiff)} whiffs` : ""),
      tile("Centered", pct(s.centered), s.n ? `Tied up ${pct(s.tied)} - Flail ${pct(s.flail)}` : "", rank.centered),
      tile("Lined Up", pct(s.linedup), s.n ? `Over ${pct(s.over)} - Under ${pct(s.under)}` : "", rank.linedup),
      tile("On Time", pct(s.ontime), s.n ? `Late ${pct(s.late)} - Early ${pct(s.early)}` : "", rank.ontime),
    ].join("");
  }
  function fillTable(doc, counts) {
    const head = "<thead><tr><th>Pitch</th><th>Swings</th><th>Whiff</th><th>Centered</th><th>Lined Up</th><th>On Time</th></tr></thead>";
    const row = ([k, located]) => {
      const s = summary(doc, select(doc, state.hand, k)), col = k === "all" ? null : P.color(k);
      if (located < MIN) {                      // too few to chart: its numbers, but no chart to open
        return `<tr class="few" title="Fewer than ${MIN} located swings: not charted">`
          + `<td class="pitch">${col ? `<i class="dot" style="background:${col}"></i>` : ""}${esc(P.pitchName(k))}</td>`
          + `<td>${thousands(s.n)}</td><td>${pct(s.whiff)}</td><td>${pct(s.centered)}</td><td>${pct(s.linedup)}</td><td>${pct(s.ontime)}</td></tr>`;
      }
      return `<tr data-pitch="${k}" class="${k === state.pitch ? "on" : ""} ${k === "all" ? "whole" : ""}" tabindex="0">`
        + `<td class="pitch">${col ? `<i class="dot" style="background:${col}"></i>` : ""}${esc(P.pitchName(k))}</td>`
        + `<td>${thousands(s.n)}</td><td>${pct(s.whiff)}</td><td>${pct(s.centered)}</td><td>${pct(s.linedup)}</td><td>${pct(s.ontime)}</td></tr>`;
    };
    mixTable.innerHTML = head + "<tbody>" + [["all", MIN]].concat(counts).map(row).join("") + "</tbody>";
  }
  mixTable.addEventListener("click", (ev) => {
    const tr = ev.target.closest("tr[data-pitch]");
    if (tr) go({ pitch: tr.getAttribute("data-pitch") });
  });
  mixTable.addEventListener("keydown", (ev) => {
    const tr = ev.target.closest("tr[data-pitch]");
    if (tr && (ev.key === "Enter" || ev.key === " ")) { ev.preventDefault(); go({ pitch: tr.getAttribute("data-pitch") }); }
  });

  function setStatus(text, err) { status.textContent = text; status.hidden = !text; status.classList.toggle("err", !!err); }

  // ---- state changes ----------------------------------------------------------------------------------
  // the season's players in the current role, most swings first
  function listedIn(role) { return roster.players.filter((e) => e[role] >= MIN).sort((a, b) => b[role] - a[role]); }

  function go(change) {
    state = Object.assign({}, state, change);
    if (index.seasons.indexOf(state.season) < 0) state.season = index.seasons[0];
    fillSeasons();
    fillRole();
    const seq = ++drawSeq;
    playersFile(state.season).then((r) => {
      if (seq !== drawSeq) return null;
      roster = r;
      byId = {};
      r.players.forEach((e) => { byId[e.id] = e; });
      listed = listedIn(state.role);
      if (!listed.some((e) => e.id === state.player)) state.player = listed.length ? listed[0].id : null;
      const e = byId[state.player];
      playerQ.disabled = false;
      if (!e) { setStatus(`No ${state.season} ${roleWord(state.role).toLowerCase()}s.`); results.hidden = true; return null; }
      lastPlayer[state.role] = state.player;
      showPicked(e);
      return Promise.all([shardFile(state.season, state.role, state.player), ratesFile(state.season)]).then(([shard, rates]) => {
        if (seq !== drawSeq) return null;
        const doc = shard[String(state.player)];
        if (!doc) { setStatus(`No ${state.season} swings for ${e.name}.`); results.hidden = true; return null; }
        // only the opponent hands and pitches with enough located swings to chart
        const hands = ["A", "L", "R"].filter((h) => locatedIn(doc, h, "all") >= MIN);
        if (!hands.includes(state.hand)) state.hand = "A";
        const counts = pitchCounts(doc), choices = counts.filter(([, n]) => n >= MIN);
        if (state.pitch !== "all" && !choices.some(([k]) => k === state.pitch)) state.pitch = "all";
        writeHash();
        fillHands(hands);
        fillPitches(choices);
        const idx = select(doc, state.hand, state.pitch);
        const s = summary(doc, idx);
        fillVals(s, ranks(rates, s));
        fillTable(doc, counts);
        const canDots = !!doc.xw;                 // a build that carries the bin widths (FORMAT 3)
        dotsField.hidden = !canDots;
        dotsBox.checked = canDots && state.dots;
        // the located swings; the bat mirrored when most of them came from the left side
        const xs = [], zs = [], xw = [], zw = [];
        let lefties = 0;
        idx.forEach((i) => {
          if (doc.s[i] === "L") lefties++;
          if (doc.x[i] == null || doc.z[i] == null) return;
          xs.push(doc.x[i] / 10); zs.push(doc.z[i] / 10);
          if (canDots) { xw.push(doc.xw[i] / 10); zw.push(doc.zw[i] / 10); }
        });
        shown = {
          name: e.name, season: state.season, pitch: state.pitch, vs: vsName(state.role, state.hand), xs, zs, n: s.n,
          rates: s, lefty: lefties * 2 > idx.length, role: state.role,
          dots: canDots && state.dots ? { xw, zw } : null,
          key: `${state.season}/${state.role}/${state.player}/${state.hand}/${state.pitch}`,
        };
        setStatus("");
        results.hidden = false;
        png.disabled = false;
        fig.setAttribute("aria-label", `${e.name}'s swing locations, ${P.pitchName(state.pitch)}${shown.vs ? " vs " + shown.vs : ""}, ${state.season}: `
          + `${pct(s.centered)} centered, ${pct(s.linedup)} lined up, ${pct(s.ontime)} on time over ${thousands(s.n)} swings`);
        return P.draw(fig, shown);
      });
    }).catch((err) => {
      console.error(err);
      if (seq === drawSeq) setStatus("Couldn't load the swing data. Try again in a moment.", true);
    });
  }

  // ---- the player box: xMiss's name entry. Typing ranks full-name starts, then last-name starts,
  // then anything containing it or an MLBAM id starting with it, most swings first within each ----
  let listed = [], suggested = [], active = -1, committed = false;
  function normalize(t) {
    return t.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase()
      .replace(/[^a-z0-9 ]/g, "").replace(/\s+/g, " ").trim();
  }
  function showPicked(e) {
    if (document.activeElement === playerQ && !committed) return;
    playerQ.value = e ? e.name : "";
    committed = true;
  }
  function suggestions(query) {
    const q = normalize(query);
    if (!q) return listed.slice();
    const scored = [];
    listed.forEach((e) => {
      const full = normalize(e.name), last = full.slice(full.lastIndexOf(" ") + 1);
      let score;
      if (full.indexOf(q) === 0) score = 0;
      else if (last.indexOf(q) === 0) score = 1;
      else if (full.indexOf(q) >= 0 || String(e.id).indexOf(q) === 0) score = 2;
      else return;
      scored.push([score, e]);
    });
    scored.sort((a, b) => a[0] - b[0] || b[1][state.role] - a[1][state.role]);
    return scored.map((x) => x[1]);
  }
  function handNote(e) {
    if (state.role === "b") return e.bats ? (e.bats === "S" ? "Switch" : `Bats ${e.bats}`) : "";
    return e.throws ? `${e.throws}HP` : "";
  }
  function showSuggestions() {
    suggested = suggestions(playerQ.value).slice(0, 400);
    active = -1;
    playerList.innerHTML = suggested.map((e, i) => {
      const on = e.id === state.player ? ' aria-selected="true"' : "";
      const note = [handNote(e), `${thousands(e[state.role])} swings`].filter(Boolean).join(" - ");
      return `<li role="option" data-index="${i}"${on}><span>${esc(e.name)}</span><small>${esc(note)}</small></li>`;
    }).join("");
    playerList.hidden = !suggested.length;
    playerQ.setAttribute("aria-expanded", suggested.length ? "true" : "false");
  }
  function hideSuggestions() {
    playerList.hidden = true;
    playerQ.setAttribute("aria-expanded", "false");
    suggested = []; active = -1;
  }
  function setActive(i) {
    active = i;
    [].forEach.call(playerList.children, (li, k) => li.classList.toggle("active", k === i));
    if (i >= 0) playerList.children[i].scrollIntoView({ block: "nearest" });
  }
  function startSearch() {
    if (committed) { playerQ.value = ""; committed = false; }
    showSuggestions();
  }
  function pickSuggested(e) {
    hideSuggestions();
    committed = true;
    playerQ.blur();
    go({ player: e.id, pitch: "all" });
  }
  playerQ.addEventListener("input", () => { committed = false; showSuggestions(); });
  playerQ.addEventListener("focus", startSearch);
  playerQ.addEventListener("click", () => { if (playerList.hidden) startSearch(); });
  playerQ.addEventListener("blur", () => {
    setTimeout(() => {
      hideSuggestions();
      if (!committed || !playerQ.value.trim()) { committed = false; showPicked(byId[state.player]); }
    }, 150);
  });
  playerQ.addEventListener("keydown", (ev) => {
    if (ev.key === "Escape") { hideSuggestions(); playerQ.blur(); return; }
    if (playerList.hidden) {
      if (ev.key === "ArrowDown") { ev.preventDefault(); showSuggestions(); if (suggested.length) setActive(0); }
      return;
    }
    if (ev.key === "ArrowDown") { ev.preventDefault(); setActive((active + 1) % suggested.length); }
    else if (ev.key === "ArrowUp") { ev.preventDefault(); setActive((active - 1 + suggested.length) % suggested.length); }
    else if (ev.key === "Enter") {
      ev.preventDefault();
      if (active >= 0) pickSuggested(suggested[active]);
      else if (suggested.length === 1) pickSuggested(suggested[0]);
    }
  });
  playerList.addEventListener("pointerdown", (ev) => {
    const li = ev.target.closest("li");
    if (!li) return;
    ev.preventDefault();
    pickSuggested(suggested[+li.getAttribute("data-index")]);
  });
  playerList.addEventListener("pointermove", (ev) => {
    const li = ev.target.closest("li");
    if (li) setActive(+li.getAttribute("data-index"));
  });

  // ---- Share image (shared/share-image.js): the chart at 1600 x 1600 ------------------------------------
  let sharedName = "Swing_Locations.png";
  ShareImage.image(png, () => {
    if (!shown) throw new Error("no chart");
    const s = shown;
    sharedName = [s.name.replace(/[^A-Za-z0-9]+/g, "_"), "Swing_Locations", s.season, P.pitchName(s.pitch).replace(/\s+/g, ""),
      s.vs ? `vs${s.vs}` : null, s.dots ? "swings" : null].filter(Boolean).join("_") + ".png";
    const c = document.createElement("canvas");
    return P.draw(c, s).then((cv) => new Promise((res, rej) => cv.toBlob((b) => (b ? res(b) : rej(new Error("no image"))), "image/png")));
  }, () => sharedName);

  // ---- start --------------------------------------------------------------------------------------------
  window.addEventListener("hashchange", () => {
    const h = readHash();
    if (!h || !index) return;
    const next = { season: h.season || state.season, role: h.role || state.role, player: h.player || state.player,
      hand: h.hand || "A", pitch: h.pitch || "all", dots: !!h.dots };
    if (Object.keys(next).some((k) => next[k] !== state[k])) go(next);
  });
  const hour = Math.floor(Date.now() / 3.6e6);
  fetch(`${BASE}index.json?v=${hour}`).then((r) => { if (!r.ok) throw new Error(`${r.status}`); return r.json(); }).then((ix) => {
    index = ix;
    const h = readHash() || {};
    const d = ix.default;
    const own = h.player ? {} : d;               // a linked player starts unfiltered; the default view has its own
    go({ season: h.season || d.season, role: h.role || d.role, player: h.player || d.player,
      hand: h.hand || own.hand || "A", pitch: h.pitch || own.pitch || "all", dots: !!h.dots });
  }).catch((err) => {
    console.error(err);
    setStatus("Couldn't load the swing data. Try reloading the page.", true);
  });
})();
