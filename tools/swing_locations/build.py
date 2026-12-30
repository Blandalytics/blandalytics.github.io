#!/usr/bin/env python3
"""Build the data behind /swing-locations/ from swing_direction.py's daily files.

swing_direction.py (this folder; method in README.md) writes one swings_YYYY-MM-DD.csv per game
day with every tracked swing's signed miss components: x (along the bat, + past the barrel end),
z (+ bat under the ball) and the timing category. This script rolls a season of those files into
what the page loads, keys under swing-locations/ in the data bucket:

  index.json                      {"format", "v", "built", "seasons": [newest first],
                                   "default": {"season", "role", "player", "hand", "pitch"}}
  <season>/players.json           {"season", "players": [{"id", "name", "bats", "throws", "b", "p"}]}
                                  b / p: swings with a location as a batter / as a pitcher
  <season>/<role>/<shard>.json    role b (batters) or p (pitchers); shard = id % SHARDS
                                  {"<id>": {"types": [codes], "n": swings, columns...}}
  <season>/rates.json             {"season", "min", "pools": {role: {hand: {pitch: [[centered],
                                  [lined up], [on time]]}}}}: the league the page's percentiles rank
                                  a player in. hand is the opponent's (A all, L, R); pitch is "all",
                                  a hitter's pitch group or a pitcher's pitch type. Each list is the
                                  sorted rate of every player with `min`+ scored swings in that view;
                                  views with fewer than MIN_POOL such players are left out

Each player's columns hold one entry per scored swing (bunts are never scored):
  x, z    tenths of an inch (the location's best estimate: exact, or the middle of Savant's bin),
          null where Savant gave no location
  xw, zw  half the width of the range x / z is known to, tenths of an inch: 0 where exact, else
          half of Savant's bin (x, z are its middle); the page spreads the swing dots across it
  md      Statcast's miss distance, tenths of an inch: swinging strikes only (null on contact and
          on foul tips, which Statcast gives none), the swings Savant's leaderboard averages
  t       index into types (Statcast pitch codes; CS and SV fold into CU, the site's rule)
  s, h    one character per swing: the batter's side (L/R) and the pitcher's hand (L/R)
  c       contact: w whiff (foul tips included, as Savant counts them), f foul, i in play
  xc, yc, zc  categories, one digit per swing: x 0 tied up 1 centered 2 flail;
          y 0 late 1 on time 2 early; z 0 over 1 lined up 2 under

The page reads index.json at an hourly ?v= and every other file at ?v=<index v>, so a rebuild is
picked up within the hour and never mixes builds in an edge cache.

  python tools/swing_locations/build.py DAILY_DIR --out OUT_DIR           # build to a folder
  python tools/swing_locations/build.py DAILY_DIR --out OUT_DIR --upload WRANGLER_DIR
        # and upload OUT_DIR's files with npx wrangler run from WRANGLER_DIR (its login)
  add --rates-only to write (and upload) just the rates.json files of a build that is already live
"""
from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys
import time
from datetime import datetime, timezone
from pathlib import Path

import pandas as pd
import requests

PREFIX = "swing-locations"
BUCKET = "blandalytics-live"
FORMAT = 3
SHARDS = 64
PEOPLE = "https://statsapi.mlb.com/api/v1/people"
UA = "blandalytics.com swing-locations (+https://blandalytics.com/swing-locations/)"
FOLD = {"CS": "CU", "SV": "CU"}               # the site's rule: Slow Curve and Slurve are Curveballs
CONTACT = {9: "w", 4: "f", 2: "i"}
CAT_DIGIT = {
    "x_cat": {"Tiedup": "0", "Centered": "1", "Flail": "2"},
    "y_cat": {"Late": "0", "OnTime": "1", "Early": "2"},
    "z_cat": {"Over": "0", "Linedup": "1", "Under": "2"},
}
# a hitter's pitch groups, as swing-locations/plot.js GROUPS has them (after FOLD)
GROUP_OF = {**dict.fromkeys(("FF", "SI", "FC", "FA"), "FB"), **dict.fromkeys(("SL", "ST", "CU", "KC"), "BB"),
            **dict.fromkeys(("CH", "FS", "FO", "SC", "KN"), "OS")}
# rates.json: under about 50 swings a player's rates barely repeat from one half of them to the other
MIN_RATED, MIN_POOL = 50, 15
COLS = ["swing_id", "game_date", "batter", "pitcher", "stand", "p_throws", "pitch_type", "contact_code",
        "x_in_est", "z_in_est", "x_in_lo", "x_in_hi", "z_in_lo", "z_in_hi", "x_cat", "y_cat", "z_cat",
        "miss_distance"]
DEFAULT = {"name": "Yordan Alvarez", "hand": "R", "pitch": "FB"}   # arrival view: vs RHP fastballs, when he batted


