#!/usr/bin/env python3
"""Build the data behind /pull-air-pred/ from the data bucket's pitch-level Parquet files.

The method (METHODOLOGY.md, this folder): every batted ball gets a value from its spray angle and
launch angle alone, and a hitter's projected Pull AIR% is the plain mean of his balls' values.

  spray  = atan2(hc_x - 125.42, 198.27 - hc_y) in degrees, sign flipped for right-handed hitters
  s      = clip(spray, -50, 50) / 45,   l = clip(launch_angle, -50, 80) / 45
  value  = 0.0885 + 0.2089 s + 0.2546 l + 0.0470 s l

Batted balls: regular season, in play, sacrifice bunts excluded, hit coordinates and launch angle
present; pitchers batting removed (batters faced as a pitcher > 2 x plate appearances). Pull AIR
(the actual rate beside the projection): line drives, fly balls and popups (bunted ones too, as
Savant's bb_type counts them) more than 16 degrees to the pull side.

The input is the bucket's own data/ files (tools/data), the Stats API feed Statcast's Savant
columns come from: hit_coord_x/y are Savant's hc_x/hc_y, trajectory its bb_type.

Keys under pull-air-pred/ in the data bucket:

  index.json                {"format", "v", "built", "seasons": [newest first], "default": {"season", "player"}}
  <season>/players.json     {"season", "league": {"value", "actual", "n"}, "parks": {team: [park key, name]},
                             "players": [{"id", "name", "bats", "team", "teams", "n", "pred", "act",
                                          "sides": {"L"|"R": {"n", "pred", "act"}} (switch hitters)}]}
                             team: his only team that season, else null (drawn on the generic park)
  <season>/b/<id % 32>.json {"<id>": {"x", "y": hit coordinates x100, "la": launch angle x10,
                             "s": one L/R per ball (the side he hit from), "a": one 0/1 per ball (air ball)}}

The page reads index.json at an hourly ?v= and every other file at ?v=<index v>.

  python -I tools/pull_air_pred/build.py RAW_DIR --out OUT_DIR [--seasons 2026,2025]
  python -I tools/pull_air_pred/build.py RAW_DIR --out OUT_DIR --upload WRANGLER_DIR
        RAW_DIR holds the bucket's data/mlb files as mlb_<YYYY>.parquet and mlb_<YYYY>-<MM>.parquet
"""
from __future__ import annotations

import argparse
import glob
import json
import os
import re
import subprocess
import sys
from datetime import datetime, timezone
from pathlib import Path

import numpy as np
import pandas as pd

PREFIX = "pull-air-pred"
BUCKET = "blandalytics-live"
FORMAT = 1
SHARDS = 32
COEF = (0.0885237427453838, 0.20886853797618243, 0.25457886039851557, 0.04697030492863058)
PULL_DEG = 16.0
AIR = {"line_drive", "fly_ball", "popup", "bunt_line_drive", "bunt_popup"}
SAC_BUNTS = {"sac_bunt", "sac_bunt_double_play"}
DEFAULT = "Pete Crow-Armstrong"
COLS = ["game_pk", "game_date", "at_bat_index", "pitch_number", "bat_team", "pitcher", "batter", "batter_name",
        "stand", "events", "is_in_play", "launch_angle", "trajectory", "hit_coord_x", "hit_coord_y", "game_type"]

