"""Season cards: each pitcher's regular season, pooled from the bucket's per-game card data
into a card dict that card.js draws with its season layout, for the Season Cards page
(pitcher-cards/season.html).

    python season.py --publish                    # this season's MLB cards, into the bucket
    python season.py --level aaa --publish        # Triple-A's (afx: Single-A's, lidom: LIDOM's)
    python season.py --year 2023 --publish        # a past season's, from the archive
    python season.py --out ../../pitcher-cards    # into a folder instead (cards/mlb/seasons/)
    python season.py --out DIR 694819 808967      # only these pitchers
    python season.py --archive DIR                # build_site.py --out DIR's game cards, into
                                                  # the archive a past season is pooled from
    python season.py --cuts                       # the season cuts and colour bins

A level is one of LEVELS: MLB, Triple-A (aaa), Single-A (afx, whose Statcast is the Florida
State League's alone) or the World Baseball Classic (int), each a Stats API sport code as the
game cards' are, or the Dominican Winter League (lidom), one league of the game cards' winter
leagues (win, which also has the Arizona Fall League): its cards are pooled from win's game
cards in its schedule, and its lines are its league's alone. A season is its regular-season
games at that level (the level's schedule, gameType R); LIDOM's, which runs from October into
December, is the year it begins; the World Baseball Classic's is its tournament (pool play
and the knockout rounds, gameTypes F, D, L and W), without its exhibitions, and its card is
titled for the tournament rather than a season. This season's game
cards are the Game Cards page's (cards/<level>/data/<date>.json); a past season's, built the
same way but without comparison seasons, are kept apart in cards/<level>/archive/<date>.json
so the Game Cards page doesn't list them (MLB's alone so far). Each day is fetched once into
--cache. A pitcher's games are pooled into:

- the summary line, in segments: IP, ERA, WHIP, strikeouts, K% and BB% from the level's
  season line in MLB's Stats API, and CSW% from the pitches;
- the bio's age, his age on June 30 of the season (as FanGraphs and Baseball-Reference give
  it: a game card's is his age today);
- the Stuff, Location and PLV means, each game's mean weighted by the pitches it graded;
  card.js letters them on its SEASON_GRADE_CUTS, which --cuts fits as grade_cuts.py fits
  the game cuts (every pitcher's season, weighted by his pitches, to grade_cuts.TARGET);
- the usage and the pitch type table, from the pitches as prep.game_table makes a game's,
  but with Stuff+ and PLV+ on the season scale: a pitch's are on the game cards' scale
  (pitch_model's pitcher_game_pitch_type, every pitcher's pitch type in one game), and
  a type's season mean of them goes onto the pitcher_season_pitch_type scale of the
  same plus_scale_constants (every pitcher's pitch type over a season), as Model
  Drilldown's are. Season means bunch far tighter than single games', so the same run
  value is further from 100 there (PLV+ about 2.4 times as far, Stuff+ 1.1). card.js
  colours them on its SEASON_TYPE_BINS, which --cuts fits too. The primary fastball's
  extension and HAVAA, which the pitches don't carry, are its games' values weighted by
  its pitches in them;
- Movement as three KDE tiers per pitch type, each type on its own Scott kernel (as
  scipy's gaussian_kde sets it) widened MOVEMENT_BW times, as shapes.py widens its (seaborn's
  bw_adjust), so the tails a 95% edge runs through come out smooth; the grid is cut 3
  bandwidths past the data. The outermost tier is around the type's densest 95% of pitches
  (ranked by the KDE at each pitch), the inner ones two thirds and a third as many (63%,
  32%). A type with fewer than KDE_MIN pitches is drawn as its pitches.
- the locations as each side-and-type's KDE region at seaborn's kdeplot(levels=[0.64, 1],
  fill=True): the densest 36% of its KDE mass, on its own Scott kernel (seaborn's
  bw_adjust=1). 0.64 is the threshold
  whose regions best match a 1-SD ellipse of the same pitches. A type with fewer than
  LOCATION_MIN pitches to a side is drawn as its pitches in that plot, which then says so
  ("<20 pitches shown as scatter").

A pitcher who pitched for more than one team at the level also gets a card for each team's
part of his season (keyed <pitcherId>-<team>), its line the one for that team. There are no
comparison seasons on a season card. Below MLB, as on the game cards, the grades are on the
MLB scale and PLV and Location are provisional (the card's ``provisional``). Writes, under the
bucket's cards/<level>/seasons/:

    <year>/<key>.json   a season card; <key> is the pitcher's id, or <id>-<team> for a stint
    <year>/index.json   the season's cards (name, team, pitches, grades, Stuff+ by type), its
                        last day and the games each team had played by then (the page
                        prorates its pitch threshold by them), the scale its Stuff+ is on,
                        and the line onto it from the game cards' (``scale``)
    <year>/pitches/<id>.json   a pitcher's season game by game with every pitch (pitch_file):
                        what his cards are pooled from, for a card over a date range
    <year>/games.json   every pitcher's games, a row each (games_file): what the page's
                        grades table sums over a date range
    <year>/types.json   every pitcher's pitch types, a row each (pitch_types.py): what the
                        Pitch Type Card page (pitcher-cards/pitch-type.html) shows and ranks
    index.json          the seasons built"""

from __future__ import annotations

import argparse
import concurrent.futures
import datetime as dt
import gzip
import json
import os
import re
import sys
import time
from collections import Counter, defaultdict
from typing import NamedTuple

import numpy as np
import requests

from grades import DESC_MAP, TEAM_ABBR
from shapes import _paths

sys.path.append(os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))  # tools/
import bucket  # noqa: E402

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
BUCKET = "https://data.blandalytics.com/cards"
STATSAPI = "https://statsapi.mlb.com/api/v1"
CARD_CACHE = "public, max-age=300"
INDEX_CACHE = "public, max-age=120"
FASTBALLS = ("FF", "SI", "FC")
TYPE_STATS = ("Velo", "IVB", "HB", "Str%", "SwStr%", "CSW%", "xSLGcon", "plvStuff+", "PLV+")
# the table's model columns and their run values in the plus scale, which pitch_model fetches
# from the same place
PLUS_COLUMNS = {"plvStuff+": "stuff_rv", "PLV+": "pitching_rv"}
SCALE_URL = "https://data.blandalytics.com/pitch-modeling/constants/plus_scale_constants.json"
GAME_SCALE, SEASON_SCALE = "pitcher_game_pitch_type", "pitcher_season_pitch_type"
BIN_SHARES = (0.1, 0.3, 0.7, 0.9)  # SEASON_TYPE_BINS: card.js's TYPE_BINS percentiles
BIN_TYPES = ("FF", "SI", "FC", "SL", "ST", "CU", "CH", "FS")  # the types TYPE_BINS has
MOVEMENT_SHARE = 0.95  # Movement's outer tier: the type's densest 95% of pitches
TIER_SHARES = (1, 2 / 3, 1 / 3)  # each tier's pitches against the outer tier's
MOVEMENT_BW = 2  # Movement's kernels: each type's Scott kernel, twice as wide
LOCATION_LEVELS = (0.64,)  # the location plots' iso-proportions (kdeplot levels)
LOCATION_MIN = 20  # the pitches to a side a type needs for location regions
GRIDSIZE = 150
CUT = 3
KDE_MIN = 10
RUN = str(int(time.time()))  # past the CDN's copy of a day, which may be from before it was built
DEFAULT_CACHE = os.path.join(os.path.dirname(os.path.abspath(__file__)), "cache", "season")
# what a season card reads of a game card and its pitches (the rest is dropped on loading)
GAME_KEYS = ("pitcher_id", "name", "hand", "team", "home", "game_pk", "date", "bio", "starter",
             "skills", "fastball", "arm_angle", "level", "provisional", "line")  # fmt: skip
