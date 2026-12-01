#!/usr/bin/env bash
# Offline test for run-swarm.sh's LANDING=pr reconcile + summary block (#13).
#
# Until #2 this file kept a structurally-identical COPY of the block, because the
# surrounding script needs pnpm/docker/a live tracker to reach it. The reconcile
# pass now lives in landing-lib.sh as landing_stage (the LAND seam) and the two
# summary sections in report-lib.sh (the REPORT seam), so this test drives the
# REAL functions with landing_reconcile / landing_merge_reconcile / git shimmed.
#
# Proves: pr mode fans landing_reconcile over the touched-issue set (pickup ∪
# commit-subject #NN) and the summary lists one line per PR; push mode takes
# neither branch. landing_reconcile itself is covered in landing-lib-test.sh.
# Run: bash .sandcastle/tests/run-swarm-landing-test.sh
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
sc="$here/.."
fail() { echo "FAIL: $1" >&2; exit 1; }
pass=0

repo_web="https://fj.test/Matou/matou-app"
tmp="$(mktemp -d)"; trap 'rm -rf "$tmp"' EXIT
CALLS="$tmp/landing-calls"
MERGE_CALLS="$tmp/merge-calls"
mkdir -p "$tmp/bin"

. "$sc/verdict-lib.sh"
. "$sc/landing-lib.sh"
. "$sc/sweep-lib.sh"
. "$sc/report-lib.sh"

# `git log --format=%s $start..HEAD` — the mid-run #NN scrape landing_stage does.
cat > "$tmp/bin/git" <<'SH'
#!/usr/bin/env bash
case "$*" in
  *--format=%s*) printf '%s\n' "${SUBJECTS:-}" ;;
  *push*) echo "git $*" >> "${GIT_LOG:-/dev/null}" ;;
esac
SH
chmod +x "$tmp/bin/git"
export PATH="$tmp/bin:$PATH" GIT_LOG="$tmp/git.log"

# Shim landing_reconcile: record (to a file — landing_stage captures in a $()
# subshell) which issue numbers it was fanned over, and echo "<N> <pr>" for each
# (the run-swarm contract) — PR number = 100 + N.
landing_reconcile() {
  printf '%s' "$*" > "$CALLS"
  local n
  for n in "$@"; do [ -n "$n" ] && printf '%s %s\n' "$n" "$((100 + n))"; done
}

# Shim landing_merge_reconcile (#15): self-gates on MERGE_AUTHORITY (like the
# real one); records that it ran and echoes a "<N> <result>" line for the one
# open agent PR.
landing_merge_reconcile() {
  [ "${SWARM_POLICY_MERGE_AUTHORITY:-human}" = agent-after-green ] || return 0
  printf 'ran\n' > "$MERGE_CALLS"
  printf '7 merged 88\n'
}

