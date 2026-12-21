// Best ball: auction values for leagues where no one sets a lineup, with no free agents and no
// trades, and the platform plays each roster's best lineup after each week, with hindsight
// (best-ball-valuation-ste.md, the points procedure, Tasks 2 to 6).
//
// A best lineup takes a roster's S highest weekly scores, so a player is worth what he adds over
// θ, the S-th highest score of his teammates in his slot group:
//
//   v_i = E[max(X_i, θ)] − E[max(X_r, θ)]          r: the best undrafted player
//   E[max(X, θ)] = m_θ + max(d, 0) + s·ψ(z)          d = μ − m_θ, s = √(σ² + s_θ²), z = d / s
//
// max(d, 0) is what he gives a lineup set before the week; s·ψ(z) is the best-ball premium: the
// bench replaces his bad weeks and his good ones count, so at the same season projection a player
// whose weekly score swings more is worth more. Over a season V_i = W·v_i, in points above
// replacement. The typical teams are a snake draft of each side's drafted pool (Task 3); θ's mean
// and SD come from normal draws of the other players on the team (Task 4); the pool is valued again
// until it stops changing (Task 5); and one dollar pool pays every roster spot, bench included, at
// one price per point across hitters and pitchers (Task 6), so the values set the hitter split.
//
// Each player's weekly mean is his season points ÷ W. His weekly SD is method A, from his own
// projected line: a plate appearance's (batter faced's) outcomes and their points, his games or
// starts in a week, and his time on the injured list (weekly-sd notes below). The calculator's
// position replacement levels move each player's weekly mean by his position's premium, so one
// generic slot group per side stands in for the lineup's positions (the doc's simulation had one
// generic hitter group and no relievers: both are this module's assumptions). No DOM here; calc.js
// comes in as an argument (C), as in risk.js.

export const SEASON_GAMES = 162;
// Doc Task 2, method A: a team plays 5, 6 or 7 games in a week (0.10, 0.57, 0.33): the variance of
// its games in a 26-week season; and a 5-man rotation with 6% skipped turns gives an SP 0, 1 or 2
// starts (4%, 74%, 22%): 1.17 starts a week over 26 weeks, variance 0.23
const TEAM_GAMES_VAR = 0.38, ROTATION_STARTS = 1.17 * 26, ROTATION_VAR = 0.23;
// Assumptions of this module, not the doc's (the projections have no game logs): the spread of a
// hitter's PA in a game, of an SP's (RP's) batters faced in an outing as a share of their mean, a
// reliever's appearances in a week against a Poisson count, and earned runs' clustering (the
// variance of non-HR earned runs over their mean)
const PA_GAME_VAR = 0.5, BF_CV = { SP: 0.18, RP: 0.3 }, RP_APPS_DISPERSION = 0.5, ER_DISPERSION = 2;
export const DRAWS = 4000, PASSES = 6, EXTRA = 25, LAST_SPOT_TEAMS = 4;

// ---- the normal formula (doc 2.2) ---------------------------------------------------------------

const INV_SQRT_2PI = 1 / Math.sqrt(2 * Math.PI);
const pdf = (z) => INV_SQRT_2PI * Math.exp(-0.5 * z * z);
/** ψ(z) = φ(z) − |z|·Φ(−|z|): the best-ball premium factor */
export const psi = (C, z) => { const a = Math.abs(z); return pdf(a) - a * C.normCdf(-a); };
/** E[max(X, θ)] for normal X and θ, split into its static part and the premium */
export function eMax(C, mu, sd, mTheta, sTheta) {
  const s = Math.sqrt(Math.max(sd * sd + sTheta * sTheta, 1e-12));
  const d = mu - mTheta;
  const swing = s * psi(C, d / s);
  return { total: mTheta + Math.max(d, 0) + swing, stat: Math.max(d, 0), swing };
}

// A seeded generator, so the same league gets the same values on every load (mulberry32, and
// normal pairs by Box-Muller)
function rng(seed) {
  let a = seed >>> 0, spare = null;
  const u = () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return () => {
    if (spare !== null) { const v = spare; spare = null; return v; }
    const r = Math.sqrt(-2 * Math.log(1 - u())), th = 2 * Math.PI * u();
    spare = r * Math.sin(th);
    return r * Math.cos(th);
  };
}

