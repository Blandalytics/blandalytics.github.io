#!/usr/bin/env python3
"""
Per-swing directional miss distance + swing timing from Baseball Savant.

Statcast Search's CSV publishes only a scalar `miss_distance` (whiffs only). The
Swing Timing + Miss Distance leaderboard computes three signed components for
every tracked swing but only publishes them aggregated. This script recovers
them per swing from two leaderboard back-ends:

  Tier 1  Whiffs   /leaderboard/services/swing-timing (the drill-down drawer).
                   Returns individual whiffs with signed x / y / z and play_id,
                   capped at 10 rows per list (4 lists). Queried per batter-day,
                   which almost never exceeds 10 whiffs, so it is exhaustive.
                   -> exact values on all three axes.

  Tier 2  Contact  Leaderboard CSV, one request per (date, count, contact type),
                   split by timing_x, timing_y, timing_z and pitch type. A cell
                   is (batter, date, count, contact, pitch type, x/y/z category).
                   Most cells hold one swing, so the cell's per-category signed
                   averages (avg_x_flail, avg_y_late, avg_z_under, ...) are that
                   swing's exact value whenever it falls outside the neutral band.
                   Inside the band (Centered / OnTime / Linedup) only the
                   category is known.
                   Cells whose key matches 2+ swings (e.g. two 2-2 fouls on
                   sliders in one PA) are resolved by an assignment step that
                   scores each swing/cell pair with classifiers trained on the
                   unambiguous swings (intercept depth predicts timing at r~0.97).

Sign conventions (identical across every Savant source):
  x_in  horizontal, inches   + = Flail (ball beyond barrel end)   - = Tied up (in on hands)
        Centered band: |x| <= 4
  y_ms  timing, milliseconds + = Early (ahead)                    - = Late (behind)
        OnTime band:   |y| <= 7
  z_in  vertical, inches     + = Under (bat under ball)           - = Over
        Linedup band:  |z| <= 2

Usage:
  python swing_direction.py 2026-07-20                 # one day
  python swing_direction.py 2026-07-01 2026-07-31      # date range
  python swing_direction.py 2026-07-20 --out swings.csv --workers 4
  python swing_direction.py 2026-07-18 2026-07-20 --out-dir data/ --bins --validate --refresh   # nightly job

Exit codes: 0 ok, 1 at least one day failed, 2 a day failed --validate (Savant may have changed).
"""
from __future__ import annotations

import argparse
import concurrent.futures as cf
import hashlib
import io
import json
import sys
import time
from datetime import date, timedelta
from pathlib import Path
from urllib.parse import urlencode

import numpy as np
import pandas as pd
import requests

SAVANT = "https://baseballsavant.mlb.com"
SEARCH_CSV = SAVANT + "/statcast_search/csv"
LEADERBOARD = SAVANT + "/leaderboard/bat-tracking/swing-timing-miss-distance"
WHIFF_SERVICE = SAVANT + "/leaderboard/services/swing-timing"

COUNTS = ["00", "01", "02", "10", "11", "12", "20", "21", "22", "30", "31", "32"]
CONTACT_CODE = {  # Savant bat_contact_code. Savant files foul tips with whiffs (9).
    "hit_into_play": 2,
    "foul": 4, "foul_bunt": 4,
    "swinging_strike": 9, "swinging_strike_blocked": 9, "missed_bunt": 9, "foul_tip": 9,
}
# Statcast Search pitch codes -> the leaderboard / whiff-service codes
PITCH_MAP = {"KC": "CU", "CS": "CU", "FO": "FS", "SC": "CH"}
BANDS = {"x": 4.0, "y": 7.0, "z": 2.0}
CATS = {
    "x": ("Tiedup", "Centered", "Flail"),
    "y": ("Late", "OnTime", "Early"),
    "z": ("Over", "Linedup", "Under"),
}
# leaderboard CSV column holding the signed mean for each out-of-band category
AVG_COL = {
    ("x", "Tiedup"): "avg_x_tied_up", ("x", "Flail"): "avg_x_flail",
    ("y", "Late"): "avg_y_late", ("y", "Early"): "avg_y_early",
    ("z", "Over"): "avg_z_over", ("z", "Under"): "avg_z_under",
}
SPLIT_COL = {"x": "timing_x_tiedupflail", "y": "timing_y_earlylate", "z": "timing_z_overunder"}
# NB: Savant's split names are swapped: api_pitch_type_group03 returns individual
# pitch types (column 'api_pitch_type'); group09 returns 3 coarse groups.
PITCH_SPLIT = "api_pitch_type_group03"
PITCH_COL = "api_pitch_type"


