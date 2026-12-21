"""Batted balls per season, for the Batted Ball Charts page.

The page draws where a hitter's batted balls land (spray angle against launch
angle) compared to the league or to their own prior season, as the Streamlit app
batted-ball-charts.streamlit.app does. It needs, per season, every hitter's batted
balls and the league-wide density they are compared against. Both come from the
completed-games Parquet in the bucket (see tools/data) and are written back to the
same bucket, so the page reads nothing but small JSON files:

    batted-balls/index.json        the seasons built, with what each covers
    batted-balls/<season>.json     one season: every hitter's batted balls (and, for a
                                   switch hitter, the side each was hit from), the league grid
    batted-balls/xwoba-<season>.json   the 3D xwOBA model's surface on the chart's grid, read
                                   with the season's calibration (xwoba.json: without)

A hitter's own density is cheap (a few hundred points on a 91x91 grid) and is
computed in the page, exactly as scipy's gaussian_kde would; the league's is
~120,000 points and is computed here, once a night, with scipy itself.

From 2024, the first season bat tracking covers from opening day, each ball also
carries its bat speed and its xwOBA from the 3D model in tools/xwoba (spray, launch
angle, bat speed). The Stats API the bucket is built from has no bat tracking, so
the bat speeds come from Savant's Statcast search through tools/xwoba/savant.py,
joined pitch for pitch; the page draws the model's surface at a hitter's average
bat speed, which it reads off xwoba.json by interpolating between two slices.

    python tools/batted_balls/build_data.py                  # the current season, into the bucket
    python tools/batted_balls/build_data.py --seasons 2021 2022 2023   # a backfill
    python tools/batted_balls/build_data.py --out batted-balls/data    # a local build
"""

from __future__ import annotations

import argparse
import datetime as dt
import functools
import io
import json
import os
import sys
from pathlib import Path

import numpy as np
import pandas as pd
import pyarrow.parquet as pq
import requests
from scipy import stats

sys.path.append(str(Path(__file__).resolve().parents[1]))  # tools/
import bucket  # noqa: E402

DATA_URL = "https://data.blandalytics.com/"
MANIFEST_URL = DATA_URL + "data/manifest.json"
PREFIX = "batted-balls"
SEASON_CACHE = "public, max-age=3600"
INDEX_CACHE = "public, max-age=300"
FIRST_SEASON = 2020
# Bat tracking starts on 14 July 2023, so 2023's average bat speeds would be half a
# season's; the xwOBA view starts with the first season tracked from opening day.
XWOBA_SEASON = 2024
XWOBA_DIR = Path(__file__).resolve().parents[1] / "xwoba"

# the columns a chart needs, out of the ~140 in a file; the pitch's keys join it to
# Savant's bat speed
COLUMNS = ["game_date", "game_type", "game_pk", "at_bat_index", "pitch_number", "batter",
           "batter_name", "bat_team", "stand", "is_in_play", "launch_angle", "spray_angle"]

# The chart's grid: spray angle 0-90 (0 the pull-side line, 45 dead centre for
# either hand) against launch angle -30..60, 91 points each way -- the app's mgrid.
SPRAY = (0.0, 90.0)
LAUNCH = (-30.0, 60.0)
GRID_N = 91


# ---- storage (as tools/data/backfill.py, without the scraper import) ---------------------
class LocalStore:
    def __init__(self, root: str):
        self.root = Path(root)

    def get(self, key):
        p = self.root / key
        return p.read_bytes() if p.exists() else None

    def put(self, key, data: bytes, content_type: str, cache_control: str):
        p = self.root / key
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_bytes(data)


class R2Store:
    """The bucket over its S3 API. Needs R2_ACCOUNT_ID, R2_ACCESS_KEY_ID and
    R2_SECRET_ACCESS_KEY; R2_BUCKET defaults to blandalytics-live."""

    def __init__(self):
        import boto3
        acct = os.environ["R2_ACCOUNT_ID"]
        self.bucket = os.environ.get("R2_BUCKET", "blandalytics-live")
        self.s3 = boto3.client(
            "s3", endpoint_url=f"https://{acct}.r2.cloudflarestorage.com", region_name="auto",
            aws_access_key_id=os.environ["R2_ACCESS_KEY_ID"],
            aws_secret_access_key=os.environ["R2_SECRET_ACCESS_KEY"],
        )

    def get(self, key):
        try:
            return self.s3.get_object(Bucket=self.bucket, Key=key)["Body"].read()
        except self.s3.exceptions.NoSuchKey:
            return None

    def put(self, key, data: bytes, content_type: str, cache_control: str):
        self.s3.put_object(Bucket=self.bucket, Key=key, Body=data,
                           ContentType=content_type, CacheControl=cache_control)


