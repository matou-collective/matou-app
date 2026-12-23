#!/usr/bin/env bash
# Offline test for run-swarm.sh AS AN ORCHESTRATOR (#2).
#
# Every stage's logic now lives in its own library with its own test; what is
# left for this file to prove is the thing no per-seam test can — that
# run-swarm.sh still WIRES those seams, in the documented order, and has not
# quietly regrown any of them inline. Two halves:
#
#   1. a real whole-script run, offline, as far as the empty-ready-set exit —
#      which genuinely executes sourcing all 15 libs, the identity contract, the
#      drive-yield gate, trap arming, the verdict, the preflight + policy gates,
#      the janitor, the ready set, and the EXIT trap's runlog line;
#   2. structural assertions that each seam's entry point is called and that the
#      call order matches the header's stage list.
#
# Run: bash .sandcastle/tests/run-swarm-stages-test.sh
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
sc="$here/.."
rs="$sc/run-swarm.sh"

fail() { echo "FAIL: $1" >&2; exit 1; }
pass=0
tmp="$(mktemp -d)"; trap 'rm -rf "$tmp"' EXIT
mkdir -p "$tmp/bin"

# ── half 1: a real run, offline, to the empty-ready-set exit ──────────────
# curl answers the only two tracker calls this path makes: the janitor's sweep
# (nothing stale) and policy_validate's label list (the core loop-in labels are
# minted, so the DEFAULT policy validates).
cat > "$tmp/bin/curl" <<'SH'
#!/usr/bin/env bash
url=""
for a in "$@"; do case "$a" in http*) url="$a" ;; esac; done
echo "$url" >> "${CURL_LOG:?}"
case "$url" in
  */labels*) echo '[{"id":1,"name":"ready-for-human"},{"id":2,"name":"agent-blocked"},{"id":3,"name":"needs-info"}]' ;;
  *) echo '[]' ;;
esac
SH
chmod +x "$tmp/bin/curl"

cat > "$tmp/preflight" <<'SH'
#!/usr/bin/env bash
echo "PREFLIGHT OK: (stub)"
SH
cat > "$tmp/list-ready-empty" <<'SH'
#!/usr/bin/env bash
printf '[]'
SH
chmod +x "$tmp/preflight" "$tmp/list-ready-empty"

verdict="$tmp/verdict.txt"; runlog="$tmp/runlog.txt"; curl_log="$tmp/curl.log"

run_swarm() { # run_swarm [extra env assignments...] -> stdout+stderr, sets RC
  RC=0
  out="$(env -u MATTERMOST_URL -u MATTERMOST_BOT_TOKEN -u MATTERMOST_CHANNEL_ID \
    -u GITHUB_ACTIONS -u RUN_URL \
    PATH="$tmp/bin:$PATH" \
    FORGEJO_TOKEN=dummy FORGEJO_API=http://x/api/v1/repos/Acme/widget \
    REPO_SLUG=Acme/widget SWARM_HOST=box1 \
    HOST_CAPACITY_STATE_DIR="$tmp/host-state" \
    SWARM_FLEET_PICK_SIGNAL="$tmp/no-such-fleet-pick" \
    HOST_CAPACITY_DRIVE_WANTED="$tmp/no-such-reservation" \
    SWARM_DRIVE_DEFER_COUNT="$tmp/defer" \
    SWARM_VERDICT_PATH="$verdict" SWARM_RUNLOG="$runlog" \
    SWARM_RUNNER_FILE="$tmp/no-such-runner" \
    SWARM_DEBOUNCE_STAMP="$tmp/stamp" \
    SWARM_DB="$tmp/swarm.db" \
    PREFLIGHT_SCRIPT="$tmp/preflight" \
    CURL_LOG="$curl_log" \
    "$@" bash "$rs" 2>&1)" || RC=$?
}