# --------------------------------------------------------------------------- http
class Savant:
    def __init__(self, cache_dir: Path, pause: float = 0.25, retries: int = 4, refresh: bool = False):
        self.cache = cache_dir
        self.refresh = refresh          # True: always re-fetch (still writes the cache)
        self.cache.mkdir(parents=True, exist_ok=True)
        self.pause = pause
        self.retries = retries
        self.s = requests.Session()
        self.s.headers["User-Agent"] = "blandalytics.com swing-locations (+https://blandalytics.com/swing-locations/)"
        self.n_requests = 0

    def get(self, url: str, params: list[tuple[str, str]], kind: str) -> str:
        full = f"{url}?{urlencode(params)}"
        key = hashlib.sha1(full.encode()).hexdigest()
        path = self.cache / f"{kind}_{key}.txt"
        if path.exists() and not self.refresh:
            return path.read_text(encoding="utf-8")
        for attempt in range(self.retries):
            try:
                r = self.s.get(full, timeout=180)
                if r.status_code == 200:
                    txt = r.content.decode("utf-8-sig")
                    path.write_text(txt, encoding="utf-8")
                    self.n_requests += 1
                    time.sleep(self.pause)
                    return txt
            except requests.RequestException:
                pass
            time.sleep(2 ** attempt)
        raise RuntimeError(f"failed: {full}")


# ------------------------------------------------------------------ data sources
def statcast_swings(sv: Savant, day: str) -> pd.DataFrame:
    params = [("all", "true"), ("type", "details"), ("player_type", "batter"),
              ("hfGT", "R|"), ("game_date_gt", day), ("game_date_lt", day)]
    txt = sv.get(SEARCH_CSV, params, "search")
    if not txt.strip() or txt.count("\n") < 1:
        return pd.DataFrame()
    df = pd.read_csv(io.StringIO(txt))
    df = df[df["description"].isin(CONTACT_CODE)].copy()
    df["contact_code"] = df["description"].map(CONTACT_CODE)
    df["count"] = df["balls"].astype(int).astype(str) + df["strikes"].astype(int).astype(str)
    df["game_date"] = day
    df["pt_key"] = df["pitch_type"].map(lambda p: PITCH_MAP.get(p, p))
    df["swing_id"] =(df["game_pk"].astype(str) + "-" + df["at_bat_number"].astype(str)
                      + "-" + df["pitch_number"].astype(str))
    return df.reset_index(drop=True)


def whiff_service(sv: Savant, batter: int, day: str, season: str,
                  count: str | None = None) -> list[dict]:
    p = [("type", "batter"), ("season[]", season), ("gameType[]", "R"),
         ("split[]", "year"), ("id", str(batter)), ("year", season),
         ("dateStart", day), ("dateEnd", day)]
    if count:
        p.append(("count[]", count))
    d = json.loads(sv.get(WHIFF_SERVICE, p, "whiff"))
    rows = {}
    for lst in d.values():
        for r in lst or []:
            rows[r["play_id"]] = r
    return list(rows.values()), max((len(v or []) for v in d.values()), default=0)


def leaderboard_cells(sv: Savant, day: str, season: str, count: str, contact: int) -> pd.DataFrame:
    p = [("type", "batter"), ("season[]", season), ("gameType[]", "R"), ("min", "1"),
         ("minSplit", "1"), ("dateStart", day), ("dateEnd", day), ("count[]", count),
         ("contactType", str(contact)),
         ("split[]", SPLIT_COL["x"]), ("split[]", SPLIT_COL["y"]),
         ("split[]", SPLIT_COL["z"]), ("split[]", PITCH_SPLIT), ("csv", "true")]
    txt = sv.get(LEADERBOARD, p, "lb")
    if txt.count("\n") < 1:
        return pd.DataFrame()
    df = pd.read_csv(io.StringIO(txt))
    df["count"] = count
    df["contact_code"] = contact
    df["game_date"] = day
    return df