PITCH_KEYS = ("t", "hb", "ivb", "x", "z", "stand", "velo", "d", "plvStuff+", "PLV+", "xSLGcon")


class Level(NamedTuple):
    """A level the season cards are built for: its code (the season cards' cards/<code>/),
    sportId, name, the games each team plays in a full regular season there (what the page
    prorates its pitch threshold by), and the Stats API game types its season is (R, a
    regular season; else a tournament's rounds). A level is a Stats API sport, whose code is
    the game cards' for it, or one ``league`` (its leagueId) of a sport whose game cards are
    under ``cards`` (cards/<cards>/)."""

    code: str
    sport: int
    name: str
    full_games: int
    game_types: str = "R"
    league: int | None = None
    cards: str | None = None

    @property
    def tournament(self) -> bool:
        return self.game_types != "R"

    @property
    def seasons(self) -> str:  # the season cards' keys in the bucket
        return f"cards/{self.code}/seasons"

    @property
    def game_cards(self) -> str:  # the game cards' level code
        return self.cards or self.code

    @property
    def archive(self) -> str:  # past seasons' game cards, which only the season cards read
        return f"cards/{self.game_cards}/archive"

    @property
    def leagues(self) -> dict:  # the Stats API query parameter for its league, if one
        return {"leagueId": self.league} if self.league else {}


LEVELS = {lv.code: lv for lv in (
    Level("mlb", 1, "MLB", 162),
    Level("aaa", 11, "Triple-A", 150),
    Level("afx", 14, "Single-A", 132),
    # pool play and the knockout rounds; its full_games is a team's pool games
    Level("int", 51, "World Baseball Classic", 4, "F,D,L,W"),
    # the Dominican Winter League, one of the winter leagues' (sportId 17)
    Level("lidom", 17, "LIDOM", 50, league=131, cards="win"),
)}  # fmt: skip
MLB = LEVELS["mlb"]


# ---- the season's games and their cards ---------------------------------------------
class Game(NamedTuple):
    date: str
    home: int
    away: int
    final: bool


def schedule(s: requests.Session, year: int, level: Level) -> dict[int, Game]:
    """The level's regular-season games by gamePk. A game listed on two dates (postponed,
    or suspended and resumed) is kept on the one it was finished on."""
    fields = "dates,date,games,gamePk,status,codedGameState,teams,home,away,team,id"
    q = {"sportId": level.sport, "season": year, "gameType": level.game_types, "fields": fields,
         **level.leagues}  # fmt: skip
    r = s.get(f"{STATSAPI}/schedule", params=q, timeout=60)
    r.raise_for_status()
    games: dict[int, Game] = {}
    for day in r.json().get("dates", []):
        for g in day["games"]:
            final = g["status"]["codedGameState"] in ("F", "O")
            if g["gamePk"] not in games or final:
                home, away = (g["teams"][side]["team"]["id"] for side in ("home", "away"))
                games[g["gamePk"]] = Game(day["date"], home, away, final)
    return games


def team_games(games: dict[int, Game], through: str) -> float:
    """The games each team had played by ``through``, on average: what the page prorates
    its pitch threshold by (a full season's the level's full_games)."""
    teams = {t for g in games.values() for t in (g.home, g.away)}
    played = sum(g.final and g.date <= through for g in games.values())
    return round(2 * played / len(teams), 2) if teams else 0.0


def current_season(s: requests.Session, level: Level) -> int:
    """This year's season once the level's regular season has begun, else last year's (a
    league's own dates: its sport's are its leagues' earliest)."""
    today = dt.date.today()
    if level.league:
        q = {"season": today.year, "fields": "leagues,seasonDateInfo,regularSeasonStartDate"}
        r = s.get(f"{STATSAPI}/league/{level.league}", params=q, timeout=30).json()
        info = (r.get("leagues") or [{}])[0].get("seasonDateInfo") or {}
    else:
        q = {"sportId": level.sport}
        se = s.get(f"{STATSAPI}/seasons/{today.year}", params=q, timeout=30).json()
        info = (se.get("seasons") or [{}])[0]
    start = info.get("regularSeasonStartDate")
    return today.year if start and start <= today.isoformat() else today.year - 1


Source = tuple[str, str, str]  # a day's game cards: (date, url, cache name)


def sources(s: requests.Session, games: dict[int, Game], level: Level) -> list[Source]:
    """(date, url, cache name) of each day of the season's game cards at the level: the
    Game Cards page's for the days it has (named by their card count, so a day that gains
    cards is fetched again), else the archive's."""
    days = s.get(f"{BUCKET}/index.json", params={"v": dt.datetime.now().timestamp()}, timeout=60)
    carded = days.json().get("levels", {}).get(level.game_cards, {}).get("days", {})
    dates = sorted({g.date for g in games.values() if g.final})
    code = level.game_cards
    if any(d in carded for d in dates):
        lo, hi = dates[0], dates[-1]
        return [(d, f"{BUCKET}/{code}/data/{d}.json", f"{d}-{n}") for d, n in sorted(carded.items())
                if lo <= d <= hi]  # fmt: skip
    return [(d, f"{BUCKET}/{code}/archive/{d}.json", d) for d in dates]


def _get(s: requests.Session, url: str, tries: int = 3) -> requests.Response:
    """A GET whose body the bucket cuts off part way is tried again, a few seconds on."""
    for n in range(tries):
        try:
            return s.get(url, params={"v": RUN}, timeout=120)
        except (requests.ConnectionError, requests.exceptions.ChunkedEncodingError):
            if n == tries - 1:
                raise
            time.sleep(5 * (n + 1))
    raise AssertionError("unreachable")


def day_files(s: requests.Session, games: dict[int, Game], cache: str, level: Level) -> list[str]:
    """The cached path of each day's game cards in the regular season, fetched as needed;
    the days the archive is missing are reported (in one line) and skipped."""
    os.makedirs(cache, exist_ok=True)

    def get(src: Source) -> str | None:
        _, url, name = src
        path = os.path.join(cache, f"{name}.json.gz")
        if not os.path.exists(path):
            r = _get(s, url)
            if r.status_code == 404:
                return None
            r.raise_for_status()
            with gzip.open(path + ".part", "wb") as fh:
                fh.write(r.content)
            os.replace(path + ".part", path)
        return path

    srcs = sources(s, games, level)
    with concurrent.futures.ThreadPoolExecutor(8) as pool:
        got = list(pool.map(get, srcs))
    missing = [d for (d, _, _), p in zip(srcs, got, strict=True) if p is None]
    if missing:
        days = ", ".join(missing) if len(missing) <= 5 else f"{missing[0]} to {missing[-1]}"
        print(f"  no game cards for {len(missing)} of {len(srcs)} days ({days})", file=sys.stderr)
    return [p for p in got if p]