# ---- reading the season ------------------------------------------------------------------
def season_units(manifest: dict, season: int) -> list[str]:
    """The MLB files covering a season: its season file, or the months and days so far.
    The manifest drops a file once a coarser one supersedes it, so these never overlap."""
    return sorted(p for p, u in manifest["units"].items()
                  if u["sport"] == "mlb" and u["start"].startswith(str(season)))


def seasons_available(manifest: dict) -> list[int]:
    return sorted({int(u["start"][:4]) for u in manifest["units"].values() if u["sport"] == "mlb"})


def read_unit(s: requests.Session, path: str) -> pd.DataFrame:
    r = s.get(DATA_URL + path, timeout=300)
    r.raise_for_status()
    return pq.read_table(io.BytesIO(r.content), columns=COLUMNS).to_pandas()


def batted_balls(df: pd.DataFrame) -> pd.DataFrame:
    """Regular-season balls in play with a measured launch angle and a landing spot.
    spray_deg is the app's convention: 0 at the pull-side foul line, 45 at centre,
    90 at the opposite line, for either hand."""
    keep = (df["game_type"] == "R") & df["is_in_play"].fillna(False).astype(bool)
    keep &= df["launch_angle"].notna() & df["spray_angle"].notna()
    out = df.loc[keep, ["game_date", "game_pk", "at_bat_index", "pitch_number", "batter",
                        "batter_name", "bat_team", "stand", "launch_angle"]].copy()
    out["spray_deg"] = df.loc[keep, "spray_angle"].astype(float) + 45.0
    out["launch_angle"] = out["launch_angle"].astype(float)
    return out.sort_values(["game_date", "batter"], kind="stable").reset_index(drop=True)


def load_season(s: requests.Session, manifest: dict, season: int, verbose: bool) -> pd.DataFrame:
    parts = []
    for path in season_units(manifest, season):
        if verbose:
            print(f"  {path}", file=sys.stderr)
        parts.append(batted_balls(read_unit(s, path)))
    if not parts:
        raise SystemExit(f"no MLB data for {season} in the manifest")
    return pd.concat(parts, ignore_index=True)


# ---- bat speed and xwOBA ----------------------------------------------------------------
@functools.cache
def xwoba_tools():
    """tools/xwoba's Savant pull, its model module, the fitted model and the model file's
    own fields."""
    if str(XWOBA_DIR) not in sys.path:
        sys.path.insert(0, str(XWOBA_DIR))
    import model
    import savant
    meta = json.loads((XWOBA_DIR / "model.json").read_text())
    return savant, model, model.Grid.from_json(meta), meta


def with_xwoba(df: pd.DataFrame, season: int,
               verbose: bool) -> tuple[pd.DataFrame, np.ndarray, dict]:
    """df with each ball's bat speed and 3D xwOBA where the model covers it -- a swung-at
    ball in play with bat tracking, not bunted (savant.batted_balls' rule) -- and NaN
    for the rest; the season's calibration, which every xwOBA is read with; and what to
    record of it. The calibration (model.calibration) rescales the model's outcome mix to
    the season's own over its tracked balls, so the league's xwOBA on contact is its wOBA
    on contact (hits only: an error or fielder's choice is an out). Savant numbers a plate
    appearance from 1, the Stats API from 0."""
    savant, model, grid, _ = xwoba_tools()
    swings = savant.batted_balls(savant.load_seasons([season], verbose=verbose))
    probs = grid.predict(swings["spray"], swings["launch_angle"], swings["bat_speed"])
    calib = model.calibration(probs, swings["outcome"].to_numpy())
    info = {"woba": round(float(swings["woba_value"].mean()), 4),
            "calibration": {c: round(float(m), 4)
                            for c, m in zip(model.CLASSES, calib, strict=True)}}
    keys = ["game_pk", "at_bat_number", "pitch_number"]
    speeds = swings[keys + ["bat_speed"]].astype({k: "int64" for k in keys})
    out = df.assign(at_bat_number=df["at_bat_index"].astype("int64") + 1,
                    game_pk=df["game_pk"].astype("int64"),
                    pitch_number=df["pitch_number"].astype("int64"))
    out = out.merge(speeds, on=keys, how="left").drop(columns="at_bat_number")
    has = out["bat_speed"].notna().to_numpy()
    out["xwoba"] = np.nan
    out.loc[has, "xwoba"] = grid.xwoba(out.loc[has, "spray_deg"], out.loc[has, "launch_angle"],
                                       out.loc[has, "bat_speed"], calibration=calib)
    return out, calib, info


