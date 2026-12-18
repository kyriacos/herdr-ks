#!/bin/sh
# Runs the tests in tests/ with node. The mods import shared code from their lib/ (git ignores it), so the shared
# files a tested mod uses are copied there first, as scripts/install.sh does.
set -eu
src=$(cd "$(dirname "$0")/.." && pwd)
command -v node >/dev/null || { echo "needs node" >&2; exit 1; }
mkdir -p "$src/mods/ks-chat/lib"
cp -p "$src/shared/chatpresets.js" "$src/mods/ks-chat/lib/"
status=0
for t in "$src"/tests/*.test.mjs; do node "$t" || status=1; done
exit $status
