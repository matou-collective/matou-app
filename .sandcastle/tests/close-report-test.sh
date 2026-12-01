#!/usr/bin/env bash
# Scenario test for ../close-report.sh against the fake Forgejo (fakebin/curl).
# No network. Proves the wrapper's disposition:
#   - the envelope lands on the issue as a comment in EVERY outcome (#444 AC), and
#   - the issue is PATCHed closed ONLY when the claim gates pass.
# The claim gates themselves are exercised offline in close-report-lib-test.sh;
# here we assert the network-facing behaviour ("code disposes").
set -u
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# #403: a scoped `timeout` shim records every `timeout … <cmd>` and then runs the
# wrapped command transparently (it strips its own options + the duration, then
# execs the rest). git_net is the ONLY thing that runs a git network call as
# `timeout … git …`, so TIMEOUT_LOG carrying a `git … fetch` PROVES close-report's
# gate_head fetch went through git_net (a bare `git fetch` would never reach it).
# Scoped to its own dir — NOT the shared fakebin — so no other test sees it.
netbin="$(mktemp -d)"
cat > "$netbin/timeout" <<'SH'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "${TIMEOUT_LOG:-/dev/null}"
while [ $# -gt 0 ]; do case "$1" in -*) shift ;; *) break ;; esac; done
shift   # the DURATION
exec "$@"
SH
chmod +x "$netbin/timeout"
export TIMEOUT_LOG="$netbin/timeout.log"; : > "$TIMEOUT_LOG"
export PATH="$netbin:$here/fakebin:$PATH"
export FORGEJO_TOKEN="ftok"
export FORGEJO_API="http://fj.test/api/v1/repos/Matou/idss"

pass=0
fail() { echo "FAIL: $1" >&2; exit 1; }
ok()   { pass=$((pass + 1)); }

# --- a throwaway repo with one real commit on main -------------------------
repo="$(mktemp -d)"; trap 'rm -rf "$repo" "$FAKE_DIR" "$netbin"' EXIT
export GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@t
git -C "$repo" init -q -b main
printf 'a\n' > "$repo/src.go"; git -C "$repo" add -A; git -C "$repo" commit -qm c1
c1="$(git -C "$repo" rev-parse HEAD)"
export CR_MAIN_HEAD=main

# swarm.db isolation (#116): the reviewer gate records its call's spend via
# swarm-db-lib.sh. Point SWARM_DB at the throwaway repo and arm the leak tripwire
# so a write can NEVER touch the real $HOME telemetry.
export SWARM_DB="$repo/swarm.db" SWARMDB_ASSERT_UNDER="$repo"

# The independent reviewer gate (#197): shim the headless reviewer via CR_REVIEW_CMD
# so no real `claude` runs. The stub receives the prompt file as $1 and emits a
# `claude --output-format json`-shaped result whose `.result` carries the verdict
# object selected by $REVIEW_VERDICT (default approve). $REVIEW_USAGE adds a usage
# block so the spend-recording path (swarmdb_spend_from_result) fires.
cat > "$repo/review-claude.sh" <<'SH'
#!/usr/bin/env bash
v="${REVIEW_VERDICT:-approve}"
case "$v" in
  approve) r='{"verdict":"approve","findings":[]}' ;;
  reject)  r='{"verdict":"reject","findings":[{"file":"src.go","line":3,"severity":"high","why":"REVIEWFINDING regression in the hot path"}]}' ;;
  unsure)  r='{"verdict":"unsure","findings":[{"file":"src.go","line":3,"severity":"medium","why":"PARKFINDING judgement call for a human"}]}' ;;
  malformed) printf 'I cannot produce JSON, sorry — this looks fine though.'; exit 0 ;;
  empty)   exit 0 ;;
  authfail)  # a claude -p child that is not logged in (#228): api_error + /login
    jq -cn '{type:"result", terminal_reason:"api_error", is_error:true, result:"Not logged in · Please run /login"}'
    exit 0 ;;
esac
# A test may ask the stub to copy the prompt it received (its $1) for inspection.
[ -n "${REVIEW_PROMPT_COPY:-}" ] && cp -- "$1" "$REVIEW_PROMPT_COPY" 2>/dev/null || true
if [ -n "${REVIEW_USAGE:-}" ]; then
  jq -cn --arg r "$r" '{type:"result", result:$r, usage:{input_tokens:100,output_tokens:20,cache_creation_input_tokens:0,cache_read_input_tokens:0}}'
else
  jq -cn --arg r "$r" '{type:"result", result:$r}'
fi
SH
chmod +x "$repo/review-claude.sh"
export CR_REVIEW_CMD="$repo/review-claude.sh"
export REVIEW_VERDICT=approve   # the default for every existing scenario below

run_close() { # run_close <issue> <envelope-json> [close-fail-code]; sets rc + fresh FAKE_DIR
  FAKE_DIR="$(mktemp -d)"; export FAKE_DIR
  # The claim labels the verified-close path releases (#22), resolved by NAME,
  # plus ready-for-human for the reviewer-unsure park (#197).
  printf '[{"id":36,"name":"ready-for-agent"},{"id":40,"name":"agent-working"},{"id":52,"name":"ready-for-human"}]\n' \
    > "$FAKE_DIR/labels.json"
  # A third arg makes the fake curl 403 (or the given code) the close PATCH —
  # the #20 seam: gates pass but the bot cannot write issue state.
  [ -n "${3:-}" ] && printf '%s' "$3" > "$FAKE_DIR/close-fail"
  # A fourth arg makes the label-release DELETEs 4xx (#22 seam): a failed
  # release must warn, never change the exit code.
  [ -n "${4:-}" ] && printf '%s' "$4" > "$FAKE_DIR/label-delete-fail"
  local ef="$FAKE_DIR/envelope.json"; printf '%s' "$2" > "$ef"
  # #186: pin the push policy per-scenario — an unset SWARM_POLICY_FILE sources the
  # HOST repo's real swarm-policy.sh, so T1-T6 (which assert push-mode close: gate
  # against main + a direct PATCH-closed) RED when this vendored test runs from a
  # LANDING=pr consumer. The pr/landing-pr scenarios below pin their own file.
  printf 'LANDING=push\n' > "$FAKE_DIR/swarm-policy.sh"
  ( cd "$repo" && SWARM_POLICY_FILE="$FAKE_DIR/swarm-policy.sh" bash "$here/../close-report.sh" "$1" "$ef" ) >"$FAKE_DIR/stdout.log" 2>&1
}

posted_comment() { grep -q '"body"' "$FAKE_DIR/forgejo.log" 2>/dev/null; }
closed_issue()   { grep -q '"state":"closed"' "$FAKE_DIR/forgejo.log" 2>/dev/null; }
# close_stuck: the issue VERIFIABLY reads closed (the fake flips it only on a
# PATCH that was not 403'd), as opposed to closed_issue() which merely proves a
# close PATCH was attempted.
close_stuck()    { [ -f "$FAKE_DIR/closed-$1" ]; }
# removed_label: the run issued a DELETE of label <id> off issue <num> (#22 —
# the claim labels released on a verified close).
removed_label()  { grep -qE "DELETE .*/issues/$1/labels/$2($|[^0-9])" "$FAKE_DIR/calls.log" 2>/dev/null; }

