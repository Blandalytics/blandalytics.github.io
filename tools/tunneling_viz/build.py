"""Build the data for blandalytics.com/tunneling-viz/ (Tunneling Viz): every MLB pitcher's pitches to
each batter side, from the bucket's pitch data (data/, see tools/data/README.md).

    python tools/tunneling_viz/build.py                 # rebuild if the source changed, upload (boto3)
    python tools/tunneling_viz/build.py --out site_out  # write the files to a folder instead
    python tools/tunneling_viz/build.py --force

Keys (bucket blandalytics-live, https://data.blandalytics.com/):
    tunneling-viz/<built>/p/<id>.json   one pitcher; a new build folder each build, never overwritten
    tunneling-viz/index.json            uploaded last: {built, season, source, prefix, default,
                                        league_arm_angle, league_height, pitchers: [[id, "Last, First", throws,
                                        pitches, sides]]}; sides is "L", "R" or "LR"

A pitcher file: {id, name, throws, season, arm_angle, arm_types, height, descs, sides: {L|R: <side>}}.
arm_angle is Savant's (shoulder to ball at release, catcher's view) averaged over his pitches, arm_types
the same per pitch type, height his listed height in feet (Stats API); the page's figure is built from
them. A side is the
pitcher against that batter hand, regular season only:
    types    pitch types thrown MIN_SIDE+ times to this side, most used first (CS and SV count as CU)
    means    per type: p = the average pitch (the nine PARAMS) aimed at the type's most common
             location, mph, n
    gaze     mean release point [x, y, z] in feet, the hitter's gaze target
    sz       mean [bottom, top] of the strike zone in feet
    cols     the columns of a pitches row: PARAMS, then sz_top, sz_bot, release_speed, spin_axis (-1 if missing)
    pitches  the most recent POOL pitches of those types, oldest first
    ptype    each pitch's index into types
    desc     each pitch's index into descs (the file's list of results, Savant spelling)
    ids      each pitch as "<game_pk>-<at bat number>-<pitch number>", the page's ?pitch= tag

PARAMS follow Savant's convention, which the page's physics expects: release_pos_x / release_pos_z
are the ball's position at release (y = 60.5 - extension), while vx0..az are the fit at y = 50 ft.
The bucket's files carry the Stats API's position at y = 50 instead, so it is moved back to release
here. The page computes each pitch's crossing point itself, at the middle of the plate.

The default pitcher is the best season Tunnel grade among pitchers with QUAL+ graded pitches and
QUAL_TYPES+ pitch types thrown QUAL_TYPE_N+ times (the user's rule, 2026-12-10). The grades
come from the Tunneling Score research project and are not computed here: grades_<season>.csv
beside this file (pitcher, pitcher_name, pitches, tunnel_rv100, tunnel_grade) is that project's
tunnel_season_grades_arsenal.csv for the season. Without it the default is the pitcher with the
most pitches.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from pathlib import Path

import numpy as np
import pandas as pd
import requests
from scipy.stats import gaussian_kde

sys.path.append(str(Path(__file__).resolve().parents[1]))  # tools/
import bucket  # noqa: E402

BASE = "https://data.blandalytics.com/"
BUCKET = "blandalytics-live"
PREFIX = "tunneling-viz"
SEASON = 2026
POOL = 500        # pitches kept per batter side: the hitter's memory of the arsenal
MIN_SIDE = 25     # pitches of a type to one side for the type to count
QUAL = 1000       # pitches for the default pitcher
QUAL_TYPES, QUAL_TYPE_N = 4, 100   # and this many pitch types thrown this many times
FORMAT = 4        # bump when what this script writes changes
PLATE_MID_Y = 17 / 24
PARAMS = ["release_pos_x", "release_pos_z", "vx0", "vy0", "vz0", "ax", "ay", "az", "release_extension"]
ROW = PARAMS + ["sz_top", "sz_bot", "release_speed"]
DIGITS = [2, 2, 3, 3, 3, 3, 3, 3, 2, 2, 2, 1, 0]
AXIS = "spin_axis"   # appended to each pitches row, -1 when Statcast has none; the page reads it as the seam-pattern cue
COLUMNS = ["game_pk", "game_date", "game_type", "at_bat_index", "pitch_number", "pitcher", "pitcher_name",
           "p_throws", "stand", "pitch_type", "description", "release_pos_y", AXIS] + ROW
DESC = {"Ball": "ball", "Ball In Dirt": "blocked_ball", "Called Strike": "called_strike", "Foul": "foul",
        "Foul Tip": "foul_tip", "Foul Bunt": "foul_bunt", "Missed Bunt": "missed_bunt",
        "Swinging Strike": "swinging_strike", "Swinging Strike (Blocked)": "swinging_strike_blocked",
        "In play, out(s)": "hit_into_play", "In play, no out": "hit_into_play",
        "In play, run(s)": "hit_into_play", "Hit By Pitch": "hit_by_pitch", "Pitchout": "pitchout"}
FOLD = {"CS": "CU", "SV": "CU"}   # the site's rule: slow curve and slurve are curveballs; knuckle curve is not
UA = {"User-Agent": "Mozilla/5.0 blandalytics-tunneling-viz-build"}
HERE = Path(__file__).resolve().parent
CACHE = HERE / "cache"


SESSION = bucket.mount(requests.Session())


def get(url: str, tries: int = 4) -> bytes:
    for k in range(tries):
        try:
            r = SESSION.get(url, headers=UA, timeout=120)
            if r.status_code == 404:
                raise FileNotFoundError(url)
            r.raise_for_status()
            return r.content
        except FileNotFoundError:
            raise
        except Exception:  # transient network trouble: back off and retry
            if k == tries - 1:
                raise
            time.sleep(5 * (k + 1))
    raise RuntimeError("unreachable")


def source_keys(units: dict) -> list[str]:
    return sorted(k for k in units if k.startswith(f"data/mlb/{SEASON}"))


def fingerprint(keys: list[str], units: dict) -> str:
    grades = HERE / f"grades_{SEASON}.csv"
    h = hashlib.sha256(f"format {FORMAT}".encode())
    h.update(grades.read_bytes() if grades.exists() else b"")
    for k in keys:
        h.update(f"{k}|{units[k].get('built', '')}|{units[k].get('pitches', '')}".encode())
    return h.hexdigest()[:16]


def load(keys: list[str], units: dict) -> pd.DataFrame:
    CACHE.mkdir(exist_ok=True)
    frames = []
    for k in keys:
        path = CACHE / (k.replace("/", "__") + "." + units[k].get("built", "").replace(":", "") + ".parquet")
        if not path.exists():
            for old in CACHE.glob(k.replace("/", "__") + ".*"):
                old.unlink()
            path.write_bytes(get(BASE + k))
        frames.append(pd.read_parquet(path, columns=COLUMNS))
    return pd.concat(frames, ignore_index=True)


def solve_t(vy0, ay, y):
    """Seconds from the y = 50 ft reference to distance y from the plate (negative before it)."""
    return (-vy0 - np.sqrt(vy0 ** 2 - 2 * ay * (50 - y))) / ay


def crossing(m, t1):
    """x, z at t1 seconds from the y = 50 reference, for rows in the release-point convention."""
    t0 = solve_t(m["vy0"], m["ay"], 60.5 - m["release_extension"])
    x = m["release_pos_x"] + m["vx0"] * (t1 - t0) + 0.5 * m["ax"] * (t1 * t1 - t0 * t0)
    z = m["release_pos_z"] + m["vz0"] * (t1 - t0) + 0.5 * m["az"] * (t1 * t1 - t0 * t0)
    return x, z


def prepare(d: pd.DataFrame) -> pd.DataFrame:
    d = d[d["game_type"] == "R"].dropna(subset=ROW + ["release_pos_y", "pitch_type", "stand", "p_throws"]).copy()
    d = d.astype({c: float for c in ROW + ["release_pos_y"]})
    d["raw_type"] = d["pitch_type"]
    d["pitch_type"] = d["pitch_type"].replace(FOLD)
    # the files' release_pos_x / z are at y = release_pos_y (50 ft): move them back to the release point
    back = (60.5 - d["release_extension"]) - d["release_pos_y"]
    t = (-d["vy0"] - np.sqrt(d["vy0"] ** 2 + 2 * d["ay"] * back)) / d["ay"]
    d["release_pos_x"] += d["vx0"] * t + 0.5 * d["ax"] * t * t
    d["release_pos_z"] += d["vz0"] * t + 0.5 * d["az"] * t * t
    d["mid_x"], d["mid_z"] = crossing(d, solve_t(d["vy0"], d["ay"], PLATE_MID_Y))
    d["desc"] = d["description"].map(DESC).fillna(d["description"].fillna(""))
    d["id"] = (d["game_pk"].astype(int).astype(str) + "-" + (d["at_bat_index"].astype(int) + 1).astype(str)
               + "-" + d["pitch_number"].astype(int).astype(str))
    return d.sort_values(["game_date", "game_pk", "at_bat_index", "pitch_number"])


def mean_pitch(g: pd.DataFrame) -> list[float]:
    """A type's average pitch, aimed at the peak of its location density (0.05 ft grid)."""
    m = g[PARAMS].mean()
    gx, gz = np.meshgrid(np.arange(-2.5, 2.5, 0.05), np.arange(0, 5, 0.05))
    try:
        dens = gaussian_kde(g[["mid_x", "mid_z"]].to_numpy().T)(np.vstack([gx.ravel(), gz.ravel()]))
        target = gx.ravel()[dens.argmax()], gz.ravel()[dens.argmax()]
    except (np.linalg.LinAlgError, ValueError):
        target = g["mid_x"].median(), g["mid_z"].median()
    t0, t1 = solve_t(m["vy0"], m["ay"], 60.5 - m["release_extension"]), solve_t(m["vy0"], m["ay"], PLATE_MID_Y)
    x, z = crossing(m, t1)
    m["vx0"] += (target[0] - x) / (t1 - t0)   # displacement is linear in the launch velocity
    m["vz0"] += (target[1] - z) / (t1 - t0)
    return [round(float(m[c]), 4) for c in PARAMS]