// ---- Task 2: each player's weekly mean and SD -------------------------------------------------------

const col = (T, c) => (T.data[c] ? T.data[c] : null);
const at = (T, c, i) => { const v = T.data[c] ? T.data[c][i] : NaN; return Number.isFinite(v) ? v : 0; };

/**
 * The weekly mean (season points ÷ W) and SD of every row of a side (method A). With m_u and s_u a
 * game's (start's, appearance's) points and their SD, n̄ and Var(n) his games in an active week,
 * and p his share of the season off the injured list:
 *   σ = √(p·v_a + p(1 − p)·m_a²),  m_a = n̄·m_u,  v_a = n̄·s_u² + Var(n)·m_u²
 * A hitter plays a share q of his team's games: n̄ = g·q, Var(n) = g·q(1 − q) + 0.38·q² (g games a
 * week); an SP takes a share q of his rotation turns, the same way; a reliever's appearances
 * spread at half a Poisson count's. s_u² comes from his line: a PA's outcomes (1B, 2B, 3B, HR, BB,
 * HBP, K, SF, other outs) with their points, times his PA in a game, plus the spread of that PA
 * count, plus runs, RBI (beyond his homers'), steals and caught stealing as counts. A pitcher's
 * batters faced (K, other outs, BB, HBP, non-HR hits, HR) the same way, earned runs beyond homers
 * as a clustered count, and wins, losses, quality starts, saves, holds and blown saves as each
 * outing's yes-or-no. The points of a stat outside these (G, GS) count in the mean only.
 */
export function weeklyMoments(T, side, points, weeks) {
  const w = Object.fromEntries(points);
  const wt = (c) => w[c] ?? 0;
  const n = T.n, mu = new Array(n), sd = new Array(n), pts = new Array(n).fill(0);
  for (const [c, v] of points) if (col(T, c)) for (let i = 0; i < n; i++) pts[i] += at(T, c, i) * v;
  const ilCol = side === "h" ? "PA_IL" : "IP_IL", volCol = side === "h" ? "PA" : "IP";
  for (let i = 0; i < n; i++) {
    mu[i] = pts[i] / weeks;
    const vol = at(T, volCol, i), il = Math.max(0, at(T, ilCol, i));
    const p = vol > 0 ? vol / (vol + il) : 1;
    const moments = side === "h" ? hitterGame(T, i, wt) : pitcherOuting(T, i, wt);
    if (!moments || !(vol > 0)) { sd[i] = 0; continue; }
    const { units, s2, kind } = moments;
    const healthy = units / p;
    let nBar, nVar;
    if (kind === "RP") {
      nBar = healthy / weeks;
      nVar = RP_APPS_DISPERSION * nBar;
    } else {
      const full = kind === "SP" ? ROTATION_STARTS : SEASON_GAMES, base = kind === "SP" ? ROTATION_VAR : TEAM_GAMES_VAR;
      const g = full / weeks, q = Math.min(1, healthy / full);
      nBar = g * q;
      nVar = g * q * (1 - q) + base * (26 / weeks) * q * q;
    }
    // a game's points, so that p·n̄·m_u·W is his season's (exactly units ÷ games when he plays a share)
    const mU = pts[i] / (p * nBar * weeks);
    const mA = nBar * mU, vA = nBar * s2 + nVar * mU * mU;
    sd[i] = Math.sqrt(Math.max(0, p * vA + p * (1 - p) * mA * mA));
  }
  return { mu, sd, points: pts };
}

// a multinomial's mean and variance: outcomes [count, points]
function outcomes(list) {
  const total = list.reduce((a, [c]) => a + Math.max(0, c), 0);
  if (!(total > 0)) return { m: 0, v: 0, total: 0 };
  let m = 0, m2 = 0;
  for (const [c, v] of list) { const p = Math.max(0, c) / total; m += p * v; m2 += p * v * v; }
  return { m, v: Math.max(0, m2 - m * m), total };
}