# --- 1. pr mode: landing_reconcile is fanned over pickup ∪ commit #NN --------
rm -f "$CALLS" "$MERGE_CALLS"
SUBJECTS='sandcastle: do a thing (#7)
sandcastle: unblock child (#8)' \
  SWARM_POLICY_LANDING=pr landing_stage Matou/matou-app '[{"number":7}]' start
[ "$(cat "$CALLS")" = "7 8" ] || fail "pr mode must fan landing over the touched set (pickup 7 + subject 8); got '$(cat "$CALLS")'"
grep -q '^7 107$' <<<"$LANDING_OPENED_PRS" || fail "pr mode must carry each issue's opened PR (7 -> 107)"
grep -q '^8 108$' <<<"$LANDING_OPENED_PRS" || fail "pr mode must carry the mid-run child's PR (8 -> 108)"
[ ! -s "$GIT_LOG" ] || fail "pr mode must NOT push to main — that would bypass the PR: $(cat "$GIT_LOG")"
pass=$((pass+1))

# --- 2. the summary lists one 'closes #N' line per opened PR ----------------
sm="$(report_pr_section "$LANDING_OPENED_PRS" "$repo_web")"
grep -q 'PRs opened this run:' <<<"$sm" || fail "pr summary must have a 'PRs opened this run' header"
grep -qF "[PR #107]($repo_web/pulls/107) (closes #7)" <<<"$sm" || fail "pr summary must link PR #107 closing #7"
grep -qF "[PR #108]($repo_web/pulls/108) (closes #8)" <<<"$sm" || fail "pr summary must link PR #108 closing #8"
pass=$((pass+1))

# --- 1b. the fan-out is the CITED set, not the ready batch (matou-app#145):
#         a run whose commits cite only #7 must NOT touch ready #9/#10 --------
rm -f "$CALLS"
SUBJECTS='sandcastle: do a thing (#7)' \
  SWARM_POLICY_LANDING=pr landing_stage Matou/matou-app '[{"number":7},{"number":9},{"number":10}]' start
[ "$(cat "$CALLS")" = "7" ] || fail "cited-only fan-out: ready-but-unworked tickets must be left alone; got '$(cat "$CALLS")'"
pass=$((pass+1))

# --- 1c. nothing cited -> fall back to the ready list (landing_push's
#         empty-shell guard is what refuses a truly workless push) -----------
rm -f "$CALLS"
SUBJECTS='' \
  SWARM_POLICY_LANDING=pr landing_stage Matou/matou-app '[{"number":7},{"number":9}]' start
[ "$(cat "$CALLS")" = "7 9" ] || fail "uncited work must still fan over the ready list; got '$(cat "$CALLS")'"
pass=$((pass+1))

# --- 3. push mode: neither pr branch runs — no landing fan-out, empty summary,
#        and the push to main happens instead ------------------------------
rm -f "$CALLS"; : > "$GIT_LOG"
SUBJECTS='sandcastle: do a thing (#7)' \
  SWARM_POLICY_LANDING=push landing_stage Matou/matou-app '[{"number":7}]' start
[ ! -f "$CALLS" ] || fail "push mode must NOT call landing_reconcile"
[ -z "$LANDING_OPENED_PRS" ] || fail "push mode must produce no opened_prs"
[ -z "$(report_pr_section "$LANDING_OPENED_PRS" "$repo_web")" ] || fail "push mode summary must omit the PRs section entirely"
grep -q 'push origin HEAD:main' "$GIT_LOG" || fail "push mode must push HEAD to main: $(cat "$GIT_LOG")"
pass=$((pass+1))

# --- 4. agent-after-green (#15): the reconcile pass merges & the summary lists it
rm -f "$MERGE_CALLS"
SUBJECTS='' SWARM_POLICY_LANDING=pr SWARM_POLICY_MERGE_AUTHORITY=agent-after-green \
  landing_stage Matou/matou-app '[{"number":7}]' start
[ -f "$MERGE_CALLS" ] || fail "agent-after-green must run the merge-if-green reconcile pass"
grep -q '^7 merged 88$' <<<"$LANDING_MERGED_PRS" || fail "the merge pass must carry '<N> <result>' lines"
ms="$(report_merge_section "$LANDING_MERGED_PRS")"
grep -q 'Agent PRs reconciled (merge-if-green):' <<<"$ms" || fail "the summary must list the merge-if-green section"
grep -qF -- '- #7 → merged 88' <<<"$ms" || fail "the summary must show '#7 → merged 88'"
pass=$((pass+1))

# --- 5. MERGE_AUTHORITY=human: no merge pass, no merge section ---------------
rm -f "$MERGE_CALLS"
SUBJECTS='' SWARM_POLICY_LANDING=pr SWARM_POLICY_MERGE_AUTHORITY=human \
  landing_stage Matou/matou-app '[{"number":7}]' start
[ ! -f "$MERGE_CALLS" ] || fail "human authority must NOT run the merge-if-green pass"
[ -z "$(report_merge_section "$LANDING_MERGED_PRS")" ] || fail "human authority summary must omit the merge section"
pass=$((pass+1))

# --- 6. push mode's rescue ladder: when nothing lands the commits are PARKED,
#        never stranded (run 330 lost three closed-issue commits). A CLEAN rebase
#        reaches the park without the conflict resolver: main moved, the rebase
#        replays cleanly, but the re-push still fails (the forge went away) — so the
#        park ladder, not the #207/#364 resolver, is under test here. (#364 repoint:
#        the old shim reached this park via a rebase CONFLICT with claude absent,
#        which now defers as `resolver-unusable` instead — see case 6b below.)
cat > "$tmp/bin/git" <<'SH'
#!/usr/bin/env bash
echo "git $*" >> "${GIT_LOG:?}"
case "$*" in
  "push origin HEAD:main") exit 1 ;;      # main moved under us, and stays moved
  "merge-base --is-ancestor HEAD origin/main") exit 1 ;;  # HEAD carries commits