rm -f "$verdict" "$runlog" "$tmp/stamp"; : > "$curl_log"
run_swarm SCHEDULE_LIST_READY="$tmp/list-ready-empty"
[ "$RC" = 0 ] || fail "an empty ready set is a clean exit 0, got $RC:
$out"
grep -q 'PREFLIGHT OK: (stub)' <<<"$out" || fail "the preflight gate must have run: $out"
# The policy gate ran and logged its RESOLVED knobs — that is the invariant this
# whole-script run protects, NOT which branch a particular repo lands on. Whether
# the line carries the `defaults (` wrapper, and which LANDING/MERGE_AUTHORITY
# values it resolves, are consumer-owned identity-layer facts: a repo that
# completes onboarding declares a `swarm-policy.sh` (vendor-EXCLUDED) and takes
# the present-file branch, so a vendored test may not pin either the wrapper or
# the values. Match the shape — the gate fired and named a valid knob pair — and
# leave the branch to the present-file case below. (#101)
grep -qE 'run-swarm: policy: (defaults \()?LANDING=(push|pr) MERGE_AUTHORITY=(human|agent-after-green)' <<<"$out" \
  || fail "the policy gate must have run and logged its resolved knobs: $out"
grep -q 'run-swarm: no ready tasks' <<<"$out" || fail "an empty set must say so: $out"
[ ! -f "$verdict" ] || fail "a clean exit must leave no verdict: $(cat "$verdict")"
pass=$((pass+1))

# the EXIT trap fired and wrote the host-side runlog line with the NAMED reason —
# #435's whole point: the next stall is readable off disk, not off the API
grep -q 'repo=Acme/widget' "$runlog" || fail "the run must land a runlog line: $(cat "$runlog")"
grep -q 'reason=no-ready-tasks' "$runlog" || fail "the exit reason must be named, not derived: $(cat "$runlog")"
grep -q 'exit=0' "$runlog" || fail "the runlog must carry the exit code: $(cat "$runlog")"
# #135: the runlog row names the executing pool host + runner
grep -q 'host=box1' "$runlog" || fail "the runlog must carry the executing host (#135): $(cat "$runlog")"
grep -q 'runner=unknown' "$runlog" || fail "the runlog must carry the runner name (#135): $(cat "$runlog")"
pass=$((pass+1))

# #339: the host/cron path (no Actions RUNNER_NAME) resolves the runner name from
# this host's .runner the way the factory WRITES it — <ONBOARD_HOST_RUNNER_DIR>/.runner,
# not the old `${SWARM_RUNNER_FILE:-$HOME/.runner}` default that named a path
# onboarding never creates, which silently lost the #135 runner name on every
# factory-onboarded host. SWARM_RUNNER_FILE empty, onboarding default present.
mkdir -p "$tmp/forgejo-runner"
printf '{"uuid":"4ff4a71f-dead-beef-0000-111111111111","name":"swarm-01"}\n' > "$tmp/forgejo-runner/.runner"
rm -f "$verdict" "$runlog" "$tmp/stamp"; : > "$curl_log"
run_swarm SCHEDULE_LIST_READY="$tmp/list-ready-empty" \
  SWARM_RUNNER_FILE= ONBOARD_HOST_RUNNER_DIR="$tmp/forgejo-runner"
[ "$RC" = 0 ] || fail "#339 run must exit 0, got $RC: $out"
grep -q 'runner=swarm-01' "$runlog" \
  || fail "#339: with no RUNNER_NAME and SWARM_RUNNER_FILE unset, the runner name must come from <ONBOARD_HOST_RUNNER_DIR>/.runner, not the dead \$HOME/.runner default: $(cat "$runlog")"
pass=$((pass+1))