def side_doc(s: pd.DataFrame, descs: list[str]) -> dict | None:
    counts = s["pitch_type"].value_counts()
    types = [t for t in counts.index if counts[t] >= MIN_SIDE]
    if not types:
        return None
    s = s[s["pitch_type"].isin(types)]
    means = {}
    for t in types:
        g = s[s["pitch_type"] == t]
        means[t] = {"p": mean_pitch(g), "mph": round(float(g["release_speed"].mean()), 1), "n": int(len(g))}
    pool = s.tail(POOL)
    for v in pool["desc"].unique():
        if v not in descs:
            descs.append(v)
    return {
        "types": types, "means": means,
        "gaze": [round(float(s["release_pos_x"].mean()), 3), round(float(60.5 - s["release_extension"].mean()), 3),
                 round(float(s["release_pos_z"].mean()), 3)],
        "sz": [round(float(s["sz_bot"].mean()), 3), round(float(s["sz_top"].mean()), 3)],
        "cols": ROW + [AXIS],
        "pitches": [[round(float(v), n) for v, n in zip(r, DIGITS)]
                    for r in pool[ROW].assign(**{AXIS: pool[AXIS].fillna(-1)}).to_numpy()],
        "ptype": [types.index(t) for t in pool["pitch_type"]],
        "desc": [descs.index(v) for v in pool["desc"]],
        "ids": pool["id"].tolist(),
    }