esac
exit 0                                     # rebase replays cleanly; re-push still fails
SH
chmod +x "$tmp/bin/git"
export LANDING_NOTIFY="$tmp/bin/notify.sh"
cat > "$LANDING_NOTIFY" <<'SH'
#!/usr/bin/env bash
printf '%s\n' "$1" >> "${NOTIFY_LOG:?}"
SH
chmod +x "$LANDING_NOTIFY"
export NOTIFY_LOG="$tmp/notify.log"
: > "$GIT_LOG"; : > "$NOTIFY_LOG"; SWARM_EXIT_REASON=""
RC=0
PATH="$tmp/bin:/usr/bin:/bin" SWARM_POLICY_LANDING=push \
  landing_stage Matou/matou-app '[{"number":7}]' start || RC=$?
[ "$RC" = 1 ] || fail "an unlandable push must fail the run, got $RC"
[ "$SWARM_EXIT_REASON" = "push-parked-on-rescue" ] || fail "the reason must name the park, got '$SWARM_EXIT_REASON'"
grep -q 'push --no-verify origin HEAD:refs/heads/sandcastle/rescue-' "$GIT_LOG" \
  || fail "the commits must be parked on a rescue branch: $(cat "$GIT_LOG")"
grep -q 'commits parked on' "$NOTIFY_LOG" || fail "the park must alarm so a human cherry-picks: $(cat "$NOTIFY_LOG")"
grep -q 'will NOT retry' "$NOTIFY_LOG" || fail "the alarm must say the issues will not retry"
pass=$((pass+1))

# --- 6b. #364: a rebase CONFLICT with the resolver unable to START (claude absent)
#         must DEFER quietly through landing_stage, not park+page. The pre-#364 code
#         misclassified the never-run resolver as a failed merge and parked on a
#         rescue branch, reopening the closed ticket on every run. Now it is a quiet
#         `rebase-rescue-resolver-unusable` defer: no rescue branch, no page, retried
#         next run. (claude absence: $tmp/bin has git/notify but no claude, and
#         /usr/bin:/bin carry none — `command -v claude` fails.) ----------------
cat > "$tmp/bin/git" <<'SH'
#!/usr/bin/env bash
echo "git $*" >> "${GIT_LOG:?}"
case "$*" in
  "push origin HEAD:main") exit 1 ;;      # main moved under us, and stays moved
  "rebase origin/main")    exit 1 ;;      # ...with a conflict, and no resolver to fix it
  "merge-base --is-ancestor HEAD origin/main") exit 1 ;;  # HEAD carries commits
esac
exit 0
SH
chmod +x "$tmp/bin/git"
: > "$GIT_LOG"; : > "$NOTIFY_LOG"; SWARM_EXIT_REASON=""
RC=0
PATH="$tmp/bin:/usr/bin:/bin" SWARM_POLICY_LANDING=push \
  landing_stage Matou/matou-app '[{"number":7}]' start || RC=$?
[ "$RC" = 1 ] || fail "a could-not-start resolver must still fail the land, got $RC"
[ "$SWARM_EXIT_REASON" = "rebase-rescue-resolver-unusable" ] \
  || fail "claude-absent must defer as resolver-unusable, not park: got '$SWARM_EXIT_REASON'"
! grep -q 'push origin HEAD:refs/heads/sandcastle/rescue-' "$GIT_LOG" \
  || fail "a quiet defer must NOT park a rescue branch: $(cat "$GIT_LOG")"
! grep -q 'rotating_light' "$NOTIFY_LOG" || fail "a defer must not page a rotating_light alarm: $(cat "$NOTIFY_LOG")"
grep -q 'could not START' "$NOTIFY_LOG" || fail "the defer must name the could-not-start resolver: $(cat "$NOTIFY_LOG")"
pass=$((pass+1))

# --- 7. a failed push with NOTHING to land (HEAD already on origin/main) is a
#        transport fault, not a park: no rescue branch, no cherry-pick alarm.
#        (Run 22240, 2026-09-12: Forgejo flapped 503 and the ladder cried that
#        work was stranded when the run had produced no commits at all.) ------
cat > "$tmp/bin/git" <<'SH'
#!/usr/bin/env bash
echo "git $*" >> "${GIT_LOG:?}"
case "$*" in
  "push origin HEAD:main") exit 1 ;;      # the forge is 5xx, not moved
  "fetch origin main")     exit 1 ;;
  "merge-base --is-ancestor HEAD origin/main") exit 0 ;;  # nothing of ours
esac
exit 0                                    # rebase replays cleanly; the forge is just down
SH
chmod +x "$tmp/bin/git"
: > "$GIT_LOG"; : > "$NOTIFY_LOG"; SWARM_EXIT_REASON=""
RC=0
PATH="$tmp/bin:/usr/bin:/bin" SWARM_POLICY_LANDING=push \
  landing_stage Matou/matou-app '[{"number":7}]' start || RC=$?
