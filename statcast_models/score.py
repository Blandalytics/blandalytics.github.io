"""Score Statcast pitches with the Stuff, PLV and Location models.

The engine is the published pitch-modeling scorer (engine/score_pitches.py and its models and
constants, copied unchanged; engine/SOURCE is the pitch-modeling commit). This module only
converts Savant rows to its input (convert.py) and renames its output.

Per pitch, from the pitcher's side (+ = good for the pitcher), in runs per pitch:

    stuff_rv          Stuff: the pitch's physical traits over the league's location mix, valued
                      in each count at that count's run values, then averaged over the league
                      count mix (the same mix for every pitch)
    stuff_asused_rv   Stuff at the pitch's actual count (league location mix)
    plv_rv            PLV: the pitch at its actual location and count
    location_rv       Location: plv_rv - stuff_asused_rv, what the location added to the stuff
    observed_rv       the actual outcome's run value in its count

and the nine outcome probabilities behind Stuff, Stuff as used and PLV:

    stuff_p_<o>, stuff_asused_p_<o>, plv_p_<o>   o in ball, called_strike, swinging_strike,
                                                 foul, field_out, single, double, triple,
                                                 home_run (each set sums to 1)
"""

from __future__ import annotations

import sys
from pathlib import Path

import numpy as np
import pandas as pd

from . import convert

ENGINE = Path(__file__).resolve().parent / "engine"
if str(ENGINE) not in sys.path:  # the engine's modules import each other by bare name
    sys.path.insert(0, str(ENGINE))
import abs_2026  # noqa: E402
import score_pitches as sp  # noqa: E402

OUTCOMES = sp.OUTCOMES
KINDS = {"stuff": "stuff", "stuff_asused": "stuff_asused", "pitching": "plv"}  # engine -> ours
VALUES = {"stuff_rv": "stuff_rv", "stuff_rv_asused": "stuff_asused_rv",
          "pitching_rv": "plv_rv", "location_rv": "location_rv"}  # fmt: skip
PARTS = tuple(sp.RV_SUBSETS)  # balls, strikes, bbe
ID_COLS = ["game_pk", "game_date", "game_type", "inning", "inning_topbot", "at_bat_number",
           "pitch_number", "pitcher", "player_name", "batter", "p_throws", "stand",
           "pitch_type", "pitch_name", "balls", "strikes", "description", "events"]  # fmt: skip

_CACHE: dict = {}


def load(models_dir: Path | None = None, constants_dir: Path | None = None) -> dict:
    """The four models and the run-value constants (loaded once per process and directory)."""
    models_dir = Path(models_dir or ENGINE / "models")
    constants_dir = Path(constants_dir or ENGINE / "constants")
    key = (models_dir, constants_dir)
    if key not in _CACHE:
        mix, _, by_count = sp.load_constants(constants_dir)
        _CACHE[key] = {
            "models": sp.load_models(models_dir),
            "mix": mix, "by_count": by_count,
            "abs": abs_2026.load(constants_dir / abs_2026.FILE),
        }  # fmt: skip
    return _CACHE[key]


def score_statcast(
    statcast: pd.DataFrame,
    probs: bool = True,
    parts: bool = False,
    abs_2026_adjust: bool = True,
    keep: list[str] | None = None,
    models_dir: Path | None = None,
    constants_dir: Path | None = None,
    workers: int | None = None,
    kernel: str | None = None,
) -> pd.DataFrame:
    """Per-pitch Stuff, PLV and Location for Baseball Savant / Statcast search rows.

    Returns one row per input row, in input order. Pitches the models don't value have
    ``scored`` False and empty values: no swing/take decision (automatic and intentional balls,
    bunts), missing tracking, or a pitch outside the fastball/breaking/offspeed groups
    (knuckleballs, eephuses, position players' lobs).

    Pass whole games: the pitch groups and each pitch's difference from the pitcher's primary
    fastball are worked out per pitcher-game from the pitches given.

    probs            add the nine outcome probabilities for Stuff, Stuff as used and PLV
    parts            add each run value's split into balls, strikes and batted balls
    abs_2026_adjust  2026 pitches get the pre-ABS reference zone and the 2026 recalibration
                     (as on the site); False scores 2026 against the ABS zone as is
    keep             extra Statcast columns to carry into the output
    """
    if statcast.empty:
        raise ValueError("no pitches to score")
    m = load(models_dir, constants_dir)
    raw = convert.to_statfast(statcast.reset_index(drop=True))
    env = m["abs"] if abs_2026_adjust else None
    pitches, _ = sp.score(raw, m["models"], m["mix"], m["by_count"], count="pre",
                          env=env, workers=workers, kernel=kernel)  # fmt: skip

    cols = {"group": "pitch_group", "model": "model"}
    for src, dst in VALUES.items():
        cols[src] = dst
        if parts:
            cols.update({f"{src}_{p}": f"{dst}_{p}" for p in PARTS})
    if "observed_rv" in pitches:
        cols.update({"observed": "observed", "observed_rv": "observed_rv"})
    if probs:
        for src, dst in KINDS.items():
            cols.update({f"p_{o}_{src}": f"{dst}_p_{o}" for o in OUTCOMES})
    vals = pitches.set_index("input_row")[list(cols)].rename(columns=cols)

    ids = [c for c in [*ID_COLS, *(keep or [])] if c in statcast]
    out = statcast.reset_index(drop=True)[list(dict.fromkeys(ids))].copy()
    out["scored"] = False
    out.loc[vals.index, "scored"] = True
    out = out.join(vals)
    if "pitch_group" in out:
        out["pitch_group"] = out["pitch_group"].astype("string")
    return out


def summary(scored: pd.DataFrame) -> dict:
    """League means per 100 pitches of the scored rows (a quick sanity check)."""
    s = scored[scored["scored"]]
    cols = [c for c in ("stuff_rv", "stuff_asused_rv", "plv_rv", "location_rv", "observed_rv")
            if c in s]  # fmt: skip
    return {"pitches": int(len(s)), "unscored": int((~scored["scored"]).sum()),
            **{f"{c}_per100": round(100 * float(np.nanmean(s[c])), 3) for c in cols}}  # fmt: skip
