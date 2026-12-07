"""Download pitch-level Statcast data from Baseball Savant's search export, one day per request
(a request returns at most 25,000 rows; a full MLB day is about 4,500)."""

from __future__ import annotations

import io
import sys
import time
import urllib.parse
import urllib.request
from datetime import date, timedelta

import pandas as pd

URL = "https://baseballsavant.mlb.com/statcast_search/csv"
USER_AGENT = "Mozilla/5.0 (compatible; statcast-models)"
ROW_LIMIT = 25_000
# Savant game-type codes: R regular season, F wild card, D division series, L league
# championship, W World Series, S spring training, E exhibition, A All-Star
DEFAULT_GAME_TYPES = ("R",)


def _days(start: date, end: date):
    d = start
    while d <= end:
        yield d
        d += timedelta(days=1)


def fetch_day(day: date, game_types=DEFAULT_GAME_TYPES, retries: int = 3) -> pd.DataFrame:
    """Every pitch Savant has for one day (empty frame for a day without games)."""
    params = {
        "all": "true", "type": "details", "player_type": "pitcher",
        "hfGT": "".join(f"{g}|" for g in game_types),
        "game_date_gt": day.isoformat(), "game_date_lt": day.isoformat(),
    }  # fmt: skip
    req = urllib.request.Request(f"{URL}?{urllib.parse.urlencode(params)}",
                                 headers={"User-Agent": USER_AGENT})  # fmt: skip
    for attempt in range(retries):
        try:
            with urllib.request.urlopen(req, timeout=120) as resp:
                text = resp.read().decode("utf-8-sig")
            break
        except OSError as err:  # URLError, timeouts, resets
            if attempt == retries - 1:
                raise RuntimeError(f"Savant request for {day} failed: {err}") from err
            time.sleep(5 * (attempt + 1))
    if not text.strip() or text.lstrip().startswith("<"):
        return pd.DataFrame()
    df = pd.read_csv(io.StringIO(text), low_memory=False)
    if len(df) >= ROW_LIMIT:
        raise RuntimeError(f"{day}: Savant returned {len(df):,} rows, its limit; data may be cut off")
    return df


def fetch(start, end=None, game_types=DEFAULT_GAME_TYPES, verbose: bool = True) -> pd.DataFrame:
    """Every pitch from ``start`` to ``end`` (inclusive; dates or 'YYYY-MM-DD'), in game order."""
    start = date.fromisoformat(str(start))
    end = date.fromisoformat(str(end)) if end else start
    frames = []
    for day in _days(start, end):
        df = fetch_day(day, game_types)
        if verbose:
            print(f"  {day}: {len(df):,} pitches", file=sys.stderr, flush=True)
        if len(df):
            frames.append(df)
    if not frames:
        return pd.DataFrame()
    out = pd.concat(frames, ignore_index=True)
    return out.sort_values(["game_date", "game_pk", "at_bat_number", "pitch_number"],
                           kind="stable").reset_index(drop=True)  # fmt: skip
