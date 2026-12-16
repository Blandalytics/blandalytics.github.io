// Checks of what the playing-time fill replaces: a player's injured-list time (PA_IL, IP_IL) times
// the share filled where the file has it, in the values, under Roster impact and in the risk files'
// units; all the time short of his role's full season where it doesn't; and nothing with the fill off.
//
//   node fill_checks.mjs hitters.csv pitchers.csv [hitters_risk.bin pitchers_risk.bin]
import { readFileSync } from "node:fs";
import * as C from "../../auction-calculator/calc.js";
import * as R from "../../auction-calculator/risk.js";

const [hcsv, pcsv, hbin, pbin] = process.argv.slice(2);
const raw = { h: C.readProjections(readFileSync(hcsv, "utf8")), p: C.readProjections(readFileSync(pcsv, "utf8")) };
let fails = 0;
const check = (ok, text) => { if (!ok) fails++; console.log(`${ok ? "ok  " : "FAIL"} ${text}`); };
const VOL = { h: "PA", p: "IP" };
const without = (T, ...cols) => ({ ...T, columns: T.columns.filter((c) => !cols.includes(c)), data: Object.fromEntries(Object.entries(T.data).filter(([c]) => !cols.includes(c))) });
const base = { slots: { C: 1, "1B": 1, "2B": 1, "3B": 1, SS: 1, OF: 3, UT: 2 }, pitcherSlots: { SP: 2, RP: 2, P: 4 }, hitters: 10, pitchers: 8,
  bench: 5, minimizeBench: true, style: "Categories", format: "roto", weeks: 23, teams: 12, minBid: 1, budget: 260, span: 3, curve: 1.05, hitterShare: 0.65,
  hitterCats: C.DEFAULT_HITTER_CATS, pitcherCats: C.DEFAULT_PITCHER_CATS, pool: "All", includeFa: true, debug: true };
const H = C.prepHitters(raw.h, "All", true), P = C.prepPitchers(raw.p, "All", true);
const value = (r) => r.players.map((p) => p.value);

// The time filled, read back from each side's fill, against the rule
const worst = (T, side, d, time) => {
  let w = 0;
  d.fill.forEach((f, k) => f.forEach((v, i) => { w = Math.max(w, Math.abs(v - time(i, d.targets[d.roles[i]].target) * d.unit[d.roles[i]][k])); }));
  return w;
};
for (const side of ["h", "p"]) {
  const T = side === "h" ? H : P, il = T.data[C.IL_COLS[side]], vol = T.data[VOL[side]];
  check(C.hasIL(T, side), `${C.IL_COLS[side]} is in the file`);
  if (!C.hasIL(T, side)) continue;
  for (const share of [1, 0.5]) {
    const r = C.auctionValues(H, P, { ...base, fillPT: true, fillShare: share });
    check(r.fillTime[side] === "il" && worst(T, side, r.debug[side], (i) => share * il[i]) < 1e-9, `${side}: the values fill ${share} × ${C.IL_COLS[side]}`);
    let w = 0;
    for (const p of r.players) if (p.type === side && p.full) w = Math.max(w, Math.abs(p.full[VOL[side]] - p.stats[VOL[side]] - share * il[p.row]));
    check(w < 1e-9, `${side}: Roster impact adds ${share} × ${C.IL_COLS[side]}`);
  }
  // without the column: up to the role's full season, on that side alone
  const bare = without(T, C.IL_COLS[side]), r = C.auctionValues(side === "h" ? bare : H, side === "p" ? bare : P, { ...base, fillPT: true });
  const other = side === "h" ? "p" : "h";
  check(r.fillTime[side] === "season" && r.fillTime[other] === "il" && worst(bare, side, r.debug[side], (i, full) => Math.max(0, full - (vol[i] || 0))) < 1e-9,
    `${side}: without the column, the fill is up to his role's full season`);
}
{
  const off = { ...base, fillPT: false }, a = value(C.auctionValues(H, P, off)), b = value(C.auctionValues(without(H, "PA_IL"), without(P, "IP_IL"), off));
  check(a.every((v, i) => Object.is(v, b[i])), "fill off: the columns change nothing");
}
if (hbin && pbin) {
  for (const [side, path] of [["h", hbin], ["p", pbin]]) {
    const f = R.parseRiskFile(readFileSync(path)), T = side === "h" ? H : P, col = C.IL_COLS[side], x = f.stats[col];
    check(!!x, `${side}: the draws have ${col}`);
    if (!x) continue;
    const row = new Map(T.data.MLBAMID.map((id, i) => [id, i]));
    let d = 0, c = 0;
    f.ids.forEach((id, m) => { if (!row.has(id)) return; c += T.data[col][row.get(id)]; for (let n = 0; n < f.draws; n++) d += x[m * f.draws + n] / f.draws; });
    check(d / c > 0.5 && d / c < 2, `${side}: the draws' mean ${col} is ${(d / c).toFixed(2)} × the file's (the same unit)`);
  }
}
console.log(fails ? `FAIL: ${fails} failing` : "OK");
process.exit(fails ? 1 : 0);