# -------------------------------------------------------------------- whiffs
def resolve_whiffs(sv: Savant, sw: pd.DataFrame, day: str, season: str, workers: int) -> pd.DataFrame:
    wh = sw[(sw.contact_code == 9) & (sw.description != "foul_tip")]
    batters = wh.groupby("batter").size()

    def job(b):
        rows, longest = whiff_service(sv, int(b), day, season)
        if longest >= 10 and len(rows) < batters[b]:     # capped: split by count
            rows = []
            for c in sorted(wh[wh.batter == b]["count"].unique()):
                rows += whiff_service(sv, int(b), day, season, c)[0]
        return rows

    out = []
    with cf.ThreadPoolExecutor(workers) as ex:
        for rows in ex.map(job, batters.index):
            out += rows
    if not out:
        return pd.DataFrame()
    s = pd.DataFrame(out)
    s = s.rename(columns={"savant_batter_id": "batter",
                          "delta_batball_tiedup_neg_x2": "x_in",
                          "delta_batball_late_neg_y2_msec": "y_ms",
                          "ball_pos_above_plane": "z_in",
                          "timing_x_tiedupflail": "x_cat",
                          "timing_y_earlylate": "y_cat",
                          "timing_z_overunder": "z_cat"})
    s["miss_distance_inches"] = s["miss_distance_inches"].astype(float)
    # join to Statcast rows: game_pk + batter + pitcher + pitch type + miss distance
    s = s.rename(columns={"pitch_type": "pt_key"})
    cand = wh[["swing_id", "game_pk", "batter", "pitcher", "pt_key", "miss_distance"]]
    m = s.merge(cand, on=["game_pk", "batter", "pitcher", "pt_key"], how="inner")
    m["d"] = (m["miss_distance"] - m["miss_distance_inches"]).abs()
    m = m.sort_values("d").drop_duplicates("play_id").drop_duplicates("swing_id")
    m = m[m["d"] < 0.01]
    m = m[["swing_id", "play_id", "x_in", "y_ms", "z_in", "x_cat", "y_cat", "z_cat"]].copy()
    for a in "xyz":
        m[f"{a}_src"] = "exact_service"
    return m


# ------------------------------------------------------------------- contact
FEATURES = ["intercept_ball_minus_batter_pos_y_inches", "intercept_ball_minus_batter_pos_x_inches",
            "plate_x", "plate_z", "sz_top", "sz_bot", "release_speed", "effective_speed",
            "attack_angle", "attack_direction", "swing_path_tilt", "bat_speed",
            "swing_length", "launch_speed", "launch_angle", "pfx_x", "pfx_z", "stand_r",
            "contact_code"]


def _features(df: pd.DataFrame) -> np.ndarray:
    d = df.copy()
    d["stand_r"] = (d["stand"] == "R").astype(float)
    # mirror lateral features for lefties so "inside/outside" means the same thing
    lefty = d["stand"] == "L"
    for c in ["plate_x", "intercept_ball_minus_batter_pos_x_inches", "attack_direction", "pfx_x"]:
        d.loc[lefty, c] = -d.loc[lefty, c]
    return d[FEATURES].astype(float).to_numpy()


def _explode_cells(cells: pd.DataFrame) -> pd.DataFrame:
    """One row per swing-slot in a cell, carrying category + magnitude (if known)."""
    recs = []
    for _, r in cells.iterrows():
        rec = {"batter": int(r["id"]), "count": r["count"], "contact_code": int(r["contact_code"]),
               "pt_key": r[PITCH_COL], "n_cell": int(r["n_swings"])}
        for a in "xyz":
            cat = r[SPLIT_COL[a]]
            rec[f"{a}_cat"] = cat
            col = AVG_COL.get((a, cat))
            rec[f"{a}_val"] = float(r[col]) if col and pd.notna(r.get(col)) else np.nan
        for _ in range(rec["n_cell"]):
            recs.append(dict(rec))
    return pd.DataFrame(recs)