def surface_file(built: str, season: int | None = None, calib: np.ndarray | None = None) -> dict:
    """The model's xwOBA on the chart's grid at each of its bat-speed nodes, in thousandths,
    row-major by spray then launch angle as the league grid is -- read with a season's
    calibration for that season's file (xwoba-<season>.json), without for xwoba.json.
    Reading between two slices at a hitter's bat speed is exactly how the model reads
    between its own nodes."""
    _, _, grid, meta = xwoba_tools()
    speed = grid.axes[-1]
    X, Y = np.mgrid[SPRAY[0]:SPRAY[1]:complex(GRID_N), LAUNCH[0]:LAUNCH[1]:complex(GRID_N)]
    slices = [np.rint(1000 * grid.xwoba(X.ravel(), Y.ravel(), np.full(X.size, b),
                                        calibration=calib)).astype(int).tolist()
              for b in speed.nodes()]
    return {
        "built": built,
        "season": season,
        "model": {k: meta[k] for k in ("built", "from", "through", "n", "cv")},
        "grid": {"spray": [*SPRAY, GRID_N], "launch": [*LAUNCH, GRID_N]},
        "bat_speed": {"lo": speed.lo, "step": speed.step, "n": speed.n},
        "scale": 1000,
        "slices": slices,
    }


# ---- the league density -------------------------------------------------------------------
def in_range(df: pd.DataFrame) -> pd.DataFrame:
    return df[df["spray_deg"].between(*SPRAY) & df["launch_angle"].between(*LAUNCH)]


def league_grid(df: pd.DataFrame) -> np.ndarray:
    """scipy's gaussian_kde of every in-range batted ball on the chart's grid, scaled to
    sum to 100 -- the app's f_league. Row-major by spray, then launch angle."""
    pts = in_range(df)
    kernel = stats.gaussian_kde(np.vstack([pts["spray_deg"].to_numpy(), pts["launch_angle"].to_numpy()]))
    X, Y = np.mgrid[SPRAY[0]:SPRAY[1]:complex(GRID_N), LAUNCH[0]:LAUNCH[1]:complex(GRID_N)]
    f = kernel(np.vstack([X.ravel(), Y.ravel()]))
    return f * (100.0 / f.sum())


# ---- the season file ----------------------------------------------------------------------
def _opt(v: float, digits: int):
    return None if pd.isna(v) else round(float(v), digits)


def ball_rows(g: pd.DataFrame) -> list[list]:
    """[spray, launch angle] per ball, and where the season has them [.., bat speed, xwOBA],
    null for a ball the model doesn't cover."""
    if "xwoba" not in g:
        return [[round(float(a), 1), round(float(b), 1)] for a, b in zip(g["spray_deg"], g["launch_angle"], strict=True)]
    return [[round(float(a), 1), round(float(b), 1), _opt(c, 1), _opt(d, 3)]
            for a, b, c, d in zip(g["spray_deg"], g["launch_angle"], g["bat_speed"], g["xwoba"], strict=True)]


def stints(teams: pd.Series) -> list[list]:
    """[team, balls] for each run of consecutive balls hit for one team, in the balls'
    order, so the page can count each ball for the team it was hit for: one run for
    most hitters, two or more for a traded one."""
    t = teams.astype(str).to_numpy()
    starts = np.flatnonzero(np.r_[True, t[1:] != t[:-1]])
    ends = np.r_[starts[1:], len(t)]
    return [[str(t[a]), int(b - a)] for a, b in zip(starts, ends, strict=True)]


# A switch hitter, for the page's side option: the less-used side has at least this many
# balls and this share of them (a hitter with a stray ball from the other side is not one)
SWITCH_MIN, SWITCH_SHARE = 3, 0.05


def sides(stand: pd.Series) -> str | None:
    """The side each ball was hit from, a letter a ball in the balls' order ("LRRL..."),
    for a switch hitter; None for anyone else, whose balls are all from their usual side.
    Spray is already measured from the pull side of the side batted from."""
    s = stand.astype(str)
    minor = min(int((s == "L").sum()), int((s == "R").sum()))
    if minor < SWITCH_MIN or minor < SWITCH_SHARE * len(s):
        return None
    return "".join(s)


def player_rows(df: pd.DataFrame) -> list[dict]:
    rows = []
    for pid, g in df.groupby("batter", sort=False):
        last = g.iloc[-1]  # the frame is in date order: the name and team as of the last game
        row = {
            "id": int(pid),
            "name": str(last["batter_name"]),
            "team": str(last["bat_team"]),
            "stand": str(g["stand"].mode().iloc[0]),
            "stints": stints(g["bat_team"]),
            "bbe": ball_rows(g),
        }
        if (side := sides(g["stand"])) is not None:
            row["sides"] = side
        rows.append(row)
    rows.sort(key=lambda r: (r["name"], r["id"]))
    return rows