# T1 — an honest envelope: gates pass → comment posted AND issue closed, rc 0.
run_close 444 "$(jq -n --arg c1 "$c1" '{
  issue:444, status:"success", commits:[$c1], changed_files:["src.go"],
  tests:[{command:"t",exit_code:0}], summary:"did it", blockers:[]
}')"; rc=$?
[ "$rc" -eq 0 ] || fail "honest close should exit 0, got $rc"; ok
posted_comment || fail "honest close must post the envelope comment"; ok
closed_issue   || fail "honest close must PATCH the issue closed"; ok
close_stuck 444 || fail "honest close must VERIFY the issue is closed before posting"; ok
grep -q 'issue closed' "$FAKE_DIR/forgejo.log" || fail "honest close comment must say the issue was closed"; ok
grep -q 'close-report' "$FAKE_DIR/forgejo.log" || fail "comment should carry the close-report header"; ok
# #574: the SANDCASTLE_ATTEMPT marker — main.mts's only way to learn the
# close_outcome + issue + commits out of the combined run stdout.
grep -qE '^SANDCASTLE_ATTEMPT issue=444 outcome=success commits='"$c1"'$' "$FAKE_DIR/stdout.log" \
  || fail "honest close must emit the SANDCASTLE_ATTEMPT marker with outcome=success"; ok
# #2106: the SANDCASTLE_ATTEMPT line is ALSO appended to the host-mounted sink when
# one is wired — the channel the #283 reconcile reads independently of how a worker
# pipes THIS script's stdout (a `| tail`/`| head` that truncates the stdout echo
# away must not starve the reconcile; run 57327 stranded #2099 exactly so).
sink_dir="$(mktemp -d)"; export SANDCASTLE_ATTEMPT_SINK="$sink_dir/attempts.log"
run_close 444 "$(jq -n --arg c1 "$c1" '{
  issue:444, status:"success", commits:[$c1], changed_files:["src.go"],
  tests:[{command:"t",exit_code:0}], summary:"did it", blockers:[]
}')"
grep -qxE 'SANDCASTLE_ATTEMPT issue=444 outcome=success commits='"$c1" "$SANDCASTLE_ATTEMPT_SINK" \
  || fail "#2106: the attempt line must land in the host sink file, not only stdout: $(cat "$SANDCASTLE_ATTEMPT_SINK" 2>/dev/null)"; ok
grep -qE '^SANDCASTLE_ATTEMPT issue=444 outcome=success' "$FAKE_DIR/stdout.log" \
  || fail "#2106: the stdout echo must remain too (the human-readable + legacy channel)"; ok
unset SANDCASTLE_ATTEMPT_SINK; rm -rf "$sink_dir"
# #22: a verified close releases BOTH claim labels — the timeline shows the bot
# DELETE the agent-working and ready-for-agent labels off the closed issue.
removed_label 444 40 || fail "honest close must release the agent-working label"; ok
removed_label 444 36 || fail "honest close must release the ready-for-agent label"; ok

# T2 — a fabricated SHA: gates refuse → comment posted, issue NOT closed, rc 1.
run_close 444 "$(jq -n '{
  issue:444, status:"success", commits:["deadbeefdeadbeefdeadbeefdeadbeefdeadbeef"],
  changed_files:["src.go"], summary:"lie"
}')"; rc=$?
[ "$rc" -eq 1 ] || fail "a refuted close should exit 1, got $rc"; ok
posted_comment || fail "a refuted close must STILL post the envelope comment (evidence trail)"; ok
! closed_issue || fail "a refuted close must NOT close the issue"; ok
grep -q 'REFUSED' "$FAKE_DIR/forgejo.log" || fail "the refusal comment must say REFUSED"; ok
# #574: close_outcome is the GATE's verdict, not the envelope's self-declared
# status — the envelope claimed "success" but the gates refused, so the
# marker must say outcome=refused, never outcome=success.
grep -qE '^SANDCASTLE_ATTEMPT issue=444 outcome=refused ' "$FAKE_DIR/stdout.log" \
  || fail "a refuted close must emit outcome=refused (never the envelope's claimed status)"; ok

# T3 — a reasonless refusal: gates refuse → posted, NOT closed, rc 1.
run_close 444 "$(jq -n '{issue:444, status:"refused", summary:"nope"}')"; rc=$?
[ "$rc" -eq 1 ] || fail "reasonless refusal should exit 1, got $rc"; ok
posted_comment || fail "reasonless refusal must post the envelope comment"; ok
! closed_issue || fail "reasonless refusal must NOT close the issue"; ok

# T5 (#20) — gates PASS but the close PATCH 403s (bot lacks repo.issues write):
# the envelope STILL posts, its wording says the close FAILED with the HTTP code
# (never "closing"), the issue is NOT flipped closed, and the script exits 1 so
# the worker's blocked path names it instead of retrying blind.
run_close 444 "$(jq -n --arg c1 "$c1" '{
  issue:444, status:"success", commits:[$c1], changed_files:["src.go"],
  tests:[{command:"t",exit_code:0}], summary:"did it", blockers:[]
}')" 403; rc=$?
[ "$rc" -eq 1 ] || fail "a gates-pass-but-close-403 must exit 1, got $rc"; ok
posted_comment || fail "a failed close must STILL post the envelope comment (evidence trail)"; ok
! close_stuck 444 || fail "a 403 close must NOT leave the issue verified-closed"; ok
grep -q 'close FAILED: HTTP 403' "$FAKE_DIR/forgejo.log" \
  || fail "the failed-close comment must name the close failure and HTTP code"; ok
! grep -qi 'closing' "$FAKE_DIR/forgejo.log" \
  || fail "a failed close must not post the old 'closing' wording"; ok
grep -q 'close PATCH FAILED (HTTP 403)' "$FAKE_DIR/stdout.log" \
  || fail "a failed close must print a one-line reason to stderr for the blocked path"; ok

# T6 (#22) — the close verifies and the issue closes, but the label-release
# DELETEs 4xx (a transient tracker refusal): the close still succeeds (rc 0),
# both DELETEs were still attempted, and a warning names the failure.
run_close 444 "$(jq -n --arg c1 "$c1" '{
  issue:444, status:"success", commits:[$c1], changed_files:["src.go"],
  tests:[{command:"t",exit_code:0}], summary:"did it", blockers:[]
}')" "" 404; rc=$?
[ "$rc" -eq 0 ] || fail "a 4xx label release must NOT change the exit code, got $rc"; ok
close_stuck 444 || fail "a 4xx label release must not stop the issue closing"; ok
removed_label 444 40 || fail "a 4xx label release must still ATTEMPT the agent-working DELETE"; ok
removed_label 444 36 || fail "a 4xx label release must still ATTEMPT the ready-for-agent DELETE"; ok
grep -q "could not release label" "$FAKE_DIR/stdout.log" \
  || fail "a failed label release must print a warning line"; ok

# T4 — a malformed envelope file: nothing is posted, nothing closed, rc 2.
run_close 444 'not json {'; rc=$?
[ "$rc" -eq 2 ] || fail "malformed envelope should exit 2, got $rc"; ok
! posted_comment || fail "malformed envelope must touch NOTHING on the issue"; ok
! closed_issue   || fail "malformed envelope must not close the issue"; ok

# ==========================================================================
# The independent reviewer gate (#197): a SECOND agent reads the diff before the
# close proceeds. approve → close; reject → refuse with the findings verbatim;
# unsure → park ready-for-human; malformed/empty → fail CLOSED (refuse). Shimmed
# via CR_REVIEW_CMD; the deterministic claim gates still pass in every case.
# ==========================================================================
reviewed()         { grep -q 'independent reviewer' "$FAKE_DIR/forgejo.log" 2>/dev/null; }
good_env="$(jq -n --arg c1 "$c1" '{
  issue:444, status:"success", commits:[$c1], changed_files:["src.go"],
  tests:[{command:"t",exit_code:0}], summary:"did it", blockers:[]
}')"