function hitterGame(T, i, wt) {
  const G = at(T, "G", i), PA = at(T, "PA", i);
  if (!(G > 0) || !(PA > 0)) return null;
  const AB = at(T, "AB", i), H = at(T, "H", i), HR = at(T, "HR", i), K = at(T, "K", i);
  const d2 = at(T, "2B", i), d3 = at(T, "3B", i);
  const s1 = T.data["1B"] ? at(T, "1B", i) : H - d2 - d3 - HR;
  const base = wt("AB") + wt("PA"), hit = base + wt("H");
  const pa = outcomes([
    [s1, hit + wt("1B")], [d2, hit + wt("2B")], [d3, hit + wt("3B")],
    [HR, hit + wt("HR") + wt("R") + wt("RBI")],   // a homer is his own run and RBI too
    [at(T, "BB", i), wt("BB") + wt("PA")], [at(T, "HBP", i), wt("HBP") + wt("PA")],
    [K, base + wt("K")], [at(T, "SF", i), wt("SF") + wt("PA")], [Math.max(0, AB - H - K), base],
  ]);
  const a = PA / G;
  let extra = 0;
  for (const [c, count] of [["R", at(T, "R", i) - HR], ["RBI", at(T, "RBI", i) - HR], ["SB", at(T, "SB", i)], ["CS", at(T, "CS", i)]]) {
    extra += wt(c) ** 2 * Math.max(0, count) / G;
  }
  return { units: G, kind: "H", s2: a * pa.v + PA_GAME_VAR * pa.m * pa.m + extra };
}

function pitcherOuting(T, i, wt) {
  const G = at(T, "G", i), GS = at(T, "GS", i), IP = at(T, "IP", i);
  if (!(G > 0) || !(IP > 0)) return null;
  const kind = GS / G >= 0.5 ? "SP" : "RP";
  const units = kind === "SP" ? GS : G;
  const K = at(T, "K", i), HR = at(T, "HR", i), out = wt("IP") / 3, bf = wt("TBF");
  const per = outcomes([
    [K, wt("K") + out + bf], [Math.max(0, 3 * IP - K), out + bf],
    [at(T, "BB", i), wt("BB") + bf], [at(T, "HBP", i), wt("HBP") + bf],
    [Math.max(0, at(T, "H", i) - HR), wt("H") + bf],
    [HR, wt("H") + wt("HR") + wt("ER") + bf],   // a homer's own earned run
  ]);
  const b = (T.data.TBF ? at(T, "TBF", i) : per.total) / units;
  let s2 = b * per.v + (BF_CV[kind] * b) ** 2 * per.m * per.m;
  s2 += ER_DISPERSION * wt("ER") ** 2 * Math.max(0, at(T, "ER", i) - HR) / units;
  const prob = (c) => Math.min(1, Math.max(0, at(T, c, i)) / units);
  for (const c of ["W", "L", "QS", "SV", "HD", "BS"]) { const q = prob(c); s2 += wt(c) ** 2 * q * (1 - q); }
  s2 -= 2 * wt("W") * wt("L") * prob("W") * prob("L");   // one outing can't be both
  return { units, kind, s2: Math.max(0, s2) };
}

// ---- Tasks 3 to 5: the typical teams, θ and the values ------------------------------------------------

/** Task 3: N teams in snake order from the first `size` of `order`; teams hold row indices */
export function snake(order, N, size) {
  const teams = Array.from({ length: N }, () => []);
  for (let k = 0; k < size; k++) {
    const rnd = Math.floor(k / N), pos = k % N;
    teams[rnd % 2 === 0 ? pos : N - 1 - pos].push(order[k]);
  }
  return teams;
}

/**
 * Task 4, step 2, for every player on a team at once: θ's mean and SD when he's left out (the S-th
 * highest of the others), from `draws` normal draws of the whole team. Leaving out a player among
 * a draw's top S makes θ its (S+1)-th highest score; otherwise its S-th. Also the same for the
 * team's last player (the extra players' last roster spot) as thetaLast
 */