def _slim(card: dict) -> dict:
    out = {k: card.get(k) for k in GAME_KEYS}
    out["types"] = [{"code": t["code"], "n": t["n"]} for t in card["types"]]
    out["pitches"] = [{k: p.get(k) for k in PITCH_KEYS} for p in card["pitches"]]
    return out


def cards(paths: list[str], games: dict[int, Game] | None = None):
    """Every card in the day files, oldest day first, with only what a season card reads;
    only the regular season's, given its ``games``."""
    for path in paths:
        with gzip.open(path, "rt", encoding="utf-8") as fh:
            for card in json.load(fh).values():
                if games is None or card["game_pk"] in games:
                    yield _slim(card)


def by_pitcher(paths: list[str], games: dict[int, Game]) -> dict[int, list[dict]]:
    by = defaultdict(list)
    for c in cards(paths, games):
        by[c["pitcher_id"]].append(c)
    return by


# ---- pooling ------------------------------------------------------------------------
def _num(v, n=None):
    if v is None or v != v:
        return None
    return round(float(v), n) if n is not None else float(v)


def graded(card: dict) -> dict[str, int]:
    """How many of a game's pitches each of its skill means averages: Stuff and PLV need the
    tracking a pitch's Stuff+ is blank without, Location its plotted location."""
    ps = card["pitches"]
    located = [p for p in ps if p.get("x") is not None and p.get("z") is not None]
    n = sum(p.get("plvStuff+") is not None for p in ps)
    return {
        "stuff": n, "plv": n, "loc": len(located),
        "loc_vl": sum(p["stand"] == "L" for p in located),
        "loc_vr": sum(p["stand"] == "R" for p in located),
    }  # fmt: skip


def season_skills(games: list[dict]) -> dict[str, float | None]:
    """Each skill's season mean: the games' means weighted by the pitches they graded."""
    keys = ("stuff", "loc", "plv", "loc_vl", "loc_vr")
    return {k: _weighted([(g["skills"].get(k), graded(g)[k]) for g in games]) for k in keys}


def _mean(values) -> float | None:
    values = [v for v in values if v is not None]
    return sum(values) / len(values) if values else None


def _weighted(pairs: list[tuple[float | None, int]]) -> float | None:
    """The mean of (value, weight) pairs, skipping blank values."""
    pairs = [(v, n) for v, n in pairs if v is not None and n]
    w = sum(n for _, n in pairs)
    return sum(v * n for v, n in pairs) / w if w else None


def _pct(part: int, whole: int, digits: int = 1) -> float | None:
    return _num(100 * part / whole, digits) if whole else None


def _desc(p: dict) -> str | None:
    """A pitch's outcome family (grades.DESC_MAP): called_strike, swinging_strike, ..."""
    return DESC_MAP.get(p.get("d"))


Scale = dict[str, tuple[float, float]]  # a model column's (a, b): season value = a + b x game's


def season_scale(s: requests.Session) -> Scale:
    """For each of the table's model columns, the line from a mean of its pitches' values
    (on the game cards' scale) to the season scale. Each scale is plus mean + plus SD x
    (a unit's run value per 100 pitches - its mean) / its SD, so one is a line of the other."""
    r = s.get(SCALE_URL, params={"v": RUN}, timeout=60)
    r.raise_for_status()
    scale = r.json()
    plus, aggs = scale["plus"], scale["aggregations"]
    out = {}
    for stat, column in PLUS_COLUMNS.items():
        game, season = (aggs[k]["columns"][column] for k in (GAME_SCALE, SEASON_SCALE))
        b = game["sd"] / season["sd"]
        shift = plus["sd"] * (game["mean"] - season["mean"]) / season["sd"]
        out[stat] = (plus["mean"] * (1 - b) + shift, b)
    return out


TYPE_DIGITS = {"xSLGcon": 3, "plvStuff+": 0, "Loc+": 0, "PLV+": 0}  # the decimals shown, if not 1


def type_stats(ps: list[dict], hand: str, scale: Scale) -> dict[str, float | None]:
    """The metrics table's stats (TYPE_STATS) of one pitch type's pitches, unrounded, with
    Stuff+ and PLV+ on the season ``scale``."""
    sign = 1 if hand == "R" else -1
    desc = [_desc(p) for p in ps]
    swing = ("swinging_strike", "foul_strike", "in_play")
    values = {
        "Velo": _mean(p.get("velo") for p in ps),
        "IVB": _mean(p.get("ivb") for p in ps),
        "HB": _mean(p["hb"] * sign if p.get("hb") is not None else None for p in ps),
        "Str%": 100 * sum(d in ("called_strike", *swing) for d in desc) / len(ps),
        "SwStr%": 100 * sum(d == "swinging_strike" for d in desc) / len(ps),
        "CSW%": 100 * sum(d in ("called_strike", "swinging_strike") for d in desc) / len(ps),
        "xSLGcon": _mean(p.get("xSLGcon") for p in ps),
        "plvStuff+": _mean(p.get("plvStuff+") for p in ps),
        "PLV+": _mean(p.get("PLV+") for p in ps),
    }
    for stat, (a, b) in scale.items():
        values[stat] = None if values[stat] is None else a + b * values[stat]
    return values


def type_rows(pitches: list[dict], hand: str, scale: Scale) -> list[dict]:
    """The usage panel's and metrics table's rows, most thrown first (alphabetical on a
    tie), as prep.game_table makes them from a game's pitches, with Stuff+ and PLV+ on the
    season ``scale``."""
    by = defaultdict(list)
    for p in pitches:
        by[p["t"]].append(p)
    sides = {s: sum(p["stand"] == s for p in pitches) for s in "LR"}
    rows = []
    for code, ps in sorted(by.items(), key=lambda kv: (-len(kv[1]), kv[0])):
        values = type_stats(ps, hand, scale)
        rows.append(
            {
                "code": code,
                "n": len(ps),
                "usage": _pct(len(ps), len(pitches)),
                "vsR": _pct(sum(p["stand"] == "R" for p in ps), sides["R"]),
                "vsL": _pct(sum(p["stand"] == "L" for p in ps), sides["L"]),
                "values": {k: _num(v, TYPE_DIGITS.get(k, 1)) for k, v in values.items()},
            }
        )  # fmt: skip
    return rows


def fastball(rows: list[dict], games: list[dict]) -> dict | None:
    """The season's primary fastball: its pitches' Velo, IVB and HB, and the extension,
    HAVAA and break-per-plate-time (what IVB and HB are coloured by) of the games it led,
    weighted by its pitches in them."""
    fb = next((r for r in rows if r["code"] in FASTBALLS), None)
    if fb is None:
        return None
    values = {k: fb["values"][k] for k in ("Velo", "IVB", "HB")}
    led = [(g["fastball"]["values"], next(t["n"] for t in g["types"] if t["code"] == fb["code"]))
           for g in games if (g.get("fastball") or {}).get("code") == fb["code"]]  # fmt: skip
    for k in ("Ext", "HAVAA", "IVB_acc", "HB_acc"):
        values[k] = _num(
            _weighted([(v.get(k), n) for v, n in led]), 1 if k in ("Ext", "HAVAA") else None
        )
    return {"code": fb["code"], "values": values}


