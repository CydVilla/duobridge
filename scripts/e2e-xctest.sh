#!/usr/bin/env bash
# End-to-end check of the XCTest helper (xctest/DuoBridgeXCTest.swift):
#   1. type-checks it as Swift 5, Swift 6, and Swift 6 with main-actor default isolation, for the
#      simulator and for a device, with each Xcode below;
#   2. builds DuoBridge's demo app and its UI tests (runner/DemoUITests, scheme DuoBridgeDemo),
#      which fold, unfold, half-open and turn the Duo from inside the test, on simulators this
#      script creates and then deletes:
#        27.1     iPhone Duo, iOS 27.1, Xcode 27.1 (the helper's simulator HID route)
#        next     iPhone Duo on NEXT_RUNTIME with the Xcode in XCODE_NEXT (the helper's public
#                 XCUIHinge route, where that runtime and Xcode have it)
#        nohinge  iPhone 17e on NEXT_RUNTIME and XCODE_NEXT (the helper says there's no hinge;
#                 the 27.1 runtime has only the Duo)
#      and with --cross also
#        next-xcode27.1  NEXT_RUNTIME with Xcode 27.1 (no XCUIHinge there: the HID route)
#      Without both XCODE_NEXT and NEXT_RUNTIME the next*, nohinge configs are skipped.
#      A run passes only when exactly the expected tests pass and the rest skip.
#   3. with --person, runs testTurnsByAPerson and testAPersonAnswers on each Duo through
#      `duobridge test run --person` (build the CLI first), while scripts/answer-requests.mjs plays
#      the person through DuoBridge's CLI. Passes only when both tests pass, every request was
#      confirmed by a reading, and each ASK line reached the relay within 2 s of the helper
#      printing the request (scripts/lib/person-run.mjs). With --phone-logic as well, the helper
#      runs the phone's logic there (DUOBRIDGE_PHONE_LOGIC=1, a test hook): nothing sets the hinge
#      or the orientation (the helper throws if it would), every posture and turn is asked for and
#      confirmed only by readings, so a phone fault such as taking a turn as done after setting it
#      fails here first.
#
# Usage: scripts/e2e-xctest.sh [--repeat N] [--person [--phone-logic]] [--cross] [--only NAME]... [--use-simulator UDID]
# --use-simulator runs the one config named with --only on that existing simulator (yours, of the
# right device type and runtime) instead of creating one; it is booted, shut down after, never deleted.
# Environment: XCODE_27_1 (default /Applications/Xcode.app), XCODE_NEXT (a newer Xcode, no default),
# NEXT_RUNTIME (its simulator runtime id, e.g. iOS-27-2, no default), SIM_PREFIX (default "duobridge-e2e"), BACKSTOP (seconds per
# xcodebuild run, default 2400). Logs and results go to .duobridge/xctest/.
set -uo pipefail

root=$(cd "$(dirname "$0")/.." && pwd)
out="$root/.duobridge/xctest"
xcode_271=${XCODE_27_1:-/Applications/Xcode.app}/Contents/Developer
xcode_next=${XCODE_NEXT:+$XCODE_NEXT/Contents/Developer}
next_runtime=${NEXT_RUNTIME:-}
prefix=${SIM_PREFIX:-duobridge-e2e}
backstop=${BACKSTOP:-2400}
repeat=1
person=0
phone_logic=0
cross=0
only=()
use_udid=""
while (($#)); do
  case $1 in
    --use-simulator) use_udid=$2; shift 2 ;;
    --repeat) repeat=$2; shift 2 ;;
    --person) person=1; shift ;;
    --phone-logic) phone_logic=1; shift ;;
    --cross) cross=1; shift ;;
    --only) only+=("$2"); shift 2 ;;
    -h|--help) sed -n '2,/^set -uo/p' "$0" | grep '^#' | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "unknown option $1"; exit 2 ;;
  esac