# RV-A — approve: the review runs, its JSON is posted on the thread, and the close
# proceeds exactly as before.
REVIEW_VERDICT=approve run_close 444 "$good_env"; rc=$?
[ "$rc" -eq 0 ] || fail "RV-A: an approving review must let the close proceed, got $rc"; ok
reviewed || fail "RV-A: the reviewer verdict must be posted on the thread (#197)"; ok
close_stuck 444 || fail "RV-A: an approved close must still close the issue"; ok

# RV-B — reject: the close is refused and the reviewer's findings appear verbatim
# in the violation list; the issue is NOT closed.
REVIEW_VERDICT=reject run_close 444 "$good_env"; rc=$?
[ "$rc" -eq 1 ] || fail "RV-B: a reject verdict must refuse the close, got $rc"; ok
! close_stuck 444 || fail "RV-B: a rejected close must NOT close the issue"; ok
grep -q 'REVIEWFINDING regression in the hot path' "$FAKE_DIR/forgejo.log" \
  || fail "RV-B: the reviewer's findings must appear verbatim in the refusal"; ok
grep -qE '^SANDCASTLE_ATTEMPT issue=444 outcome=refused ' "$FAKE_DIR/stdout.log" \
  || fail "RV-B: a reviewer-rejected close must emit outcome=refused"; ok

# RV-C — NON-EMPTY but unparseable reviewer output (a reviewer that genuinely RAN
# and returned garbage) fails CLOSED (refuse), never a silent pass.
REVIEW_VERDICT=malformed run_close 444 "$good_env"; rc=$?
[ "$rc" -eq 1 ] || fail "RV-C: malformed reviewer output must refuse the close, got $rc"; ok
! close_stuck 444 || fail "RV-C: a malformed-review close must NOT close the issue"; ok
grep -qi 'unparseable\|failing the close CLOSED' "$FAKE_DIR/forgejo.log" \
  || fail "RV-C: a malformed review must name the fail-closed reason"; ok

# RV-C2 — #2161: EMPTY reviewer output means the reviewer could not RUN at all (no
# --output-format json envelope written) — an absent `claude`, or an exec failure
# before claude started (a reviewer prompt over MAX_ARG_STRLEN made `timeout ...
# claude ...` fail "Argument list too long" with no output). That is the #228
# can-not-run class, not a reviewer that ran and returned garbage, so it SKIPS and
# lets the close PROCEED — bricking every close over a large diff would be strictly
# worse than an absent reviewer. (A reviewer that genuinely runs always writes a
# non-empty envelope — the RV-C malformed path above.)
REVIEW_VERDICT=empty run_close 444 "$good_env"; rc=$?
[ "$rc" -eq 0 ] || fail "RV-C2: empty reviewer output (could not run) must SKIP and let the close proceed, got $rc (#2161)"; ok
close_stuck 444 || fail "RV-C2: an empty-review-skipped close must still close the issue (#2161)"; ok
! grep -qi 'reviewer output was unparseable' "$FAKE_DIR/forgejo.log" \
  || fail "RV-C2: an empty result must NOT be treated as unparseable garbage (fail closed) (#2161)"; ok
grep -qi 'could not run.*SKIPPING' "$FAKE_DIR/stdout.log" \
  || fail "RV-C2: the empty-result skip must be visible on stdout (#2161)"; ok

# RV-D — unsure: the ticket is PARKED ready-for-human (label added, ready-for-agent
# + agent-working removed), findings attached, issue left OPEN, exit 0.
REVIEW_VERDICT=unsure run_close 444 "$good_env"; rc=$?
[ "$rc" -eq 0 ] || fail "RV-D: an unsure review parks (not refuses) — exit 0, got $rc"; ok
! close_stuck 444 || fail "RV-D: a parked ticket must NOT be closed"; ok
grep -q '"labels":\[52\]' "$FAKE_DIR/forgejo.log" \
  || fail "RV-D: an unsure review must add ready-for-human"; ok
removed_label 444 36 || fail "RV-D: parking must remove ready-for-agent"; ok
removed_label 444 40 || fail "RV-D: parking must remove agent-working"; ok
grep -q 'PARKFINDING judgement call for a human' "$FAKE_DIR/forgejo.log" \
  || fail "RV-D: the park must attach the reviewer's findings"; ok
grep -qE '^SANDCASTLE_ATTEMPT issue=444 outcome=parked ' "$FAKE_DIR/stdout.log" \
  || fail "RV-D: an unsure review must emit outcome=parked"; ok

# RV-E — the review call's token spend is recorded (swarm.db, #94) when the result
# carries a usage block.
REVIEW_VERDICT=approve REVIEW_USAGE=1 run_close 444 "$good_env"; rc=$?
[ "$rc" -eq 0 ] || fail "RV-E: an approved+usage close should exit 0, got $rc"; ok
grep -q "recorded the review call's token spend" "$FAKE_DIR/stdout.log" \
  || fail "RV-E: the review call's spend must be recorded (#197/#94)"; ok

# RV-F (#228) — an auth-error reviewer result (a claude -p child that is not
# logged in, as in an interactive standing session) SKIPS the gate like an absent
# reviewer: the close PROCEEDS on the deterministic gates alone, NOT refused on
# reviewer grounds, and the skip is visible on stdout — never a silent pass.
REVIEW_VERDICT=authfail run_close 444 "$good_env"; rc=$?
[ "$rc" -eq 0 ] || fail "RV-F: an unauthenticated reviewer must SKIP, letting the close proceed, got $rc"; ok
close_stuck 444 || fail "RV-F: an auth-error-skipped close must still close the issue"; ok
grep -qi 'could not run.*SKIPPING' "$FAKE_DIR/stdout.log" \
  || fail "RV-F: the reviewer-auth skip must be visible on stdout (#228)"; ok
! grep -qi 'reviewer output was unparseable' "$FAKE_DIR/forgejo.log" \
  || fail "RV-F: an auth error must NOT be treated as unparseable garbage (fail closed) (#228)"; ok

# RV-F2 (#397) — a SKIP is LOUD, never a verdict: the posted comment reads "review
# SKIPPED — reviewer could not run (<reason>)", names the branch that fired, and
# does NOT render a `verdict unauthenticated` block (six weeks of silent skips
# looked like reviews). A host-side SANDCASTLE_REVIEW marker is emitted so the host
# can count consecutive skips.
REVIEW_VERDICT=authfail run_close 444 "$good_env"; rc=$?
grep -qi 'review SKIPPED' "$FAKE_DIR/forgejo.log" \
  || fail "RV-F2: a skipped review must post a 'review SKIPPED' notice on the thread (#397)"; ok
grep -qi 'reviewer could not run' "$FAKE_DIR/forgejo.log" \
  || fail "RV-F2: the skip notice must name that the reviewer could not run (#397)"; ok
grep -qi 'not logged in' "$FAKE_DIR/forgejo.log" \
  || fail "RV-F2: the skip notice must carry the <reason> (not logged in) (#397)"; ok
! grep -qi 'verdict.*unauthenticated' "$FAKE_DIR/forgejo.log" \
  || fail "RV-F2: a skip must NOT render a verdict block (#397)"; ok
grep -qE '^SANDCASTLE_REVIEW issue=444 status=skipped' "$FAKE_DIR/stdout.log" \
  || fail "RV-F2: a skip must emit the host-side SANDCASTLE_REVIEW status=skipped marker (#397)"; ok

