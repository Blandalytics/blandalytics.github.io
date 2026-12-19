# statcast_models

Per-pitch **Stuff**, **PLV** and **Location** values from Statcast (Baseball Savant) data.

- **Stuff** and **PLV**: the nine outcome probabilities (ball, called strike, swinging strike,
  foul, field out, single, double, triple, home run) and the run value.
- **Location**: the run value it adds to the stuff.

These are the same models and constants the site uses: the 2023–26 retrain, full models. They
come from the published `pitch-modeling` repo, and `engine/SOURCE` records its commit. The
engine files are copied unchanged. This package converts Savant's columns to the models' input,
fetches data and renames the output.

## Install

```bash
pip install -r statcast_models/requirements.txt
```

Run from the folder that contains `statcast_models/`, or put that folder on `PYTHONPATH`.
`numba` is optional; with it a full season (~700k pitches) scores in about a minute.

## Command line

```bash
python -m statcast_models --start 2026-09-15 --out values.csv
```

```bash
python -m statcast_models --start 2026-04-01 --end 2026-04-30 --out april.parquet --parts --save-raw april_statcast.parquet
```

```bash
python -m statcast_models --input savant_export.csv --out values.parquet
```

| option | effect |
|---|---|
| `--start`, `--end` | dates to fetch from Savant's search export, one request per day |
| `--input` | score a Savant / pybaseball `statcast()` export instead (`.csv` or `.parquet`) |
| `--game-types` | Savant game types, default `R`; e.g. `R,F,D,L,W` adds the postseason |
| `--out` | output `.csv` or `.parquet` |
| `--save-raw` | also keep the fetched Statcast rows |
| `--parts` | split each run value into balls, strikes and batted balls (the parts sum to the value) |
| `--no-probs` | leave out the outcome probabilities |
| `--no-abs` | score 2026 against the ABS zone as is (see below) |
| `--keep` | extra Statcast columns to carry into the output |

## Python

```python
import statcast_models as sm

pitches = sm.fetch("2026-09-01", "2026-09-07")  # Savant rows (or your own pybaseball frame)
values = sm.score_statcast(pitches)             # one row per input row, same order
values.groupby("player_name")[["stuff_rv", "plv_rv"]].mean() * 100   # runs per 100 pitches
```

`score_statcast(df, probs=True, parts=False, abs_2026_adjust=True, keep=None)` takes the
columns of Savant's search export (`type=details`), which is also what pybaseball's
`statcast()` returns. Pass whole games: pitch groups and each pitch's difference from the
pitcher's primary fastball are worked out per pitcher and game.

## Output

All run values are runs per pitch, from the pitcher's side (+ is good for the pitcher). Multiply
by 100 for the per-100-pitch scale.

| column | meaning |
|---|---|
| `stuff_rv` | Stuff: the pitch's physical traits over the league's location mix, valued in each count at that count's run values, then averaged over the league count mix (the same mix for every pitch) |
| `stuff_asused_rv` | Stuff at the pitch's actual count, over the league's location mix |
| `plv_rv` | PLV: the pitch at its actual location and count |
| `location_rv` | Location: `plv_rv − stuff_asused_rv`, what the location added to the stuff |
| `observed_rv` | the actual outcome's run value in its count; `observed` names the outcome |
| `stuff_p_<o>`, `stuff_asused_p_<o>`, `plv_p_<o>` | outcome probabilities; each set of nine sums to 1 |
| `<value>_balls`, `_strikes`, `_bbe` | with `--parts`: the run value split by outcome type |
| `pitch_group`, `model` | Fastball / Breaking / Offspeed, and the group-vs-batter-hand model used |
| `scored` | False for pitches the models don't value (empty values) |

**Pitches left unscored:**
- no swing/take decision: automatic or intentional balls, bunts;
- missing tracking;
- a pitch outside the fastball, breaking and offspeed groups (knuckleballs, eephuses, position
  players' lobs).

Identifying Statcast columns are carried over as is: `game_pk`, `game_date`, `at_bat_number`,
`pitch_number`, `pitcher`, `player_name`, `batter`, `pitch_type`, `balls`, `strikes`,
`description`, `events` and others.

## How Savant's columns are converted

The models were trained on MLB Stats API data. Savant has the same tracking, but some columns
are measured differently (`convert.py`):

| column | conversion |
|---|---|
| `release_pos_x/z` | Savant gives the release point. The models use the 9-parameter fit's position at y = 50 ft, so the fit is stepped back to that plane. |
| `plate_x/z` | Savant's are measured separately and can be up to 0.19 ft off. They're recomputed from the fit at the front of the plate, as in the training data. |
| `pfx_x/z` | converted to Stats API break: `hb = −12·pfx_x`, `ivb = 12·pfx_z` (inches) |
| `balls/strikes` | already the pre-pitch count in Savant |
| `description` | converted to Stats API call codes, for the swing/take filter and the observed outcome; bunts in play are found in `des` |

The original Savant values are kept on the converted frame as `savant_plate_x/z` and
`savant_release_pos_x/z` (`sm.to_statfast(df)`).

## Agreement with the site's values

Two days were scored both ways and compared: 2026-09-15 (4,383 pitches) and 2025-09-15 (2,718
pitches). One copy came from Savant through this package, the other from the Stats API data the
site scores.

| | per pitch, r | per pitch, mean gap (runs/100) | pitchers with 50+ pitches, max gap (runs/100) |
|---|---|---|---|
| Stuff | 0.998–0.999 | 0.02 | 0.024 |
| PLV | 0.999 | 0.07 | 0.044 |

- **Where the gap comes from:** all of it is Savant's rounding. Release point to 0.01 ft,
  extension to 0.1 ft, spin axis to 1°. Velocity, spin rate, the trajectory fit, zones, counts
  and outcomes match exactly.
- **Rounding and PLV:** release-point rounding moves the recomputed plate location by up to
  0.005 ft, and the location models are step functions. A pitch sitting on a step can shift by
  up to about 3 runs/100, though the mean is 0.05. Averages over a pitcher's pitches are
  essentially unaffected.
- **Pitch types:** Savant sometimes reclassifies them after the fact (0.7% of 2026 pitches here).
  The models never use pitch type directly, but it can change a pitch's group and the
  primary-fastball reference.

## Things to know

- **2026 and ABS:** 2026 pitches get the same ABS adjustment as on the site. Each batter's
  pre-ABS reference zone is swapped in, and the 2026 swing, called-strike and whiff stages are
  recalibrated. `--no-abs` turns this off.
- **Seasons outside 2023–26:** seasons after 2026 are scored as 2026, but without an ABS
  adjustment of their own. Seasons before 2023 are scored as 2023.
- **In-sample pitchers:** these are the full models. For pitchers they were trained on (2023–26),
  per-pitch outcome probabilities are somewhat over-spread, the issue WAR raised. That's fine for
  descriptive leaderboards like the site's. For calibration work or as inputs to another model,
  use the held-out build in `stuff_model/output/` instead.
- **Scope:** MLB only. The models were not trained on minor-league data.
- **Plus scales are not included.** Stuff+ and the other plus scales are not computed here.
  Their constants ship in `engine/constants/plus_scale_constants.json`.
- **Savant's limits:** one request returns at most 25,000 rows. The fetcher asks one day at a
  time and stops with an error if a day hits the limit.