export function teamTheta(team, mu, sd, S, draws, gauss) {
  const R = team.length, sum = new Array(R).fill(0), sq = new Array(R).fill(0);
  if (R - 1 < S) return team.map(() => ({ m: 0, s: 0 }));
  const x = new Array(R), sorted = new Array(R);
  for (let d = 0; d < draws; d++) {
    for (let j = 0; j < R; j++) { x[j] = mu[team[j]] + sd[team[j]] * gauss(); sorted[j] = x[j]; }
    sorted.sort((a, b) => b - a);
    const vS = sorted[S - 1], vS1 = sorted[S];
    for (let j = 0; j < R; j++) { const th = x[j] >= vS ? vS1 : vS; sum[j] += th; sq[j] += th * th; }
  }
  return team.map((_, j) => {
    const m = sum[j] / draws;
    return { m, s: Math.sqrt(Math.max(0, sq[j] / draws - m * m)) };
  });
}

/**
 * The weekly SD typical of a weekly mean: the fit of log(SD) on log(mean) over the drafted pool
 * (method B's line, here on the method A SDs). A player at or under 0 points a week keeps his own
 */
export function typicalSd(mu, sd, pool) {
  const pts = pool.filter((i) => mu[i] > 0 && sd[i] > 0).map((i) => [Math.log(mu[i]), Math.log(sd[i])]);
  if (pts.length < 3) return (i) => sd[i];
  const mx = pts.reduce((a, [x]) => a + x, 0) / pts.length, my = pts.reduce((a, [, y]) => a + y, 0) / pts.length;
  let sxy = 0, sxx = 0;
  for (const [x, y] of pts) { sxy += (x - mx) * (y - my); sxx += (x - mx) ** 2; }
  const b = sxx > 0 ? sxy / sxx : 0, a = my - b * mx;
  return (i) => (mu[i] > 0 && sd[i] > 0 ? Math.exp(a + b * Math.log(mu[i])) : sd[i]);
}

/**
 * Tasks 3 to 5 for one side: V (season points above replacement) for the drafted pool and the
 * players around it, with what his weekly swings add (swing: his SD's worth over a typical one). mu, sd: weekly; size: the side's drafted
 * players (N teams × R); S: its lineup slots. Starts from `start` (season points, position-adjusted)
 */
export function sideValues(C, { mu, sd, valid, start, N, size, S, weeks, seed }) {
  const n = mu.length;
  const ids = [];
  for (let i = 0; i < n; i++) if (valid[i]) ids.push(i);
  let order = ids.slice().sort((a, b) => start[b] - start[a] || a - b);
  size = Math.min(size, Math.max(0, order.length - 1));
  const history = [];
  let stable = false, passes = 0, last = null;
  const pass = (order) => {
    const gauss = rng(seed);
    const teams = snake(order, N, size);
    const r = order[size];
    const V = new Array(n).fill(NaN), swing = new Array(n).fill(NaN), theta = new Array(n).fill(null);
    const typical = typicalSd(mu, sd, order.slice(0, size));
    // swing: what his own weekly SD is worth over the SD typical of his weekly mean, at his θ
    const value = (i, th) => {
      const a = eMax(C, mu[i], sd[i], th.m, th.s).total, b = eMax(C, mu[r], sd[r], th.m, th.s).total;
      return { V: weeks * (a - b), swing: weeks * (a - eMax(C, mu[i], typical(i), th.m, th.s).total) };
    };
    const lastSpot = [];
    teams.forEach((team, t) => {
      const th = teamTheta(team, mu, sd, S, DRAWS, gauss);
      team.forEach((i, j) => { const v = value(i, th[j]); V[i] = v.V; swing[i] = v.swing; theta[i] = th[j]; });
      if (t < LAST_SPOT_TEAMS) lastSpot.push(th[team.length - 1]);
    });
    // everyone outside the pool: his value in a team's last roster spot, the mean of four teams
    for (let k = size; k < order.length; k++) {
      const i = order[k];
      const vs = lastSpot.map((th) => value(i, th));
      V[i] = vs.reduce((a, v) => a + v.V, 0) / vs.length;
      swing[i] = vs.reduce((a, v) => a + v.swing, 0) / vs.length;
    }
    V[r] = 0;
    return { V, swing, theta, r, teams };
  };
  for (passes = 1; passes <= PASSES; passes++) {
    last = pass(order);
    history.push(last);
    // the next order: the pool and the first 25 outside it can move (Task 4, step 5)
    const movable = order.slice(0, size + 1 + EXTRA);
    const next = movable.slice().sort((a, b) => last.V[b] - last.V[a] || a - b).concat(order.slice(size + 1 + EXTRA));
    const inPool = new Set(order.slice(0, size));
    stable = next.slice(0, size).every((i) => inPool.has(i));
    order = next;
    if (stable) break;
  }
  passes = Math.min(passes, PASSES);
  if (!stable) {
    // Task 5, step 4: the mean of the last two passes, and the pool those values make
    const [a, b] = history.slice(-2);
    const mean = (x, y) => x.map((v, i) => (Number.isFinite(v) && Number.isFinite(y[i]) ? (v + y[i]) / 2 : Number.isFinite(v) ? v : y[i]));
    last = { ...b, V: mean(a.V, b.V), swing: mean(a.swing, b.swing) };
    order = ids.slice().sort((x, y) => (last.V[y] ?? -Infinity) - (last.V[x] ?? -Infinity) || x - y);
  }
  const drafted = new Array(n).fill(false);
  order.slice(0, size).forEach((i) => { drafted[i] = true; });
  return { V: last.V, swing: last.swing, theta: last.theta, teams: last.teams, drafted, replacement: last.r, passes, stable, size };
}