def xwoba_summary(df: pd.DataFrame, info: dict | None) -> dict | None:
    """The league's average bat speed and xwOBA over the balls the model covers, its wOBA on
    contact over Savant's tracked balls, and the season's calibration."""
    if "xwoba" not in df:
        return None
    has = df["xwoba"].notna()
    return {"n": int(has.sum()), "bat_speed": round(float(df.loc[has, "bat_speed"].mean()), 2),
            "xwoba": round(float(df.loc[has, "xwoba"].mean()), 4), **(info or {})}


def season_file(season: int, df: pd.DataFrame, built: str, info: dict | None = None) -> dict:
    return {
        "season": season,
        "built": built,
        "through": str(df["game_date"].max().date()),
        "n": int(len(df)),
        "grid": {"spray": [*SPRAY, GRID_N], "launch": [*LAUNCH, GRID_N]},
        "league": [round(float(v), 7) for v in league_grid(df)],
        "teams": sorted(df["bat_team"].astype(str).unique()),
        "xwoba": xwoba_summary(df, info),
        "players": player_rows(df),
    }


def _dump(obj) -> bytes:
    return json.dumps(obj, separators=(",", ":"), ensure_ascii=False).encode("utf-8")


def build(store, s: requests.Session, manifest: dict, seasons: list[int], verbose: bool) -> None:
    """Build the seasons in the order given. The index is written after each one, so a
    season is on the page as soon as it is built and a failure later in a backfill
    keeps the seasons already done."""
    raw = store.get(f"{PREFIX}/index.json")
    index = json.loads(raw) if raw else {"seasons": {}}
    surface = False
    for season in seasons:
        if verbose:
            print(f"{season}:", file=sys.stderr)
        built = dt.datetime.now(dt.timezone.utc).isoformat(timespec="seconds")
        df = load_season(s, manifest, season, verbose)
        calib = info = None
        if season >= XWOBA_SEASON:
            df, calib, info = with_xwoba(df, season, verbose)
        data = season_file(season, df, built, info)
        # the surfaces go up before the index entry that offers the xwOBA views: the season's
        # own, read with its calibration, and (once a run) the model's uncalibrated one
        if data["xwoba"] is not None:
            store.put(f"{PREFIX}/xwoba-{season}.json", _dump(surface_file(built, season, calib)),
                      "application/json", SEASON_CACHE)
            if not surface:
                store.put(f"{PREFIX}/xwoba.json", _dump(surface_file(built)),
                          "application/json", SEASON_CACHE)
                surface = True
        store.put(f"{PREFIX}/{season}.json", _dump(data), "application/json", SEASON_CACHE)
        index["seasons"][str(season)] = {
            "built": built, "through": data["through"], "n": data["n"],
            "players": len(data["players"]), "xwoba": data["xwoba"] is not None,
        }
        index["seasons"] = dict(sorted(index["seasons"].items()))
        index["built"] = dt.datetime.now(dt.timezone.utc).isoformat(timespec="seconds")
        store.put(f"{PREFIX}/index.json", _dump(index), "application/json", INDEX_CACHE)
        if verbose:
            print(f"  {data['n']} batted balls, {len(data['players'])} hitters, through {data['through']}",
                  file=sys.stderr)
            if data["xwoba"]:
                x = data["xwoba"]
                print(f"  bat speed and xwOBA on {x['n']}: xwOBA {x['xwoba']:.4f},"
                      f" wOBA {x['woba']:.4f}, calibration {x['calibration']}", file=sys.stderr)


def main(argv=None) -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--seasons", type=int, nargs="*", help="seasons to build; default: the current one")
    ap.add_argument("--out", help="write to this directory instead of the bucket")
    ap.add_argument("--quiet", action="store_true")
    a = ap.parse_args(argv)

    s = bucket.mount(requests.Session())
    manifest = s.get(MANIFEST_URL, timeout=60).json()
    have = seasons_available(manifest)
    seasons = a.seasons or [have[-1]]
    missing = [y for y in seasons if y not in have or y < FIRST_SEASON]
    if missing:
        raise SystemExit(f"no data for {missing}; the bucket has {have[0]}-{have[-1]}")
    store = LocalStore(a.out) if a.out else R2Store()
    build(store, s, manifest, seasons, verbose=not a.quiet)


if __name__ == "__main__":
    main()
