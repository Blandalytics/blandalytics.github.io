// LiveCards (src/cards/live.js) on one real game against an in-memory bucket: the cards a
// game in progress gets, nothing rebuilt when nothing has moved, a rebuild when only the
// box score has, the final pass (which comes at "Game Over"), and the index the picker
// reads. Uses a folder from tools/pitcher_card/parity.py:
//
//   node tools/live/test/live_cards.mjs /tmp/parity [gamePk]
import { readFileSync, readdirSync, statSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { build } from "../src/cards/build.js";
import { loadBundle } from "../src/cards/bundle.js";
import { gameRows } from "../src/cards/feed.js";
import { heightFeet } from "../src/cards/groups.js";
import { INDEX, LiveCards } from "../src/cards/live.js";
import { score } from "../src/cards/scorer.js";

const dir = process.argv[2];
const pk = process.argv[3] ?? readdirSync(dir).find((f) => statSync(`${dir}/${f}`).isDirectory());
const read = (f) => JSON.parse(readFileSync(`${dir}/${pk}/${f}`));
const full = JSON.parse(gunzipSync(readFileSync(`${dir}/${pk}/feed.json.gz`)));
const [arms, packs] = [read("arms.json"), read("packs.json")];
const year = full.gameData.datetime.officialDate.slice(0, 4);

// the R2 binding, as much of it as live.js uses
const store = new Map();
const BUCKET = {
  async get(key) {
    const v = store.get(key);
    if (v === undefined) return null;
    return { json: async () => JSON.parse(v), arrayBuffer: async () => v.buffer.slice(v.byteOffset, v.byteOffset + v.byteLength) };
  },
  async head(key) { return store.has(key) ? { etag: String(store.get(key).length) } : null; },
  async put(key, body) { store.set(key, body); },
};
store.set("cards/models/scorer.pack", readFileSync(`${dir}/scorer.pack`));
store.set(`cards/arms/${year}.json`, JSON.stringify({ [full.gameData.game.type]: arms, R: arms }));
for (const [pid, p] of Object.entries(packs)) store.set(`cards/pitchers/${pid}.json`, JSON.stringify(p));
const env = { BUCKET };

let failed = 0;
const check = (label, ok, detail = "") => {
  if (!ok) failed++;
  console.log(`  ${ok ? "PASS" : "FAIL"}  ${label}${detail ? `  (${detail})` : ""}`);
};
const games = [{ gamePk: Number(pk) }];

async function tick(feed, now) {
  const cards = new LiveCards(env, now);
  await cards.load();
  const n = await cards.game(feed);
  await cards.finish(games);
  return n;
}

// mid-game: the first half of the plays, the game not yet final
const plays = full.liveData.plays.allPlays;
const half = structuredClone(full);
half.liveData.plays.allPlays = plays.slice(0, Math.floor(plays.length / 2));
Object.assign(half.gameData.status, { abstractGameState: "Live", codedGameState: "I", detailedState: "In Progress" });
const halfRows = gameRows(half);
const pitchersSoFar = new Set(halfRows.map((r) => r.pitcher));
const built = await tick(half, Date.UTC(2026, 8, 20, 22));
let index = JSON.parse(store.get(INDEX));
check("mid-game: a card for every pitcher who has thrown", built === pitchersSoFar.size, `${built} of ${pitchersSoFar.size}`);
const game = index.games[pk];
check("index lists the game in progress", game && !game.final && game.status === "In Progress");
check("each entry carries the pitch count it was built at",
  game.pitchers.every((p) => p.pitches === halfRows.filter((r) => r.pitcher === p.id).length));

// the card file is what build() makes from the same inputs
const b = loadBundle(readFileSync(`${dir}/scorer.pack`));
const heights = new Map(Object.values(half.gameData.players).map((p) => [p.id, heightFeet(p.height)]));
const values = score(halfRows, b, { heights });
const pid = game.pitchers[0].id;
const want = build({ feed: half, pitcherId: pid, rows: halfRows.filter((r) => r.pitcher === pid), values, scale: b.scale, xslg: b.xslg, arm: arms[pid] ?? {}, pack: packs[pid] });
check("the card file is build()'s dict", store.get(`live/cards/${pk}-${pid}.json`) === JSON.stringify(want));
check("entries point at the card files", game.pitchers.every((p) => store.has(new URL(p.file, `https://x.test/${INDEX}`).pathname.slice(1))));
check("entries carry the card's grades for the picker's table", game.pitchers.every((p) => {
  const c = JSON.parse(store.get(`live/cards/${pk}-${p.id}.json`));
  return JSON.stringify(p.skills) === JSON.stringify(c.skills)
    && c.types.every((t) => p.stuff[t.code] === t.values["plvStuff+"]);
}));

// the same feed again: nothing has moved
check("an unchanged feed rebuilds nothing", (await tick(half, Date.UTC(2026, 8, 20, 22, 1))) === 0);

// the box score catching up after the pitch: the same count, two more runs charged
const lag = structuredClone(half);
const teams = lag.liveData.boxscore.teams;
const line = (teams.home.players[`ID${pid}`] ?? teams.away.players[`ID${pid}`]).stats.pitching;
line.earnedRuns += 2;
check("a box-score change alone rebuilds that pitcher", (await tick(lag, Date.UTC(2026, 8, 20, 22, 2))) === 1);
check("...and his card carries it", JSON.parse(store.get(`live/cards/${pk}-${pid}.json`)).line.includes(`, ${line.earnedRuns} ER,`));

// the final pass: every pitcher once more, at "Game Over" (the poller's last look at a
// game can come before "Final"), and the game marked final
const pitchersAll = new Set(gameRows(full).map((r) => r.pitcher));
const over = structuredClone(full);
Object.assign(over.gameData.status, { abstractGameState: "Final", codedGameState: "O", detailedState: "Game Over" });
const last = await tick(over, Date.UTC(2026, 8, 21, 2));
index = JSON.parse(store.get(INDEX));
check("the final pass rebuilds every pitcher", last === pitchersAll.size, `${last} of ${pitchersAll.size}`);
check("the game is marked final at Game Over", index.games[pk].final === true && index.games[pk].status === "Game Over");
check("then Final rebuilds nothing", (await tick(full, Date.UTC(2026, 8, 21, 2, 1))) === 0);
check("...and moves the status on", JSON.parse(store.get(INDEX)).games[pk].status === full.gameData.status.detailedState);

// once the nightly build has the game, it leaves the live index
store.set("cards/index.json", JSON.stringify({ days: {}, games: { [pk]: "2026-09-20" } }));
await tick(full, Date.UTC(2026, 8, 21, 11));
check("a game with permanent cards leaves the index", !(pk in JSON.parse(store.get(INDEX)).games));

console.log(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
