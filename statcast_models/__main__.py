"""python -m statcast_models: fetch Statcast pitches (or read a Savant CSV export) and score them.

    python -m statcast_models --start 2026-09-15 --out values.csv
    python -m statcast_models --start 2026-04-01 --end 2026-04-30 --out april.parquet --parts
    python -m statcast_models --input savant_export.csv --out values.parquet
"""

from __future__ import annotations

import argparse
import sys
from pathlib import Path

import pandas as pd

from . import fetch, score_statcast, summary


def main(argv=None) -> None:
    ap = argparse.ArgumentParser(prog="python -m statcast_models", description=__doc__.split("\n\n")[0])
    src = ap.add_mutually_exclusive_group(required=True)
    src.add_argument("--start", help="first date to fetch from Savant (YYYY-MM-DD)")
    src.add_argument("--input", type=Path, help="a Savant/Statcast export (.csv or .parquet)")
    ap.add_argument("--end", help="last date to fetch (default: --start)")
    ap.add_argument("--game-types", default="R",
                    help="Savant game types, e.g. R or R,F,D,L,W (default R, regular season)")
    ap.add_argument("--out", type=Path, required=True, help="output .csv or .parquet")
    ap.add_argument("--save-raw", type=Path, help="also save the fetched Statcast rows here")
    ap.add_argument("--parts", action="store_true", help="add balls/strikes/batted-ball splits")
    ap.add_argument("--no-probs", action="store_true", help="leave out the outcome probabilities")
    ap.add_argument("--no-abs", action="store_true",
                    help="score 2026 against the ABS zone as is (no 2026 adjustment)")
    ap.add_argument("--keep", nargs="+", default=[], help="extra Statcast columns to carry over")
    ap.add_argument("--workers", type=int, help="processes for the numpy kernel")
    a = ap.parse_args(argv)

    if a.input:
        read = pd.read_parquet if a.input.suffix == ".parquet" else pd.read_csv
        sc = read(a.input)
    else:
        print(f"fetching {a.start} to {a.end or a.start} from Baseball Savant", file=sys.stderr)
        sc = fetch(a.start, a.end, game_types=tuple(a.game_types.split(",")))
        if a.save_raw:
            _write(sc, a.save_raw)
    if sc.empty:
        sys.exit("no pitches found")
    out = score_statcast(sc, probs=not a.no_probs, parts=a.parts, abs_2026_adjust=not a.no_abs,
                         keep=a.keep, workers=a.workers)  # fmt: skip
    _write(out, a.out)
    print(f"{summary(out)} -> {a.out}", file=sys.stderr)


def _write(df: pd.DataFrame, path: Path) -> None:
    if path.suffix == ".parquet":
        df.to_parquet(path, index=False)
    else:
        df.to_csv(path, index=False, encoding="utf-8-sig")


if __name__ == "__main__":
    main()
