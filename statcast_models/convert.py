"""Baseball Savant / Statcast search rows -> the scorer's input format ("statfast").

The models were trained on MLB Stats API pitch data. Savant's export carries the same tracking,
but a few columns are measured differently (checked pitch by pitch against the training data on
2025-09-15 and 2026-09-15):

    release_pos_x/z   Savant: the release point (at release_pos_y, ~54 ft). Training data: the
                      9-parameter fit's position at y = 50 ft. Converted by stepping the fit back
                      to y = 50 (matches to < 0.01 ft; Savant rounds to 0.01).
    plate_x/z         Savant's are measured separately (up to 0.19 ft away). Training data: the
                      fit's position at the front of the plate (y = 17/12 ft). Recomputed from
                      the fit (matches to < 0.001 ft).
    pfx_x/pfx_z       feet, catcher's view -> statsapi hb = -12 * pfx_x, ivb = 12 * pfx_z (in).
    balls/strikes     Savant's are the count before the pitch (the scorer is run with
                      count="pre"); the training data's are after it.
    description       -> statsapi call codes (B *B C S W T F X L M O H P ...), for the swing/take
                      filter and the observed outcome. Bunts in play are found in ``des``.
    at_bat_number     1-based -> at_bat_index (0-based); only orders and groups pitches.

Everything else (velocity, extension, spin, the 9-parameter velocities and accelerations,
sz_top/sz_bot, events, ids, home_team) is used as is.
"""

from __future__ import annotations

import numpy as np
import pandas as pd

Y_FIT = 50.0  # ft
Y_PLATE = 17 / 12  # ft: front of home plate

# Savant description -> MLB Stats API call code. Anything unlisted (automatic balls/strikes,
# intentional balls, unknowns) gets no code and is left out of the swing/take models.
CALL_CODES = {
    "ball": "B",
    "blocked_ball": "*B",
    "called_strike": "C",
    "swinging_strike": "S",
    "swinging_strike_blocked": "W",
    "foul_tip": "T",
    "foul": "F",
    "hit_into_play": "X",
    "foul_bunt": "L",
    "missed_bunt": "M",
    "bunt_foul_tip": "O",
    "hit_by_pitch": "H",
    "pitchout": "P",
    "foul_pitchout": "R",
    "swinging_pitchout": "Q",
}

REQUIRED = [
    "game_pk", "game_date", "at_bat_number", "pitch_number", "pitcher", "batter",
    "p_throws", "stand", "pitch_type", "balls", "strikes",
    "release_speed", "release_extension", "release_pos_x", "release_pos_y", "release_pos_z",
    "vx0", "vy0", "vz0", "ax", "ay", "az", "release_spin_rate", "spin_axis",
    "sz_top", "sz_bot",
]  # fmt: skip


def _time_to(y, vy0: np.ndarray, ay: np.ndarray) -> np.ndarray:
    """Time (s) from the y = 50 ft fit plane to the plane at ``y`` (negative = before it)."""
    ay = np.where(np.abs(ay) < 1e-6, 1e-6, ay)
    return (-np.sqrt(np.maximum(vy0**2 + 2 * ay * (y - Y_FIT), 0.0)) - vy0) / ay


def to_statfast(sc: pd.DataFrame) -> pd.DataFrame:
    """Savant rows -> scorer rows, one for one and in the same order. Savant's own plate_x/z and
    release point are kept as savant_plate_x/z and savant_release_pos_x/z."""
    missing = [c for c in REQUIRED if c not in sc]
    if missing:
        raise ValueError(f"Statcast data is missing column(s): {missing}")
    df = sc.copy()
    f = {c: pd.to_numeric(df[c], errors="coerce").to_numpy(float)
         for c in ("vx0", "vy0", "vz0", "ax", "ay", "az", "release_pos_x", "release_pos_y",
                   "release_pos_z")}  # fmt: skip
    t_rel = _time_to(f["release_pos_y"], f["vy0"], f["ay"])  # release, per pitch
    t_plate = _time_to(Y_PLATE, f["vy0"], f["ay"])
    df["savant_release_pos_x"], df["savant_release_pos_z"] = df["release_pos_x"], df["release_pos_z"]
    df["savant_plate_x"] = df.get("plate_x", np.nan)
    df["savant_plate_z"] = df.get("plate_z", np.nan)
    x0 = f["release_pos_x"] - f["vx0"] * t_rel - 0.5 * f["ax"] * t_rel**2
    z0 = f["release_pos_z"] - f["vz0"] * t_rel - 0.5 * f["az"] * t_rel**2
    df["release_pos_x"], df["release_pos_z"], df["release_pos_y"] = x0, z0, Y_FIT
    df["plate_x"] = x0 + f["vx0"] * t_plate + 0.5 * f["ax"] * t_plate**2
    df["plate_z"] = z0 + f["vz0"] * t_plate + 0.5 * f["az"] * t_plate**2
    if {"pfx_x", "pfx_z"} <= set(df.columns):
        df["hb"] = -12.0 * pd.to_numeric(df["pfx_x"], errors="coerce")
        df["ivb"] = 12.0 * pd.to_numeric(df["pfx_z"], errors="coerce")
    df["at_bat_index"] = pd.to_numeric(df["at_bat_number"]).astype("int64") - 1
    df["game_date"] = pd.to_datetime(df["game_date"])
    df["season"] = df["game_date"].dt.year
    if "description" in df:
        df["call_code"] = df["description"].astype("string").map(CALL_CODES)
    if "des" in df:
        df["event_desc"] = df["des"]
    if "player_name" in df and "pitcher_name" not in df:
        df["pitcher_name"] = df["player_name"]
    for c in ("balls", "strikes"):
        df[c] = pd.to_numeric(df[c], errors="coerce")
    return df