# the PRESENT-policy-file branch, given explicit coverage (#101). The whole-script
# run above exercises whichever branch the .sandcastle under test lands on — the
# defaults branch in the factory's own copy (no swarm-policy.sh), the present-file
# branch in any consumer that completed onboarding. So wherever this vendored
# suite runs, one branch is left untested by that run alone. Drive the gate
# against a fixture policy file and assert the present-file line (loaded knobs, no
# `defaults (` wrapper) so BOTH branches are always covered. Sourced in an
# isolated subshell to match the other stages' subprocess isolation.
printf 'LANDING=pr\nMERGE_AUTHORITY=agent-after-green\n' > "$tmp/policy-present.sh"
present_out="$(PATH="$tmp/bin:$PATH" \
  FORGEJO_TOKEN=dummy FORGEJO_API=http://x/api/v1/repos/Acme/widget \
  CURL_LOG="$curl_log" \
  bash -c '
    set -euo pipefail
    sc="$1"; policy="$2"
    . "$sc/verdict-lib.sh"; . "$sc/model-lib.sh"; . "$sc/policy-lib.sh"
    . "$sc/schedule-lib.sh"; . "$sc/preflight-lib.sh"
    preflight_policy_gate Acme/widget "$policy"
  ' _ "$sc" "$tmp/policy-present.sh")" \
  || fail "a present policy file must pass the gate: $present_out"
grep -q 'run-swarm: policy: LANDING=pr MERGE_AUTHORITY=agent-after-green' <<<"$present_out" \
  || fail "the present-file branch must log the loaded knobs: $present_out"
grep -q 'defaults (' <<<"$present_out" \
  && fail "the present-file branch must NOT carry the defaults wrapper: $present_out"
pass=$((pass+1))

# the drive-reservation gate short-circuits BEFORE any of that — no tracker call
# and no verdict, but it now leaves ONE runlog line so a stood-down host is not
# invisible on disk (#1733; the elitebook-03 blind spot behind #1732). It is a
# runlog line, NOT a verdict (a yield stays a clean exit that keys no healer
# signature) and NOT a tracker touch. Asserted here as the FIRST stage in the
# sequence; the end-to-end shape is in run-swarm-drive-yield-test.sh.
rm -f "$verdict" "$runlog" "$tmp/defer"; : > "$curl_log"
: > "$tmp/drive-wanted"
run_swarm SCHEDULE_LIST_READY="$tmp/list-ready-empty" HOST_CAPACITY_DRIVE_WANTED="$tmp/drive-wanted"
[ "$RC" = 0 ] || fail "a drive yield must exit 0, got $RC: $out"
grep -q 'yielding this run to a ready drive' <<<"$out" || fail "the yield must be reported: $out"
[ ! -s "$curl_log" ] || fail "the yield must precede EVERY tracker call: $(cat "$curl_log")"
[ ! -s "$verdict" ] 2>/dev/null || fail "a yield keys no healer verdict: $(cat "$verdict")"
grep -q 'reason=yielded-to-drive' "$runlog" || fail "a yield must record its reason in the runlog (#1733): $(cat "$runlog")"
grep -q 'exit=0' "$runlog" || fail "a yield is a clean exit — the runlog line must read exit=0: $(cat "$runlog")"
pass=$((pass+1))

# a red preflight aborts BEFORE the janitor mutates a label or a worker spawns
cat > "$tmp/preflight-red" <<'SH'
#!/usr/bin/env bash
echo "PREFLIGHT RED: a guard did not fire"
exit 1
SH
chmod +x "$tmp/preflight-red"
rm -f "$verdict" "$runlog"; : > "$curl_log"
run_swarm SCHEDULE_LIST_READY="$tmp/list-ready-empty" PREFLIGHT_SCRIPT="$tmp/preflight-red"
[ "$RC" = 1 ] || fail "a red preflight must red the run, got $RC: $out"
grep -q 'reason=preflight-red' "$runlog" || fail "the runlog must name the preflight refusal: $(cat "$runlog")"
grep -q 'no ready tasks' <<<"$out" && fail "a red preflight must abort BEFORE listing / claiming"
grep -q '^stage=preflight self-tests' "$verdict" || fail "the verdict must key on the preflight stage:
$(cat "$verdict")"
# #135: the on-failure verdict is stamped with the executing host (prepended,
# so the healer's stage/error parser above still matches), and the runlog row too
grep -q '^host=box1' "$verdict" || fail "the on-failure verdict must be host-stamped (#135):
$(cat "$verdict")"
grep -q 'host=box1' "$runlog" || fail "a red run's runlog row must carry the host (#135): $(cat "$runlog")"
pass=$((pass+1))

