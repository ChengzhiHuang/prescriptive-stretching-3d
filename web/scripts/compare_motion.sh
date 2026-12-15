#!/usr/bin/env bash
# Run from web/. Resolve both builds against the same installed dependencies.
set -euo pipefail
base=$(git rev-parse --verify "${1:?Expected reference revision}^{commit}")
report="${2:?Expected output JSON path}"
root="$PWD"
scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT
git archive "$base" src | tar -x -C "$scratch"
ln -s "$root/node_modules" "$scratch/node_modules"

sample() {
  node_modules/.bin/esbuild --bundle --platform=node --format=esm --loader=js \
    --alias:comparison-return-clock="$root/src/data/stretches/supraspinatusReturn.ts" \
    --sourcefile=compareMotion.mjs '--define:import.meta.env.BASE_URL="/"' \
    --outfile="$scratch/check.mjs" < "$root/scripts/compareMotion.mjs"
  node "$scratch/check.mjs" "$@"
}
(cd "$scratch" && sample --save "$scratch/reference.json")
sample --baseline "$base" --reference "$scratch/reference.json" --output "$report"
