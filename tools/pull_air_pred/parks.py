#!/usr/bin/env python3
"""Build pull-air-pred/parks.json: the park outlines the Predictive Pull AIR chart draws its balls on.

Thirty outlines come from GeomMLBStadiums (bdilday/GeomMLBStadiums, inst/extdata/mlb_stadia_paths.csv,
MIT licence; Savant hit-coordinate space). It has no outline for the two parks MLB teams moved
into in 2025, so three are made here, each from GeomMLBStadiums' own pieces:

  generic       the median park: each outline's distance from home plate at every angle, the
                median of the 30 parks, made symmetric; Rays infield (all infields share one size)
  steinbrenner  George M. Steinbrenner Field (Rays, 2025), built to Yankee Stadium's fair-territory
                dimensions: the Yankee Stadium outline in fair territory, the generic one in foul
  sutter        Sutter Health Park (Athletics, 2025-), whose wall is read from where balls were
                caught and where home runs landed there (below), the generic park in foul territory

Sutter Health Park's wall: in every 4-degree slice of fair territory, the 99th-percentile distance
of the fly balls and line drives caught there and the 5th-percentile distance of the home runs
that landed there; a linear blend of the two, fitted on the 30 outlined parks' 2023-24 games (RMSE
about 8.5 ft at the outline's scale), gives the wall. Smoothed over three slices.

Coordinates are feet from home plate (X toward right field, Y toward center field), the chart's:
X = (hc_x - 125.42) * 2.5, Y = (198.27 - hc_y) * 2.5. Each line is thinned to 0.4 ft.

  python -I tools/pull_air_pred/parks.py RAW_DIR STADIA_CSV --out pull-air-pred/parks.json
        RAW_DIR: the data bucket's MLB Parquet files (mlb_2023.parquet ... mlb_2026-MM.parquet)
"""
from __future__ import annotations

import argparse
import glob
import json
from pathlib import Path

import numpy as np
import pandas as pd

HX, HY, FT = 125.42, 198.27, 2.5
SEGS = ["outfield_outer", "outfield_inner", "infield_outer", "infield_inner", "foul_lines", "home_plate"]
GRID = np.arange(-180.0, 180.0, 1.0)              # polar angle from straight away center, degrees
GEOM = {  # data bucket team code -> GeomMLBStadiums key
    "AZ": "diamondbacks", "ATL": "braves", "BAL": "orioles", "BOS": "red_sox", "CHC": "cubs", "CIN": "reds",
    "CLE": "guardians", "COL": "rockies", "CWS": "white_sox", "DET": "tigers", "HOU": "astros", "KC": "royals",
    "LAA": "angels", "LAD": "dodgers", "MIA": "marlins", "MIL": "brewers", "MIN": "twins", "NYM": "mets",
    "NYY": "yankees", "OAK": "athletics", "PHI": "phillies", "PIT": "pirates", "SD": "padres", "SEA": "mariners",
    "SF": "giants", "STL": "cardinals", "TB": "rays", "TEX": "rangers", "TOR": "blue_jays", "WSH": "nationals",
}
COLS = ["game_pk", "game_date", "at_bat_index", "pitch_number", "home_team", "events", "is_in_play", "trajectory",
        "hit_coord_x", "hit_coord_y", "game_type"]


def feet(x, y):
    return (np.asarray(x) - HX) * FT, (HY - np.asarray(y)) * FT


def polar(X, Y):
    return np.degrees(np.arctan2(X, Y)), np.hypot(X, Y)


def radius(X, Y, grid=GRID):
    """A closed outline's distance from home plate at each grid angle."""
    a, r = polar(X, Y)
    k = np.argsort(a)
    return np.interp(grid, a[k], r[k], period=360)


def from_polar(r, grid=GRID):
    t = np.radians(grid)
    return r * np.sin(t), r * np.cos(t)


def thin(pts: np.ndarray, tol=0.4) -> np.ndarray:
    """Ramer-Douglas-Peucker."""
    if len(pts) < 3:
        return pts
    a, b = pts[0], pts[-1]
    d = b - a
    n = np.hypot(*d)
    e = pts - a
    dist = np.abs(d[0] * e[:, 1] - d[1] * e[:, 0]) / n if n else np.hypot(e[:, 0], e[:, 1])
    i = int(np.argmax(dist))
    if dist[i] <= tol:
        return np.array([a, b])
    return np.vstack([thin(pts[: i + 1], tol)[:-1], thin(pts[i:], tol)])


def symmetric(r):
    """Average each angle with its mirror image (GRID is symmetric about 0 except for -180)."""
    return (r + np.interp(-GRID, GRID, r, period=360)) / 2


SLICES = np.arange(-42, 43, 4)


