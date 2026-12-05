# Predictive Pull AIR data

The data behind `/pull-air-pred/`: every regular-season MLB batted ball valued by its spray and
launch angle alone, so that a hitter's plain average projects his future Pull AIR%. The method,
its fit and its validation are in `METHODOLOGY.md` (the research handoff, as delivered).

- `build.py`: reads the data bucket's own pitch-level Parquet (`data/mlb/<YYYY>.parquet` and the
  current season's `data/mlb/<YYYY>/<YYYY-MM>.parquet`, see `tools/data/README.md`) and writes the
  page's files under `pull-air-pred/` in the bucket (its docstring has the keys and format);
  optionally uploads them with wrangler. No Savant pull: the bucket's files carry Savant's hit
  coordinates, launch angle and batted-ball type, and reproduce the handoff's 2026 leaderboard
  (league value .190, the same top ten, 270 hitters with 200+ batted balls).
- `parks.py`: writes `pull-air-pred/parks.json` (in the repo, not the bucket), the park outlines:
  GeomMLBStadiums' 30 plus a generic park, George M. Steinbrenner Field and Sutter Health Park
  (its docstring says how each is made). Rerun it only to change an outline.

The downloaded Parquet files live outside the repo, in
`C:\Users\krbla\claude_sessions\website\pull-air-pred-data\raw` (named `mlb_<YYYY>.parquet` and
`mlb_<YYYY>-<MM>.parquet`):

    python -I tools/pull_air_pred/build.py <raw> --out <out>                       # build to a folder
    python -I tools/pull_air_pred/build.py <raw> --out <out> --upload <site_logistics>\tools\live
                                                   # and upload with that folder's wrangler login
    python -I tools/pull_air_pred/parks.py <raw> mlb_stadia_paths.csv --out pull-air-pred/parks.json

Test a build on a local server before uploading: `/pull-air-pred/?data=/<folder holding pull-air-pred/>/`.
Seasons offered: 2023 on, the seasons the formula was fit on. Rebuild every season together, since
index.json lists only the seasons built.