def season_frame(daily: Path, season: int) -> pd.DataFrame:
    files = sorted(daily.glob(f"swings_{season}-*.csv"))
    if not files:
        return pd.DataFrame(columns=COLS)
    df = pd.concat([pd.read_csv(f, usecols=lambda c: c in COLS, low_memory=False) for f in files],
                   ignore_index=True)
    df = df.drop_duplicates("swing_id", keep="last")
    df = df[df["y_cat"].notna()]                # scored swings only (Savant skips bunts)
    df["pitch_type"] = df["pitch_type"].fillna("UN").replace(FOLD)
    return df.sort_values(["game_date", "swing_id"]).reset_index(drop=True)


def people(ids: list[int], cache: Path) -> dict[str, dict]:
    """Name and hands for each MLBAM id from the MLB Stats API, cached in a JSON file."""
    known = json.loads(cache.read_text(encoding="utf-8")) if cache.exists() else {}
    todo = [i for i in ids if str(i) not in known]
    s = requests.Session()
    s.headers["User-Agent"] = UA
    for k in range(0, len(todo), 100):
        chunk = todo[k:k + 100]
        for attempt in range(4):
            try:
                r = s.get(PEOPLE, params={"personIds": ",".join(map(str, chunk))}, timeout=60)
                r.raise_for_status()
                break
            except requests.RequestException:
                if attempt == 3:
                    raise
                time.sleep(2 ** attempt)
        for p in r.json().get("people", []):
            known[str(p["id"])] = {"name": p.get("fullName") or str(p["id"]),
                                   "bats": (p.get("batSide") or {}).get("code"),
                                   "throws": (p.get("pitchHand") or {}).get("code")}
        time.sleep(0.25)
    cache.write_text(json.dumps(known, ensure_ascii=False, indent=0), encoding="utf-8")
    return known


def tenths(v) -> int | None:
    return None if pd.isna(v) else int(round(float(v) * 10))


def half_width(lo, hi) -> int:
    return 0 if pd.isna(lo) or pd.isna(hi) else int(round((float(hi) - float(lo)) * 5))


def player_doc(g: pd.DataFrame) -> dict:
    types = list(dict.fromkeys(g["pitch_type"].value_counts().index))     # most swings first
    ti = {t: i for i, t in enumerate(types)}
    return {
        "types": types,
        "n": int(len(g)),
        "x": [tenths(v) for v in g["x_in_est"]],
        "z": [tenths(v) for v in g["z_in_est"]],
        "xw": [half_width(lo, hi) for lo, hi in zip(g["x_in_lo"], g["x_in_hi"])],
        "zw": [half_width(lo, hi) for lo, hi in zip(g["z_in_lo"], g["z_in_hi"])],
        "md": [tenths(v) for v in g["miss_distance"]],
        "t": [ti[t] for t in g["pitch_type"]],
        "s": "".join(g["stand"].astype(str)),
        "h": "".join(g["p_throws"].astype(str)),
        "c": "".join(CONTACT.get(int(c), "f") for c in g["contact_code"]),
        **{k[0] + "c": "".join(CAT_DIGIT[k].get(v, "1") for v in g[k]) for k in CAT_DIGIT},
    }


def dumps(obj) -> bytes:
    return json.dumps(obj, separators=(",", ":"), ensure_ascii=False).encode("utf-8")


def rates_doc(df: pd.DataFrame, season: int) -> dict:
    """Each view's sorted league rates, counted as the page counts a player's own (app.js summary)."""
    d = df.assign(centered=[CAT_DIGIT["x_cat"].get(v, "1") == "1" for v in df["x_cat"]],
                  linedup=[CAT_DIGIT["z_cat"].get(v, "1") == "1" for v in df["z_cat"]],
                  ontime=[CAT_DIGIT["y_cat"].get(v, "1") == "1" for v in df["y_cat"]],
                  group=df["pitch_type"].map(GROUP_OF))
    metrics = ["centered", "linedup", "ontime"]
    pools: dict = {}
    for role, who, opp, kind in (("b", "batter", "p_throws", "group"), ("p", "pitcher", "stand", "pitch_type")):
        for hand in "ALR":
            h = d if hand == "A" else d[d[opp] == hand]
            views = {"all": h, **{k: g for k, g in h.groupby(kind)}}
            for pitch, g in views.items():
                by = g.groupby(who)[metrics]
                rates = by.mean()[by.size() >= MIN_RATED]
                if len(rates) >= MIN_POOL:
                    pools.setdefault(role, {}).setdefault(hand, {})[pitch] = [
                        sorted(round(float(v), 4) for v in rates[m]) for m in metrics]
    return {"season": season, "min": MIN_RATED, "pools": pools}