def arm_angles(d: pd.DataFrame) -> tuple[dict[int, float], dict[int, dict[str, float]]]:
    """Arm angles from the pitcher cards' per-pitch-type angles (regular season): per pitcher the mean
    weighted by how often he threw each type, and per pitch type on the site's types (CS and SV folded
    into CU, weighted the same way)."""
    try:
        by_type = json.loads(get(f"{BASE}cards/arms/{SEASON}.json?v={int(time.time())}")).get("R", {})
    except Exception as e:  # the page falls back to the league figure
        print("arm angles unavailable:", e)
        return {}, {}
    counts = d.groupby(["pitcher", "raw_type"]).size()
    out, types = {}, {}
    for pid, angles in by_type.items():
        w = {t: int(counts.get((int(pid), t), 0)) for t in angles}
        if not sum(w.values()):
            continue
        out[int(pid)] = sum(angles[t] * w[t] for t in angles) / sum(w.values())
        folded: dict[str, list[float]] = {}
        for t, a in angles.items():
            if w[t]:
                f = folded.setdefault(FOLD.get(t, t), [0.0, 0.0])
                f[0] += a * w[t]
                f[1] += w[t]
        types[int(pid)] = {t: round(v[0] / v[1], 1) for t, v in folded.items()}
    return out, types


def heights(ids: list[int]) -> dict[int, float]:
    """Listed height in feet per pitcher, from the Stats API ("6' 3\"" -> 6.25)."""
    out = {}
    try:
        for i in range(0, len(ids), 150):
            people = json.loads(get("https://statsapi.mlb.com/api/v1/people?personIds="
                                    + ",".join(map(str, ids[i:i + 150]))))["people"]
            for p in people:
                ft, _, inch = p.get("height", "").replace('"', "").partition("'")
                if ft.strip().isdigit() and inch.strip().isdigit():
                    out[int(p["id"])] = round(int(ft) + int(inch) / 12, 3)
    except Exception as e:  # the page falls back to the league figure
        print("heights unavailable:", e)
    return out