# RV-F3 (#397) — a review that RAN emits status=ran so the host resets the counter.
REVIEW_VERDICT=approve run_close 444 "$good_env"; rc=$?
grep -qE '^SANDCASTLE_REVIEW issue=444 status=ran' "$FAKE_DIR/stdout.log" \
  || fail "RV-F3: a review that ran must emit the SANDCASTLE_REVIEW status=ran marker (#397)"; ok

# RV-G (#228) — the reviewer-prompt skeleton is resolved from the repo-root layout
# (prompts/review-prompt.md) when there is no review-prompt.md beside the script,
# so the reviewer is not silently stripped of its skeleton. close-report.sh runs
# from the real repo root here ($here=.. of this test), so the default resolver
# must find prompts/review-prompt.md and fold its heading into the built prompt.
promptcopy="$(mktemp)"
REVIEW_PROMPT_COPY="$promptcopy" REVIEW_VERDICT=approve run_close 444 "$good_env"; rc=$?
[ "$rc" -eq 0 ] || fail "RV-G: close with a default-resolved skeleton should exit 0, got $rc"; ok
grep -q 'You are the independent reviewer' "$promptcopy" \
  || fail "RV-G: the reviewer prompt must include the prompts/review-prompt.md skeleton (#228)"; ok
rm -f "$promptcopy"

# ==========================================================================
# LANDING=pr (#13): gate 1 checks reachability from the issue's OPEN PR head,
# and a green close does NOT PATCH the issue closed — the PR's merge does. Under
# MERGE_AUTHORITY=human the issue is left OPEN with the PR linked; under
# agent-after-green close-report merges and the merge closes it.
# ==========================================================================
merged_pr()      { grep -q "POST .*/pulls/[0-9]*/merge" "$FAKE_DIR/calls.log" 2>/dev/null; }

run_close_pr() { # run_close_pr <issue> <envelope> <merge-authority> [pr-head-sha] [closes-issue] [ci-state]
  FAKE_DIR="$(mktemp -d)"; export FAKE_DIR
  printf 'LANDING=pr\nMERGE_AUTHORITY=%s\n' "$3" > "$FAKE_DIR/swarm-policy.sh"
  export SWARM_POLICY_FILE="$FAKE_DIR/swarm-policy.sh"
  # an open PR #88 from agent/issue-<issue>, head at the given sha
  printf '[{"number":88,"head":{"ref":"agent/issue-%s"}}]\n' "$1" > "$FAKE_DIR/open-pulls.json"
  printf '{"number":88,"head":{"ref":"agent/issue-%s","sha":"%s"},"html_url":"u/pr/88"}\n' \
    "$1" "${4:-}" > "$FAKE_DIR/pr-88.json"
  [ -n "${5:-}" ] && printf '%s' "$5" > "$FAKE_DIR/pr-88-closes"
  # the labels agent-after-green may release on a merge (#22) or park on a red
  # PR (#15) — resolved by NAME
  printf '[{"id":36,"name":"ready-for-agent"},{"id":40,"name":"agent-working"},{"id":48,"name":"agent-blocked"}]\n' \
    > "$FAKE_DIR/labels.json"
  # the PR head's combined CI status (#15): green unless a state is given
  case "${6:-success}" in
    failure) printf '{"state":"failure","statuses":[{"status":"failure","context":"ci/test"}]}\n' > "$FAKE_DIR/commit-status.json" ;;
    pending) printf '{"state":"pending","statuses":[{"status":"pending","context":"ci/build"}]}\n' > "$FAKE_DIR/commit-status.json" ;;
    *)       printf '{"state":"success","statuses":[{"status":"success","context":"ci/build"}]}\n' > "$FAKE_DIR/commit-status.json" ;;
  esac
  local ef="$FAKE_DIR/envelope.json"; printf '%s' "$2" > "$ef"
  ( cd "$repo" && bash "$here/../close-report.sh" "$1" "$ef" ) >"$FAKE_DIR/stdout.log" 2>&1
}
labeled_agent_blocked() { grep -q '"labels":\[48\]' "$FAKE_DIR/forgejo.log" 2>/dev/null; }
# no open PR at all → the pr-mode close must refuse (nothing landed)
run_close_pr_nopr() { # run_close_pr_nopr <issue> <envelope>
  FAKE_DIR="$(mktemp -d)"; export FAKE_DIR
  printf 'LANDING=pr\n' > "$FAKE_DIR/swarm-policy.sh"
  export SWARM_POLICY_FILE="$FAKE_DIR/swarm-policy.sh"
  printf '[]\n' > "$FAKE_DIR/open-pulls.json"
  local ef="$FAKE_DIR/envelope.json"; printf '%s' "$2" > "$ef"
  ( cd "$repo" && bash "$here/../close-report.sh" "$1" "$ef" ) >"$FAKE_DIR/stdout.log" 2>&1
}

pr_env="$(jq -n --arg c1 "$c1" '{
  issue:444, status:"success", commits:[$c1], changed_files:["src.go"],
  tests:[{command:"t",exit_code:0}], summary:"did it", blockers:[]
}')"

# PR-1 — MERGE_AUTHORITY=human: gates pass against the PR head (c1), the envelope
# posts, the issue is NOT closed and NOT merged, exit 0. A human merges later.
run_close_pr 444 "$pr_env" human "$c1"; rc=$?
[ "$rc" -eq 0 ] || fail "pr+human green close should exit 0, got $rc"; ok
posted_comment || fail "pr+human close must post the envelope comment"; ok
! close_stuck 444 || fail "pr+human close must NOT close the issue (the merge does)"; ok
! merged_pr || fail "pr+human close must NOT merge the PR (human merges)"; ok
grep -q 'awaiting human merge\|a human merges' "$FAKE_DIR/stdout.log" \
  || fail "pr+human close comment must say the issue awaits a human merge"; ok
grep -qE '^SANDCASTLE_ATTEMPT issue=444 outcome=success ' "$FAKE_DIR/stdout.log" \
  || fail "pr+human green close must emit outcome=success"; ok

# PR-2 — MERGE_AUTHORITY=agent-after-green + GREEN checks: gates pass, close-report
# MERGES the PR, the merge closes the issue (closes #444), exit 0.
run_close_pr 444 "$pr_env" agent-after-green "$c1" 444 success; rc=$?
[ "$rc" -eq 0 ] || fail "pr+agent-after-green green close should exit 0, got $rc"; ok
merged_pr || fail "agent-after-green + green must merge the PR"; ok
close_stuck 444 || fail "agent-after-green merge must close the issue (closes #444)"; ok
grep -q 'merged' "$FAKE_DIR/forgejo.log" || fail "agent-after-green comment must say the PR merged"; ok
! labeled_agent_blocked || fail "a green agent-after-green close must NOT park agent-blocked"; ok

# PR-2b — agent-after-green + RED checks (#15): gates pass but the PR's checks
# are red — it must NOT merge, must park the issue agent-blocked naming the check.
run_close_pr 444 "$pr_env" agent-after-green "$c1" 444 failure; rc=$?
[ "$rc" -eq 0 ] || fail "pr+agent-after-green red close should still exit 0, got $rc"; ok
! merged_pr || fail "agent-after-green must NOT merge a red PR"; ok
! close_stuck 444 || fail "a red agent-after-green PR must not close the issue"; ok
labeled_agent_blocked || fail "a red agent-after-green PR must be parked agent-blocked"; ok
grep -q 'RED' "$FAKE_DIR/stdout.log" || fail "the red-close comment must name the RED checks"; ok

