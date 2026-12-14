# Per-Swing Miss Direction and Swing Timing From Baseball Savant

*December 2026. Pipeline: `swing_direction.py` (whole days), `player_pull.py` (one player's season), `miss_contour.py` (charts).*

## Bottom Line

The public Statcast API (the Statcast Search CSV) does **not** publish directional miss distance per swing. Its only related column is `miss_distance`: one unsigned number in inches, filled in **only for whiffs**. The Swing Timing + Miss Distance leaderboard (launched June 9, 2026; data from the 2023 All-Star break onward) computes three signed components for every tracked swing, but only shows them as aggregates.

Three back-end endpoints behind that leaderboard, combined with the leaderboard's filters, recover the components **per swing**:

| Axis | Whiffs | Contact swings outside the neutral band | Contact swings inside the band |
|---|---|---|---|
| Horizontal (x, in) | Exact | Exact | 2-in bin (±1 in) |
| Timing (y, ms) | Exact | Exact | 2-ms bin (±1 ms) |
| Vertical (z, in) | Exact | Exact | 1-in bin (±0.5 in) |

On a validation day, 99.05% of tracked swings were resolved. The rest are bunts plus a handful of balls in play that Savant's own leaderboard leaves out.

## What Statcast Search Publishes Per Pitch

Bat-tracking columns in the CSV: `bat_speed`, `swing_length`, `miss_distance` (whiffs only, unsigned), `attack_angle`, `attack_direction`, `swing_path_tilt`, `intercept_ball_minus_batter_pos_x_inches`, `intercept_ball_minus_batter_pos_y_inches`. There is no `play_id`, no signed miss component, and no timing value.

## Sign Conventions and Bands (Identical Across All Savant Sources)

| Field | Unit | Positive | Negative | Neutral band |
|---|---|---|---|---|
| x | inches | Flail (ball past the barrel end) | Tied up (in on the hands) | Centered, \|x\| ≤ 4 |
| y | milliseconds | Early (ahead) | Late (behind) | On time, \|y\| ≤ 7 |
| z | inches | Under (bat under the ball) | Over | Lined up, \|z\| ≤ 2 |

Miss distance is measured at closest approach between the ball and the barrel half of the bat.

## The Three Endpoints

1. **Whiff drill-down service**: `/leaderboard/services/swing-timing?type=batter&id=<mlbam>&season[]=...&dateStart=...&dateEnd=...&split[]=year&year=...`
   Returns four lists (biggest misses, most extreme x, y, z) of up to 10 whiffs each. Each row has `play_id`, `game_pk`, pitcher, pitch type, `miss_distance_inches`, signed `delta_batball_tiedup_neg_x2` (x), `delta_batball_late_neg_y2_msec` (y), `ball_pos_above_plane` (z), and the three categories. **Whiffs only. Foul tips are not included.**
2. **Leaderboard CSV**: `/leaderboard/bat-tracking/swing-timing-miss-distance?...&csv=true`
   Filters: `dateStart`/`dateEnd`, `count[]`, `contactType` (2 in play, 4 foul, 9 whiff), `pitchType[]`, `pitchHand`, `batSide`, `attackZone`, `swingTimingX/Y/Z[]`, `flag[]`. Up to **four** `split[]` group-bys are honored. Each row includes signed category means (`avg_x_flail`, `avg_x_tied_up`, `avg_y_early`, `avg_y_late`, `avg_z_over`, `avg_z_under`), so a cell holding one swing gives that swing's exact value for any out-of-band axis.
3. **Distribution endpoint**: `/leaderboard/bat-tracking/swing-timing-distribution/player/<id>?...`
   A histogram for every swing, contact swings included. Bins are centered (bin *b* covers [*b* − w/2, *b* + w/2)), with w = 2 in for x, 2 ms for y and 1 in for z. Each bin carries `avg_run_exp` at full precision, which matches the CSV's `delta_run_exp` and works as a fingerprint. Honors the pitch-type split.

## Method

**Tier 1: Whiffs (exact).** Query the service per batter-day. A batter-day almost never holds more than 10 whiffs, so the union of the four lists covers every whiff; if a list hits the cap, the script splits by count. Rows are joined to Statcast Search on `game_pk + batter + pitcher + pitch type + miss_distance` (exact float match, tolerance 0.01 in).

**Tier 2: Contact swings and foul tips (category + exact out-of-band values).** One leaderboard CSV request per (date, count, contact type), split by `timing_x_tiedupflail`, `timing_y_earlylate`, `timing_z_overunder` and `api_pitch_type_group03`. Each cell is (batter, date, count, contact code, pitch type, x/y/z category), and it is matched to Statcast Search rows on (batter, count, contact code, pitch type).
- Code-9 cells also contain the whiffs from Tier 1. Those slots are retired first, and the leftovers go to foul tips.
- When a key matches 2 or more swings (about 5% of contact swings, e.g., back-to-back 2-2 fouls on sliders in one PA), slots go to swings by Hungarian assignment. The cost is the negative log-likelihood under three gradient-boosted category classifiers trained on that day's unambiguous swings. Features: intercept depth and lateral offset, plate location, zone bounds, velocity, movement, attack angle and direction, swing path tilt, bat speed, swing length, EV/LA, handedness (lefties mirrored), contact code.
- A second pass re-matches anything left over without pitch type, to catch rare pitch codes.

**Tier 3: In-band magnitudes (optional `--bins`).** Make one distribution request per batter-day, split by pitch type. For each (batter, pitch type, axis), a backtracking solver enumerates every assignment of swings to bins that satisfies:
- the bin counts,
- each swing's known category (and its exact value, where known),
- each bin's mean run value, within ±0.0006 to absorb the CSV's 3-decimal rounding.

A swing whose possible bins collapse to one gets `src = bin`; otherwise it gets `bin_range` with lower and upper bounds. The resulting range is then intersected with the limits the swing's category already guarantees.

## Savant Quirks Discovered

- `split[]` is capped at four. Extra splits are silently ignored.
- The split names are swapped: `api_pitch_type_group03` returns **individual** pitch types (column `api_pitch_type`), and `api_pitch_type_group09` returns three coarse groups.
- Leaderboard pitch codes merge KC into CU (and presumably CS into CU, FO into FS, SC into CH).
- Foul tips have contact code 9 (grouped with whiffs) but don't appear in the whiff service.
- Bunts (`foul_bunt`, `missed_bunt`) are not scored.

## Validation (July 17–26, 2026; 413 Batters; 19,380 Scored Swings)

- **Re-aggregation:** Per-swing categories, rolled back up by batter, reproduce Savant's leaderboard **exactly**: swing counts match for 100% of batters, and every category rate has MAE 0.0000.
- **Collision assignment:** Tested leave-one-day-out on simulated collisions built from swings with known answers. 97.9% of swings in 2-swing cells and 95.7% in 3-swing cells were assigned correctly. Classifier accuracy alone: x 0.86, y 0.91, z 0.86. With about 5% of contact swings in collisions, the expected misassignment is about 0.1% of all swings. Those swings are flagged `assign = model`.
- **Bin solver:** Exact values were hidden for all 501 whiffs on 7/20 and the solver re-run. It placed 98.4% (x), 99.2% (y) and 99.2% (z) into one bin, and **100%** of true values fell inside the chosen bin. Mean absolute error was 0.47 in (x), 0.51 ms (y) and 0.25 in (z).

Coverage of one day with `--bins` (2,106 tracked swings): x is exact for 42%, in a single bin for 54% and in a range for 3%. z is exact for 42%, single bin for 56% and range for 1%.

## Output Schema (One Row Per Swing)

Identifiers and context: `swing_id` (`game_pk-at_bat_number-pitch_number`), `play_id` (whiffs), game, batter, pitcher, count, pitch type, location, description, bat-tracking columns, `delta_run_exp`.

| Column | Meaning |
|---|---|
| `x_cat`, `y_cat`, `z_cat` | Savant category (Tiedup/Centered/Flail, Late/OnTime/Early, Over/Linedup/Under) |
| `x_in`, `y_ms`, `z_in` | Exact signed value when known |
| `*_est`, `*_lo`, `*_hi` | Best estimate and bounds (with `--bins`) |
| `*_src` | `exact_service`, `exact_cell`, `cell_mean` (shared cell; value is the mean), `bin`, `bin_range`, `band_only` |
| `timing` | ahead / on_time / behind (from `y_cat`) |
| `n_cell`, `assign` | Cell size and how the swing was matched: `unique`, `model`, `shared_identical`, `unique_no_pitch` |

## Running It

```
python swing_direction.py 2026-07-20                                   # one day -> swing_direction.csv
python swing_direction.py 2026-04-01 2026-09-28 --out-dir data/ --bins --validate   # backfill, one file per day
python swing_direction.py 2026-07-18 2026-07-20 --out-dir data/ --bins --validate --refresh   # nightly job
```

| Flag | Effect |
|---|---|
| `--out-dir DIR` | Writes `swings_YYYY-MM-DD.csv` per day (plus `validate_YYYY-MM-DD.json`). Days already written are skipped unless `--refresh`. |
| `--bins` | Tier 3: narrows in-band values to Savant's bins. Needed for chart-ready `*_est` columns. |
| `--refresh` | Ignores cached responses and re-fetches, while still writing the cache. Use it for recent days Savant may revise. |
| `--validate` | Rolls each day back up by batter and compares with Savant's leaderboard (1 extra request per day). A healthy day matches 100% of batters. |
| `--min-match` | Validation threshold (default 0.99). |

Exit codes: `0` ok, `1` at least one day failed (the run continues past it), `2` a day fell below `--min-match`, which usually means Savant changed something.

## Cost

About 240 requests and 50 seconds per day for Tiers 1–2; with `--bins`, about 565 requests and 2.5 minutes per full day (measured with an empty cache). A full season is about 45k requests (about 105k with bins), or 2.5–8 hours at a polite pace (4 workers, 0.25 s pause after each request). All responses are cached on disk, so re-runs are free unless `--refresh` is set.

Smoke-tested from a clean copy on 2026-12-04: 2026-08-15 validated at 100% of 298 batters, and 2023-08-15 at 100% of 299 (94.9% of swings resolved; 2023 has more untracked swings).

## Caveats

- These are undocumented internal endpoints. Field names, the four-split cap or the 10-row cap could change without notice, so re-run the validation checks after any Savant release.
- Contact-swing values inside the neutral band are bin-level, not exact. For contact quality work, z resolution is ±0.5 in, which matters given that the best contact sits around 0.75 in under.
- `cell_mean` values on out-of-band axes are means of 2 or more swings with the same category (rare: under 1% of swings).
- Timing is defined against the moment the barrel would be on time. On-time is ±7 ms.

## Next Steps

- Backfill from the 2023 All-Star break through 2026, building one parquet file per season.
- Feed x/z into the center-swing / pull-air model and pwOBAcon as swing-level features (signed vertical miss on contact is a direct barrel-accuracy input).
- Build batter "miss shape" profiles: under/over and tied-up/flail tendencies by pitch type and location, plus timing distributions (ahead/behind) by velocity band.

## Single-Player Mode and Miss-Location Charts

`player_pull.py <mlbam> <season> --role batter|pitcher --hand <opp hand> --types <codes>` runs the same three tiers for one player, from either side. It requests only the days, counts and contact types where the player has qualifying swings, and adds the opponent-hand filter (`pitchHand` for a batter, `batSide` for a pitcher) and `pitchType[]` to every request. Bunts are dropped, since Savant doesn't score them.

With one player there are too few swings to train the classifier. Swings that share a cell are instead resolved by trying each pairing of cells to swings inside the bin solver and keeping the pairing whose run values fit.

- **Munetaka Murakami** (808959) vs RHP changeups and splitters, 2026: 123 swings, 121 placed on both axes (58% exact on both). One 24-inch whiff isn't returned by the whiff service, so Savant has no direction for it.
- **Jacob Misiorowski** (694819) four-seamers to RHH, 2026: 330 swings over 30 starts, about 320 requests and 3.5 minutes. 320 of 323 tracked swings placed on both axes (33% exact on both, the rest in bins). 47% of swings came under the pitch and 2% over it; 68% were centered horizontally.
- **Mason Miller** (695243) sliders to RHH, 2026: 125 swings over 50 appearances, about 150 requests and 2 minutes. 117 of 123 tracked swings placed on both axes (56% exact on both). 65% of swings ended past the barrel end (flail) and 3% tied up; 50% were lined up vertically and 41% over the pitch.
- **Kyle Leahy** (681517) sinkers to LHH, 2026: 29 swings (small sample), 46 requests. All 28 tracked swings placed on both axes (18% exact on both). 71% centered and 68% lined up; misses went under (32%) or past the barrel end (25%).

`miss_contour.py` draws the chart in the Design to Reduce Eye Strain system (Wine theme), on a square 1,280 × 1,280 canvas:
- **Title:** "{Name}’s Swing Locations" at 50 px, with the name in `accent` and the rest in `text-primary`. It shrinks only if it would overrun the margins; every 2026 name fits.
- **Subtitle and credit:** a subtitle with the opponent hand, pitch type or group, and season (e.g., "Slider vs RHH, 2026") at 40 px in `text-secondary`, and "Data: Baseball Savant" at 30 px. No legend, direction labels or scale bar.
- **Bands:** 90/70/50/30/10% highest-density levels, fading in OKLab from the pitch type's categorical color to the background. The script holds the design system's palette (re-tuned 2026-12-04) and its fixed pitch mapping: Four-Seam `cat-1`, Cutter `cat-6`, Sinker `cat-3`, Changeup `cat-8`, Splitter `cat-5`, Curveball `cat-2`, Slider `cat-7` and Sweeper `cat-4`. `--pitch <code>` picks the color, and the Changeup green is lifted to OKLCH lightness 0.74 (#62C195) because it's the darkest token. If the palette changes again, only the `CAT` table in `miss_contour.py` needs editing.
- **Band edges:** Tanaka-lit, with light from the upper left. Lit edges are slightly lighter than their band, shaded edges are in the background color, and widths run 0.5 to 1.5 px.
- **Bat:** one closed outline in `text-primary` with no halo, shaped like a 271-model MLB bat. It uses a 2.5-in barrel and a 15/16-in handle, with the taper from Penn State Industries' pro-style 33-in ash bat chart stretched to 34 in. The knob is about 2 in, and the barrel end is rounded. The sweet-spot outline spans Savant's ±4 in Centered zone, follows the barrel's taper about 0.18 in inside the bat outline, and has no fill.
- **View:** adaptive, always holding the 90% region and padded at true scale to fill the square. It's mirrored for left-handed hitters.

The geometry follows blandalytics/swing_timing `swing_locations.py`, but no point is sampled. That app fills Centered and Lined Up swings with random draws. Here every point is a real swing: exact, or placed in Savant's own bin.