done
mkdir -p "$out"
if [[ -n $use_udid && ${#only[@]} -ne 1 ]]; then echo "--use-simulator needs exactly one --only NAME"; exit 2; fi

# The suite has 12 tests. On a Duo, testNoHingeSaysSo and the two person tests (testTurnsByAPerson,
# testAPersonAnswers) skip; on an iPhone without a hinge only testNoHingeSaysSo runs.
#        name            developer dir  device type  runtime   expected passed/skipped
configs=("27.1           $xcode_271     iPhone-Duo   iOS-27-1  9/3")
if [[ -n $xcode_next && -n $next_runtime ]]; then
  configs+=("next           $xcode_next    iPhone-Duo   $next_runtime  9/3"
            "nohinge        $xcode_next    iPhone-17e   $next_runtime  1/11")
  ((cross)) && configs+=("next-xcode27.1 $xcode_271     iPhone-Duo   $next_runtime  9/3")
else
  echo "XCODE_NEXT or NEXT_RUNTIME not set: skipping the next, nohinge and next-xcode27.1 configs"
fi

summary=()
failed=0
created=()
borrowed=()
children=()

# On every exit, stop what is still running (xcodebuild, its watchdog, the answering script)
# before the simulators it uses are deleted.
cleanup() {
  for pid in ${children[@]+"${children[@]}"}; do
    pkill -TERM -P "$pid" 2>/dev/null
    kill -TERM "$pid" 2>/dev/null
  done
  for udid in ${created[@]+"${created[@]}"}; do
    xcrun simctl shutdown "$udid" >/dev/null 2>&1
    xcrun simctl delete "$udid" >/dev/null 2>&1 && echo "deleted simulator $udid"
  done
  for udid in ${borrowed[@]+"${borrowed[@]}"}; do
    xcrun simctl shutdown "$udid" >/dev/null 2>&1 && echo "shut down simulator $udid (kept)"
  done
}
trap cleanup EXIT
trap 'exit 130' INT TERM

forget() {
  local gone=$1 kept=() pid
  for pid in ${children[@]+"${children[@]}"}; do [[ $pid == "$gone" ]] || kept+=("$pid"); done
  children=(${kept[@]+"${kept[@]}"})
}

load() { sysctl -n vm.loadavg | awk '{print $2}'; }

# Runs a command with its output in a log, killing it after $backstop seconds: some xcodebuild
# runs on the Duo hang after the suite has finished.
run_logged() {
  local log=$1
  shift
  "$@" >"$log" 2>&1 &
  local pid=$!
  (sleep "$backstop" && kill -TERM "$pid" 2>/dev/null && echo "BACKSTOP: killed after ${backstop} s" >>"$log") 2>/dev/null &
  local watchdog=$!
  children+=("$pid" "$watchdog")
  wait "$pid"
  local rc=$?
  pkill -P "$watchdog" 2>/dev/null
  kill "$watchdog" 2>/dev/null
  wait "$watchdog" 2>/dev/null
  forget "$pid"
  forget "$watchdog"
  return $rc
}

# The helper must type-check in every language mode, for the simulator and for a device, with no
# warning in the helper itself (the Swift 5 caller's async test warns, by design: see it).
typecheck() {
  local dev=$1 name=$2 ok=0 total=0
  local check="$root/scripts/compile-check"
  for platform in iPhoneSimulator iPhoneOS; do
    local base="$dev/Platforms/$platform.platform"
    local sdk
    sdk=$(ls -d "$base/Developer/SDKs/$platform"*.sdk 2>/dev/null | head -1)
    local target=arm64-apple-ios27.1
    [[ $platform == iPhoneSimulator ]] && target=arm64-apple-ios27.1-simulator
    for mode in "5|-swift-version 5|Swift5Caller" "6|-swift-version 6|Swift6Caller" \
                "6 main-actor|-swift-version 6 -default-isolation MainActor|MainActorDefaultCaller"; do
      IFS='|' read -r label flags caller <<<"$mode"
      total=$((total + 1))
      # shellcheck disable=SC2086
      if output=$(DEVELOPER_DIR=$dev xcrun swiftc -typecheck -target "$target" -sdk "$sdk" \
          -F "$base/Developer/Library/Frameworks" -I "$base/Developer/usr/lib" -module-name Check $flags \
          "$root/xctest/DuoBridgeXCTest.swift" "$check/$caller.swift" 2>&1) \
          && ! grep -q "DuoBridgeXCTest.swift:[0-9:]* warning:" <<<"$output"; then
        ok=$((ok + 1))
      else
        echo "typecheck failed: $name, $platform, Swift $label"
        echo "$output" | grep -E "error:|warning:" | sort -u | head -10
      fi
    done
  done
  summary+=("typecheck $name: $ok of $total clean (no errors, no warnings in the helper)")
  ((ok == total)) || failed=1
}

# Counts "Test Case … passed/failed/skipped" lines.
tally() { grep -cE "^Test Case '.*' $2 \(" "$1"; }

run_suite() {
  local name=$1 dev=$2 udid=$3 derived=$4 log=$5 expected=$6
  shift 6
  local start=$SECONDS
  DEVELOPER_DIR=$dev run_logged "$log" xcodebuild -project "$root/runner/DuoBridgeRunner.xcodeproj" -scheme DuoBridgeDemo \
    -destination "id=$udid" -derivedDataPath "$derived" test-without-building \
    -parallel-testing-enabled NO -test-timeouts-enabled YES \
    -default-test-execution-time-allowance 300 -maximum-test-execution-time-allowance 600 "$@"
  local rc=$?
  local passed failed_n skipped
  passed=$(tally "$log" passed)
  failed_n=$(tally "$log" failed)
  skipped=$(tally "$log" skipped)
  local verdict=PASS
  if ((failed_n > 0)); then
    verdict=FAIL
  elif [[ "$passed/$skipped" != "$expected" ]]; then
    verdict="FAIL (expected $expected passed/skipped)"
  elif ((rc != 0)); then
    if grep -q "^BACKSTOP" "$log" && grep -q "Executed .* tests" "$log"; then
      verdict="PASS (xcodebuild hung after the suite and was stopped)"
    else
      verdict="FAIL (xcodebuild exited $rc)"
    fi
  fi
  [[ $verdict == PASS* ]] || failed=1
  local line="$name: $verdict: $passed passed, $skipped skipped, $failed_n failed in $((SECONDS - start)) s, load $(load), log $log"
  summary+=("$line")
  echo "$line"
  grep -E "^Test Case '.*' failed|error:" "$log" | head -10
}

for config in "${configs[@]}"; do
  read -r name dev type runtime expected <<<"$config"
  if ((${#only[@]})) && [[ ! " ${only[*]} " == *" $name "* ]]; then continue; fi
  if [[ ! -d $dev ]]; then
    summary+=("$name: skipped, no Xcode at $dev")
    continue
  fi
  if ! DEVELOPER_DIR=$dev xcrun simctl list runtimes | grep -q "SimRuntime.$runtime\b"; then
    summary+=("$name: skipped, runtime $runtime not installed")
    continue
  fi
  xcode_name=$(DEVELOPER_DIR=$dev xcodebuild -version | head -1 | tr ' ' '-')
  [[ " ${typechecked:-} " == *" $xcode_name "* ]] || { typecheck "$dev" "$xcode_name"; typechecked="${typechecked:-} $xcode_name"; }

  if [[ -n $use_udid ]]; then
    udid=$use_udid
    borrowed+=("$udid")
  else
    udid=$(DEVELOPER_DIR=$dev xcrun simctl create "$prefix $name $$" "com.apple.CoreSimulator.SimDeviceType.$type" \
      "com.apple.CoreSimulator.SimRuntime.$runtime") || { summary+=("$name: FAIL, couldn't create a simulator"); failed=1; continue; }
    created+=("$udid")
  fi
  echo "== $name: $type on $runtime with $xcode_name ($udid), load $(load)"
  DEVELOPER_DIR=$dev xcrun simctl boot "$udid"
  DEVELOPER_DIR=$dev run_logged "$out/$name-boot.log" xcrun simctl bootstatus "$udid" -b

  derived="$out/derived-$xcode_name"
  if ! DEVELOPER_DIR=$dev run_logged "$out/$name-build.log" xcodebuild -project "$root/runner/DuoBridgeRunner.xcodeproj" \
      -scheme DuoBridgeDemo -destination "id=$udid" -derivedDataPath "$derived" build-for-testing; then
    summary+=("$name: FAIL, the demo app and its UI tests didn't build (log $out/$name-build.log)")
    failed=1
    continue
  fi
  for ((run = 1; run <= repeat; run++)); do
    run_suite "$name run $run" "$dev" "$udid" "$derived" "$out/$name-run$run.log" "$expected"
  done

  if ((person)) && [[ $type == iPhone-Duo ]]; then
    # Through DuoBridge's own `test run --person` (build the CLI first), so what is checked is its
    # relay: scripts/lib/person-run.mjs fails the step if an ASK line came more than 2 s after the
    # helper printed the request, if a request wasn't confirmed by a reading, or a test didn't pass.
    runs_dir=${DUOBRIDGE_HOME:+$DUOBRIDGE_HOME/runs}
    runs_dir=${runs_dir:-$HOME/Library/Caches/duobridge/runs}
    mkdir -p "$runs_dir"
    json="$out/$name-person.json"
    relay="$out/$name-person-relay.log"
    rm -f "$relay"
    node "$root/scripts/answer-requests.mjs" "$udid" "$runs_dir" "$dev" >"$out/$name-person-answers.log" 2>&1 &
    answerer=$!
    children+=("$answerer")
    start=$SECONDS
    # stdout (the run's JSON) to $json, the progress lines to .err.
    DEVELOPER_DIR=$dev TEST_RUNNER_DUOBRIDGE_PHONE_LOGIC=$( ((phone_logic)) && echo 1 || echo 0) \
      run_logged "$json" bash -c 'exec "$@" 2>"$0"' "$out/$name-person.err" \
      node "$root/dist/cli.js" test run --project "$root/runner/DuoBridgeRunner.xcodeproj" --scheme DuoBridgeDemo -d "$udid" \
      --derived-data "$derived" --without-building --person --person-timeout 180 --test-timeout 600 --relay "$relay" --quiet \
      --only-testing DuoBridgeDemoUITests/DuoHelperUITests/testTurnsByAPerson \
      --only-testing DuoBridgeDemoUITests/DuoHelperUITests/testAPersonAnswers
    kill "$answerer" 2>/dev/null
    wait "$answerer" 2>/dev/null
    forget "$answerer"
    answered=$(grep -c "^answered" "$out/$name-person-answers.log")
    check=$(node "$root/scripts/lib/person-run.mjs" "$json" "$relay" --passed 2)
    verdict=$(tail -1 <<<"$check")
    [[ $verdict == PASS ]] || failed=1
    line="$name person ($( ((phone_logic)) && echo "the phone's logic" || echo "the simulator's logic")): $verdict, $answered requests answered in $((SECONDS - start)) s, load $(load), run $json"
    summary+=("$line")
    echo "$line"
    echo "$check" | sed '$d'
    while IFS= read -r l; do summary+=("  $l"); done < <(sed '$d' <<<"$check")
  fi
  DEVELOPER_DIR=$dev xcrun simctl shutdown "$udid" >/dev/null 2>&1
done

echo
echo "== Summary"
printf '%s\n' "${summary[@]}"
exit $failed