[ "$RC" = 1 ] || fail "an unreachable forge must still fail the run, got $RC"
[ "$SWARM_EXIT_REASON" = "push-failed-nothing-to-land" ] || fail "the reason must say there was nothing to land, got '$SWARM_EXIT_REASON'"
! grep -q 'refs/heads/sandcastle/rescue-' "$GIT_LOG" || fail "an empty park must NOT create a rescue branch: $(cat "$GIT_LOG")"
! grep -qi 'cherry-pick' "$NOTIFY_LOG" || fail "no commits are at risk — the alarm must not send a human cherry-picking: $(cat "$NOTIFY_LOG")"
grep -q 'no commits are at risk' "$NOTIFY_LOG" || fail "the notice must say nothing is at risk: $(cat "$NOTIFY_LOG")"
pass=$((pass+1))

# --- 8. the rescue push ITSELF fails (forge down): the alarm must say the
#        branch does not exist and name where the commits really are, or a
#        human hunts a branch that was never created ----------------------
cat > "$tmp/bin/git" <<'SH'
#!/usr/bin/env bash
echo "git $*" >> "${GIT_LOG:?}"
case "$*" in
  push*)                   exit 1 ;;      # nothing reaches the forge, park included
  "merge-base --is-ancestor HEAD origin/main") exit 1 ;;  # HEAD carries commits
  "rev-parse --short HEAD") echo deadbee0 ;;
esac
exit 0                                    # rebase replays cleanly; the forge is just down
SH
chmod +x "$tmp/bin/git"
: > "$GIT_LOG"; : > "$NOTIFY_LOG"; SWARM_EXIT_REASON=""
RC=0
PATH="$tmp/bin:/usr/bin:/bin" SWARM_POLICY_LANDING=push \
  landing_stage Matou/matou-app '[{"number":7}]' start || RC=$?
[ "$RC" = 1 ] || fail "an unparkable push must fail the run, got $RC"
[ "$SWARM_EXIT_REASON" = "push-rescue-unreachable" ] || fail "the reason must say the park could not reach the forge, got '$SWARM_EXIT_REASON'"
grep -q 'does NOT exist' "$NOTIFY_LOG" || fail "the alarm must say the rescue branch does not exist: $(cat "$NOTIFY_LOG")"
grep -q 'deadbee0' "$NOTIFY_LOG" || fail "the alarm must name the SHA the commits sit at: $(cat "$NOTIFY_LOG")"
grep -q 'will NOT retry' "$NOTIFY_LOG" || fail "the alarm must say the issues will not retry"
pass=$((pass+1))

# --- 8b. #391: a LOST RACE is retried, not parked. On a pool, another host can
#         advance main while this host's pre-push gate runs (minutes, where the
#         consumer's gate is its whole suite), so the one rebase-and-push the old
#         ladder allowed lost again and parked work that would have landed on the
#         next try. Rejected three times, accepted on the fourth: it LANDS. -------
cat > "$tmp/bin/git" <<'SH'
#!/usr/bin/env bash
echo "git $*" >> "${GIT_LOG:?}"
case "$*" in
  "push origin HEAD:main")
    n="$(cat "${PUSH_COUNT:?}" 2>/dev/null || echo 0)"; n=$((n + 1)); echo "$n" > "$PUSH_COUNT"
    if [ "$n" -le "${REJECT_FIRST:-0}" ]; then
      echo " ! [rejected]        HEAD -> main (fetch first)" >&2
      echo "error: failed to push some refs to 'origin'" >&2
      exit 1
    fi ;;
  "merge-base --is-ancestor HEAD origin/main") exit 1 ;;  # HEAD carries commits
esac
exit 0                                     # every fetch + rebase replays cleanly
SH
chmod +x "$tmp/bin/git"
export PUSH_COUNT="$tmp/push-count"
: > "$GIT_LOG"; : > "$NOTIFY_LOG"; rm -f "$PUSH_COUNT"; SWARM_EXIT_REASON=""
RC=0
PATH="$tmp/bin:/usr/bin:/bin" SWARM_POLICY_LANDING=push REJECT_FIRST=3 \
  landing_stage Matou/matou-app '[{"number":7}]' start || RC=$?
