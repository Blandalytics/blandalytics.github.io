"""What a season's pitch types need that its game cards don't carry, for the Pitch Type Card
page (pitcher-cards/pitch-type.html): season.py pools the rest of a type's stats from the game
cards, as the season card's table has them, and writes both to the season's types.json.

From the season's pitches in the data files, for each pitcher and pitch type:

- Ext and HAVAA, the mean release extension and height-adjusted vertical approach angle, as
  prep.py has them for a game's primary fastball;
- Chase%, the swings at pitches outside the zone (prep.flags' chase);
- Loc+, the mean location run value on the season scale the card's Stuff+ and PLV+ are on
  (pitcher_season_pitch_type), which is Model Drilldown's Location+. The season is scored in
  one go (about 90 seconds on four cores for MLB's): the game cards have only each game's
  overall Location."""

from __future__ import annotations

import datetime as dt

import backfill
import pandas as pd

import fetch
import prep
from pitch_model import KEYS, SEASON_TYPE, PitchModel

MEASURED = {"Ext": "extension", "HAVAA": "HAVAA", "Chase%": "chase", "Loc+": "location_rv"}


def season_pitches(s, level, sched: dict, cache: str) -> pd.DataFrame:
    """Every tracked pitch of the season's games (``sched``, season.schedule's): from the data
    files, and for the days they don't reach yet (the last two or so) from the same pull that
    writes them."""
    store = fetch.DataStore(cache, s, sport=level.game_cards)
    dates = sorted(dt.date.fromisoformat(g.date) for g in sched.values() if g.final)
    first, last = dates[0], dates[-1]
    settled = min(last, store.last_finalized or dt.date.min)
    parts = [store.stored(first, settled)] if settled >= first else []
    if settled < last:
        start = max(first, settled + dt.timedelta(days=1))
        late = backfill.schedule(s, level.sport, start.isoformat(), last.isoformat())
        late = {pk: g for pk, g in late.items() if pk in sched}
        parts.append(backfill.pull(s, level.sport, late, 4)[list(fetch.CARD_COLUMNS)])
    df = fetch._concat(*parts)
    # a game suspended in one month and finished in another is in both months' files, whole:
    # kept once, on the date it was finished (as season.schedule has it)
    df = df[df["game_pk"].isin(sched)].drop_duplicates(list(KEYS), keep="last")
    return df.reset_index(drop=True)


def measured(s, level, sched: dict, cache: str) -> dict[tuple[int, str], dict[str, float]]:
    """The MEASURED stats of each (pitcher id, pitch type) of the season at ``level`` (a
    season.Level)."""
    df = season_pitches(s, level, sched, cache)
    model = PitchModel(cache, s)
    # the 2026 ABS adjustment is MLB's alone, as on the game cards
    values = model.score(df, abs_env=level.sport == 1, workers=None)
    p = prep.base(df)
    prep.flags(p)
    prep.approach_angles(p)
    p["pitcher"] = df["pitcher"].astype(int)
    keys = pd.MultiIndex.from_arrays([df[k] for k in KEYS])
    p["location_rv"] = values["location_rv"].reindex(keys).to_numpy()
    t = p.groupby(["pitcher", "pitchType"])[list(MEASURED.values())].mean().astype(float)
    t.columns = list(MEASURED)
    t["Chase%"] *= 100
    t["Loc+"] = [model.plus(v, "location_rv", SEASON_TYPE) for v in t["Loc+"]]
    return t.to_dict("index")