def wall_features(g: pd.DataFrame) -> pd.DataFrame:
    caught = g[g.trajectory.isin(["fly_ball", "line_drive"]) & (g.events != "home_run")]
    hr = g[g.events == "home_run"]
    rows = []
    for t in SLICES:
        c = caught.r[(caught.a > t - 3) & (caught.a < t + 3)]
        h = hr.r[(hr.a > t - 3) & (hr.a < t + 3)]
        rows.append((t, c.quantile(0.99) if len(c) > 20 else np.nan, h.quantile(0.05) if len(h) > 8 else np.nan))
    return pd.DataFrame(rows, columns=["t", "caught", "hr"])


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("raw", help="folder of the bucket's MLB Parquet files")
    ap.add_argument("stadia", help="GeomMLBStadiums mlb_stadia_paths.csv")
    ap.add_argument("--out", required=True)
    a = ap.parse_args()

    st = pd.read_csv(a.stadia)
    st["X"], st["Y"] = feet(st.x, st.y)
    geom = {t: {s: g[["X", "Y"]].to_numpy() for s, g in df.groupby("segment")} for t, df in st.groupby("team")}

    # the generic park: median distance at each angle over the 30 outlined parks, symmetric
    teams = sorted(GEOM.values())
    med = {s: symmetric(np.median([radius(*geom[t][s].T) for t in teams], axis=0))
           for s in ("outfield_outer", "outfield_inner")}

    def compose(fair_r):
        """An outfield from a fair-territory wall (radius on GRID, used within +/-45 degrees) and the
        generic park's foul territory, scaled to meet the wall at each pole; the warning track the
        generic park's width inside the wall."""
        out = med["outfield_outer"].copy()
        fair = np.abs(GRID) <= 45
        out[fair] = fair_r[fair]
        for side in (-1, 1):
            pole = GRID == 45 * side
            foul = (GRID * side > 45)
            out[foul] = med["outfield_outer"][foul] * (fair_r[pole] / med["outfield_outer"][pole])
        inner = out - (med["outfield_outer"] - med["outfield_inner"])
        return out, inner

    def park(outer_r, inner_r, base="rays"):
        X, Y = from_polar(outer_r)
        Xi, Yi = from_polar(inner_r)
        lp, rp = from_polar(outer_r[GRID == -45], np.array([-45.0])), from_polar(outer_r[GRID == 45], np.array([45.0]))
        close = lambda x, y: np.vstack([np.c_[x, y], [[x[0], y[0]]]])
        return {
            "outfield_outer": close(X, Y), "outfield_inner": close(Xi, Yi),
            "infield_outer": geom[base]["infield_outer"], "infield_inner": geom[base]["infield_inner"],
            "home_plate": geom[base]["home_plate"],
            "foul_lines": np.array([[lp[0][0], lp[1][0]], [0.0, 0.0], [rp[0][0], rp[1][0]]]),
        }

    built = {t: geom[t] for t in teams}
    built["generic"] = park(med["outfield_outer"], med["outfield_inner"])
    built["steinbrenner"] = park(*compose(radius(*geom["yankees"]["outfield_outer"].T)))

    # Sutter Health Park's wall from the balls hit there
    d = pd.concat([pd.read_parquet(f, columns=COLS) for f in sorted(glob.glob(str(Path(a.raw) / "mlb_*.parquet")))])
    d = d[(d.game_type == "R") & d.is_in_play.astype(bool) & d.hit_coord_x.notna()]
    d = d.drop_duplicates(["game_pk", "at_bat_index", "pitch_number"])
    d["a"], d["r"] = polar(*feet(d.hit_coord_x, d.hit_coord_y))
    cal = []
    for team, key in GEOM.items():
        g = d[(d.home_team == team) & (d.game_date.dt.year <= 2024)]   # before any park changed hands
        if not len(g):
            continue
        f = wall_features(g)
        f["wall"] = np.interp(f.t, GRID, radius(*geom[key]["outfield_outer"].T))
        cal.append(f)
    cal = pd.concat(cal).dropna()
    A = np.c_[cal.caught, cal.hr, np.ones(len(cal))]
    coef, *_ = np.linalg.lstsq(A, cal.wall, rcond=None)
    rmse = float(np.sqrt(np.mean((A @ coef - cal.wall) ** 2)))
    f = wall_features(d[d.home_team == "ATH"])
    both = f.caught.notna() & f.hr.notna()
    f["wall"] = np.where(both, np.c_[f.caught, f.hr, np.ones(len(f))] @ coef, f.caught + (cal.wall - cal.caught).mean())
    w = f.wall.rolling(3, center=True, min_periods=1).mean().to_numpy()
    fair_r = np.interp(GRID, np.r_[-45, SLICES, 45], np.r_[w[0], w, w[-1]])
    built["sutter"] = park(*compose(fair_r))
    print(f"wall model {np.round(coef, 3)} rmse {rmse:.1f} ft; Sutter Health Park wall:",
          " ".join(f"{t:+d}:{v:.0f}" for t, v in zip(SLICES, w)))

    out = {"format": 1, "note": "feet from home plate; GeomMLBStadiums outlines (MIT) plus tools/pull_air_pred/parks.py",
           "parks": {k: {s: [[round(float(x), 1), round(float(y), 1)] for x, y in thin(np.asarray(v))]
                         for s, v in segs.items() if s in SEGS} for k, segs in built.items()}}
    Path(a.out).write_text(json.dumps(out, separators=(",", ":")), encoding="utf-8")
    print(f"{len(built)} parks -> {a.out} ({Path(a.out).stat().st_size / 1e3:.0f} KB)")


if __name__ == "__main__":
    main()