# ---- the KDE tiers ------------------------------------------------------------------
def kernel(groups: list[np.ndarray]) -> np.ndarray | None:
    """A smoothing kernel (a covariance) for the pitch types given: Scott's rule (factor
    n^-1/6 in two dimensions) on all their pitches, their spread measured within their own
    types (the pooled covariance). Given one type, as Movement gives it, it is that type's
    own Scott kernel, as scipy's gaussian_kde sets it. None if it is degenerate."""
    usable = [g for g in groups if len(g) >= 2]
    dof = sum(len(g) - 1 for g in usable)
    if not dof:
        return None
    pooled = sum((len(g) - 1) * np.cov(g.T) for g in usable) / dof
    cov = pooled * sum(len(g) for g in groups) ** (-1 / 3)
    return cov if np.linalg.det(cov) > 0 else None


def density(points: np.ndarray, at: np.ndarray, cov: np.ndarray) -> np.ndarray:
    """The KDE of ``points`` with kernel covariance ``cov``, at each of ``at`` (unnormalised:
    only its levels against itself matter). The points are whitened by ``cov``, so the
    kernel is a unit Gaussian there, and the sums go a block of ``at`` at a time."""
    w = np.linalg.inv(np.linalg.cholesky(cov))
    p, q = points @ w.T, at @ w.T
    pp = (p**2).sum(axis=1)
    out = np.empty(len(q))
    for i in range(0, len(q), 2048):
        b = q[i : i + 2048]
        d2 = (b**2).sum(axis=1)[:, None] + pp[None, :] - 2 * b @ p.T
        out[i : i + 2048] = np.exp(-0.5 * np.maximum(d2, 0)).sum(axis=1)
    return out


def tiers(xy: np.ndarray, inside: int, cov: np.ndarray) -> list[list[str]]:
    """One type's KDE regions, outermost first, as path data in tenths (shapes._paths). The
    outermost holds the ``inside`` pitches the KDE puts densest: its edge is the density at
    the last of them, so exactly they lie within it; the inner tiers' edges are the
    densities at TIER_SHARES of the way."""
    bw = np.sqrt(np.diag(cov))
    lo, hi = xy.min(axis=0) - bw * CUT, xy.max(axis=0) + bw * CUT
    gx, gy = np.linspace(lo[0], hi[0], GRIDSIZE), np.linspace(lo[1], hi[1], GRIDSIZE)
    xx, yy = np.meshgrid(gx, gy)
    z = density(xy, np.column_stack([xx.ravel(), yy.ravel()]), cov).reshape(xx.shape)
    at = np.sort(density(xy, xy, cov))[::-1]  # the density at each pitch, densest first
    return [_paths(gx, gy, z, float(at[max(1, round(inside * f)) - 1])) for f in TIER_SHARES]


def _by_type(pitches: list[dict], xkey: str, ykey: str, order: list[str]) -> dict[str, np.ndarray]:
    """Each type's points in one plot, in ``order``; a pitch missing either is left out."""
    by = {}
    for code in order:
        pts = [
            (p[xkey], p[ykey])
            for p in pitches
            if p["t"] == code and None not in (p.get(xkey), p.get(ykey))
        ]
        if pts:
            by[code] = np.array(pts, dtype=float)
    return by


def movement_layers(pitches: list[dict], order: list[str]) -> list[dict]:
    """Each pitch type's movement tiers (inches), most thrown first, each on its own Scott
    kernel (``kernel`` of the type alone); its points instead when it has too few for a KDE
    or they make a degenerate one."""
    out = []
    for code, xy in _by_type(pitches, "hb", "ivb", order).items():
        cov = kernel([xy]) if len(xy) >= KDE_MIN else None
        cov = None if cov is None else cov * MOVEMENT_BW**2
        if cov is not None:
            out.append({"code": code, "tiers": tiers(xy, round(MOVEMENT_SHARE * len(xy)), cov)})
        else:
            out.append({"code": code, "points": np.round(xy, 2).tolist()})
    return out


def _level(z: np.ndarray, isoprop: float) -> float:
    """seaborn's _quantile_to_level: the density above which 1 - isoprop of the mass lies."""
    values = np.sort(z.ravel())[::-1]
    cumulative = np.cumsum(values) / values.sum()
    return float(values[min(np.searchsorted(cumulative, 1 - isoprop), len(values) - 1)])


def mass_tiers(xy: np.ndarray, cov: np.ndarray, isoprops: tuple[float, ...]) -> list[list[str]]:
    """One type's KDE regions as seaborn's kdeplot draws them at ``isoprops`` (its levels),
    outermost first, as path data in tenths (shapes._paths)."""
    bw = np.sqrt(np.diag(cov))
    lo, hi = xy.min(axis=0) - bw * CUT, xy.max(axis=0) + bw * CUT
    gx, gy = np.linspace(lo[0], hi[0], GRIDSIZE), np.linspace(lo[1], hi[1], GRIDSIZE)
    xx, yy = np.meshgrid(gx, gy)
    z = density(xy, np.column_stack([xx.ravel(), yy.ravel()]), cov).reshape(xx.shape)
    return [_paths(gx, gy, z, _level(z, q)) for q in isoprops]


def location_plots(pitches: list[dict], order: list[str]) -> dict:
    """Both location plots, each type in the order it's drawn: least thrown to that side
    first, so the most thrown lies on top (ties as ``order``). Every side-and-type's KDE
    regions at LOCATION_LEVELS, on its own Scott kernel, in inches (so the paths keep their
    tenths). A type thrown to a side fewer than LOCATION_MIN times (or too evenly for a
    kernel) is its pitches instead, and is listed in ``scattered`` for that side, which
    says so."""
    out = {"min": LOCATION_MIN, "scattered": {}}
    for side in "LR":
        out[side], out["scattered"][side] = [], []
        faced = [p for p in pitches if p["stand"] == side]
        usage = Counter(p["t"] for p in faced)
        for code, xy in _by_type(faced, "x", "z", sorted(order, key=usage.__getitem__)).items():
            cov = kernel([xy * 12]) if len(xy) >= LOCATION_MIN else None
            if cov is None:
                out["scattered"][side].append(code)
                out[side].append({"code": code, "points": np.round(xy * 12, 1).tolist()})
            else:
                out[side].append({"code": code, "tiers": mass_tiers(xy * 12, cov, LOCATION_LEVELS)})
    return out


# ---- the season card ----------------------------------------------------------------
class Person(NamedTuple):
    birth: str | None
    lines: dict  # his season's pitching line at a level: by team id, the season's at None


def _innings(outs: int) -> str:
    return f"{outs // 3}.{outs % 3}"


