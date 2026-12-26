# Swing Locations data

The data behind `/swing-locations/`: every tracked MLB swing's signed miss components,
recovered per swing from Baseball Savant's Swing Timing + Miss Distance leaderboard
(Savant publishes them only as totals). The method, validation and Savant's quirks are in
`METHODOLOGY.md`, from the per-swing miss direction project that built it.

- `swing_direction.py`: the whole-day pipeline. One `swings_YYYY-MM-DD.csv` per game day
  (about 565 requests and 1.5-2.5 minutes per full slate with `--bins`), checked against Savant's
  leaderboard with `--validate` (exit 2 if a day falls below 99% of batters matching). The
  only change from the project's copy is the User-Agent, which names this site.
- `build.py`: rolls the daily files into the page's files under `swing-locations/` in the data
  bucket (its docstring has the keys and format) and optionally uploads them with wrangler.

The daily files, the response cache and the project's handoff (samples, chart spec, the
single-player and chart scripts) live outside the repo, in
`C:\Users\krbla\claude_sessions\website\swing-locations-data`:

    cd swing-locations-data
    ./backfill.sh                                  # every season from the 2023 All-Star break; resumable
    python -I src/swing_direction.py 2027-04-01 2027-04-03 --out-dir daily --cache .savant_cache --bins --validate --refresh
                                                   # a nightly in-season pull: the trailing three days

    python -I <repo>/tools/swing_locations/build.py daily --out out             # build to a folder
    python -I <repo>/tools/swing_locations/build.py daily --out out --upload <site_logistics>\tools\live
                                                   # and upload with that folder's wrangler login
    ... --rates-only                               # just <season>/rates.json, the percentiles' league rates

Regular season only. Keep the pipeline's pace (4 workers, a 0.25 s pause after each request):
the endpoints are undocumented and Savant's, not ours.