# each team's home park: [parks.json key, name]; by season where it changed
PARK = {
    "AZ": ["diamondbacks", "Chase Field"], "ATL": ["braves", "Truist Park"],
    "BAL": ["orioles", "Oriole Park at Camden Yards"], "BOS": ["red_sox", "Fenway Park"],
    "CHC": ["cubs", "Wrigley Field"], "CIN": ["reds", "Great American Ball Park"],
    "CLE": ["guardians", "Progressive Field"], "COL": ["rockies", "Coors Field"],
    "CWS": ["white_sox", "Rate Field"], "DET": ["tigers", "Comerica Park"], "HOU": ["astros", "Daikin Park"],
    "KC": ["royals", "Kauffman Stadium"], "LAA": ["angels", "Angel Stadium"], "LAD": ["dodgers", "Dodger Stadium"],
    "MIA": ["marlins", "loanDepot park"], "MIL": ["brewers", "American Family Field"], "MIN": ["twins", "Target Field"],
    "NYM": ["mets", "Citi Field"], "NYY": ["yankees", "Yankee Stadium"], "OAK": ["athletics", "Oakland Coliseum"],
    "ATH": ["sutter", "Sutter Health Park"], "PHI": ["phillies", "Citizens Bank Park"], "PIT": ["pirates", "PNC Park"],
    "SD": ["padres", "Petco Park"], "SEA": ["mariners", "T-Mobile Park"], "SF": ["giants", "Oracle Park"],
    "STL": ["cardinals", "Busch Stadium"], "TB": ["rays", "Tropicana Field"], "TEX": ["rangers", "Globe Life Field"],
    "TOR": ["blue_jays", "Rogers Centre"], "WSH": ["nationals", "Nationals Park"],
}
PARK_BY_SEASON = {
    2023: {"CWS": ["white_sox", "Guaranteed Rate Field"], "HOU": ["astros", "Minute Maid Park"]},
    2024: {"CWS": ["white_sox", "Guaranteed Rate Field"], "HOU": ["astros", "Minute Maid Park"]},
    2025: {"TB": ["steinbrenner", "George M. Steinbrenner Field"]},
}


def season_frame(raw: Path, season: int) -> pd.DataFrame:
    files = sorted(glob.glob(str(raw / f"mlb_{season}.parquet")) + glob.glob(str(raw / f"mlb_{season}-*.parquet")))
    if not files:
        return pd.DataFrame(columns=COLS)
    df = pd.concat([pd.read_parquet(f, columns=COLS) for f in files], ignore_index=True)
    for c in ("bat_team", "batter_name", "stand", "events", "trajectory", "game_type"):
        df[c] = df[c].astype(object)
    return df[df.game_type == "R"].drop_duplicates(["game_pk", "at_bat_index", "pitch_number"])


def spray_pull(hc_x, hc_y, stand):
    phi = np.degrees(np.arctan2(hc_x - 125.42, 198.27 - hc_y))
    return np.where(stand == "R", -phi, phi)


def ball_value(spray, launch_angle):
    s = np.clip(spray, -50, 50) / 45
    l = np.clip(launch_angle, -50, 80) / 45
    c0, cs, cl, csl = COEF
    return c0 + cs * s + cl * l + csl * s * l


def batted_balls(df: pd.DataFrame) -> tuple[pd.DataFrame, pd.DataFrame]:
    """(qualifying batted balls with value and Pull AIR flag, one row per plate appearance)."""
    ends = df[df.events.notna()].drop_duplicates(["game_pk", "at_bat_index"])
    pa, bf = ends.groupby("batter").size(), ends.groupby("pitcher").size()
    pitchers = [b for b in pa.index if bf.get(b, 0) > 2 * pa[b]]
    df = df[~df.batter.isin(pitchers)]
    ends = ends[~ends.batter.isin(pitchers)]
    b = df[df.is_in_play.astype(bool) & ~df.events.isin(SAC_BUNTS) & df.hit_coord_x.notna()
           & df.hit_coord_y.notna() & df.launch_angle.notna() & df.stand.isin(["L", "R"])].copy()
    b["spray"] = spray_pull(b.hit_coord_x.to_numpy(), b.hit_coord_y.to_numpy(), b.stand.to_numpy())
    b["value"] = ball_value(b.spray.to_numpy(), b.launch_angle.to_numpy())
    b["air"] = b.trajectory.isin(AIR)
    b["pull_air"] = (b.spray > PULL_DEG) & b.air
    return b.sort_values(["game_date", "game_pk", "at_bat_index"]), ends


def r4(v) -> float:
    return round(float(v), 4)