def resolve_contact(sv: Savant, sw: pd.DataFrame, day: str, season: str, workers: int,
                    whiffs: pd.DataFrame) -> pd.DataFrame:
    """Resolve every swing the whiff service did not: balls in play, fouls, foul tips."""
    done = set(whiffs["swing_id"]) if len(whiffs) else set()
    todo = sw[~sw["swing_id"].isin(done)]
    jobs = sorted({(c, int(k)) for c, k in zip(todo["count"], todo["contact_code"])})
    with cf.ThreadPoolExecutor(workers) as ex:
        frames = list(ex.map(lambda ck: leaderboard_cells(sv, day, season, *ck), jobs))
    frames = [f for f in frames if len(f)]
    if not frames:
        return pd.DataFrame()
    slots = _explode_cells(pd.concat(frames, ignore_index=True))
    slots["slot_id"] = np.arange(len(slots))

    # code-9 cells also hold the whiffs already resolved exactly: retire those slots
    if len(whiffs):
        w = sw.merge(whiffs[["swing_id", "x_cat", "y_cat", "z_cat"]], on="swing_id")
        k9 = ["batter", "count", "contact_code", "pt_key", "x_cat", "y_cat", "z_cat"]
        s9 = slots[slots.contact_code == 9]
        drop = []
        for k, g in w.groupby(k9):
            ids = s9[(s9[k9] == pd.Series(k, index=k9)).all(axis=1)]["slot_id"].tolist()
            drop += ids[:len(g)]
        slots = slots[~slots["slot_id"].isin(drop)]

    swings = todo.copy()
    assigned = []

    def match(key, swings, slots, models=None, label=None):
        """Assign within groups sharing `key`. Returns leftovers."""
        ambiguous = []
        gsl = {k: g for k, g in slots.groupby(key)}
        for k, g_sw in swings.groupby(key):
            g_sl = gsl.get(k)
            if g_sl is None:
                continue
            if len(g_sw) == 1 and len(g_sl) == 1:
                row = g_sl.iloc[0].to_dict()
                row.update(swing_id=g_sw.iloc[0]["swing_id"], assign=label or "unique")
                assigned.append(row)
            else:
                ambiguous.append((g_sw, g_sl))
        return ambiguous

    key1 = ["batter", "count", "contact_code", "pt_key"]
    amb = match(key1, swings, slots)
    models = train_models(sw, pd.DataFrame(assigned))
    for g_sw, g_sl in amb:
        assigned.extend(assign_cell(g_sw, g_sl, models))

    # pass 2: anything left (rare pitch codes, odd cells) matched without pitch type
    used_sw = {a["swing_id"] for a in assigned}
    used_sl = {a["slot_id"] for a in assigned}
    left_sw = swings[~swings["swing_id"].isin(used_sw)]
    left_sl = slots[~slots["slot_id"].isin(used_sl)]
    if len(left_sw) and len(left_sl):
        key2 = ["batter", "count", "contact_code"]
        for g_sw, g_sl in match(key2, left_sw, left_sl, label="unique_no_pitch"):
            assigned.extend(assign_cell(g_sw, g_sl, models))

    out = pd.DataFrame(assigned)
    if out.empty:
        return pd.DataFrame()
    for a in "xyz":
        known = out[f"{a}_val"].notna()
        out[f"{a}_src"] = np.where(known, np.where(out["n_cell"] > 1, "cell_mean", "exact_cell"),
                                   "band_only")
    out = out.rename(columns={"x_val": "x_in", "y_val": "y_ms", "z_val": "z_in"})
    return out[["swing_id", "x_in", "y_ms", "z_in", "x_cat", "y_cat", "z_cat",
                "x_src", "y_src", "z_src", "n_cell", "assign"]]


def train_models(con: pd.DataFrame, assigned: pd.DataFrame) -> dict:
    from sklearn.ensemble import HistGradientBoostingClassifier
    if assigned.empty:
        return {}
    tr = con.merge(assigned[["swing_id", "x_cat", "y_cat", "z_cat"]], on="swing_id")
    if len(tr) < 50:
        return {}
    X = _features(tr)
    models = {}
    for a in "xyz":
        y = tr[f"{a}_cat"].to_numpy()
        if len(set(y)) < 2:
            continue
        m = HistGradientBoostingClassifier(max_iter=200, learning_rate=0.08, max_leaf_nodes=15,
                                           l2_regularization=1.0, random_state=0)
        m.fit(X, y)
        models[a] = m
    return models


def assign_cell(g_sw: pd.DataFrame, g_sl: pd.DataFrame, models: dict) -> list[dict]:
    """Hungarian assignment of swings to cell slots maximising category log-likelihood."""
    from scipy.optimize import linear_sum_assignment
    X = _features(g_sw)
    cost = np.zeros((len(g_sw), len(g_sl)))
    for a, m in models.items():
        P = m.predict_proba(X)
        idx = {c: i for i, c in enumerate(m.classes_)}
        for j, cat in enumerate(g_sl[f"{a}_cat"].to_numpy()):
            p = P[:, idx[cat]] if cat in idx else np.full(len(g_sw), 1e-3)
            cost[:, j] -= np.log(np.clip(p, 1e-4, 1))
    ri, ci = linear_sum_assignment(cost)
    tied = len(set(map(tuple, g_sl[[f"{a}_cat" for a in "xyz"]].to_numpy()))) == 1
    if not models and not tied:
        return []
    out = []
    for i, j in zip(ri, ci):
        row = g_sl.iloc[j].to_dict()
        row["swing_id"] = g_sw.iloc[i]["swing_id"]
        row["assign"] = "shared_identical" if tied else "model"
        out.append(row)
    return out