[ "$RC" = 0 ] || fail "#391: a push rejected 3 times then accepted must LAND, got rc $RC ($SWARM_EXIT_REASON)"
[ "$(grep -c '^git push origin HEAD:main$' "$GIT_LOG")" = 4 ] \
  || fail "#391: the ladder must push until main accepts (4 pushes): $(cat "$GIT_LOG")"
[ "$(grep -c '^git rebase origin/main$' "$GIT_LOG")" = 3 ] \
  || fail "#391: every retry must rebase onto the freshly fetched main (3 rebases): $(cat "$GIT_LOG")"
! grep -q 'refs/heads/sandcastle/rescue-' "$GIT_LOG" || fail "#391: a land that succeeded on a retry must NOT park: $(cat "$GIT_LOG")"
[ ! -s "$NOTIFY_LOG" ] || fail "#391: a land that succeeded on a retry must not alarm: $(cat "$NOTIFY_LOG")"
pass=$((pass+1))

# --- 8c. #391: the retry is BOUNDED. A main that never accepts parks after
#         LANDING_PUSH_RETRIES rebase-and-push rounds (the first push + the bound),
#         and the park is UNGATED — a rescue branch never auto-lands, so the same
#         slow pre-push gate must not stand between the commits and the forge
#         (the ruling landing_park_hook_refusal already applies, #346). ----------
: > "$GIT_LOG"; : > "$NOTIFY_LOG"; rm -f "$PUSH_COUNT"; SWARM_EXIT_REASON=""
RC=0
PATH="$tmp/bin:/usr/bin:/bin" SWARM_POLICY_LANDING=push REJECT_FIRST=99 LANDING_PUSH_RETRIES=2 \
  landing_stage Matou/matou-app '[{"number":7}]' start || RC=$?
[ "$RC" = 1 ] || fail "#391: a main that never accepts must still fail the run, got $RC"
[ "$(grep -c '^git push origin HEAD:main$' "$GIT_LOG")" = 3 ] \
  || fail "#391: the ladder must stop at the bound (1 push + 2 retries): $(cat "$GIT_LOG")"
[ "$SWARM_EXIT_REASON" = "push-parked-on-rescue" ] || fail "#391: past the bound the commits are parked, got '$SWARM_EXIT_REASON'"
grep -q '^git push --no-verify origin HEAD:refs/heads/sandcastle/rescue-' "$GIT_LOG" \
  || fail "#391: the park must bypass the pre-push gate (--no-verify): $(cat "$GIT_LOG")"
pass=$((pass+1))

# --- 8d. #391: a TRANSPORT fault is not a lost race. When a retry's push cannot
#         reach the forge the ladder stops hammering it and parks at once. -------
cat > "$tmp/bin/git" <<'SH'
#!/usr/bin/env bash
echo "git $*" >> "${GIT_LOG:?}"
case "$*" in
  "push origin HEAD:main")
    n="$(cat "${PUSH_COUNT:?}" 2>/dev/null || echo 0)"; n=$((n + 1)); echo "$n" > "$PUSH_COUNT"
    if [ "$n" = 1 ]; then echo " ! [rejected]        HEAD -> main (fetch first)" >&2
    else echo "fatal: unable to access 'https://fj.test/': Failed to connect" >&2; fi
    exit 1 ;;
  "merge-base --is-ancestor HEAD origin/main") exit 1 ;;
esac
exit 0
SH
chmod +x "$tmp/bin/git"
: > "$GIT_LOG"; : > "$NOTIFY_LOG"; rm -f "$PUSH_COUNT"; SWARM_EXIT_REASON=""
RC=0
PATH="$tmp/bin:/usr/bin:/bin" SWARM_POLICY_LANDING=push \
  landing_stage Matou/matou-app '[{"number":7}]' start || RC=$?
[ "$RC" = 1 ] || fail "#391: an unreachable forge must fail the run, got $RC"
[ "$(grep -c '^git push origin HEAD:main$' "$GIT_LOG")" = 2 ] \
  || fail "#391: a transport fault must stop the retry loop (2 pushes, not the bound): $(cat "$GIT_LOG")"
pass=$((pass+1))

# --- 9. #193: the HOST lands main only AFTER verify. Two proofs. -------------
# (a) STATIC ordering: run-swarm.sh calls verify_protected_paths BEFORE
#     landing_stage, so no push to main can precede the protected-path boundary.
vp_line="$(grep -n 'verify_protected_paths ' "$sc/run-swarm.sh" | head -1 | cut -d: -f1)"
ls_line="$(grep -n 'landing_stage "'         "$sc/run-swarm.sh" | head -1 | cut -d: -f1)"
[ -n "$vp_line" ] && [ -n "$ls_line" ] && [ "$vp_line" -lt "$ls_line" ] \
  || fail "run-swarm.sh must call verify_protected_paths ($vp_line) BEFORE landing_stage ($ls_line) — verify runs before any push to main (#193)"