def build_season(df: pd.DataFrame, season: int) -> tuple[dict[str, bytes], pd.DataFrame]:
    b, ends = batted_balls(df)
    parks = dict(PARK, **PARK_BY_SEASON.get(season, {}))
    teams_of = ends.groupby("batter")["bat_team"].agg(lambda s: list(s.value_counts().index))
    players, shards = [], {}
    for pid, g in b.groupby("batter"):
        pid = int(pid)
        sides = sorted(g.stand.unique())
        teams = teams_of.get(pid, [])
        e = {"id": pid, "name": str(g.batter_name.iloc[-1]), "bats": "S" if len(sides) > 1 else sides[0],
             "team": teams[0] if len(teams) == 1 else None, "n": int(len(g)),
             "pred": r4(g.value.mean()), "act": r4(g.pull_air.mean())}
        if len(teams) > 1:
            e["teams"] = teams
        if len(sides) > 1:
            e["sides"] = {s: {"n": int(len(h)), "pred": r4(h.value.mean()), "act": r4(h.pull_air.mean())}
                          for s, h in g.groupby("stand")}
        players.append(e)
        shards.setdefault(pid % SHARDS, {})[str(pid)] = {
            "x": [int(round(v * 100)) for v in g.hit_coord_x], "y": [int(round(v * 100)) for v in g.hit_coord_y],
            "la": [int(round(v * 10)) for v in g.launch_angle],
            "s": "".join(g.stand), "a": "".join("1" if v else "0" for v in g.air),
        }
    players.sort(key=lambda e: -e["n"])
    used = {e["team"] for e in players if e["team"]}
    files = {f"{PREFIX}/{season}/players.json": dumps({
        "season": season,
        "league": {"value": r4(b.value.mean()), "actual": r4(b.pull_air.mean()), "n": int(len(b))},
        "parks": {t: parks[t] for t in sorted(used)},
        "players": players,
    })}
    for k, doc in shards.items():
        files[f"{PREFIX}/{season}/b/{k}.json"] = dumps(doc)
    missing = used - set(parks)
    if missing:
        raise SystemExit(f"{season}: no park for {sorted(missing)}")
    return files, b


def dumps(obj) -> bytes:
    return json.dumps(obj, separators=(",", ":"), ensure_ascii=False).encode("utf-8")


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
    ap.add_argument("raw", help="folder of the bucket's data/mlb Parquet files")
    ap.add_argument("--out", required=True, help="folder to write the bucket keys into")
    ap.add_argument("--seasons", help="comma-separated seasons (default: every season in RAW)")
    ap.add_argument("--upload", metavar="WRANGLER_DIR", help="upload the built files with wrangler run here")
    a = ap.parse_args()
    raw, out = Path(a.raw), Path(a.out).resolve()
    found = sorted({int(m.group(1)) for p in raw.glob("mlb_*.parquet") if (m := re.match(r"mlb_(\d{4})", p.name))},
                   reverse=True)
    seasons = [int(s) for s in a.seasons.split(",")] if a.seasons else found
    files: dict[str, bytes] = {}
    frames = {}
    for s in seasons:
        df = season_frame(raw, s)
        if not len(df):
            continue
        f, b = build_season(df, s)
        files.update(f)
        frames[s] = b
        print(f"{s}: {len(b):,} batted balls, {b.batter.nunique()} hitters, league value {b.value.mean():.4f}, "
              f"Pull AIR% {b.pull_air.mean():.4f}", file=sys.stderr)
    if not frames:
        raise SystemExit("no batted balls found")
    latest = max(frames)
    lb = frames[latest]
    pick = lb.loc[lb.batter_name == DEFAULT, "batter"]
    player = int(pick.iloc[0]) if len(pick) else int(lb.batter.value_counts().index[0])
    now = datetime.now(timezone.utc)
    files[f"{PREFIX}/index.json"] = dumps({
        "format": FORMAT, "v": now.strftime("%Y%m%d%H%M%S"), "built": now.isoformat(timespec="seconds"),
        "seasons": sorted(frames, reverse=True), "default": {"season": latest, "player": player},
    })
    for key, data in files.items():
        p = out / key
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_bytes(data)
    total = sum(map(len, files.values()))
    print(f"wrote {len(files)} files ({total / 1e6:.1f} MB) under {out / PREFIX}", file=sys.stderr)
    if a.upload:
        upload(out, list(files), a.upload)


if __name__ == "__main__":
    main()