def combined(stats: list[dict]) -> dict:
    """One line from a team's lines in several game types, which is how the Stats API gives
    a tournament's (the World Baseball Classic's pool play, quarterfinal, ...): their counts
    summed, and ERA and WHIP from the sums."""
    if len(stats) == 1:
        return stats[0]
    keys = ("outs", "earnedRuns", "hits", "baseOnBalls", "strikeOuts", "battersFaced")
    out = {k: sum(st.get(k) or 0 for st in stats) for k in keys}
    ip = out["outs"] / 3
    out["inningsPitched"] = _innings(out["outs"])
    out["era"] = f"{9 * out['earnedRuns'] / ip:.2f}" if ip else None
    out["whip"] = f"{(out['hits'] + out['baseOnBalls']) / ip:.2f}" if ip else None
    return out


def person(s: requests.Session, pid: int, year: int, level: Level) -> Person:
    """A pitcher's birth date and his season's pitching lines at a level (its game types,
    and its league's alone): one per team he pitched for, and the season's (for a traded
    pitcher the total, else his one line)."""
    league = f",leagueId={level.league}" if level.league else ""
    stats = (f"stats(group=[pitching],type=[season],season={year},gameType=[{level.game_types}],"
             f"sportId={level.sport}{league})")  # fmt: skip
    q = {"hydrate": stats}
    r = s.get(f"{STATSAPI}/people/{pid}", params=q, timeout=30)
    r.raise_for_status()
    p = r.json()["people"][0]
    by = defaultdict(list)
    for x in (x for st in p.get("stats", []) for x in st.get("splits", [])):
        by[(x.get("team") or {}).get("id")].append(x["stat"])
    lines = {team: combined(stats) for team, stats in by.items()}
    if None not in lines and len(lines) == 1:
        lines[None] = next(iter(lines.values()))
    return Person(p.get("birthDate"), lines)


def people(s: requests.Session, pids: list[int], year: int, level: Level) -> dict[int, Person]:
    with concurrent.futures.ThreadPoolExecutor(8) as pool:
        found = pool.map(lambda pid: person(s, pid, year, level), pids)
        return dict(zip(pids, found, strict=True))


def season_age(birth: str | None, year: int) -> int | None:
    """His age on June 30 of the season."""
    if not birth:
        return None
    b = dt.date.fromisoformat(birth)
    return year - b.year - ((b.month, b.day) > (6, 30))


def _share(part, whole) -> float | None:
    return 100 * part / whole if part is not None and whole else None


def _segment(value, unit: str, spec: str = "") -> str:
    return f"{'-' if value is None else format(value, spec)}{unit}"


def summary(stat: dict | None, pitches: list[dict]) -> tuple[list[str], dict]:
    """The summary line's segments, ['174.2 IP', '1.80 ERA', '0.80 WHIP', '252 Ks',
    '37.9% K', '6.6% BB', '35.4% CSW'], and their numbers; the line's are dashes without one."""
    stat = stat or {}
    bf = stat.get("battersFaced")
    called = sum(_desc(p) in ("called_strike", "swinging_strike") for p in pitches)
    csw = 100 * called / len(pitches)
    nums = {
        "IP": stat.get("inningsPitched"), "ERA": stat.get("era"), "WHIP": stat.get("whip"),
        "K": stat.get("strikeOuts"), "K%": _share(stat.get("strikeOuts"), bf),
        "BB%": _share(stat.get("baseOnBalls"), bf), "CSW%": csw,
    }  # fmt: skip
    segments = [
        _segment(nums["IP"], " IP"), _segment(nums["ERA"], " ERA"), _segment(nums["WHIP"], " WHIP"),
        _segment(nums["K"], " Ks"), _segment(nums["K%"], "% K", ".1f"),
        _segment(nums["BB%"], "% BB", ".1f"), _segment(csw, "% CSW", ".1f"),
    ]  # fmt: skip
    return segments, {k: _num(v, 3) if isinstance(v, float) else v for k, v in nums.items()}


def chart_limit(pitches: list[dict]) -> int:
    """build_data.chart_limit over the season's pitches."""
    breaks = [abs(p[k]) for p in pitches for k in ("hb", "ivb") if p.get(k) is not None]
    biggest = max(breaks, default=None)
    return 29 if biggest is None else max(29, int(biggest / 6 + 2) * 6 - 1)


def card_level(last: dict, level: Level) -> dict | None:
    """The game cards' level, by this level's name below MLB (card.js names a PNG by it): the
    World Baseball Classic's game cards have the Stats API's International Baseball, its
    season cards World Baseball Classic."""
    if level == MLB:
        return last.get("level")
    return {**(last.get("level") or {}), "name": level.name}


def build(games: list[dict], year: int, line: dict | None, age: int | None, teams: list[str],
          scale: Scale, level: Level, org: str | None = None,
          stint: bool = False) -> dict:  # fmt: skip
    """The season card dict for some of a pitcher's regular-season game cards at a level:
    all of them, with ``teams`` every team he pitched for, or one team's (a ``stint``).
    Below MLB ``org`` is the MLB organization of the team he last pitched for."""
    last = games[-1]
    pitches = [p for g in games for p in g["pitches"]]
    rows = type_rows(pitches, last["hand"], scale)
    order = [r["code"] for r in rows]
    segments, nums = summary(line, pitches)
    arm = _weighted([(g.get("arm_angle"), len(g["pitches"])) for g in games])
    # a major leaguer is named by every team he pitched for (STL/MIL); a minor leaguer by the
    # one he last pitched for and its organization (DUR (TBR))
    team = "/".join(teams) if level == MLB else last["team"]
    named = f"{team} ({org})" if org else team
    return {
        "version": 4,
        "season": year,
        "pitcher_id": last["pitcher_id"],
        "name": last["name"],
        "hand": last["hand"],
        "team": team,
        "teams": teams,
        "org": org,
        "stint": stint,
        # 2026 MLB Season, 2026 Triple-A Season; 2026 World Baseball Classic
        "title": f"{year} {level.name}" + ("" if level.tournament else " Season"),
        "bio": f"{last['hand']}HP | {named}" + ("" if age is None else f" | Age: {age}"),
        "line": ", ".join(segments),
        "summary": segments,
        "stats": nums,
        "games": len(games),
        "starts": sum(bool(g.get("starter")) for g in games),
        "skills": season_skills(games),
        "n_vl": sum(p["stand"] == "L" for p in pitches),
        "n_vr": sum(p["stand"] == "R" for p in pitches),
        "arm_angle": _num(arm, 2),
        "chart_lim": chart_limit(pitches),
        "fastball": fastball(rows, games),
        "types": rows,
        "plus_scale": SEASON_SCALE,  # the table's Stuff+ and PLV+ (card.js picks its colours by it)
        "plots": {
            "movement": movement_layers(pitches, order),
            **location_plots(pitches, order),
        },
        "missing_data": any(p.get("plvStuff+") is None for p in pitches),
        "comparisons": [],
        "level": card_level(last, level),
        "graded_vs": "mlb",
        "provisional": sorted({k for g in games for k in g.get("provisional") or []}),
    }