def build_season(df: pd.DataFrame, season: int, names: dict[str, dict]) -> dict[str, bytes]:
    files: dict[str, bytes] = {}
    located = df["x_in_est"].notna() & df["z_in_est"].notna()
    counts = {role: df[located].groupby(col).size() for role, col in (("b", "batter"), ("p", "pitcher"))}
    ids = sorted(set(df["batter"]) | set(df["pitcher"]))
    players = []
    for i in ids:
        info = names.get(str(int(i)), {})
        players.append({"id": int(i), "name": info.get("name", str(i)), "bats": info.get("bats"),
                        "throws": info.get("throws"),
                        "b": int(counts["b"].get(i, 0)), "p": int(counts["p"].get(i, 0))})
    files[f"{PREFIX}/{season}/players.json"] = dumps({"season": season, "players": players})
    files[f"{PREFIX}/{season}/rates.json"] = dumps(rates_doc(df, season))
    for role, col in (("b", "batter"), ("p", "pitcher")):
        shards: dict[int, dict] = {}
        for pid, g in df.groupby(col):
            shards.setdefault(int(pid) % SHARDS, {})[str(int(pid))] = player_doc(g)
        for k, doc in shards.items():
            files[f"{PREFIX}/{season}/{role}/{k}.json"] = dumps(doc)
    return files


def upload(out: Path, keys: list[str], wrangler_dir: str) -> None:
    """One npx wrangler call per file (about a second each), the index last."""
    keys = sorted(keys, key=lambda k: k.endswith("index.json"))
    for n, key in enumerate(keys, 1):
        cmd = ["npx", "wrangler", "r2", "object", "put", f"{BUCKET}/{key}", f"--file={out / key}",
               "--content-type=application/json", "--remote"]
        r = subprocess.run(cmd, cwd=wrangler_dir, capture_output=True, text=True, encoding="utf-8",
                           errors="replace", shell=os.name == "nt")
        if r.returncode != 0:
            raise SystemExit(f"upload failed for {key}:\n{r.stdout}\n{r.stderr}")
        print(f"[{n}/{len(keys)}] {key}", flush=True)


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("daily", help="folder of swing_direction.py's swings_YYYY-MM-DD.csv files")
    ap.add_argument("--out", required=True, help="folder to write the bucket keys into")
    ap.add_argument("--seasons", help="comma-separated seasons (default: every season in DAILY)")
    ap.add_argument("--upload", metavar="WRANGLER_DIR", help="upload the built files with wrangler run here")
    ap.add_argument("--rates-only", action="store_true", help="only the rates.json files, for the build already live")
    a = ap.parse_args()
    daily, out = Path(a.daily), Path(a.out).resolve()   # absolute: wrangler runs from WRANGLER_DIR
    found = sorted({int(p.name[7:11]) for p in daily.glob("swings_*.csv")}, reverse=True)
    seasons = [int(s) for s in a.seasons.split(",")] if a.seasons else found
    frames = {s: season_frame(daily, s) for s in seasons}
    frames = {s: f for s, f in frames.items() if len(f)}
    if not frames:
        raise SystemExit("no scored swings found")
    if a.rates_only:
        write(out, {f"{PREFIX}/{s}/rates.json": dumps(rates_doc(f, s)) for s, f in frames.items()}, a.upload)
        return
    ids = sorted({int(i) for f in frames.values() for i in pd.concat([f["batter"], f["pitcher"]]).unique()})
    names = people(ids, daily / "people.json")
    files: dict[str, bytes] = {}
    for s, f in frames.items():
        files.update(build_season(f, s, names))
        print(f"{s}: {len(f):,} swings, {f['batter'].nunique()} batters, {f['pitcher'].nunique()} pitchers",
              file=sys.stderr)
    latest = max(frames)
    pick = next((i for i, v in names.items() if v.get("name") == DEFAULT["name"]), None)
    lf = frames[latest]
    if pick and (lf["batter"] == int(pick)).any():
        default = {"season": latest, "role": "b", "player": int(pick), "hand": DEFAULT["hand"], "pitch": DEFAULT["pitch"]}
    else:                                       # else the season's busiest hitter, unfiltered
        default = {"season": latest, "role": "b", "player": int(lf["batter"].value_counts().index[0]),
                   "hand": "A", "pitch": "all"}
    now = datetime.now(timezone.utc)
    files[f"{PREFIX}/index.json"] = dumps({
        "format": FORMAT, "v": now.strftime("%Y%m%d%H%M%S"), "built": now.isoformat(timespec="seconds"),
        "seasons": sorted(frames, reverse=True), "default": default,
    })
    write(out, files, a.upload)


def write(out: Path, files: dict[str, bytes], wrangler_dir: str | None) -> None:
    for key, data in files.items():
        p = out / key
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_bytes(data)
    total = sum(map(len, files.values()))
    print(f"wrote {len(files)} files ({total / 1e6:.1f} MB) under {out / PREFIX}", file=sys.stderr)
    if wrangler_dir:
        upload(out, list(files), wrangler_dir)


if __name__ == "__main__":
    main()