# ------------------------------------------------------------- tier 3: bins
DIST = SAVANT + "/leaderboard/bat-tracking/swing-timing-distribution/player/{}"
BIN_W = {"x": 2.0, "y": 2.0, "z": 1.0}       # bins are centred: bin b covers [b - w/2, b + w/2)


def distribution(sv: Savant, batter: int, day: str, season: str) -> dict:
    p = [("type", "batter"), ("season[]", season), ("gameType[]", "R"),
         ("dateStart", day), ("dateEnd", day), ("split[]", PITCH_SPLIT)]
    return json.loads(sv.get(DIST.format(batter), p, "dist"))


def _bin_of(v: float, w: float) -> float:
    return float(np.floor(v / w + 0.5) * w)


def _allowed_bins(a: str, cat, val, src, bins: list[float]) -> list[float]:
    w, band = BIN_W[a], BANDS[a]
    if src in ("exact_service", "exact_cell") and pd.notna(val):
        return [_bin_of(val, w)]
    lo_cat, mid_cat, hi_cat = CATS[a]
    out = []
    for b in bins:
        lo, hi = b - w / 2, b + w / 2
        if cat == mid_cat and lo <= band and hi >= -band:
            out.append(b)
        elif cat == hi_cat and hi > band:
            out.append(b)
        elif cat == lo_cat and lo < -band:
            out.append(b)
    return out


def _solve(swings: list[dict], bins: list[dict], tol: float = 6e-4, cap: int = 500):
    """Enumerate assignments of swings to bins honouring bin counts, allowed bins and each
    bin's mean run value. Returns {swing_index: set(possible bins)} or None if infeasible."""
    order = sorted(range(len(swings)), key=lambda i: len(swings[i]["allowed"]))
    cap_left = {b["bin"]: b["n"] for b in bins}
    target = {b["bin"]: b["avg_run_exp"] for b in bins}
    members = {b["bin"]: [] for b in bins}
    poss = {i: set() for i in range(len(swings))}
    found = 0

    def ok_partial(b):
        if cap_left[b] == 0:
            re = [swings[i]["re"] for i in members[b]]
            return abs(np.mean(re) - target[b]) <= tol
        return True

    def rec(k):
        nonlocal found
        if found >= cap:
            return
        if k == len(order):
            if all(v == 0 for v in cap_left.values()):
                found += 1
                for b, ms in members.items():
                    for i in ms:
                        poss[i].add(b)
            return
        i = order[k]
        for b in swings[i]["allowed"]:
            if cap_left.get(b, 0) <= 0:
                continue
            cap_left[b] -= 1
            members[b].append(i)
            if ok_partial(b):
                rec(k + 1)
            members[b].pop()
            cap_left[b] += 1

    rec(0)
    return poss if found else None