def stints(games: list[dict], sched: dict[int, Game]) -> list[tuple[int, str, list[dict]]]:
    """(team id, team, games) for each team a pitcher pitched for, in the order he did."""
    by: dict[int, list[dict]] = {}
    for g in games:
        game = sched[g["game_pk"]]
        by.setdefault(game.home if g["home"] else game.away, []).append(g)
    return [(tid, gs[-1]["team"], gs) for tid, gs in by.items()]


# a pitcher's: see pitcher_cards
Job = tuple[int, list[dict], Person, dict[int, Game], int, Scale, Level, dict[int, str]]


def pitcher_cards(job: Job) -> list[tuple[str, dict]]:
    """(key, card) for a pitcher's season and, if he pitched for more than one team, for
    each team's part of it."""
    pid, games, info, sched, year, scale, level, org = job
    parts = stints(games, sched)
    age = season_age(info.birth, year)
    teams = [t for _, t, _ in parts]
    # one team's games take that team's line: at Single-A his season line can hold games in
    # the leagues without Statcast, which have no cards
    line = info.lines.get(parts[0][0]) if len(parts) == 1 else None
    last = sched[games[-1]["game_pk"]]
    latest = org.get(last.home if games[-1]["home"] else last.away)
    out = [(str(pid), build(games, year, line or info.lines.get(None), age, teams, scale, level,
                            latest))]  # fmt: skip
    if len(parts) > 1:
        out += [(f"{pid}-{team}", build(gs, year, info.lines.get(tid), age, [team], scale, level,
                                        org.get(tid), stint=True))
                for tid, team, gs in parts]  # fmt: skip
    return out


def build_all(by: dict[int, list[dict]], sched: dict[int, Game], year: int, level: Level,
              info: dict[int, Person], scale: Scale, org: dict[int, str]):  # fmt: skip
    """Every pitcher's cards, built across the machine's cores."""
    jobs = [(pid, games, info[pid], {g["game_pk"]: sched[g["game_pk"]] for g in games}, year,
             scale, level, org) for pid, games in by.items()]  # fmt: skip
    with concurrent.futures.ProcessPoolExecutor() as pool:
        return [c for cs in pool.map(pitcher_cards, jobs, chunksize=4) for c in cs]


def orgs(s: requests.Session, year: int, level: Level) -> dict[int, str]:
    """Each of a minor league's teams' MLB organization that season, abbreviated as the cards
    abbreviate MLB teams (TBR), by team id; nothing at MLB."""
    if level == MLB:
        return {}

    def teams(sport: int) -> list[dict]:
        q = {"sportId": sport, "season": year, "fields": "teams,id,abbreviation,parentOrgId"}
        r = s.get(f"{STATSAPI}/teams", params=q, timeout=30)
        r.raise_for_status()
        return r.json().get("teams", [])

    mlb = {t["id"]: TEAM_ABBR.get(t["abbreviation"], t["abbreviation"]) for t in teams(MLB.sport)}
    minors = [t for t in teams(level.sport) if t.get("parentOrgId") in mlb]  # none in winter
    return {t["id"]: mlb[t["parentOrgId"]] for t in minors}


def entry(key: str, card: dict) -> dict:
    """A card's line in the season index: who, how much, and his grades and Stuff+ by type
    (with each type's pitches, which the page's table holds to a share of its threshold), as
    the page's table and Pitcher list show them. A team's part of a traded pitcher's season
    is a ``stint``; his whole season is ``traded``."""
    e = {
        "key": key, "id": card["pitcher_id"], "name": card["name"],
        "team": f"{card['team']} ({card['org']})" if card.get("org") else card["team"],
        "hand": card["hand"], "n": sum(r["n"] for r in card["types"]), "g": card["games"],
        "gs": card["starts"], "ip": card["stats"]["IP"],
        "skills": {k: _num(card["skills"][k], 2) for k in ("stuff", "loc", "plv")},
        "stuff": {r["code"]: r["values"]["plvStuff+"] for r in card["types"]
                  if r["values"]["plvStuff+"] is not None},
        "thrown": {r["code"]: r["n"] for r in card["types"]},
    }  # fmt: skip
    if card["stint"]:
        e["stint"] = True
    elif len(card["teams"]) > 1:
        e["traded"] = True
    return e


# ---- writing ------------------------------------------------------------------------
def _json(data) -> bytes:
    return json.dumps(data, ensure_ascii=False, separators=(",", ":"), allow_nan=False).encode()


def store(out: str | None):
    """A folder (--out), else the bucket (R2_ACCOUNT_ID, R2_ACCESS_KEY_ID and
    R2_SECRET_ACCESS_KEY in the environment)."""
    sys.path.insert(0, os.path.join(ROOT, "tools", "data"))
    from backfill import LocalStore, R2Store  # the scraper comes with it: only writing needs it

    return LocalStore(out) if out else R2Store()


# each pitch column's decimals in a pitch file: finer than a KDE or a mean could feel
PITCH_DIGITS = {"hb": 2, "ivb": 2, "x": 3, "z": 3, "velo": 1, "plvStuff+": 1, "PLV+": 1,
                "xSLGcon": 3}  # fmt: skip
FASTBALL_KEYS = ("Ext", "HAVAA", "IVB_acc", "HB_acc")


def _cell(k: str, v):
    return _num(v, PITCH_DIGITS[k]) if k in PITCH_DIGITS else v


def pitch_file(pid: int, games: list[dict], sched: dict[int, Game], year: int, level: Level,
               birth: str | None, org: dict[int, str]) -> dict:  # fmt: skip
    """A pitcher's regular season at a level game by game, with every pitch: what a season
    card is pooled from, so a card over any of its dates (the page's date range) can be
    pooled in the browser as ``build`` pools the season's. Each game has its team (by id, as
    ``stints`` splits a traded pitcher's season, and below MLB its organization), whether he
    started, its skill means and the pitches they graded (``graded``, their weights), its
    arm angle, its primary fastball's extension, HAVAA and break (which ``fastball`` weights
    by that type's pitches), what is provisional, and its pitches as rows of ``keys``."""
    last = games[-1]
    out = []
    for g in games:
        game = sched[g["game_pk"]]
        tid = game.home if g["home"] else game.away
        fb = g.get("fastball")
        out.append({
            "date": g["date"], "game_pk": g["game_pk"], "team": g["team"], "team_id": tid,
            "org": org.get(tid), "home": g["home"], "starter": bool(g.get("starter")),
            "skills": {k: _num(v, 3) for k, v in (g.get("skills") or {}).items()},
            "graded": graded(g), "arm_angle": _num(g.get("arm_angle"), 2),
            "fastball": fb and {"code": fb["code"],
                                "values": {k: _num(fb["values"].get(k), 3) for k in FASTBALL_KEYS}},
            "provisional": g.get("provisional") or [],
            "pitches": [[_cell(k, p.get(k)) for k in PITCH_KEYS] for p in g["pitches"]],
        })  # fmt: skip
    return {
        "version": 1, "season": year, "level": level.code, "pitcher_id": pid,
        "name": last["name"], "hand": last["hand"], "birth": birth,
        "keys": list(PITCH_KEYS), "games": out,
    }  # fmt: skip