# PR-2c — agent-after-green + PENDING checks (#15): gates pass, checks not green
# yet — leave the PR unmerged and the issue open for a later reconcile pass.
run_close_pr 444 "$pr_env" agent-after-green "$c1" 444 pending; rc=$?
[ "$rc" -eq 0 ] || fail "pr+agent-after-green pending close should exit 0, got $rc"; ok
! merged_pr || fail "agent-after-green must NOT merge a PR whose checks are pending"; ok
! close_stuck 444 || fail "a pending agent-after-green PR must not close the issue"; ok
! labeled_agent_blocked || fail "a pending PR must not be parked agent-blocked"; ok

# PR-2d (#197) — the reviewer gate runs BEFORE the merge step: a reject in
# agent-after-green mode must refuse the close and leave the PR UNMERGED, even
# though its checks are green and every deterministic gate passed.
REVIEW_VERDICT=reject run_close_pr 444 "$pr_env" agent-after-green "$c1" 444 success; rc=$?
[ "$rc" -eq 1 ] || fail "PR-2d: a reviewer reject must refuse the pr-mode close, got $rc"; ok
! merged_pr || fail "PR-2d: a reviewer reject must run BEFORE the merge — the PR must NOT merge (#197)"; ok
! close_stuck 444 || fail "PR-2d: a rejected pr close must not close the issue"; ok
grep -q 'REVIEWFINDING regression in the hot path' "$FAKE_DIR/forgejo.log" \
  || fail "PR-2d: the reviewer findings must appear in the pr-mode refusal"; ok

# PR-3 — gate 1 refutes a commit NOT reachable from the PR head. The PR head is
# a fabricated sha, so the real, main-reachable c1 is not an ancestor of it.
run_close_pr 444 "$pr_env" human "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef"; rc=$?
[ "$rc" -eq 1 ] || fail "pr close whose commit is not under the PR head must exit 1, got $rc"; ok
! close_stuck 444 || fail "a refuted pr close must not close the issue"; ok

# PR-4 — no open PR in pr mode: the close is refused (the work never landed).
run_close_pr_nopr 444 "$pr_env"; rc=$?
[ "$rc" -eq 1 ] || fail "pr close with no open PR must exit 1, got $rc"; ok
grep -q 'no open agent PR' "$FAKE_DIR/forgejo.log" \
  || fail "a no-PR pr close must name the missing PR in the refusal"; ok

# PR-5 (#108) — no OPEN PR, but a MERGED one from agent/issue-444 and the issue
# already closed by its `closes #444`: a reconcile sweep landed it before this
# close-report ran. The close is VERIFIED (gates run against main, where the
# work now is), the comment says so, the claim labels are swept, exit 0.
run_close_pr_merged() { # run_close_pr_merged <issue> <envelope> [already-closed]
  FAKE_DIR="$(mktemp -d)"; export FAKE_DIR
  printf 'LANDING=pr\nMERGE_AUTHORITY=agent-after-green\n' > "$FAKE_DIR/swarm-policy.sh"
  export SWARM_POLICY_FILE="$FAKE_DIR/swarm-policy.sh"
  printf '[]\n' > "$FAKE_DIR/open-pulls.json"
  printf '[{"number":5,"head":{"ref":"sandcastle/worker/x"},"merged":false},{"number":6,"head":{"ref":"agent/issue-%s"},"merged":true}]\n' "$1" > "$FAKE_DIR/closed-pulls.json"
  printf '{"number":6,"head":{"ref":"agent/issue-%s"},"html_url":"u/pr/6"}\n' "$1" > "$FAKE_DIR/pr-6.json"
  printf '[{"id":36,"name":"ready-for-agent"},{"id":40,"name":"agent-working"}]\n' > "$FAKE_DIR/labels.json"
  [ -n "${3:-}" ] && touch "$FAKE_DIR/closed-$1"
  local ef="$FAKE_DIR/envelope.json"; printf '%s' "$2" > "$ef"
  ( cd "$repo" && bash "$here/../close-report.sh" "$1" "$ef" ) >"$FAKE_DIR/stdout.log" 2>&1
}
run_close_pr_merged 444 "$pr_env" closed; rc=$?
[ "$rc" -eq 0 ] || fail "pr close after an earlier merge must exit 0, got $rc (#108)"; ok
! grep -q 'no open agent PR' "$FAKE_DIR/forgejo.log" \
  || fail "a merged PR must NOT be reported as 'no open agent PR' (#108)"; ok
grep -q 'already merged' "$FAKE_DIR/forgejo.log" \
  || fail "the comment must say the PR was already merged (#108)"; ok
! merged_pr || fail "an already-merged PR must not be merged again"; ok
removed_label 444 40 || fail "the earlier merge's close must sweep agent-working (#108/#22)"; ok
removed_label 444 36 || fail "the earlier merge's close must sweep ready-for-agent (#108/#22)"; ok
grep -qE '^SANDCASTLE_ATTEMPT issue=444 outcome=success ' "$FAKE_DIR/stdout.log" \
  || fail "an already-merged close must emit outcome=success, not refused (#108)"; ok

# PR-6 (#108) — merged PR but the issue is somehow still OPEN (no closes-ref
# took): the verified work is on main, so close it directly like push mode.
run_close_pr_merged 444 "$pr_env"; rc=$?
[ "$rc" -eq 0 ] || fail "merged-but-open close must exit 0, got $rc (#108)"; ok
close_stuck 444 || fail "merged-but-open must PATCH the issue closed and verify it (#108)"; ok
removed_label 444 40 || fail "merged-but-open close must sweep agent-working (#108)"; ok

# ==========================================================================
# #151 — the multi-host race: two hosts each complete the same ticket. The
# WINNER merges on a branch OTHER than agent/issue-<N> (a sandcastle/worker/*
# branch) and its `closes #N` closes the issue on main. The LOSER's close-report
# must SEE the landed work and self-close as SUPERSEDED — exit 0, release the
# claim labels, never dead-end `agent-blocked` — whether or not it still has an
# open agent PR. The genuine no-landing refusal (#13) must still fire.
# ==========================================================================
posted_superseded() { grep -q 'superseded' "$FAKE_DIR/forgejo.log" 2>/dev/null; }
run_close_pr_superseded() { # <issue> <envelope> <winner-branch> <open-agent-pr:yes|no> <issue-closed:yes|no>
  FAKE_DIR="$(mktemp -d)"; export FAKE_DIR
  printf 'LANDING=pr\nMERGE_AUTHORITY=human\n' > "$FAKE_DIR/swarm-policy.sh"
  export SWARM_POLICY_FILE="$FAKE_DIR/swarm-policy.sh"
  if [ "$4" = yes ]; then
    printf '[{"number":88,"head":{"ref":"agent/issue-%s"}}]\n' "$1" > "$FAKE_DIR/open-pulls.json"
    printf '{"number":88,"head":{"ref":"agent/issue-%s","sha":""},"html_url":"u/pr/88"}\n' "$1" > "$FAKE_DIR/pr-88.json"
  else
    printf '[]\n' > "$FAKE_DIR/open-pulls.json"
  fi
  # the winner: a MERGED PR from a non-agent branch whose body closes the issue
  printf '[{"number":70,"head":{"ref":"%s"},"merged":true,"body":"closes #%s\\n"}]\n' "$3" "$1" > "$FAKE_DIR/closed-pulls.json"
  printf '{"number":70,"head":{"ref":"%s"},"html_url":"u/pr/70"}\n' "$3" > "$FAKE_DIR/pr-70.json"
  printf '[{"id":36,"name":"ready-for-agent"},{"id":40,"name":"agent-working"}]\n' > "$FAKE_DIR/labels.json"
  [ "$5" = yes ] && touch "$FAKE_DIR/closed-$1"
  local ef="$FAKE_DIR/envelope.json"; printf '%s' "$2" > "$ef"
  ( cd "$repo" && bash "$here/../close-report.sh" "$1" "$ef" ) >"$FAKE_DIR/stdout.log" 2>&1
}

