// Predictive Pull AIR page: a hitter's season of batted balls over his home park, each coloured by
// its Predictive Pull AIR value, with his projection (the mean value) beside it and a leaderboard.
// Data, from tools/pull_air_pred/build.py: the bucket's pull-air-pred/index.json (read at an hourly
// ?v=), <season>/players.json and <season>/b/<id % 32>.json, both at ?v=<index v>.
// The URL hash holds the state: #<season>/<player>/<side>, side A (both), L or R (switch hitters).
(function () {
  "use strict";
  // ?data=<url> swaps the bucket for a local build, on a local server only (testing a build)
  const LOCAL = /^(localhost|127\.0\.0\.1)$/.test(location.hostname);
  const LOCAL_DATA = LOCAL && new URLSearchParams(location.search).get("data");
  const BASE = (LOCAL_DATA || "https://data.blandalytics.com/") + "pull-air-pred/";
  const SHARDS = 32;
  const BOARD_MIN = 100;
  const $ = (id) => document.getElementById(id);
  const playerQ = $("playerQ"), playerList = $("playerList"), seasonSel = $("season"), status = $("status");
  const sideRow = $("sideRow"), sideBox = $("side"), results = $("results"), fig = $("fig"), vals = $("vals"), png = $("png");
  const board = $("board"), boardTable = $("boardTable"), boardMin = $("boardMin");
  const P = window.PullAirPlot;

  let index = null;
  const cache = {};
  let state = { season: null, player: null, side: "A" };
  let roster = null, byId = {}, listed = [];
  let shown = null;                              // what the chart shows now, for the share image
  let drawSeq = 0;

  // ---- helpers ------------------------------------------------------------------------------------
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  const thousands = (n) => Number(n).toLocaleString("en-US");
  const pct1 = (v) => (v == null || !isFinite(v) ? "–" : `${(v * 100).toFixed(1)}%`);
  function getJson(url) {
    if (!(url in cache)) {
      cache[url] = fetch(url).then((r) => { if (!r.ok) throw new Error(`${r.status} ${url}`); return r.json(); })
        .catch((e) => { delete cache[url]; throw e; });
    }
    return cache[url];
  }
  const v = () => `?v=${index.v}`;
  const playersFile = (season) => getJson(`${BASE}${season}/players.json${v()}`);
  const shardFile = (season, id) => getJson(`${BASE}${season}/b/${id % SHARDS}.json${v()}`);
  const SIDE_WORD = { L: "LHH", R: "RHH" };
  const batsNote = (e) => (e.bats === "S" ? "Switch" : `Bats ${e.bats}`);
  // the chart's short name: initials of the name's parts, hyphenated ones included (PCA)
  function initials(name) {
    const parts = name.split(/[\s-]+/).filter((w) => w && !/^(jr|sr|ii|iii|iv)\.?$/i.test(w));
    return parts.map((w) => w[0].toUpperCase()).join("");
  }
  function parkOf(e) {
    if (e.team && roster.parks[e.team]) {
      const [key, name] = roster.parks[e.team];
      return { key, name, note: e.team };
    }
    return { key: "generic", name: "Generic park", note: (e.teams || []).join(", ") };
  }

  // ---- URL state ------------------------------------------------------------------------------------
  function writeHash() {
    const h = `#${state.season}/${state.player}/${state.side}`;
    if (location.hash !== h) history.replaceState(null, "", location.pathname + location.search + h);
  }
  function readHash() {
    const [season, player, side] = decodeURIComponent(location.hash.slice(1)).split("/");
    if (!season) return null;
    return { season: +season || null, player: +player || null, side: /^[ALR]$/.test(side || "") ? side : null };
  }

  // ---- one hitter's balls ---------------------------------------------------------------------------
  function ballsOf(doc, side) {
    const out = [];
    let pullAir = 0;
    for (let i = 0; i < doc.x.length; i++) {
      const s = doc.s[i];
      if (side !== "A" && s !== side) continue;
      const hx = doc.x[i] / 100, hy = doc.y[i] / 100, la = doc.la[i] / 10;
      const sp = P.spray(hx, hy, s);
      if (sp > 16 && doc.a[i] === "1") pullAir++;
      out.push({ x: (hx - P.HX) * P.FT, y: (P.HY - hy) * P.FT, v: P.value(sp, la) });
    }
    const n = out.length;
    return { balls: out, n, pred: n ? out.reduce((t, b) => t + b.v, 0) / n : null, act: n ? pullAir / n : null };
  }

  // ---- controls -------------------------------------------------------------------------------------
  function fillSeasons() {
    seasonSel.innerHTML = index.seasons.map((s) => `<option value="${s}">${s}</option>`).join("");
    seasonSel.value = String(state.season);
    seasonSel.disabled = index.seasons.length < 2;
  }
  seasonSel.addEventListener("change", () => go({ season: +seasonSel.value }));
  function fillSides(e) {
    sideRow.hidden = e.bats !== "S";
    if (e.bats !== "S") return;
    const items = [["A", "Both sides"], ["L", "As LHH"], ["R", "As RHH"]];
    sideBox.innerHTML = items.map(([s, label]) => {
      const n = s === "A" ? e.n : (e.sides[s] || {}).n || 0;
      return `<button type="button" class="plpd-chip" data-side="${s}" aria-pressed="${s === state.side}"${n ? "" : " disabled"}>${esc(label)}</button>`;
    }).join("");
  }
  sideBox.addEventListener("click", (ev) => {
    const b = ev.target.closest("button[data-side]");
    if (b && !b.disabled) go({ side: b.getAttribute("data-side") });
  });

  // ---- tiles ---------------------------------------------------------------------------------------
  function tile(label, value, note, cls) {
    return `<div class="val${cls ? " " + cls : ""}"><span>${esc(label)}</span><b>${value}</b>${note ? `<i>${esc(note)}</i>` : ""}</div>`;
  }
  function fillVals(e, r, park) {
    const lg = roster.league;
    vals.innerHTML = [
      tile("Predictive Pull AIR%", pct1(r.pred), `League ${pct1(lg.value)}`),
      tile("Actual Pull AIR%", pct1(r.act), `League ${pct1(lg.actual)}`),
      tile("Batted balls", thousands(r.n), state.side === "A" ? batsNote(e) : `As ${SIDE_WORD[state.side]}`),
      tile("Park drawn", esc(park.name), park.note, "park"),
    ].join("");
  }

  function setStatus(text, err) { status.textContent = text; status.hidden = !text; status.classList.toggle("err", !!err); }

  // ---- state changes ----------------------------------------------------------------------------------
  function go(change) {
    state = Object.assign({}, state, change);
    if (index.seasons.indexOf(state.season) < 0) state.season = index.seasons[0];
    fillSeasons();
    const seq = ++drawSeq;
    playersFile(state.season).then((r) => {
      if (seq !== drawSeq) return null;
      const seasonChanged = !roster || roster.season !== r.season;
      roster = r;
      byId = {};
      r.players.forEach((e) => { byId[e.id] = e; });
      listed = r.players.slice().sort((a, b) => b.n - a.n);
      if (!byId[state.player]) state.player = index.default.season === state.season ? index.default.player : listed[0].id;
      if (!byId[state.player]) state.player = listed[0].id;
      const e = byId[state.player];
      if (e.bats !== "S" || (state.side !== "A" && !(e.sides[state.side] || {}).n)) state.side = "A";
      playerQ.disabled = false;
      showPicked(e);
      fillSides(e);
      if (seasonChanged) boardMinDefault();
      drawBoard();
      return shardFile(state.season, state.player).then((shard) => {
        if (seq !== drawSeq) return null;
        const doc = shard[String(state.player)];
        if (!doc) { setStatus(`No ${state.season} batted balls for ${e.name}.`); results.hidden = true; return null; }
        writeHash();
        const res = ballsOf(doc, state.side), park = parkOf(e);
        fillVals(e, res, park);
        shown = {
          name: e.name, short: initials(e.name), season: state.season, label: state.side === "A" ? null : `as ${SIDE_WORD[state.side]}`,
          park, balls: res.balls, pred: res.pred, league: roster.league.value, side: state.side,
        };
        setStatus("");
        results.hidden = false;
        png.disabled = false;
        fig.setAttribute("aria-label", `${e.name}'s ${state.season} batted balls${shown.label ? " " + shown.label : ""}, coloured by Predictive Pull AIR value, over ${park.name}: `
          + `Predictive Pull AIR% ${pct1(res.pred)} (league ${pct1(roster.league.value)}), actual ${pct1(res.act)} over ${thousands(res.n)} batted balls`);
        return P.draw(fig, shown);
      });
    }).catch((err) => {
      console.error(err);
      if (seq === drawSeq) setStatus("Couldn't load the batted-ball data. Try again in a moment.", true);
    });
  }

  // ---- the leaderboard: xMiss's. Every hitter with the minimum batted balls, ranked by Predictive
  // Pull AIR%; each rate coloured against the league's on the chart's scale (cyan below, white at the
  // league rate, red above, full colour 10 points away). A row opens that hitter above. ----
  let sortBy = "pred", sortAsc = false, rowShown = null;
  function boardMinDefault() { boardMin.placeholder = String(BOARD_MIN); }
  function minBalls() {
    const n = parseInt(boardMin.value, 10);
    return isFinite(n) && n >= 0 ? n : BOARD_MIN;
  }
  const lastName = (name) => name.replace(/\s+(Jr\.|Sr\.|II|III|IV)$/, "").split(" ").slice(-1)[0].toLowerCase();
  const teamText = (e) => (e.team || (e.teams ? `${e.teams.length} Tms` : ""));
  function sortKey(e, col) {
    if (col === "who") return lastName(e.name) + " " + e.name;
    if (col === "tm") return teamText(e);
    return e[col];
  }
  function rateCell(v, lg, cls) {
    const c = P.colorAt(0.5 + 0.5 * Math.max(-1, Math.min(1, (v - lg) / 0.1)));
    return `<td class="x ${cls || ""}" style="color:${c}">${pct1(v)}</td>`;
  }
  function drawBoard() {
    if (!roster) return;
    const min = minBalls();
    const rows = roster.players.filter((e) => e.n >= min);
    if (!rows.length) {
      boardTable.innerHTML = `<tbody><tr><td class="none">No ${state.season} hitters with ${thousands(min)}+ batted balls.</td></tr></tbody>`;
      board.hidden = false;
      return;
    }
    const rank = new Map(rows.slice().sort((a, b) => b.pred - a.pred).map((e, i) => [e.id, i + 1]));
    const list = rows.map((e, i) => ({ e, i, k: sortKey(e, sortBy) })).sort((a, b) => {
      const c = typeof a.k === "string" ? a.k.localeCompare(b.k) : a.k - b.k;
      return (sortAsc ? c : -c) || a.i - b.i;
    }).map((x) => x.e);
    const head = (col, label, cls, title) => {
      const sort = sortBy === col ? (sortAsc ? "ascending" : "descending") : "none";
      return `<th scope="col" class="${cls || ""}" aria-sort="${sort}"${title ? ` title="${esc(title)}"` : ""}>`
        + `<button type="button" data-sort="${col}">${label}</button></th>`;
    };
    const thead = "<thead><tr><th scope=\"col\" class=\"rk\">#</th>" + head("who", "Hitter", "who") + head("tm", "Team")
      + head("n", "BBE", "", "Batted balls")
      + head("pred", "Pred. Pull AIR%", "first", "Predictive Pull AIR%: the mean value of his batted balls")
      + head("act", "Pull AIR%", "", "Actual Pull AIR%: pulled line drives, fly balls and popups per batted ball")
      + "</tr></thead>";
    const lg = roster.league;
    const body = list.map((e) =>
      `<tr data-id="${e.id}"${e.id === state.player ? ' class="on"' : ""}>`
      + `<td class="rk">${rank.get(e.id)}</td>`
      + `<td class="who"><a href="#${state.season}/${e.id}/A" data-id="${e.id}">${esc(e.name)}</a><span class="meta">${esc(e.bats)}</span></td>`
      + `<td class="tm"${e.teams ? ` title="${esc(e.teams.join(", "))}"` : ""}>${esc(teamText(e))}</td>`
      + `<td>${thousands(e.n)}</td>`
      + rateCell(e.pred, lg.value, "first") + rateCell(e.act, lg.actual)
      + "</tr>").join("");
    const wrap = boardTable.parentNode, top = wrap.scrollTop, left = wrap.scrollLeft;
    boardTable.innerHTML = thead + "<tbody>" + body + "</tbody>";
    wrap.scrollTop = top; wrap.scrollLeft = left;
    board.hidden = false;
    rowShown = null;
    markBoardRow();
  }
  // the hitter on show: his row marked, and scrolled into the table's own box (never the page)
  function markBoardRow() {
    const tr = boardTable.querySelector("tbody tr.on"), wrap = boardTable.parentNode;
    if (!tr || rowShown === state.player || !boardTable.tHead) return;
    rowShown = state.player;
    const headH = boardTable.tHead.offsetHeight, top = tr.offsetTop, bottom = top + tr.offsetHeight;
    if (top - headH < wrap.scrollTop) wrap.scrollTop = top - headH;
    else if (bottom > wrap.scrollTop + wrap.clientHeight) wrap.scrollTop = bottom - wrap.clientHeight;
  }
  boardTable.addEventListener("click", (ev) => {
    const b = ev.target.closest("button[data-sort]");
    if (b) {
      const col = b.getAttribute("data-sort");
      if (sortBy === col) sortAsc = !sortAsc;
      else { sortBy = col; sortAsc = col === "who" || col === "tm"; }   // names A-Z, numbers highest first
      drawBoard();
      return;
    }
    // a plain click anywhere in a row opens that hitter above; with a modifier the name's link opens
    // a new tab as usual, and a drag that selects text isn't a click
    const tr = ev.target.closest("tbody tr[data-id]");
    if (!tr || ev.button !== 0 || ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.altKey) return;
    if (!ev.target.closest("a[data-id]") && String(window.getSelection && window.getSelection()).trim()) return;
    ev.preventDefault();
    go({ player: +tr.getAttribute("data-id"), side: "A" });
    const r = results.getBoundingClientRect();
    if (Math.min(r.bottom, window.innerHeight) - Math.max(r.top, 0) < r.height / 2) results.scrollIntoView({ behavior: "smooth" });
  });
  let minTimer = null;
  boardMin.addEventListener("input", () => { clearTimeout(minTimer); minTimer = setTimeout(drawBoard, 250); });

  // ---- the Hitter box: Swing Locations' name entry. Typing ranks full-name starts, then last-name
  // starts, then anything containing it or an MLBAM id starting with it, most batted balls first
  // within each ----
  let suggested = [], active = -1, committed = false;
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
    scored.sort((a, b) => a[0] - b[0] || b[1].n - a[1].n);
    return scored.map((x) => x[1]);
  }
  function showSuggestions() {
    suggested = suggestions(playerQ.value).slice(0, 400);
    active = -1;
    playerList.innerHTML = suggested.map((e, i) => {
      const on = e.id === state.player ? ' aria-selected="true"' : "";
      const note = [batsNote(e), teamText(e), `${thousands(e.n)} BBE`].filter(Boolean).join(" - ");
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
    go({ player: e.id, side: "A" });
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
  let sharedName = "Predictive_Pull_AIR.png";
  ShareImage.image(png, () => {
    if (!shown) throw new Error("no chart");
    const s = shown;
    sharedName = [s.name.replace(/[^A-Za-z0-9]+/g, "_"), "Predictive_Pull_AIR", s.season,
      s.side === "A" ? null : `as${SIDE_WORD[s.side]}`].filter(Boolean).join("_") + ".png";
    const c = document.createElement("canvas");
    return P.draw(c, s).then((cv) => new Promise((res, rej) => cv.toBlob((b) => (b ? res(b) : rej(new Error("no image"))), "image/png")));
  }, () => sharedName);

  // ---- start --------------------------------------------------------------------------------------------
  window.addEventListener("hashchange", () => {
    const h = readHash();
    if (!h || !index) return;
    const next = { season: h.season || state.season, player: h.player || state.player, side: h.side || "A" };
    if (Object.keys(next).some((k) => next[k] !== state[k])) go(next);
  });
  const hour = Math.floor(Date.now() / 3.6e6);
  fetch(`${BASE}index.json?v=${hour}`).then((r) => { if (!r.ok) throw new Error(`${r.status}`); return r.json(); }).then((ix) => {
    index = ix;
    const h = readHash() || {};
    const d = ix.default;
    go({ season: h.season || d.season, player: h.player || d.player, side: h.side || "A" });
  }).catch((err) => {
    console.error(err);
    setStatus("Couldn't load the batted-ball data. Try reloading the page.", true);
  });
})();
