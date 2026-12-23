#!/usr/bin/env bash
# tests/attempts-sink-test.sh — offline test for attempts-sink.mts (#393): the
# worker's close records reach the host on EVERY exit of main.mts, not only the
# clean one. Run: bash tests/attempts-sink-test.sh
#
# The hazard: close-report appends each SANDCASTLE_ATTEMPT line to a run-scoped
# mount; main.mts copied that file out to SWARM_HOST_ATTEMPTS_SINK only on its
# SUCCESS path. Its catch path tore the mount down first and rethrew — so on a
# failed run the host's #283 reconcile read an empty sink, and a ticket the
# worker had already closed stayed closed with its commit on no branch but the
# worker's (run 8375, 2026-11-28).
set -u
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib.sh
. "$here/lib.sh"
sc="$here/.."
module="$sc/attempts-sink.mts"
check "attempts-sink.mts exists beside the harness" "[ -f '$module' ]"

# --- main.mts wiring: BOTH exits capture before the mount is torn down ----------
check "main.mts imports captureAttemptsSink" \
  "grep -q 'import { captureAttemptsSink } from \"./attempts-sink.mts\"' '$sc/main.mts'"
# In the catch block the capture must come before driveMirrorStop().
catch_order="$(awk '/^} catch \(err\) \{/{c=1} c && /captureAttemptsSink\(/{print "capture"} c && /driveMirrorStop\(\)/{print "teardown"} c && /^}$/{exit}' "$sc/main.mts" | tr '\n' ' ')"
check "main.mts's FAILURE path captures the sink before the teardown (got: $catch_order)" \
  "[ '$catch_order' = 'capture teardown ' ]"
check "main.mts captures the sink on both exits" \
  "[ \"\$(grep -c 'captureAttemptsSink(' '$sc/main.mts')\" -ge 2 ]"

tsx_bin=""
for d in "$sc" "$sc/.." "$sc/../.."; do
  if [ -x "$d/node_modules/.bin/tsx" ]; then tsx_bin="$d/node_modules/.bin/tsx"; break; fi
done
if [ -z "$tsx_bin" ] && command -v tsx >/dev/null 2>&1; then tsx_bin="$(command -v tsx)"; fi
if [ -z "$tsx_bin" ] || [ ! -f "$module" ]; then
  echo "SKIP: tsx (or the module) absent — the behaviour cases did not run"
  echo "attempts-sink-test: $pass passed, $fail failed"
  [ "$fail" -eq 0 ]; exit
fi

tmpd="$(mktemp -d)"; trap 'rm -rf "$tmpd"' EXIT
run_capture() { # run_capture <mount dir> <persist path|""> -> prints the returned text
  "$tsx_bin" -e "import { captureAttemptsSink } from '$module'; process.stdout.write(captureAttemptsSink(process.argv[1], process.argv[2] || undefined));" "$1" "$2"
}
line='SANDCASTLE_ATTEMPT issue=234 outcome=success commits=5112a88'

mkdir -p "$tmpd/mount"; printf '%s\n' "$line" > "$tmpd/mount/attempts.log"
out="$(run_capture "$tmpd/mount" "$tmpd/persist.log")"
check "it returns what the worker wrote" "[ '$out' = '$line' ]"
check "it persists the same text outside the mount" "grep -qxF '$line' '$tmpd/persist.log'"

out="$(run_capture "$tmpd/no-such-mount" "$tmpd/persist2.log")"; rc=$?
check "an absent sink is not an error and returns nothing" "[ '$rc' = 0 ] && [ -z '$out' ]"
check "an absent sink still leaves an (empty) persisted file" "[ -f '$tmpd/persist2.log' ] && [ ! -s '$tmpd/persist2.log' ]"

out="$(run_capture "$tmpd/mount" "")"; rc=$?
check "no persist path (a bare run) still returns the text" "[ '$rc' = 0 ] && [ '$out' = '$line' ]"

out="$(run_capture "$tmpd/mount" "$tmpd/no/such/dir/persist.log")"; rc=$?
# (the write failure is REPORTED on stdout, so the returned text follows that note)
check "an unwritable persist path never throws, and says so" \
  "[ '$rc' = 0 ] && printf '%s' \"\$out\" | grep -q 'could not persist the attempts sink' && printf '%s' \"\$out\" | grep -qF '$line'"

echo "attempts-sink-test: $pass passed, $fail failed"
[ "$fail" -eq 0 ]