# PR-7 (#151a) — winner merged via sandcastle/worker/*, loser has NO open PR,
# issue already closed: superseded self-close, claim labels released, exit 0.
run_close_pr_superseded 444 "$pr_env" "sandcastle/worker/xyz" no yes; rc=$?
[ "$rc" -eq 0 ] || fail "a superseded loser (no open PR) must exit 0, got $rc (#151)"; ok
posted_superseded || fail "a superseded close must post the superseded verdict (#151)"; ok
! grep -q 'no open agent PR' "$FAKE_DIR/forgejo.log" \
  || fail "a superseded loser must NOT dead-end as 'no open agent PR' (#151)"; ok
! grep -q 'REFUSED' "$FAKE_DIR/forgejo.log" || fail "a superseded loser must NOT be refused (#151)"; ok
removed_label 444 40 || fail "a superseded close must release agent-working (#151/#22)"; ok
removed_label 444 36 || fail "a superseded close must release ready-for-agent (#151/#22)"; ok
! merged_pr || fail "a superseded close must NOT merge anything (the winner already landed) (#151)"; ok
! closed_issue || fail "a superseded close must NOT re-PATCH the issue closed (already closed) (#151)"; ok
grep -qE '^SANDCASTLE_ATTEMPT issue=444 outcome=superseded ' "$FAKE_DIR/stdout.log" \
  || fail "a superseded close must emit outcome=superseded (#151/#574)"; ok

# PR-8 (#151b) — winner merged via sandcastle/worker/*, loser STILL has an open
# agent PR, issue already closed: superseded wins over the open-PR gate — exit 0,
# labels released, the loser's own PR is not gated/merged.
run_close_pr_superseded 444 "$pr_env" "sandcastle/worker/xyz" yes yes; rc=$?
[ "$rc" -eq 0 ] || fail "a superseded loser WITH an open agent PR must exit 0, got $rc (#151)"; ok
posted_superseded || fail "a superseded loser with an open PR must post the superseded verdict (#151)"; ok
removed_label 444 40 || fail "a superseded (open-PR) close must release agent-working (#151)"; ok
removed_label 444 36 || fail "a superseded (open-PR) close must release ready-for-agent (#151)"; ok
! merged_pr || fail "a superseded close must NOT merge the loser's own PR (#151)"; ok

# PR-9 (#151c) — genuinely unlanded: a merged non-agent PR mentions the issue in
# body, but the issue is still OPEN — superseded must NOT fire, the #13 no-PR
# refusal is unchanged (a body-scan alone can never self-close live work).
run_close_pr_superseded 444 "$pr_env" "sandcastle/worker/xyz" no no; rc=$?
[ "$rc" -eq 1 ] || fail "an OPEN issue must NOT be treated as superseded — refusal unchanged, got $rc (#151)"; ok
! posted_superseded || fail "an open issue must NOT get a superseded verdict (#151)"; ok
grep -q 'no open agent PR' "$FAKE_DIR/forgejo.log" \
  || fail "the genuine no-landing refusal must still fire for an open issue (#13/#151)"; ok

# ── per-ticket landing (idss ADR 0267) ───────────────────────────────────────
# A PUSH-default repo (no LANDING=pr in the policy file) whose ticket carries
# `landing-pr`: close-report must take the PR path for THAT ticket.
run_close_ticket_pr() { # run_close_ticket_pr <issue> <envelope> <pr-body> <assets-json> [repo-merge-authority]
  FAKE_DIR="$(mktemp -d)"; export FAKE_DIR
  printf 'LANDING=push\nMERGE_AUTHORITY=%s\n' "${5:-human}" > "$FAKE_DIR/swarm-policy.sh"
  export SWARM_POLICY_FILE="$FAKE_DIR/swarm-policy.sh"
  printf '{"number":%s,"state":"open","labels":[{"name":"ready-for-agent"},{"name":"landing-pr"}]}\n' "$1" > "$FAKE_DIR/issue-$1.json"
  printf '[{"number":88,"head":{"ref":"agent/issue-%s"}}]\n' "$1" > "$FAKE_DIR/open-pulls.json"
  jq -n --arg ref "agent/issue-$1" --arg sha "$c1" --arg body "$3" \
    '{number:88, head:{ref:$ref, sha:$sha}, html_url:"u/pr/88", body:$body}' > "$FAKE_DIR/pr-88.json"
  printf '%s\n' "$4" > "$FAKE_DIR/assets.json"
  printf '[{"id":36,"name":"ready-for-agent"},{"id":40,"name":"agent-working"},{"id":48,"name":"agent-blocked"}]\n' > "$FAKE_DIR/labels.json"
  printf '{"state":"success","statuses":[{"status":"success","context":"ci/build"}]}\n' > "$FAKE_DIR/commit-status.json"
  printf '#!/usr/bin/env bash\nprintf "%%s\\n" "$1" >> "%s/notify.log"\n' "$FAKE_DIR" > "$FAKE_DIR/notify.sh"
  export CLOSE_REPORT_NOTIFY="$FAKE_DIR/notify.sh"
  local ef="$FAKE_DIR/envelope.json"; printf '%s' "$2" > "$ef"
  ( cd "$repo" && bash "$here/../close-report.sh" "$1" "$ef" ) >"$FAKE_DIR/stdout.log" 2>&1
}

# TL-1 — evidence attached: the PR path, issue left OPEN, Ben paged once.
run_close_ticket_pr 444 "$pr_env" "closes #444" '[{"name":"after-rail-foot.png"}]'; rc=$?
[ "$rc" -eq 0 ] || fail "TL-1: a landing-pr close with a screenshot should exit 0, got $rc: $(cat "$FAKE_DIR/stdout.log")"; ok
! close_stuck 444 || fail "TL-1: a landing-pr ticket must NOT be closed by the worker (the human's merge closes it)"; ok
! merged_pr || fail "TL-1: a landing-pr PR must NOT be merged by the harness"; ok
grep -q 'awaiting human merge' "$FAKE_DIR/stdout.log" || fail "TL-1: must say the issue awaits a human merge"; ok
grep -q 'ready for your review' "$FAKE_DIR/notify.log" 2>/dev/null || fail "TL-1: a verified landing-pr close must page that the PR is ready for review"; ok

# TL-2 — the waiver line stands in for a screenshot.
run_close_ticket_pr 444 "$pr_env" $'closes #444\n\n**Screenshots:** none — Go-side fix, nothing renders' '[]'; rc=$?
[ "$rc" -eq 0 ] || fail "TL-2: the waiver line must satisfy the evidence rule, got $rc"; ok

# TL-3 — neither: REFUSED, violation names the evidence, nobody is paged.
run_close_ticket_pr 444 "$pr_env" "closes #444" '[]'; rc=$?
[ "$rc" -eq 1 ] || fail "TL-3: a bare landing-pr PR must be refused, got $rc"; ok
grep -q 'no screenshot' "$FAKE_DIR/stdout.log" || fail "TL-3: the violation must name the missing evidence"; ok
[ ! -s "$FAKE_DIR/notify.log" ] || fail "TL-3: no review page for a PR without evidence"; ok
grep -qE '^SANDCASTLE_ATTEMPT issue=444 outcome=refused ' "$FAKE_DIR/stdout.log" || fail "TL-3: outcome must read refused"; ok