def write_pitches(st, level: Level, year: int, sched: dict[int, Game], by: dict[int, list[dict]],
                  info: dict[int, Person], org: dict[int, str]) -> None:  # fmt: skip
    """Each pitcher's pitch file, <year>/pitches/<id>.json beside the season's cards."""

    def put(item):
        pid, games = item
        data = pitch_file(pid, games, sched, year, level, info[pid].birth, org)
        st.put(f"{level.seasons}/{year}/pitches/{pid}.json", _json(data), "application/json",
               CARD_CACHE)  # fmt: skip

    with concurrent.futures.ThreadPoolExecutor(16) as pool:
        list(pool.map(put, by.items()))


def outs(line: str | None) -> int | None:
    """The outs a game card's line ('5.2 IP, 3 ER, ...') says he got: 17."""
    m = re.match(r"(\d+)\.([012]) IP,", line or "")
    return 3 * int(m[1]) + int(m[2]) if m else None


GAME_ROW = ("pitcher_id", "date", "team", "team_id", "org", "starter", "outs", "stuff", "stuff_n",
            "loc", "loc_n", "plv", "plv_n", "types")  # fmt: skip


def games_file(by: dict[int, list[dict]], sched: dict[int, Game], year: int, level: Level,
               org: dict[int, str]) -> dict:  # fmt: skip
    """Every pitcher's games at a level, a row of GAME_ROW each, his in the order his cards pool
    them (so a traded pitcher's teams come in the same order): what the page's
    grades table sums over a date range as ``entry`` reads a card. Each has his team (by id,
    as ``stints`` splits a traded pitcher's season, and below MLB its organization), whether
    he started, his outs (from the game card's line), each skill mean and the pitches it
    graded (``graded``), and by pitch type [code, pitches, the sum of their game-scale
    Stuff+, how many had one]. With the final games each day and the level's teams, so the
    page can prorate its pitch threshold over the range as ``team_games`` does a season."""
    rows, who = [], {}
    for pid, games in by.items():
        who[str(pid)] = [games[-1]["name"], games[-1]["hand"]]
        for g in games:
            game = sched[g["game_pk"]]
            tid = game.home if g["home"] else game.away
            sk, w = g.get("skills") or {}, graded(g)
            types: dict[str, list] = {}
            for p in g["pitches"]:
                t = types.setdefault(p["t"], [0, 0.0, 0])
                t[0] += 1
                if p.get("plvStuff+") is not None:
                    t[1] += p["plvStuff+"]
                    t[2] += 1
            rows.append([
                pid, g["date"], g["team"], tid, org.get(tid), int(bool(g.get("starter"))),
                outs(g.get("line")), _num(sk.get("stuff"), 3), w["stuff"], _num(sk.get("loc"), 3),
                w["loc"], _num(sk.get("plv"), 3), w["plv"],
                [[c, n, int(total) if total.is_integer() else _num(total, 1), k]
                 for c, (n, total, k) in types.items()],
            ])  # fmt: skip
    played = Counter(g.date for g in sched.values() if g.final)
    teams = {t for g in sched.values() for t in (g.home, g.away)}
    return {
        "version": 1, "season": year, "level": level.code, "keys": list(GAME_ROW),
        "pitchers": who, "rows": rows, "days": dict(sorted(played.items())),
        "teams": len(teams), "full_games": level.full_games,
    }  # fmt: skip


TYPES_VERSION = 1  # types.json's shape; a season whose index has another is built again
TYPE_FILE_STATS = ("Velo", "Ext", "IVB", "HB", "HAVAA", "plvStuff+", "Loc+", "PLV+", "Str%",
                   "Chase%", "SwStr%", "CSW%", "xSLGcon")  # fmt: skip
TYPE_FILE_DIGITS = 5


def measured_types(s: requests.Session, level: Level, sched: dict[int, Game], cache: str) -> dict:
    """The stats of each (pitcher, pitch type) the game cards don't carry (pitch_types.py)."""
    import pitch_types  # the scraper and the models come with it: only a build needs them

    return pitch_types.measured(s, level, sched, os.path.join(cache, "data"))


def _type_num(stat: str, v) -> float | None:
    """A type's stat for types.json: past the decimals shown, for the page to rank and round.
    One that would then round the other way (a mean a hair under 1.85, kept as 1.85) is left
    whole, so the page shows what the season card does."""
    short, shown = _num(v, TYPE_FILE_DIGITS), TYPE_DIGITS.get(stat, 1)
    return short if _num(short, shown) == _num(v, shown) else _num(v)


def types_file(by: dict[int, list[dict]], more: dict, scale: Scale, meta: dict) -> dict:
    """Every pitcher's pitch types over the season at a level, a row of ``keys`` each (his by
    id, the most thrown first): the season table's stats, from the same pitches, and ``more``
    (measured_types). What the Pitch Type Card page shows, and ranks against the others."""
    rows = []
    for pid, games in by.items():
        types = defaultdict(list)
        for p in (p for g in games for p in g["pitches"]):
            types[p["t"]].append(p)
        for code, ps in sorted(types.items(), key=lambda kv: (-len(kv[1]), kv[0])):
            v = {**type_stats(ps, games[-1]["hand"], scale), **more.get((pid, code), {})}
            stats = [_type_num(k, v.get(k)) for k in TYPE_FILE_STATS]
            rows.append([pid, code, len(ps), *stats])
    return {
        "version": TYPES_VERSION, "season": meta["season"], "level": meta["level"],
        "through": meta["through"], "plus_scale": SEASON_SCALE,
        "keys": ["id", "code", "n", *TYPE_FILE_STATS], "rows": rows,
    }  # fmt: skip


def _index(st, key: str) -> dict:
    raw = st.get(key)
    return json.loads(raw) if raw else {}


def write(st, level: Level, year: int, built: list[tuple[str, dict]], meta: dict,
          merge: bool) -> None:  # fmt: skip
    """The cards, the season's index (merged into the one there when only some pitchers
    were built) and the level's seasons index."""
    home = level.seasons
    with concurrent.futures.ThreadPoolExecutor(16) as pool:
        list(pool.map(lambda kc: st.put(f"{home}/{year}/{kc[0]}.json", _json(kc[1]),
                                        "application/json", CARD_CACHE), built))  # fmt: skip
    entries = {e["key"]: e for e in (_index(st, f"{home}/{year}/index.json") if merge else {})
               .get("pitchers", [])}  # fmt: skip
    entries.update((k, entry(k, c)) for k, c in built)
    index = {**meta, "pitchers": sorted(entries.values(), key=lambda e: e["key"])}
    st.put(f"{home}/{year}/index.json", _json(index), "application/json", INDEX_CACHE)
    seasons = _index(st, f"{home}/index.json")
    seasons.setdefault("seasons", {})[str(year)] = {**meta, "cards": len(index["pitchers"])}
    seasons["built"] = dt.datetime.now(dt.UTC).strftime("%Y-%m-%dT%H:%M:%SZ")
    st.put(f"{home}/index.json", _json(seasons), "application/json", INDEX_CACHE)


