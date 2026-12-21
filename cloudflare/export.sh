#!/usr/bin/env bash
# The committed site, as it's deployed, in a new folder: cloudflare/export.sh <folder>, then
# `wrangler deploy` there. Exported from git, not copied from a checkout, so that a Windows
# checkout's line endings don't change every file.
set -euo pipefail
out=$1
[ ! -e "$out" ] || { echo "$out already exists" >&2; exit 1; }
mkdir -p "$out"
git -c core.autocrlf=false archive HEAD | tar -x -C "$out"
# The Draft Engine takes only a full address for its data, so its config names the host
sed -i 's#https://data.blandalytics.com/draft-engine#https://test.blandalytics.com/data/draft-engine#' "$out/draft-engine/config.json"
grep -q 'https://test.blandalytics.com/data/draft-engine' "$out/draft-engine/config.json"