def refine_bins(sv: Savant, out: pd.DataFrame, day: str, season: str, workers: int) -> pd.DataFrame:
    """Narrow band-only (and cell-mean) components to Savant's distribution bins."""
    season = day[:4]
    res = out[out["y_cat"].notna()].copy()
    res["re"] = res["delta_run_exp"].fillna(0.0).astype(float)
    res["pt_key"] = res["pitch_type"].map(lambda p: PITCH_MAP.get(p, p))
    batters = sorted(res["batter"].unique())
    with cf.ThreadPoolExecutor(workers) as ex:
        dists = dict(zip(batters, ex.map(lambda b: distribution(sv, int(b), day, season), batters)))
    est = {}
    for b, g_b in res.groupby("batter"):
        d = dists[b]
        for a in "xyz":
            rows = pd.DataFrame(d.get(a) or [])
            if rows.empty:
                continue
            for pt, g in g_b.groupby("pt_key"):
                bins = rows[rows[PITCH_SPLIT] == pt][["bin", "n", "avg_run_exp"]]
                bins = bins.astype(float).to_dict("records")
                if not bins or sum(x["n"] for x in bins) != len(g):
                    continue
                cand = [x["bin"] for x in bins]
                sws = [{"re": r["re"], "allowed": _allowed_bins(a, r[f"{a}_cat"], r[f"{a}_" + ("ms" if a == "y" else "in")],
                                                                  r[f"{a}_src"], cand)} for _, r in g.iterrows()]
                poss = _solve(sws, bins)
                if poss is None:
                    continue
                for i, (_, r) in enumerate(g.iterrows()):
                    est[(r["swing_id"], a)] = sorted(poss[i])
    out = out.copy()
    for a in "xyz":
        unit = "ms" if a == "y" else "in"
        w = BIN_W[a]
        lo, hi = [], []
        for sid in out["swing_id"]:
            p = est.get((sid, a))
            lo.append(min(p) - w / 2 if p else np.nan)
            hi.append(max(p) + w / 2 if p else np.nan)
        lo, hi = np.array(lo), np.array(hi)
        # intersect bin range with what the category already guarantees
        band = BANDS[a]
        cat = out[f"{a}_cat"].to_numpy()
        mid_c, hi_c, lo_c = cat == CATS[a][1], cat == CATS[a][2], cat == CATS[a][0]
        lo = np.where(mid_c, np.maximum(lo, -band), np.where(hi_c, np.maximum(lo, band), lo))
        hi = np.where(mid_c, np.minimum(hi, band), np.where(lo_c, np.minimum(hi, -band), hi))
        out[f"{a}_{unit}_lo"], out[f"{a}_{unit}_hi"] = lo, hi
        val = out[f"{a}_{unit}"]
        exact = out[f"{a}_src"].isin(["exact_service", "exact_cell"])
        mid = (out[f"{a}_{unit}_lo"] + out[f"{a}_{unit}_hi"]) / 2
        out[f"{a}_{unit}_est"] = np.where(exact, val, mid)
        out.loc[exact, [f"{a}_{unit}_lo", f"{a}_{unit}_hi"]] = np.c_[val[exact], val[exact]]
        single = (~exact) & ((out[f"{a}_{unit}_hi"] - out[f"{a}_{unit}_lo"]) <= w + 1e-9)
        out.loc[single, f"{a}_src"] = "bin"
        multi = (~exact) & out[f"{a}_{unit}_lo"].notna() & ~single
        out.loc[multi, f"{a}_src"] = "bin_range"
    return out


# ---------------------------------------------------------------------- main
def process_day(sv: Savant, day: str, workers: int, bins: bool = False) -> pd.DataFrame:
    season = day[:4]
    sw = statcast_swings(sv, day)
    if sw.empty:
        return pd.DataFrame()
    whiffs = resolve_whiffs(sv, sw, day, season, workers)
    contact = resolve_contact(sv, sw, day, season, workers, whiffs)
    parts = [p for p in (whiffs, contact) if len(p)]
    comp = pd.concat(parts, ignore_index=True) if parts else pd.DataFrame(columns=["swing_id"])
    keep = ["swing_id", "game_date", "game_pk", "at_bat_number", "pitch_number", "inning",
            "batter", "pitcher", "player_name", "stand", "p_throws", "count", "pitch_type",
            "release_speed", "plate_x", "plate_z", "description", "contact_code", "bat_speed",
            "swing_length", "attack_angle", "miss_distance", "launch_speed", "launch_angle",
            "delta_run_exp"]
    out = sw[keep].merge(comp, on="swing_id", how="left")
    # secondary goal: ahead / on time / behind
    out["timing"] = out["y_cat"].map({"Early": "ahead", "OnTime": "on_time", "Late": "behind"})
    if bins:
        out = refine_bins(sv, out, day, season, workers)
    return out


VALIDATE_RATES = {("x", "Flail"): "flailed_percent", ("x", "Tiedup"): "tied_up_percent",
                  ("y", "Early"): "early_percent", ("y", "Late"): "late_percent",
                  ("z", "Over"): "over_percent", ("z", "Under"): "under_percent"}