# #157a: a red run names its failing stage on the TASK LOG (stderr), not only in
# the on-disk verdict. The operator reads the actions_log off a red tick; before
# this it was blank between the policy line and `RUN exit status 1`, so the
# healer keyed the empty log to one signature and silenced it.
grep -qE "run-swarm: RUN FAILED — exit 1 in stage 'preflight self-tests[^']*' \\(reason=preflight-red\\)" <<<"$out" \
  || fail "a red run must name its stage + reason on stderr (#157):
$out"
pass=$((pass+1))

# #157b: a ready-list read that fails after its OWN retries is a transient forge
# blip, not work this host can do — stand down CLEAN and say so, rather than a
# silent exit 1 that reds a tick with nothing to do (matou-app#442, ~2% of ticks).
cat > "$tmp/list-ready-fails" <<'SH'
#!/usr/bin/env bash
echo "list-ready-tasks: GET /issues failed after 3 attempts (last http=503)" >&2
exit 22
SH
chmod +x "$tmp/list-ready-fails"
rm -f "$verdict" "$runlog" "$tmp/stamp"; : > "$curl_log"
run_swarm SCHEDULE_LIST_READY="$tmp/list-ready-fails"
[ "$RC" = 0 ] || fail "a transient ready-list failure must stand down clean, got $RC:
$out"
grep -q 'standing down clean' <<<"$out" || fail "the stand-down must say so on stderr (#157):
$out"
grep -q 'reason=list-ready-transient' "$runlog" \
  || fail "the runlog must name the stand-down reason, not a derived died-in: $(cat "$runlog")"
grep -q 'exit=0' "$runlog" || fail "the stand-down must record exit=0: $(cat "$runlog")"
grep -q 'RUN FAILED' <<<"$out" && fail "a clean stand-down must NOT print the red-run line (#157)"
grep -q 'no ready tasks' <<<"$out" && fail "a failed read must not be reported as an empty ready set"
pass=$((pass+1))

# ── half 2: the orchestrator is still a SEQUENCE, in order ────────────────
# One entry point per seam, each in its own library. If a stage's logic is ever
# pasted back inline, its call disappears and this reds.
# First non-comment line calling <fn> (the header's own stage list is prose).
stage_line() {
  grep -nE "(^|[^[:alnum:]_])$1($|[^[:alnum:]_])" "$rs" \
    | grep -vE '^[0-9]+:[[:space:]]*#' | head -1 | cut -d: -f1
}

prev=0
for stage in \
    'identity_apply worker' \
    'schedule_drive_yield' \
    'preflight_gate' \
    'preflight_policy_gate' \
    'schedule_janitor_rearm' \
    'schedule_list_ready_or_verdict' \
    'schedule_fleet_pick' \
    'schedule_debounce_decide' \
    'preflight_model_gate' \
    'provision_env_materialize' \
    'provision_pnpm_store_guard' \
    'provision_write_secrets' \
    'provision_install_and_build' \
    'provision_seed_nix' \
    'verify_pp_snapshot' \
    'verify_watch_start' \
    'execute_sandcastle_run' \
    'verify_workers' \
    'verify_protected_paths' \
    'landing_stage' \
    'report_post_summary' \
    'report_self_rearm'; do
  ln="$(stage_line "${stage%% *}" || true)"
  [ -n "$ln" ] || fail "run-swarm.sh no longer calls the $stage seam"
  [ "$ln" -gt "$prev" ] || fail "$stage is out of order (line $ln, previous stage at $prev)"
  prev="$ln"
done
pass=$((pass+1))