def pick_default(rows: list[list], deep: set[int]) -> dict:
    """deep: pitchers with QUAL_TYPES+ pitch types thrown QUAL_TYPE_N+ times this season."""
    by_id = {r[0]: r for r in rows}
    path = HERE / f"grades_{SEASON}.csv"
    best = None
    if path.exists():
        g = pd.read_csv(path)
        # QUAL pitches behind the grade itself, and a deep arsenal
        g = g[g["pitcher"].isin(list(by_id)) & g["pitcher"].isin(list(deep)) & (g["pitches"] >= QUAL)]
        if len(g):
            best = int(g.sort_values(["tunnel_grade", "tunnel_rv100"], ascending=False)["pitcher"].iloc[0])
    if best is None:
        best = max(rows, key=lambda r: r[3])[0]
    row = by_id[best]
    return {"pitcher": best, "stand": row[2] if row[2] in row[4] else row[4][0]}   # the same-side matchup


def sort_name(row: list) -> tuple:
    """By last name; a trailing Jr. / Sr. / II-IV is not the last name."""
    parts = row[1].split(" ")
    k = len(parts) - 1
    if k > 1 and parts[k].rstrip(".") in ("Jr", "Sr", "II", "III", "IV"):
        k -= 1
    return (parts[k].lower(), row[1].lower())


def build(d: pd.DataFrame, built: str, source: str) -> tuple[dict, dict[str, bytes]]:
    arms, arm_types = arm_angles(d)
    tall = heights(sorted(int(i) for i in d["pitcher"].unique()))
    files, rows = {}, []
    for pid, p in d.groupby("pitcher", sort=False):
        descs: list[str] = []
        sides = {}
        for stand in ("L", "R"):
            doc = side_doc(p[p["stand"] == stand], descs)
            if doc:
                sides[stand] = doc
        if not sides:
            continue
        name, throws = str(p["pitcher_name"].iloc[-1]), str(p["p_throws"].iloc[-1])
        arm = arms.get(int(pid))
        doc = {"id": int(pid), "name": name, "throws": throws, "season": SEASON,
               "arm_angle": None if arm is None else round(arm, 1), "arm_types": arm_types.get(int(pid), {}),
               "height": tall.get(int(pid)), "descs": descs, "sides": sides}
        files[f"{PREFIX}/{built}/p/{int(pid)}.json"] = json.dumps(doc, separators=(",", ":")).encode()
        rows.append([int(pid), name, throws, int(len(p)), "".join(sides)])
    rows.sort(key=sort_name)
    per_type = d.groupby(["pitcher", "pitch_type"]).size()
    deep = set((per_type >= QUAL_TYPE_N).groupby(level=0).sum().loc[lambda v: v >= QUAL_TYPES].index.astype(int))
    index = {"built": built, "season": SEASON, "source": source, "prefix": f"{PREFIX}/{built}/p/",
             "default": pick_default(rows, deep),
             "league_arm_angle": round(float(np.median(list(arms.values()))), 1) if arms else 40.0,
             "league_height": round(float(np.median(list(tall.values()))), 3) if tall else 6.25,
             "pitchers": rows}
    return index, files


def put(files: dict[str, bytes], out: str | None) -> None:
    if out:
        for key, data in files.items():
            path = Path(out) / key
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(data)
        return
    import boto3
    s3 = boto3.client("s3", endpoint_url=f"https://{os.environ['R2_ACCOUNT_ID']}.r2.cloudflarestorage.com",
                      aws_access_key_id=os.environ["R2_ACCESS_KEY_ID"],
                      aws_secret_access_key=os.environ["R2_SECRET_ACCESS_KEY"], region_name="auto")
    with ThreadPoolExecutor(16) as ex:
        list(ex.map(lambda kv: s3.put_object(Bucket=BUCKET, Key=kv[0], Body=kv[1], ContentType="application/json"),
                    files.items()))


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", help="write the files under this folder instead of uploading")
    ap.add_argument("--force", action="store_true", help="rebuild even if the source is unchanged")
    a = ap.parse_args()
    units = json.loads(get(f"{BASE}data/manifest.json?v={int(time.time())}"))["units"]
    keys = source_keys(units)
    source = fingerprint(keys, units)
    if not a.force and not a.out:
        try:
            if json.loads(get(f"{BASE}{PREFIX}/index.json?v={int(time.time())}")).get("source") == source:
                print("source unchanged; nothing to do")
                return
        except FileNotFoundError:
            pass
    built = datetime.now(timezone.utc).strftime("%Y%m%d-%H%M")
    index, files = build(prepare(load(keys, units)), built, source)
    print(f"{len(files)} pitchers, {sum(map(len, files.values())) / 1e6:.1f} MB, default {index['default']}")
    put(files, a.out)
    put({f"{PREFIX}/index.json": json.dumps(index, separators=(",", ":")).encode()}, a.out)   # index last
    print("built", built)


if __name__ == "__main__":
    main()