def validate_day(sv: Savant, day: str, out: pd.DataFrame) -> dict:
    """Health check: roll the day's per-swing categories back up by batter and compare with
    Savant's own leaderboard for that date. A healthy day matches for ~100% of batters; a drop
    means Savant changed something (fields, caps, codes) or a request silently failed."""
    p = [("type", "batter"), ("season[]", day[:4]), ("gameType[]", "R"), ("min", "1"),
         ("minSplit", "1"), ("dateStart", day), ("dateEnd", day), ("csv", "true")]
    txt = sv.get(LEADERBOARD, p, "validate")
    if txt.count("\n") < 1:
        return {"day": day, "batters": 0, "match_share": None}
    lb = pd.read_csv(io.StringIO(txt)).set_index("id")
    r = out[out["y_cat"].notna()]
    ok = 0
    for b, row in lb.iterrows():
        g = r[r["batter"] == b]
        n = int(row["n_swings"])
        good = len(g) == n
        for (ax, cat), col in VALIDATE_RATES.items():
            want = round(float(row[col]) * n) if pd.notna(row.get(col)) else 0
            good &= int((g[f"{ax}_cat"] == cat).sum()) == want
        ok += bool(good)
    return {"day": day, "batters": int(len(lb)), "match_share": ok / len(lb) if len(lb) else None,
            "swings_savant": int(lb["n_swings"].sum()), "swings_resolved": int(len(r))}


def daterange(a: str, b: str):
    d0, d1 = date.fromisoformat(a), date.fromisoformat(b)
    while d0 <= d1:
        yield d0.isoformat()
        d0 += timedelta(days=1)


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("start")
    ap.add_argument("end", nargs="?")
    ap.add_argument("--out", default="swing_direction.csv", help="single combined CSV (ignored with --out-dir)")
    ap.add_argument("--out-dir", default=None,
                    help="write one file per day, swings_YYYY-MM-DD.csv (+ validate_YYYY-MM-DD.json)")
    ap.add_argument("--cache", default=".savant_cache")
    ap.add_argument("--workers", type=int, default=4)
    ap.add_argument("--bins", action="store_true",
                    help="tier 3: narrow in-band values to Savant's distribution bins (+1 request per batter-day)")
    ap.add_argument("--refresh", action="store_true",
                    help="ignore cached responses and re-fetch (use for recent days Savant may revise)")
    ap.add_argument("--validate", action="store_true",
                    help="compare each day with Savant's leaderboard (+1 request per day)")
    ap.add_argument("--min-match", type=float, default=0.99,
                    help="with --validate, exit 2 if any day's batter match share is below this")
    args = ap.parse_args()
    sv = Savant(Path(args.cache), refresh=args.refresh)
    out_dir = Path(args.out_dir) if args.out_dir else None
    if out_dir:
        out_dir.mkdir(parents=True, exist_ok=True)
    frames, failed, suspect = [], [], []
    for d in daterange(args.start, args.end or args.start):
        t = time.time()
        if out_dir and (out_dir / f"swings_{d}.csv").exists() and not args.refresh:
            print(f"{d}: already written, skipping (use --refresh to redo)", file=sys.stderr)
            continue
        try:
            df = process_day(sv, d, args.workers, args.bins)
        except Exception as e:                          # one bad day must not stop a backfill
            failed.append(d)
            print(f"{d}: FAILED: {type(e).__name__}: {e}", file=sys.stderr)
            continue
        if df.empty:
            print(f"{d}: no games", file=sys.stderr)
            continue
        msg = (f"{d}: {len(df)} swings, {df['y_cat'].notna().mean():.1%} resolved "
               f"({time.time() - t:.0f}s, {sv.n_requests} requests so far)")
        if args.validate:
            v = validate_day(sv, d, df)
            msg += f"; validate: {v['match_share']:.1%} of {v['batters']} batters match Savant" \
                if v["match_share"] is not None else "; validate: no leaderboard rows"
            if v["match_share"] is not None and v["match_share"] < args.min_match:
                suspect.append(d)
            if out_dir:
                (out_dir / f"validate_{d}.json").write_text(json.dumps(v, indent=1))
        print(msg, file=sys.stderr)
        if out_dir:
            df.to_csv(out_dir / f"swings_{d}.csv", index=False)
        else:
            frames.append(df)
    if frames:
        pd.concat(frames, ignore_index=True).to_csv(args.out, index=False)
        print(f"wrote {args.out}", file=sys.stderr)
    if failed:
        print(f"failed days: {', '.join(failed)}", file=sys.stderr)
    if suspect:
        print(f"days below --min-match: {', '.join(suspect)}", file=sys.stderr)
    sys.exit(1 if failed else 2 if suspect else 0)


if __name__ == "__main__":
    main()