def publish(st, s: requests.Session, level: Level, year: int, sched: dict[int, Game],
            paths: list[str], wanted: list[int], force: bool, cache: str) -> None:  # fmt: skip
    """Builds and writes the level's season's cards (``wanted``'s alone, if any); every
    pitcher's only when the game cards have moved since the last build, or ``force``."""
    by = by_pitcher(paths, sched)
    through = max(g["date"] for games in by.values() for g in games)
    meta = {"season": year, "level": level.code, "through": through, "days": len(paths),
            "games": sum(map(len, by.values())), "team_games": team_games(sched, through),
            "full_games": level.full_games, "plus_scale": SEASON_SCALE,
            "types": TYPES_VERSION}  # fmt: skip
    old = _index(st, f"{level.seasons}/{year}/index.json")
    same = ("through", "days", "games", "types")
    if not (wanted or force) and all(old.get(k) == meta[k] for k in same):
        print(f"{year}: up to date (through {through})", file=sys.stderr)
        return
    org, scale = orgs(s, year, level), season_scale(s)
    # every pitcher's pitch types and games, even when only some cards are built: what the
    # Pitch Type Card ranks a type against, and the page's range table
    types = types_file(by, measured_types(s, level, sched, cache), scale, meta)
    st.put(f"{level.seasons}/{year}/types.json", _json(types), "application/json", INDEX_CACHE)
    st.put(f"{level.seasons}/{year}/games.json", _json(games_file(by, sched, year, level, org)),
           "application/json", INDEX_CACHE)  # fmt: skip
    if wanted:
        by = {pid: by[pid] for pid in wanted if pid in by}
    info = people(s, list(by), year, level)
    built = build_all(by, sched, year, level, info, scale, org)
    # the line from the game scale's Stuff+ and PLV+ to the season's, for the page's
    # date-range cards (each [a, b]: season value = a + b x a mean of the pitches')
    meta["scale"] = {k: [round(a, 6), round(b, 6)] for k, (a, b) in scale.items()}
    write_pitches(st, level, year, sched, by, info, org)
    write(st, level, year, built, meta, merge=bool(wanted))
    print(f"{year} {level.name}: {len(built)} cards for {len(by)} pitchers through {through}",
          file=sys.stderr)  # fmt: skip


def archive(st, folder: str, level: Level) -> None:
    """A past season's game cards at a level, built by build_site.py --out ``folder``, into
    the archive the season cards are pooled from."""
    src = os.path.join(folder, "cards", level.game_cards, "data")
    names = sorted(n for n in os.listdir(src) if n.endswith(".json"))
    for name in names:
        with open(os.path.join(src, name), "rb") as fh:
            st.put(f"{level.archive}/{name}", fh.read(), "application/json", CARD_CACHE)
    print(f"{len(names)} days of game cards archived", file=sys.stderr)


# ---- the season cuts ----------------------------------------------------------------
def fit_cuts(paths: list[str], scale: Scale) -> None:
    """Prints SEASON_GRADE_CUTS for card.js: every pitcher's season means, weighted by the
    pitches they average, fitted to grade_cuts.TARGET as grade_cuts.py fits the game cuts;
    then its SEASON_TYPE_BINS."""
    import grade_cuts  # the scraper's modules come with it: only this needs them

    by = defaultdict(list)
    for c in cards(paths):
        by[c["pitcher_id"]].append(c)
    shares = np.cumsum(grade_cuts.TARGET)[:-1] / 100
    print(f"{len(by)} pitchers")
    print("  SEASON_GRADE_CUTS")
    for key in ("stuff", "loc", "plv"):
        vals, w = [], []
        for games in by.values():
            v = season_skills(games)[key]
            n = sum(graded(g)[key] for g in games)
            if v is not None and n:
                vals.append(v)
                w.append(n)
        cuts = np.round(grade_cuts.fit(np.array(vals), np.array(w, dtype=float), shares), 1)
        print(f"    {key}: [{', '.join(f'{c:g}' for c in cuts)}],")
    fit_type_bins(by, scale, grade_cuts.fit)


def fit_type_bins(by: dict[int, list[dict]], scale: Scale, fit) -> None:
    """Prints SEASON_TYPE_BINS for card.js: the table's Stuff+ and PLV+ cut points per pitch
    type, the 10th, 30th, 70th and 90th percentiles of that type's pitcher-seasons on the
    season scale, weighted by their pitches (the game cards' TYPE_BINS are of single games)."""
    vals = type_values(by, scale)
    print("  SEASON_TYPE_BINS")
    for code in BIN_TYPES:
        bins = []
        for stat in PLUS_COLUMNS:
            v, w = np.array(vals[code, stat], dtype=float).T
            cuts = np.round(fit(v, w, np.array(BIN_SHARES)), 1)
            bins.append(f'"{stat}": [{", ".join(f"{c:g}" for c in cuts)}]')
        print(f"    {code}: {{ {', '.join(bins)} }},")


def type_values(by: dict[int, list[dict]], scale: Scale) -> dict[tuple[str, str], list]:
    """(value, pitches) of every pitcher's season of each pitch type, by (type, model column)."""
    vals = defaultdict(list)
    for games in by.values():
        rows = type_rows([p for g in games for p in g["pitches"]], games[-1]["hand"], scale)
        for r, stat in ((r, stat) for r in rows for stat in PLUS_COLUMNS):
            if r["values"][stat] is not None:
                vals[r["code"], stat].append((r["values"][stat], r["n"]))
    return vals


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("pitchers", nargs="*", type=int, help="MLBAM ids (default: every pitcher)")
    ap.add_argument("--level", choices=LEVELS, default="mlb",
                    help="mlb, aaa, afx, int or lidom (default: mlb)")  # fmt: skip
    ap.add_argument("--year", type=int, help="the season (default: this one, or last until then)")
    ap.add_argument("--publish", action="store_true", help="write the cards to the bucket")
    ap.add_argument("--out", help="write the cards to this folder instead")
    ap.add_argument("--force", action="store_true", help="rebuild even if nothing has moved")
    ap.add_argument("--archive", metavar="DIR", help="archive build_site.py --out DIR's game cards")
    ap.add_argument("--cuts", action="store_true", help="print the season grade cuts")
    ap.add_argument("--cache", default=DEFAULT_CACHE, help="the day files' cache")
    a = ap.parse_args(argv)
    s = bucket.mount(requests.Session())
    level = LEVELS[a.level]
    if a.archive:
        archive(store(None), a.archive, level)
        return 0
    if not (a.cuts or a.out or a.publish):
        ap.error("give --publish, --out DIR, --cuts or --archive DIR")
    year = a.year or current_season(s, level)
    sched = schedule(s, year, level)
    paths = day_files(s, sched, os.path.join(a.cache, level.code, str(year)), level)
    kind = "tournament" if level.tournament else "regular-season"
    print(f"{len(paths)} days of {year} {level.name} {kind} game cards", file=sys.stderr)
    if not paths:  # a level with no game cards that season (only MLB's are archived)
        return 0
    if a.cuts:
        fit_cuts(paths, season_scale(s))
    else:
        publish(store(a.out), s, level, year, sched, paths, a.pitchers, a.force, a.cache)
    return 0


if __name__ == "__main__":
    sys.exit(main())
