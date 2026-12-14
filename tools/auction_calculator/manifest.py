"""Write projections/manifest.json: the version of each projection file the Auction Calculator
and its draft mode read, so they fetch <name>?v=<version> (auction-calculator/manifest.js).
That gets a new upload past Cloudflare's edge cache without a purge.

    python tools/auction_calculator/manifest.py              # hash the files in the bucket, upload
    python tools/auction_calculator/manifest.py --dry-run    # print the manifest only

Run it after every upload of these files, once the last one is in the bucket. The versions are
hashes of the files as the bucket serves them now, read under a fresh URL. A manifest written
before the files are uploaded would make pages cache the old file under the new version's URL.
A file the bucket doesn't have is left out, and the pages read it at its bare URL. The upload
uses the wrangler login in site_logistics/tools/live, as the projections suite's src.publish does.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

BASE = "https://data.blandalytics.com/projections/"
BUCKET_KEY = "blandalytics-live/projections/manifest.json"
# every file the two pages fetch from projections/ (auction-calculator/app.js, draft/app.js)
FILES = ["hitters_auction_ev.csv", "pitchers_auction_ev.csv", "hitters_risk_ev.bin", "pitchers_risk_ev.bin",
         "position_eligibility.csv", "pl_lists.json"]  # fmt: skip
# the wrangler install beside the site checkouts (website/<checkout>), else in the usual place
WRANGLER_DIR = next(
    (
        d
        for d in (
            Path(__file__).resolve().parents[3] / "site_logistics" / "tools" / "live",
            Path.home()
            / "claude_sessions"
            / "website"
            / "site_logistics"
            / "tools"
            / "live",
        )
        if d.exists()
    ),
    Path.home() / "claude_sessions" / "website" / "site_logistics" / "tools" / "live",
)
UA = {
    "User-Agent": "Mozilla/5.0 (blandalytics manifest)"
}  # the bucket's domain refuses Python's own


def version(name: str) -> str | None:
    """The first 12 hex digits of the file's SHA-256, read under a fresh URL (its own edge cache key,
    so it comes from the bucket); None if the bucket doesn't have it."""
    url = f"{BASE}{name}?fresh={time.time_ns()}"
    try:
        with urllib.request.urlopen(
            urllib.request.Request(url, headers=UA), timeout=120
        ) as r:
            return hashlib.sha256(r.read()).hexdigest()[:12]
    except urllib.error.HTTPError as e:
        if e.code == 404:
            return None
        raise


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument(
        "--dry-run", action="store_true", help="print the manifest, don't upload it"
    )
    ap.add_argument(
        "--wrangler-dir",
        type=Path,
        default=WRANGLER_DIR,
        help="the wrangler install with the R2 login",
    )
    args = ap.parse_args(argv)

    files = {}
    for name in FILES:
        v = version(name)
        if v is None:
            print(f"  {name}: not in the bucket, left out", file=sys.stderr)
        else:
            files[name] = v
    doc = {
        "built": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "files": files,
    }
    text = json.dumps(doc, indent=1)
    print(text)
    if args.dry_run:
        return 0

    cli = args.wrangler_dir / "node_modules" / "wrangler" / "bin" / "wrangler.js"
    if not cli.exists():
        raise SystemExit(f"no wrangler at {cli}")
    with tempfile.TemporaryDirectory() as tmp:
        path = Path(tmp) / "manifest.json"
        path.write_text(text, encoding="utf-8")
        cmd = ["node", str(cli), "r2", "object", "put", BUCKET_KEY, "--file", str(path),
               "--content-type", "application/json; charset=utf-8", "--cache-control", "public, max-age=60",
               "--remote"]  # fmt: skip
        run = subprocess.run(cmd, cwd=args.wrangler_dir, capture_output=True, text=True, encoding="utf-8",
                             errors="replace", check=False)  # fmt: skip
    if run.returncode != 0:
        raise SystemExit(f"wrangler failed\n{run.stdout[-2000:]}\n{run.stderr[-2000:]}")
    print(f"uploaded {BUCKET_KEY}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