// ---- the league -------------------------------------------------------------------------------------

/**
 * Price a best-ball points league. s: the page's settings (calc.js's auctionValues), with weeks.
 * The calculator prices the league first, as daily lineups with no playing-time fill, a straight
 * dollar line and the whole bench drafted: its drafted pool sets each side's size (N × R), its
 * position replacement levels shift each player's weekly mean, and its value breakdown is kept, with
 * best ball's parts added so it still sums to his dollars. std: the research's STD comparison, the same
 * league with the bench at the min bid. Returns calc.js's result with each player's value, drafted flag
 * and slot replaced by best ball's, his std dollars and his weekly mean and SD.
 */
export function bestBallValues(C, H, P, s) {
  const weeks = s.weeks;
  const base = { ...s, lock: "daily", fillPT: false, curve: 1, minimizeBench: false, hitterShare: null, twoWay: "split", debug: true };
  const std = C.auctionValues(H, P, base);
  // the comparison: the research's STD, the calculator with starters priced and the bench at the min bid
  const ref = C.auctionValues(H, P, { ...base, minimizeBench: true, debug: false });
  const refValue = new Map(ref.players.map((p) => [p.type + p.row, p.value]));
  const N = s.teams, dbg = std.debug;
  const hPoints = s.hitterPoints.filter(([c]) => c), pPoints = s.pitcherPoints.filter(([c]) => c);
  const sides = {};
  for (const [key, T, pts, slots] of [["h", H, hPoints, s.hitters], ["p", P, pPoints, s.pitchers]]) {
    const side = dbg[key], pricing = dbg.pricing[key];
    const wk = weeklyMoments(T, key, pts, weeks);
    // a position's premium over the side's deepest one, in season points, on his weekly mean
    const levelOf = new Map(side.byPos.levels.map((l) => [l.slot, l.level]));
    const shift = side.byPos.valuedAt.map((t) => (t === null ? 0 : side.deepLevel - levelOf.get(t)));
    const start = wk.points.map((v, i) => v + shift[i]);
    const mu = wk.mu.map((m, i) => m + shift[i] / weeks);
    const valid = side.sgpar.map((v) => Number.isFinite(v));
    const size = pricing.slot.filter((t) => t !== null).length;
    sides[key] = { T, wk, mu, shift, slots, ...sideValues(C, { mu, sd: wk.sd, valid, start, N, size, S: slots, weeks, seed: key === "h" ? 1 : 2 }) };
  }

  // Task 6: one pool for every roster spot, bench included, at one price per point
  const spots = s.hitters + s.pitchers + s.bench;
  const M = N * s.budget - N * spots * s.minBid;
  let sumPos = 0, sumH = 0;
  for (const key of ["h", "p"]) {
    const sd = sides[key];
    sd.V.forEach((v, i) => { if (sd.drafted[i] && v > 0) { sumPos += v; if (key === "h") sumH += v; } });
  }
  const D = sumPos > 0 ? M / sumPos : 0;
  const share = sumPos > 0 ? sumH / sumPos : 0.5;
  const dollarsOf = (sd, i) => {
    const v = sd.V[i];
    if (!Number.isFinite(v)) return NaN;
    return sd.drafted[i] ? s.minBid + Math.max(v, 0) * D : Math.min(s.minBid + v * D, s.minBid - 0.01);
  };

  const cv = { h: [], p: [] };
  for (const p of std.players) {
    const sd = sides[p.type], i = p.row;
    const value = dollarsOf(sd, i);
    const swing$ = sd.drafted[i] && sd.V[i] > 0 ? sd.swing[i] * D : 0;
    const stdValue = p.value, stdSlot = p.slot;
    p.std = { value: refValue.get(p.type + i) ?? NaN, drafted: p.drafted, slot: stdSlot };
    p.bestBall = {
      mu: sd.wk.mu[i], sd: sd.wk.sd[i], cv: sd.wk.mu[i] > 0 ? sd.wk.sd[i] / sd.wk.mu[i] : NaN, V: sd.V[i], swing: swing$,
      theta: sd.theta[i], shift: sd.shift[i] / weeks,
    };
    p.value = value;
    p.sgpar = sd.V[i];
    p.drafted = sd.drafted[i];
    p.slot = p.drafted ? stdSlot ?? "BN" : null;
    if (p.breakdown && Number.isFinite(value)) {
      const roster = value - stdValue - swing$;
      p.breakdown = { ...p.breakdown, bestBall: roster, swing: swing$ };
    }
    if (p.drafted && p.bestBall.mu > 0) cv[p.type].push(p.bestBall.cv);
  }
  std.players.sort((a, b) => (Number.isNaN(a.value) ? 1 : Number.isNaN(b.value) ? -1 : b.value - a.value));
  rankDescending(std.players);
  std.positions = std.positions.map((x) => ({ ...x, premium: (x.premium / (std.perSGP[x.side] || 1)) * D }));
  const range = (v) => {
    const a = v.slice().sort((x, y) => x - y);
    return a.length ? { lo: a[Math.floor(0.1 * (a.length - 1))], median: a[Math.floor(0.5 * (a.length - 1))], hi: a[Math.floor(0.9 * (a.length - 1))] } : null;
  };
  const warnings = [];
  for (const key of ["h", "p"]) {
    if (!sides[key].stable) warnings.push(`The best-ball ${key === "h" ? "hitter" : "pitcher"} pool didn't settle in ${PASSES} passes; these use the mean of the last two.`);
  }
  std.split = { hitters: share, pitchers: 1 - share };
  std.hitterShare = share;
  std.perSGP = { h: D, p: D };
  std.curve = 1;
  std.lock = null;
  std.bestBall = {
    weeks, perPoint: D, share, cv: { h: range(cv.h), p: range(cv.p) },
    passes: { h: sides.h.passes, p: sides.p.passes }, stable: { h: sides.h.stable, p: sides.p.stable },
    depth: { h: sides.h.size / N, p: sides.p.size / N }, warnings,
    // the workings, for the checks
    ...(s.debug ? { sides } : {}),
  };
  delete std.debug;
  return std;
}

// pandas' rank(ascending=False), as calc.js ranks its players
function rankDescending(sorted) {
  let i = 0;
  while (i < sorted.length) {
    if (Number.isNaN(sorted[i].value)) { sorted[i++].rank = NaN; continue; }
    let j = i;
    while (j + 1 < sorted.length && sorted[j + 1].value === sorted[i].value) j++;
    for (let k = i; k <= j; k++) sorted[k].rank = (i + j) / 2 + 1;
    i = j + 1;
  }
}