# TL-4 — an agent-after-green repo still leaves a landing-pr PR for a human.
run_close_ticket_pr 444 "$pr_env" "closes #444" '[{"name":"after.png"}]' agent-after-green; rc=$?
[ "$rc" -eq 0 ] || fail "TL-4: should exit 0, got $rc"; ok
! merged_pr || fail "TL-4: agent-after-green must NOT merge a landing-pr ticket's PR"; ok

# TL-5 — the same push repo, an UNLABELLED ticket: today's direct close, untouched.
FAKE_DIR="$(mktemp -d)"; export FAKE_DIR
printf 'LANDING=push\n' > "$FAKE_DIR/swarm-policy.sh"; export SWARM_POLICY_FILE="$FAKE_DIR/swarm-policy.sh"
printf '[{"id":36,"name":"ready-for-agent"},{"id":40,"name":"agent-working"}]\n' > "$FAKE_DIR/labels.json"
printf '%s' "$pr_env" > "$FAKE_DIR/envelope.json"
( cd "$repo" && bash "$here/../close-report.sh" 444 "$FAKE_DIR/envelope.json" ) >"$FAKE_DIR/stdout.log" 2>&1; rc=$?
[ "$rc" -eq 0 ] && close_stuck 444 || fail "TL-5: an unlabelled ticket in a push repo must still close directly, got rc=$rc"; ok

unset SWARM_POLICY_FILE

# ==========================================================================
# WB (#193) — push mode: the worker pushes HEAD to its per-run worker branch
# (sandcastle/worker/<run>), NOT main; the HOST lands main after verify. So gate
# 1 must verify reachability from the WORKER-BRANCH head PRE-land, not origin/main.
# ==========================================================================
git -C "$repo" checkout -q -b sandcastle/worker/wbtest
printf 'b\n' >> "$repo/src.go"; git -C "$repo" add src.go   # ONLY src.go (review-claude.sh / swarm.db are untracked test scaffolding)
git -C "$repo" commit -qm "sandcastle: #444 — worker-branch land (#193)"
wbsha="$(git -C "$repo" rev-parse HEAD)"
git -C "$repo" update-ref refs/remotes/origin/main "$c1"   # main does NOT carry it yet
wb_env="$(jq -n --arg c "$wbsha" '{
  issue:444, status:"success", commits:[$c], changed_files:["src.go"],
  tests:[{command:"t",exit_code:0}], summary:"worker-branch land", blockers:[]
}')"
run_close_wb() { # run_close_wb <issue> <env> ; uses CR_MAIN_HEAD="" so the worker-branch resolution fires
  FAKE_DIR="$(mktemp -d)"; export FAKE_DIR
  printf 'LANDING=push\n' > "$FAKE_DIR/swarm-policy.sh"
  printf '[{"id":36,"name":"ready-for-agent"},{"id":40,"name":"agent-working"}]\n' > "$FAKE_DIR/labels.json"
  printf '%s' "$2" > "$FAKE_DIR/envelope.json"
  ( cd "$repo" && SWARM_POLICY_FILE="$FAKE_DIR/swarm-policy.sh" CR_MAIN_HEAD="" CR_START_SHA="$c1" \
      bash "$here/../close-report.sh" "$1" "$FAKE_DIR/envelope.json" ) >"$FAKE_DIR/stdout.log" 2>&1
}

# WB-1 — the worker pushed its branch (origin/<wb> present), main lacks the
# commit: gate 1 verifies from the worker-branch head and the issue closes.
git -C "$repo" update-ref refs/remotes/origin/sandcastle/worker/wbtest "$wbsha"
run_close_wb 444 "$wb_env"; rc=$?
[ "$rc" -eq 0 ] || fail "WB-1: a push-mode close must verify against the worker-branch head and close, got $rc: $(cat "$FAKE_DIR/stdout.log")"; ok
close_stuck 444 || fail "WB-1: the issue must close once gate 1 verifies from the worker branch (not origin/main)"; ok
# #283: the pre-land close verified the WORKER BRANCH, so its comment must say so
# — never the false "verified against main" (main does not carry it yet).
grep -q 'worker branch' "$FAKE_DIR/forgejo.log" \
  || fail "WB-1: the close comment must name the worker branch it verified against (#283)"; ok
! grep -q 'verified against main' "$FAKE_DIR/forgejo.log" \
  || fail "WB-1: a pre-land push-mode close must NOT claim it verified against main (#283)"; ok

# WB-2 — the SAME commit, but the worker branch was never pushed (origin/<wb>
# absent and no reachable remote to fetch it): gate 1 falls back to origin/main,
# which lacks the commit, so the close is REFUSED — a safe refusal, never a
# false close of unpushed work.
git -C "$repo" update-ref -d refs/remotes/origin/sandcastle/worker/wbtest
run_close_wb 444 "$wb_env"; rc=$?
[ "$rc" -ne 0 ] || fail "WB-2: an unpushed worker-branch commit must NOT close (safe refusal), got $rc"; ok
! close_stuck 444 || fail "WB-2: a commit on neither the worker branch nor main must not close"; ok

# ==========================================================================
# ST (#244) — push-mode STALE origin/main. A non-worker-branch checkout gates
# against origin/main, which was captured at run START and never refetched. A
# commit landed on `main` DURING the run must still pass gate 1: close-report
# refetches the LIVE main head (no manual CR_MAIN_HEAD) in the same checkout it
# evaluates, before the reachability check. This is the #237 stall: 53793ce
# landed on main, every subsequent close-report refused it "not landed" because
# origin/main was the unrefreshed run-start head; #238/#239/#241 sat ~22h.
# ==========================================================================
st_dir="$(mktemp -d)"
st_remote="$st_dir/remote.git"; st_local="$st_dir/local"; st_push="$st_dir/push"
git init -q --bare -b main "$st_remote"
git init -q -b main "$st_local"
printf 'x\n' > "$st_local/src.go"; git -C "$st_local" add -A; git -C "$st_local" commit -qm "base"
h0="$(git -C "$st_local" rev-parse HEAD)"
git -C "$st_local" remote add origin "$st_remote"
git -C "$st_local" push -q origin main                 # remote main = H0; $st_local origin/main = H0
# Land H1 (descends H0) on the remote from a SEPARATE clone, so $st_local's
# origin/main tracking ref stays STALE at H0 and the H1 object is not yet local.
git clone -q "$st_remote" "$st_push"
printf 'x\ny\n' > "$st_push/src.go"; git -C "$st_push" add -A
git -C "$st_push" commit -qm "sandcastle: #444 — H1 landed on main during the run (#244)"
h1="$(git -C "$st_push" rev-parse HEAD)"
git -C "$st_push" push -q origin main                  # remote main = H1; $st_local origin/main STILL H0

run_close_st() { # run_close_st <issue> <env> <start-sha> [workdir]; CR_MAIN_HEAD="" so the refresh fires
  FAKE_DIR="$(mktemp -d)"; export FAKE_DIR
  printf 'LANDING=push\n' > "$FAKE_DIR/swarm-policy.sh"
  printf '[{"id":36,"name":"ready-for-agent"},{"id":40,"name":"agent-working"}]\n' > "$FAKE_DIR/labels.json"
  printf '%s' "$2" > "$FAKE_DIR/envelope.json"
  ( cd "${4:-$st_local}" && SWARM_POLICY_FILE="$FAKE_DIR/swarm-policy.sh" CR_MAIN_HEAD="" CR_START_SHA="$3" \
      bash "$here/../close-report.sh" "$1" "$FAKE_DIR/envelope.json" ) >"$FAKE_DIR/stdout.log" 2>&1
}