grep -qE 'verify_protected_paths .* \|\| (exit 1|\{)' "$sc/run-swarm.sh" \
  || fail "a protected-path breach must red the run before landing_stage is ever reached (#193)"
pass=$((pass+1))

# (a') STATIC #283/#328: a rolled-back land — AND a red that arrives after a
# sandbox close-report — must reconcile the stranded closes: the host reopens
# every issue a sandbox close-report closed against the worker branch before it
# exits. Wired on THREE exits now: the generic execute red (#328), the
# verify-breach path, and the land-parked path (#283).
rc_lines="$(grep -c 'landing_reopen_stranded_closes ' "$sc/run-swarm.sh")"
[ "${rc_lines:-0}" -ge 3 ] \
  || fail "run-swarm.sh must call landing_reopen_stranded_closes on the execute-red, verify-breach, AND land-rollback exits (#283/#328), found $rc_lines"
grep -q 'export EXECUTE_ATTEMPTS_FILE=' "$sc/run-swarm.sh" \
  || fail "run-swarm.sh must wire EXECUTE_ATTEMPTS_FILE so the attempt lines survive the log cleanup (#283)"
# #328: the execute-red reconcile is the EARLIEST of the three — it sits on the
# `execute_sandcastle_run` failure exit, strictly BEFORE verify_protected_paths
# (where the next-earliest #283 reconcile lives). A merge-to-head SyncError under
# LANDING=push reds that stage two stages before landing_stage, so without a
# reconcile there the close outlived its unlanded commit (#324).
# Anchor the seam greps to a line-start call so a comment that merely NAMES the
# seam (e.g. this fix's explanatory block) is not mistaken for the call site.
first_reopen_ln="$(grep -nE '(^|[[:space:]])landing_reopen_stranded_closes ' "$sc/run-swarm.sh" | grep -vE '^[0-9]+:[[:space:]]*#' | head -1 | cut -d: -f1)"
vpp_ln="$(grep -n '^verify_protected_paths ' "$sc/run-swarm.sh" | head -1 | cut -d: -f1)"
exec_ln="$(grep -n '^execute_sandcastle_run ' "$sc/run-swarm.sh" | head -1 | cut -d: -f1)"
[ -n "$first_reopen_ln" ] && [ -n "$vpp_ln" ] && [ -n "$exec_ln" ] \
  && [ "$first_reopen_ln" -gt "$exec_ln" ] && [ "$first_reopen_ln" -lt "$vpp_ln" ] \
  || fail "#328: the execute-red reconcile must sit after execute_sandcastle_run ($exec_ln) and BEFORE verify_protected_paths ($vpp_ln), found first reopen at $first_reopen_ln"
pass=$((pass+1))

# (b) BEHAVIOURAL: when verify flagged a breach (VERIFY_PP_VIOLATION=1), the land
#     seam refuses to push main and parks a rescue — the boundary gates the push.
cat > "$tmp/bin/git" <<'SH'
#!/usr/bin/env bash
echo "git $*" >> "${GIT_LOG:?}"
exit 0
SH
chmod +x "$tmp/bin/git"
: > "$GIT_LOG"; : > "$NOTIFY_LOG"; SWARM_EXIT_REASON=""
RC=0
PATH="$tmp/bin:/usr/bin:/bin" SWARM_POLICY_LANDING=push VERIFY_PP_VIOLATION=1 \
  landing_stage Matou/matou-app '[{"number":7}]' start || RC=$?
[ "$RC" = 1 ] || fail "a verify-flagged breach must red the land, got $RC"
[ "$SWARM_EXIT_REASON" = "protected-path-violation" ] || fail "the reason must name the breach, got '$SWARM_EXIT_REASON'"
! grep -q 'push origin HEAD:main' "$GIT_LOG" \
  || fail "a flagged breach must NEVER reach a push to main (verify before land): $(cat "$GIT_LOG")"
grep -q 'push origin HEAD:refs/heads/sandcastle/rescue-' "$GIT_LOG" \
  || fail "the breach must park the worker's commits on a rescue branch: $(cat "$GIT_LOG")"
pass=$((pass+1))

echo "run-swarm-landing: $pass scenarios passed"