# #301: the slot holder is written only once the run has its ticket — AFTER
# the fleet pick — so a leg that stands down leaves no ticket-shaped holder.
hp="$(stage_line host_capacity_holder_write)"; fp="$(stage_line schedule_fleet_pick)"
[ -n "$hp" ] && [ -n "$fp" ] && [ "$hp" -gt "$fp" ] \
  || fail "host_capacity_holder_write must come after schedule_fleet_pick (holder line $hp, pick line $fp)"
# The holder NAMES the fleet pick (ref = the ticket number) so the Floor shows
# the ticket on its slot from claim time, not "ticket —" until the run ends.
grep -q 'host_capacity_holder_write "${HOST_CAPACITY_HELD_SLOT:-}" ticket "${SCHEDULE_FLEET_PICK:-run}"' "$rs" \
  || fail "the ticket holder's ref must be the fleet pick (SCHEDULE_FLEET_PICK), falling back to run"
grep -q 'report_self_rearm "\$worker_ran" "\$repo_slug" "\$sandcastle_attempts"' "$rs" \
  || fail "report_self_rearm must be handed the repo slug and the attempts file (#301)"
pass=$((pass+1))

# every seam library it depends on is sourced
for lib in preflight schedule provision execute verify landing report; do
  grep -q "^\. \"\$here/$lib-lib.sh\"$" "$rs" || fail "run-swarm.sh must source $lib-lib.sh"
done
pass=$((pass+1))

# …and stays THIN. The 2026-08-15 survey measured 598 lines / 22 responsibilities
# as the patch-magnet threshold; the decomposition's whole point is that this
# file cannot drift back there unnoticed. Generous ceiling — this is a ratchet
# against regrowth, not a golf score. Moved 200 -> 202 for the ADR 0009 slot
# report seam (#354): one sourced lib + one delegated `fleet_slot_report_emit
# take` call at the holder write — logic in fleet-slot-report-lib.sh, not inline.
# Moved 202 -> 203 for #359: one delegated `landing_promote_landed` call on the
# land-success path — the clear + re-arm logic lives in landing-lib.sh, the thin
# wiring here mirrors the existing landing_reopen_stranded_closes calls.
# Moved 203 -> 205 for #393: one sourced lib + one delegated `git_net_guard`
# call — the stall-timeout logic lives in git-net-lib.sh, not inline.
lines="$(grep -cvE '^[[:space:]]*(#|$)' "$rs")"
[ "$lines" -lt 205 ] || fail "run-swarm.sh has regrown to $lines code lines — a stage has moved back inline"
pass=$((pass+1))

# the EXIT trap still finalises every trace (verdict, runlog, swarm.db, the #435
# stamp invalidation) and the kill route still runs it
for want in 'trap on_exit EXIT' 'on_signal SIGTERM 143' 'on_signal SIGINT 130' \
            'verdict_write "$ec"' 'runlog_append' 'swarmdb_run_end' 'report_sweep'; do
  grep -qF "$want" "$rs" || fail "the run's own trace lost: $want"
done
pass=$((pass+1))

# the no-ready-tasks exit runs the idle landing sweep BEFORE keying the reason —
# #114: an orphaned green agent PR hides its issue from the ready list (n==0), so
# this is the only tick that can land it. The sweep decides between reason=
# landing-swept (it acted) and reason=no-ready-tasks (nothing to do).
sweep_ln="$(stage_line landing_sweep_orphans || true)"
noready_ln="$(grep -n 'SWARM_EXIT_REASON="no-ready-tasks"' "$rs" | head -1 | cut -d: -f1)"
[ -n "$sweep_ln" ] || fail "run-swarm.sh no longer runs landing_sweep_orphans on the idle path (#114)"
[ -n "$noready_ln" ] && [ "$sweep_ln" -lt "$noready_ln" ] \
  || fail "the idle sweep must run BEFORE the no-ready-tasks reason is set (#114)"
grep -q 'SWARM_EXIT_REASON="landing-swept"' "$rs" \
  || fail "the idle path must be able to key reason=landing-swept when the sweep acts (#114)"
pass=$((pass+1))

echo "run-swarm-stages: $pass groups passed"