# ST-1 — the acceptance scenario: H1 is on the live remote main but NOT on the
# stale local origin/main; the gate refetches and the close VERIFIES with no
# manual CR_MAIN_HEAD. (On $st_local HEAD is `main` — a non-worker branch.)
st_env="$(jq -n --arg c "$h1" '{
  issue:444, status:"success", commits:[$c], changed_files:["src.go"],
  tests:[{command:"t",exit_code:0}], summary:"landed during the run", blockers:[]
}')"
run_close_st 444 "$st_env" "$h0"; rc=$?
[ "$rc" -eq 0 ] || fail "ST-1: a commit on the LIVE main (stale local origin/main) must verify after the refetch, got $rc: $(cat "$FAKE_DIR/stdout.log")"; ok
close_stuck 444 || fail "ST-1: the issue must close once gate 1 refetches the live main head (no manual CR_MAIN_HEAD)"; ok
# #403: that gate_head refetch is BOUNDED — it ran through git_net (`timeout … git`),
# so a fetch wedged in connect/TLS/a credential helper can no longer hang the close.
grep -q 'git .*fetch .*origin main' "$TIMEOUT_LOG" \
  || fail "ST-1: the gate_head refetch must go through git_net (#403): $(cat "$TIMEOUT_LOG")"; ok

# ST-2 — a commit that genuinely never landed on main (a side branch, pushed
# nowhere): the refetch still happens, gate 1 refuses, and the refusal message
# names the head it compared against AND when that head was fetched (#244 AC).
git -C "$st_local" checkout -q -b sidework "$h0"
printf 'x\nz\n' > "$st_local/src.go"; git -C "$st_local" add -A
git -C "$st_local" commit -qm "sandcastle: #444 — side commit never landed on main (#244)"
h_side="$(git -C "$st_local" rev-parse HEAD)"
st_env2="$(jq -n --arg c "$h_side" '{
  issue:444, status:"success", commits:[$c], changed_files:["src.go"],
  tests:[{command:"t",exit_code:0}], summary:"never landed", blockers:[]
}')"
run_close_st 444 "$st_env2" "$h0"; rc=$?
[ "$rc" -ne 0 ] || fail "ST-2: an unlanded side commit must be refused even after the refetch, got $rc"; ok
! close_stuck 444 || fail "ST-2: an unlanded commit must NOT close"; ok
grep -q 'fetched at' "$FAKE_DIR/stdout.log" \
  || fail "ST-2: the gate-1 refusal must name when the live main head was fetched (#244): $(cat "$FAKE_DIR/stdout.log")"; ok
grep -q "not reachable from $h1" "$FAKE_DIR/stdout.log" \
  || fail "ST-2: the gate-1 refusal must name the live head it compared against (#244)"; ok

# WB-1 (#359 gap A) — a PRE-land push close runs INSIDE the sandbox on a
# sandcastle/worker/* branch and gates against the PUSHED worker branch (the host
# has not yet landed main). close-report must mark the verified close
# `landing-pending`, so list-ready-tasks.sh counts it as a still-unmet dependency
# until the host lands main and clears the mark — closing the window in which a
# dependent is handed out and strands itself. Craft a worker branch off H0, commit
# citing #52, and push it to origin so gate 1 can verify it pre-land.
git -C "$st_local" checkout -q -b sandcastle/worker/wb "$h0"
printf 'x\npending\n' > "$st_local/src.go"; git -C "$st_local" add -A
git -C "$st_local" commit -qm "sandcastle: #52 — do the thing (pre-land, #359)"
h_wb="$(git -C "$st_local" rev-parse HEAD)"
git -C "$st_local" push -q origin sandcastle/worker/wb
FAKE_DIR="$(mktemp -d)"; export FAKE_DIR
printf 'LANDING=push\n' > "$FAKE_DIR/swarm-policy.sh"
printf '[{"id":36,"name":"ready-for-agent"},{"id":40,"name":"agent-working"},{"id":60,"name":"landing-pending"}]\n' \
  > "$FAKE_DIR/labels.json"
wb_env="$(jq -n --arg c "$h_wb" '{
  issue:52, status:"success", commits:[$c], changed_files:["src.go"],
  tests:[{command:"t",exit_code:0}], summary:"do the thing", blockers:[]
}')"
printf '%s' "$wb_env" > "$FAKE_DIR/envelope.json"
( cd "$st_local" && SWARM_POLICY_FILE="$FAKE_DIR/swarm-policy.sh" CR_MAIN_HEAD="" \
    bash "$here/../close-report.sh" 52 "$FAKE_DIR/envelope.json" ) >"$FAKE_DIR/stdout.log" 2>&1
rc=$?
[ "$rc" -eq 0 ] || fail "WB-1: a pre-land worker-branch close must pass gate 1 against the pushed branch, got $rc: $(cat "$FAKE_DIR/stdout.log")"; ok
close_stuck 52 || fail "WB-1: the pre-land close must still close the issue"; ok
grep -q 'pre-land' "$FAKE_DIR/forgejo.log" || fail "WB-1: the close comment must say it verified the worker branch pre-land"; ok
grep -q '"labels":\[60\]' "$FAKE_DIR/forgejo.log" \
  || fail "WB-1 (#359 gap A): a pre-land push close must mark the issue landing-pending (POST labels [60])"; ok
grep -q 'marked #52 landing-pending' "$FAKE_DIR/stdout.log" \
  || fail "WB-1: the run must announce the landing-pending mark (#359)"; ok

# WB-2 (#359) — an ON-main push close (gate_head is live main, not a worker
# branch) does NOT mark landing-pending: its commits are already on main, so there
# is no window to close. Reuses the ST infra: H1 is on the live remote main.
FAKE_DIR="$(mktemp -d)"; export FAKE_DIR
printf 'LANDING=push\n' > "$FAKE_DIR/swarm-policy.sh"
printf '[{"id":36,"name":"ready-for-agent"},{"id":40,"name":"agent-working"},{"id":60,"name":"landing-pending"}]\n' \
  > "$FAKE_DIR/labels.json"
git -C "$st_local" checkout -q main 2>/dev/null || true
wb2_env="$(jq -n --arg c "$h1" '{
  issue:444, status:"success", commits:[$c], changed_files:["src.go"],
  tests:[{command:"t",exit_code:0}], summary:"already on main", blockers:[]
}')"
printf '%s' "$wb2_env" > "$FAKE_DIR/envelope.json"
( cd "$st_local" && SWARM_POLICY_FILE="$FAKE_DIR/swarm-policy.sh" CR_MAIN_HEAD="" \
    bash "$here/../close-report.sh" 444 "$FAKE_DIR/envelope.json" ) >"$FAKE_DIR/stdout.log" 2>&1
rc=$?
[ "$rc" -eq 0 ] || fail "WB-2: an on-main close must verify, got $rc: $(cat "$FAKE_DIR/stdout.log")"; ok
! grep -q '"labels":\[60\]' "$FAKE_DIR/forgejo.log" \
  || fail "WB-2 (#359): an on-main close must NOT mark landing-pending (no window to close)"; ok
rm -rf "$st_dir"

echo "close-report: $pass checks passed"
