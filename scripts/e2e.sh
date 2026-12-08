#!/usr/bin/env bash
# End-to-end check against an iPhone Duo simulator (iOS 27.1 or later):
#   unfold -> verify -> capture inner -> rotate upright -> verify -> capture inner (width and
#   height swapped) -> rotate back -> half-open from flat -> unfold -> fold -> verify ->
#   capture outer -> half-open from closed -> fold.
# Usage: scripts/e2e.sh <duo-udid> [out-dir]
# Each CLI call already verifies its own outcome; this script also checks the JSON it returns.
# For a runtime that needs a newer Xcode than the selected one, set DEVELOPER_DIR.
set -euo pipefail

udid=${1:?usage: scripts/e2e.sh <duo-udid> [out-dir]}
out=${2:-.duobridge/e2e}
mkdir -p "$out"
cli=(node "$(dirname "$0")/../dist/cli.js")

step() {
  local name=$1 expect=$2
  shift 2
  echo "== $name"
  local json
  if ! json=$("${cli[@]}" "$@" -d "$udid"); then
    echo "$json"
    echo "FAIL: $name"
    exit 1
  fi
  echo "$json" > "$out/$name.json"
  node -e '
    const r = JSON.parse(process.argv[1]).result;
    const [path, want] = process.argv[2].split("=");
    const got = path.split(".").reduce((o, k) => o?.[k], r);
    if (String(got) !== want) { console.error(`FAIL: ${path} is ${got}, expected ${want}`); process.exit(1); }
    for (const v of r.verified ?? []) console.log("  ok:", v);
    console.log(`  ok: ${path} = ${got}`);
  ' "$json" "$expect"
}

step unfold            activeDisplay=inner unfold
step state-unfolded    hinge.posture=unfolded state
step shot-inner        display.role=inner  screenshot --display inner -o "$out/unfolded-inner.png"
step rotate-upright    layout=portrait     rotate landscape-left
step state-upright     orientation.device=landscape-left state
step shot-upright      width=2007          screenshot --display inner -o "$out/upright-inner.png"
step rotate-portrait   layout=landscape    rotate portrait
step shot-inner-again  width=2853          screenshot --display inner -o "$out/unfolded-inner-again.png"
step half-from-flat    check.rule=tolerance hinge 100
step unfold-again      activeDisplay=inner unfold
step fold              activeDisplay=outer fold
step state-folded      hinge.posture=folded state
step shot-outer        display.role=outer  screenshot --display outer -o "$out/folded-outer.png"
step half-from-closed  check.rule=tolerance hinge 100
step fold-again        check.rule=exact    fold
echo "PASS: screenshots and JSON in $out"
