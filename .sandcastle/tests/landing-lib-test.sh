#!/usr/bin/env bash
# Offline tests for ../landing-lib.sh — the LANDING policy knob (#13, ADR 0002).
# No network, no real git remote: `git` and `curl` are shimmed. Proves the two
# landing modes and the ticket's acceptance:
#   - push mode (default): landing_push pushes HEAD:refs/heads/main, no PR calls;
#   - pr mode: a run pushes agent/issue-7 and opens ONE PR (closes #7); a SECOND
#     run finds that open PR and does NOT open a duplicate.
# Run: bash .sandcastle/tests/landing-lib-test.sh
set -u
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
tmp="$(mktemp -d)"; trap 'rm -rf "$tmp"' EXIT
mkdir -p "$tmp/bin"

# git shim — record every `git push` argv line; the rebase-rescue ladder (#207)
# drives rebase/push/merge-base outcomes off env knobs; everything else is a
# benign no-op (fetch, add, status, rebase --abort).
cat > "$tmp/bin/git" <<'SH'
#!/usr/bin/env bash
case "${1:-}" in
  push)
    printf '%s\n' "$*" >> "$GIT_PUSHES"
    case "$*" in
      *HEAD:main|*HEAD:refs/heads/main)
        # #346: a failed push to main can carry stderr the ladder classifies
        # (a local hook refusal vs a transport fatal); emit $MAIN_PUSH_STDERR.
        # #393: MAIN_PUSH_RC_SEQ="1 0" scripts successive pushes to main (the last
        # value repeats) — a rejected first push, then an accepted rebased one.
        if [ -n "${MAIN_PUSH_RC_SEQ:-}" ]; then
          n="$(grep -c -E 'HEAD:(refs/heads/)?main$' "$GIT_PUSHES")"
          # shellcheck disable=SC2086
          set -- $MAIN_PUSH_RC_SEQ; [ "$n" -gt "$#" ] && n=$#
          eval "rc=\${$n}"; [ "$rc" = 0 ] || echo " ! [rejected]        HEAD -> main (fetch first)" >&2
          exit "$rc"
        fi
        [ -n "${MAIN_PUSH_STDERR:-}" ] && printf '%s\n' "$MAIN_PUSH_STDERR" >&2
        exit "${MAIN_PUSH_RC:-0}" ;;                                   # clean push / initial attempt
      *refs/heads/sandcastle/rescue-*)  # the park/PR branch push
        # #400: a failed rescue push can carry stderr the resolved-conflict park
        # classifies (a transport fatal vs anything else); emit $RESCUE_PUSH_STDERR.
        [ -n "${RESCUE_PUSH_STDERR:-}" ] && printf '%s\n' "$RESCUE_PUSH_STDERR" >&2
        exit "${RESCUE_PUSH_RC:-0}" ;;
      *) exit 0 ;;                                                     # agent/issue-<N>, …
    esac ;;
  # the empty-shell guard's probe (matou-app#145): $AHEAD commits beyond main
  rev-list)   printf '%s\n' "${AHEAD:-1}"; exit 0 ;;
  rebase)     [ "${2:-}" = --abort ] && exit 0; exit "${REBASE_RC:-0}" ;;  # conflict iff REBASE_RC!=0
  merge-base) exit "${ANCESTOR_RC:-1}" ;;        # --is-ancestor: default NOT an ancestor (HEAD ahead)
  rev-parse)  echo "deadbee"; exit 0 ;;
  cat-file)   exit "${CATFILE_RC:-0}" ;;          # #372: -e object test; default 0 = the commit EXISTS
  diff)
    case "$*" in
      *--quiet*) exit "${DIFF_QUIET_RC:-1}" ;;    # #372: --quiet; default 1 = commit DIFFERS from main (real diff)
      *)         printf '%s' "${DIFF_OUT:-}"; exit 0 ;;
    esac ;;
  *)          exit 0 ;;
esac
SH
chmod +x "$tmp/bin/git"

# timeout shim (#401/#403) — git_net is the ONLY thing that runs a git network
# call as `timeout --kill-after=10 <secs> git …`, so recording every `timeout`
# invocation and then running the wrapped command (transparently) lets the
# assertions below PROVE a push/fetch went through git_net: a bare `git push`
# would never reach this log. It strips its own leading options + the duration,
# then execs the rest, so it is behaviourally invisible to every other test.
cat > "$tmp/bin/timeout" <<'SH'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "${TIMEOUT_LOG:-/dev/null}"
while [ $# -gt 0 ]; do case "$1" in -*) shift ;; *) break ;; esac; done
shift   # the DURATION
exec "$@"
SH
chmod +x "$tmp/bin/timeout"

# claude shim — the rebase resolver (#207). Record its argv (so the test proves
# the allowlist and the dropped --dangerously-skip-permissions) and, when asked,
# print a usage-limit/auth refusal line that landing_resolve_classified reads.
cat > "$tmp/bin/claude" <<'SH'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "${CLAUDE_ARGV:-/dev/null}"
[ -n "${CLAUDE_REFUSAL:-}" ] && printf '%s\n' "$CLAUDE_REFUSAL"
exit 0
SH
chmod +x "$tmp/bin/claude"

# notify shim — capture every landing alert instead of posting it.
cat > "$tmp/bin/notify" <<'SH'
#!/usr/bin/env bash
printf '%s\n' "$1" >> "$NOTIFY_LOG"
exit 0
SH
chmod +x "$tmp/bin/notify"

# curl shim — the two Forgejo calls pr mode makes: GET /pulls?state=open (open
# PR set, from $OPEN_PULLS or empty) and POST /pulls (create, returns #101 and
# records the create). Every write body lands in $BODIES_LOG.
cat > "$tmp/bin/curl" <<'SH'
#!/usr/bin/env bash
set -u
url="" data="" method=GET prev=""
for a in "$@"; do
  [ "$prev" = -X ] && method="$a"
  [ "$prev" = -d ] && data="$a"
  prev="$a"
  case "$a" in http*) url="$a" ;; esac
done
[ -n "$data" ] && printf '%s\n' "$data" >> "$BODIES_LOG"
printf '%s %s\n' "$method" "$url" >> "$CALLS_LOG"
case "$url" in
  */pulls?state=open*) cat "${OPEN_PULLS:-/dev/null}" 2>/dev/null || echo '[]' ;;
  */pulls?state=closed*) cat "${CLOSED_PULLS:-/dev/null}" 2>/dev/null || echo '[]' ;;
  */pulls/*/merge)     echo "MERGED" >> "$CALLS_LOG"; echo "${MERGE_CODE:-200}" ;;
  */commits/*/status)  cat "${STATUS_JSON:-/dev/null}" 2>/dev/null || echo '{"state":"","statuses":[]}' ;;
  */pulls/[0-9]*)
    prn="${url##*/}"
    if [ "$method" = PATCH ]; then echo "PR_CLOSED $prn" >> "$CALLS_LOG"; echo 200
    else echo "{\"number\":$prn,\"head\":{\"ref\":\"agent/issue-7\",\"sha\":\"headsha\"},\"mergeable\":${PR_MERGEABLE:-true}}"; fi ;;
  */pulls)             echo "PR_CREATED" >> "$CALLS_LOG"; echo '{"number":101,"head":{"ref":"agent/issue-7"}}' ;;
  */issues/*/labels)   echo "LABELED" >> "$CALLS_LOG"; echo 201 ;;
  */issues/*/comments)
    # GET -> the PR's comment set (for the gates-passed marker check, #206),
    # from $PR_COMMENTS or empty; POST (a write) -> 201.
    if [ "$method" = GET ]; then cat "${PR_COMMENTS:-/dev/null}" 2>/dev/null || echo '[]'
    else echo 201; fi ;;
  */issues/*/blocks*)        cat "${BLOCKS_JSON:-/dev/null}" 2>/dev/null || echo '[]' ;;   # #359: what a landed ticket blocks
  */issues/*/dependencies*)  cat "${DEPS_JSON:-/dev/null}" 2>/dev/null || echo '[]' ;;     # #359: a dependant's own blockers
  */issues/[0-9]*)     echo "{\"labels\":${ISSUE_LABELS:-[]},\"state\":\"${ISSUE_STATE:-open}\"}" ;;
  */labels*)           echo "$LABELS_JSON" ;;
  */api/v1/repos/*)    echo '{"default_merge_style":"merge"}' ;;   # bare repo root — merge-style probe
  *) echo "fake curl: unhandled $url" >&2; exit 22 ;;
esac
SH
chmod +x "$tmp/bin/curl"

export PATH="$tmp/bin:$PATH"
export FORGEJO_TOKEN=t FORGEJO_API="http://fj.test/api/v1/repos/Matou/matou-app"
export GIT_PUSHES="$tmp/pushes.log" CALLS_LOG="$tmp/calls.log" BODIES_LOG="$tmp/bodies.log"
# #207: route every landing alert to the notify shim (read at call time by
# _landing_notify) rather than Mattermost; captured in $NOTIFY_LOG.
export LANDING_NOTIFY="$tmp/bin/notify" NOTIFY_LOG="$tmp/notify.log" CLAUDE_ARGV="$tmp/argv.log"
export TIMEOUT_LOG="$tmp/timeout.log"
# The tracker's label set the curl shim serves (#114 blocked path reads id 48;
# the #283 reconcile overrides it to add ready-for-session). Default here so the
# single-quoted JSON keeps its real double quotes (a `<<'SH'` heredoc would turn
# any escaped quote literal).
export LABELS_JSON='[{"id":48,"name":"agent-blocked"}]'
: > "$GIT_PUSHES"; : > "$CALLS_LOG"; : > "$BODIES_LOG"; : > "$NOTIFY_LOG"; : > "$CLAUDE_ARGV"; : > "$TIMEOUT_LOG"

# shellcheck source=../landing-lib.sh
. "$here/../landing-lib.sh"
# runlog helpers — landing_note_pr_opened (#114) writes a host runlog breadcrumb
# through them; sourced here as run-swarm.sh does in the live shell.
# shellcheck source=../runlog-lib.sh
. "$here/../runlog-lib.sh"

pass=0 fail=0
check() { if eval "$2"; then pass=$((pass + 1)); else fail=$((fail + 1)); echo "FAIL: $1"; fi; }
reset() { : > "$GIT_PUSHES"; : > "$CALLS_LOG"; : > "$BODIES_LOG"; : > "$TIMEOUT_LOG"; }

# --- landing_branch_for / landing_pr_body — the pure primitives -------------
check "landing_branch_for is agent/issue-<N>" '[ "$(landing_branch_for 7)" = "agent/issue-7" ]'
check "landing_pr_body's first line is closes #<N>" \
  '[ "$(landing_pr_body 7 | head -1)" = "closes #7" ]'
check "landing_pr_body appends the extra body" \
  '[ "$(landing_pr_body 7 "did the thing" | tail -1)" = "did the thing" ]'

# --- push mode (default): HEAD:refs/heads/main, zero PR calls ----------------
reset
( unset SWARM_POLICY_LANDING; landing_push 7 ) >/dev/null
check "push mode pushes HEAD:refs/heads/main" \
  'grep -q "push origin HEAD:refs/heads/main" "$GIT_PUSHES"'
check "push mode never pushes an agent branch" \
  '! grep -q "agent/issue-7" "$GIT_PUSHES"'
# #403: the push to main is BOUNDED — it ran through git_net (the only thing
# that wraps a git network call in `timeout … git …`), so a hung push can no
# longer hold a host slot for the whole run limit.
check "push mode's push to main goes through git_net (bounded)" \
  'grep -q "git push origin HEAD:refs/heads/main" "$TIMEOUT_LOG"'
# idss ADR 0267: landing is resolved PER TICKET, so a push-default repo reads the
# ticket's labels once (is it `landing-pr`?) — that ONE GET is the feature. It
# still opens no PR and writes nothing.
check "push mode makes exactly one Forgejo call — the ticket's label read — and no write" \
  '[ "$(wc -l < "$CALLS_LOG")" -eq 1 ] && grep -q "^GET .*/issues/7$" "$CALLS_LOG"'

# --- pr mode, first run: pushes agent/issue-7 and opens ONE PR (closes #7) ---
reset
export SWARM_POLICY_LANDING=pr
prnum="$( : > "$tmp/no-pulls.json"; OPEN_PULLS="$tmp/no-pulls.json" landing_push 7 "fix it (#7)" )"
check "pr mode first run pushes the agent/issue-7 branch" \
  'grep -q "push origin HEAD:refs/heads/agent/issue-7" "$GIT_PUSHES"'
check "pr mode first run opens a PR" 'grep -q "^PR_CREATED$" "$CALLS_LOG"'
check "pr mode first run returns the new PR number" '[ "$prnum" = "101" ]'
check "the opened PR body carries closes #7" 'grep -q "closes #7" "$BODIES_LOG"'
check "the opened PR is titled as given" 'grep -q "fix it (#7)" "$BODIES_LOG"'
check "exactly one create POST /pulls this run" \
  '[ "$(grep -c "^PR_CREATED$" "$CALLS_LOG")" = "1" ]'

# --- pr mode, second run: the PR is already open -> NO duplicate -------------
reset
printf '%s\n' '[{"number":101,"head":{"ref":"agent/issue-7"}}]' > "$tmp/open.json"
prnum="$(OPEN_PULLS="$tmp/open.json" landing_push 7 "fix it (#7)")"
check "pr mode second run still pushes the branch (refresh)" \
  'grep -q "push origin HEAD:refs/heads/agent/issue-7" "$GIT_PUSHES"'
check "pr mode second run opens NO duplicate PR" '! grep -q "^PR_CREATED$" "$CALLS_LOG"'
check "pr mode second run reports the existing PR number" '[ "$prnum" = "101" ]'

# --- pr mode, empty-shell guard (matou-app#145): HEAD==main -> no push, no PR
reset
rc=0; AHEAD=0 OPEN_PULLS="$tmp/no-pulls.json" landing_push 7 "fix it (#7)" >/dev/null 2>"$tmp/guard.err" || rc=$?
check "empty-shell guard refuses to push a workless branch" '[ ! -s "$GIT_PUSHES" ]'
check "empty-shell guard opens NO PR" '! grep -q "^PR_CREATED$" "$CALLS_LOG"'
check "empty-shell guard fails the call (rc=1)" '[ "$rc" = 1 ]'
check "empty-shell guard names the branch and the tracker issue" \
  'grep -q "agent/issue-7" "$tmp/guard.err" && grep -q "matou-app#145" "$tmp/guard.err"'
# fail-open: an unanswerable rev-list (no origin/main) must NOT block a landing
reset
prnum="$(AHEAD="" OPEN_PULLS="$tmp/no-pulls.json" landing_push 7 "fix it (#7)")"
check "guard fails open when rev-list cannot answer" '[ "$prnum" = "101" ]'
# push mode is untouched by the guard (HEAD:main has its own rescue ladder)
reset
( unset SWARM_POLICY_LANDING; AHEAD=0 landing_push 7 ) >/dev/null
check "push mode ignores the empty-shell guard" \
  'grep -q "push origin HEAD:refs/heads/main" "$GIT_PUSHES"'

# --- #382: the landing-pending MARKER must not be read as a landing-authority
# label. It shares the `landing-` prefix but is the close-before-land window mark
# (#359); landing_ticket_label must ignore it, so landing_mode_for resolves a
# ticket that carries it instead of rc-1/skipping (the #373 "cannot resolve how it
# lands; skipped" 17× loop). The curl shim serves the issue's labels from
# $ISSUE_LABELS.
check "#382 landing_ticket_label ignores the landing-pending marker (empty when it is the only landing-* label)" \
  '[ -z "$(ISSUE_LABELS='"'"'[{"name":"landing-pending"}]'"'"' landing_ticket_label 7)" ]'
check "#382 landing_ticket_label still returns a real landing-* authority label past landing-pending" \
  '[ "$(ISSUE_LABELS='"'"'[{"name":"landing-pending"},{"name":"landing-pr"}]'"'"' landing_ticket_label 7)" = "landing-pr" ]'
check "#382 landing_mode_for RESOLVES (rc 0, push default) a ticket carrying only landing-pending" \
  '( unset SWARM_POLICY_LANDING; m="$(ISSUE_LABELS='"'"'[{"name":"landing-pending"}]'"'"' landing_mode_for 7)"; [ "$?" = 0 ] && [ "$m" = push ] )'
check "#382 landing_mode_for still honours a real landing-pr override alongside landing-pending" \
  '( unset SWARM_POLICY_LANDING; [ "$(ISSUE_LABELS='"'"'[{"name":"landing-pending"},{"name":"landing-pr"}]'"'"' landing_mode_for 7)" = pr ] )'

# landing_open_pr_for — exit 0 + number when open, exit 1 when none
check "landing_open_pr_for finds the open PR" \
  '[ "$(OPEN_PULLS=$tmp/open.json landing_open_pr_for 7)" = "101" ]'
check "landing_open_pr_for exits 1 when no PR is open" \
  '! OPEN_PULLS=$tmp/no-pulls.json landing_open_pr_for 7 >/dev/null'

# landing_merged_pr_for (#108) — only a MERGED PR from agent/issue-<N> counts;
# the newest wins; a closed-unmerged PR (abandoned branch) is ignored.
printf '%s\n' '[{"number":5,"head":{"ref":"agent/issue-7"},"merged":true},{"number":6,"head":{"ref":"agent/issue-7"},"merged":true},{"number":9,"head":{"ref":"agent/issue-7"},"merged":false},{"number":8,"head":{"ref":"agent/issue-8"},"merged":true}]' > "$tmp/closed.json"
check "landing_merged_pr_for finds the newest merged PR for the issue" \
  '[ "$(CLOSED_PULLS=$tmp/closed.json landing_merged_pr_for 7)" = "6" ]'
printf '%s\n' '[{"number":9,"head":{"ref":"agent/issue-7"},"merged":false}]' > "$tmp/closed-unmerged.json"
check "landing_merged_pr_for ignores a closed-but-unmerged PR" \
  '! CLOSED_PULLS=$tmp/closed-unmerged.json landing_merged_pr_for 7 >/dev/null'
check "landing_merged_pr_for exits 1 when nothing is merged" \
  '! CLOSED_PULLS=$tmp/no-pulls.json landing_merged_pr_for 7 >/dev/null'

# landing_superseded_by_pr_for (#151) — a multi-host race winner merged the work
# on a branch OTHER than agent/issue-<N>, and its `closes #N` closed the issue.
# The loser reads it to self-close as superseded. It fires ONLY when the issue is
# closed AND a merged non-agent PR with a `closes #N` ref exists.
printf '%s\n' '[{"number":70,"head":{"ref":"sandcastle/worker/x"},"merged":true,"body":"closes #7\nfix"},{"number":71,"head":{"ref":"agent/issue-7"},"merged":true,"body":"closes #7"},{"number":72,"head":{"ref":"other"},"merged":false,"body":"closes #7"}]' > "$tmp/race.json"
check "landing_superseded_by_pr_for returns the winner's non-agent PR when the issue is closed" \
  '[ "$(ISSUE_STATE=closed CLOSED_PULLS=$tmp/race.json landing_superseded_by_pr_for 7)" = "70" ]'
check "landing_superseded_by_pr_for exits 1 while the issue is still OPEN (no self-close of live work)" \
  '! ISSUE_STATE=open CLOSED_PULLS=$tmp/race.json landing_superseded_by_pr_for 7 >/dev/null'
check "landing_superseded_by_pr_for exits 1 when only the OWN agent PR merged (that is the #108 path)" \
  '! ISSUE_STATE=closed CLOSED_PULLS=$tmp/closed.json landing_superseded_by_pr_for 7 >/dev/null'
# a PR that merely MENTIONS a longer number must not match (#28 vs #280) and a
# non-closing mention must not match either
printf '%s\n' '[{"number":73,"head":{"ref":"z"},"merged":true,"body":"see #70 for context"},{"number":74,"head":{"ref":"y"},"merged":true,"body":"mentions #700 only"}]' > "$tmp/race-nomatch.json"
check "landing_superseded_by_pr_for ignores a non-closing mention / a longer number" \
  '! ISSUE_STATE=closed CLOSED_PULLS=$tmp/race-nomatch.json landing_superseded_by_pr_for 70 >/dev/null'

# forgejo_closing_merged_pr (#151) — the raw lookup: newest merged PR whose body
# carries a `closes #N` ref, excluding the caller's agent branch.
check "forgejo_closing_merged_pr finds the merged non-agent closing PR" \
  '[ "$(CLOSED_PULLS=$tmp/race.json forgejo_closing_merged_pr 7 agent/issue-7)" = "70" ]'
check "forgejo_closing_merged_pr excludes the named agent branch" \
  '[ "$(CLOSED_PULLS=$tmp/race.json forgejo_closing_merged_pr 7 sandcastle/worker/x)" = "71" ]'

# --- landing_reconcile — one "<N> <pr>" line per opened PR (run-swarm fan-out)
reset
out="$(OPEN_PULLS=$tmp/no-pulls.json landing_reconcile 7)"
check "landing_reconcile emits '<N> <pr>' for the opened PR" '[ "$out" = "7 101" ]'
check "landing_reconcile pushed the branch" \
  'grep -q "push origin HEAD:refs/heads/agent/issue-7" "$GIT_PUSHES"'

# ===========================================================================
# MERGE_AUTHORITY=agent-after-green — landing_merge_if_green (#15). An open PR
# #88 from agent/issue-7 exists; its combined status drives the outcome.
# ===========================================================================
printf '%s\n' '[{"number":88,"head":{"ref":"agent/issue-7"}}]' > "$tmp/open88.json"
printf '%s\n' '{"state":"success","statuses":[{"status":"success","context":"ci/build"}]}' > "$tmp/green.json"
printf '%s\n' '{"state":"pending","statuses":[{"status":"pending","context":"ci/build"}]}' > "$tmp/pending.json"
printf '%s\n' '{"state":"failure","statuses":[{"status":"success","context":"ci/lint"},{"status":"failure","context":"ci/test"}]}' > "$tmp/red.json"
# #206: an agent merge requires close-report's gates-passed marker on the PR.
# $marked carries it (fence-aware HTML comment); $unmarked is a PR with ordinary
# comments but no marker (an orphan whose worker never ran a verified close-report).
printf '%s\n' '[{"body":"<!-- close-report: gates-passed --> cleared to merge"}]' > "$tmp/marked.json"
printf '%s\n' '[{"body":"just a normal review note"}]' > "$tmp/unmarked.json"

# MERGE_AUTHORITY=human → never merges, whatever the checks say
reset
out="$( SWARM_POLICY_MERGE_AUTHORITY=human OPEN_PULLS=$tmp/open88.json STATUS_JSON=$tmp/green.json landing_merge_if_green 7 )"
check "human authority: landing_merge_if_green reports not-authorized" '[ "$out" = "not-authorized" ]'
check "human authority: no merge POST is made" '! grep -q "^MERGED$" "$CALLS_LOG"'

# agent-after-green + green + gates-passed marker → merged, one merge POST, no label
reset
out="$( SWARM_POLICY_MERGE_AUTHORITY=agent-after-green OPEN_PULLS=$tmp/open88.json STATUS_JSON=$tmp/green.json PR_COMMENTS=$tmp/marked.json landing_merge_if_green 7 )"
check "green + marker: landing_merge_if_green reports 'merged 88'" '[ "$out" = "merged 88" ]'
check "green + marker: exactly one merge POST to the PR" '[ "$(grep -c "^MERGED$" "$CALLS_LOG")" = "1" ]'
check "green + marker: the merge hits pulls/88/merge" 'grep -q "POST .*/pulls/88/merge" "$CALLS_LOG"'
check "green + marker: no agent-blocked label is written" '! grep -q "^LABELED$" "$CALLS_LOG"'

# agent-after-green + green but NO gates-passed marker → NOT merged (#206 acceptance)
reset
out="$( SWARM_POLICY_MERGE_AUTHORITY=agent-after-green OPEN_PULLS=$tmp/open88.json STATUS_JSON=$tmp/green.json PR_COMMENTS=$tmp/unmarked.json landing_merge_if_green 7 )"
check "green, no marker: reports no-close-report" '[ "$out" = "no-close-report" ]'
check "green, no marker: the PR is NOT merged" '! grep -q "^MERGED$" "$CALLS_LOG"'
# with no comments at all (the GET returns []) the same holds — fail closed
reset
out="$( SWARM_POLICY_MERGE_AUTHORITY=agent-after-green OPEN_PULLS=$tmp/open88.json STATUS_JSON=$tmp/green.json landing_merge_if_green 7 )"
check "green, no comments: fails closed to no-close-report" '[ "$out" = "no-close-report" ]'
check "green, no comments: no merge POST" '! grep -q "^MERGED$" "$CALLS_LOG"'

# agent-after-green + pending → untouched, no merge, no label
reset
out="$( SWARM_POLICY_MERGE_AUTHORITY=agent-after-green OPEN_PULLS=$tmp/open88.json STATUS_JSON=$tmp/pending.json landing_merge_if_green 7 )"
check "pending: landing_merge_if_green reports pending" '[ "$out" = "pending" ]'
check "pending: the PR is left untouched (no merge)" '! grep -q "^MERGED$" "$CALLS_LOG"'
check "pending: nothing is parked agent-blocked" '! grep -q "^LABELED$" "$CALLS_LOG"'

# agent-after-green + failure → NOT merged, parked agent-blocked, failing check named
reset
out="$( SWARM_POLICY_MERGE_AUTHORITY=agent-after-green OPEN_PULLS=$tmp/open88.json STATUS_JSON=$tmp/red.json landing_merge_if_green 7 )"
check "failure: landing_merge_if_green reports 'blocked' + the failing check" '[ "$out" = "blocked ci/test" ]'
check "failure: the red PR is NOT merged" '! grep -q "^MERGED$" "$CALLS_LOG"'
check "failure: the issue is labelled agent-blocked" 'grep -q "^LABELED$" "$CALLS_LOG"'
check "failure: the agent-blocked label id (48) is the one POSTed" \
  'grep -q "\"labels\":\[48\]" "$BODIES_LOG"'

# agent-after-green + no open PR → no-pr, no merge
reset
out="$( SWARM_POLICY_MERGE_AUTHORITY=agent-after-green OPEN_PULLS=$tmp/no-pulls.json landing_merge_if_green 7 )"
check "no PR: landing_merge_if_green reports no-pr" '[ "$out" = "no-pr" ]'
check "no PR: no merge POST is made" '! grep -q "^MERGED$" "$CALLS_LOG"'

# --- landing_open_agent_issues — every open agent PR's issue number ----------
printf '%s\n' '[{"number":88,"head":{"ref":"agent/issue-7"}},{"number":90,"head":{"ref":"agent/issue-12"}},{"number":91,"head":{"ref":"feature/x"}}]' > "$tmp/mixed.json"
reset
out="$( OPEN_PULLS=$tmp/mixed.json landing_open_agent_issues | tr '\n' ' ' )"
check "landing_open_agent_issues lists only agent/issue-<N> PRs' numbers" '[ "$out" = "7 12 " ]'

# --- landing_merge_reconcile — fans merge-if-green over EVERY open agent PR --
reset
out="$( SWARM_POLICY_MERGE_AUTHORITY=agent-after-green OPEN_PULLS=$tmp/open88.json STATUS_JSON=$tmp/green.json PR_COMMENTS=$tmp/marked.json landing_merge_reconcile )"
check "landing_merge_reconcile emits '<N> <result>' for the open agent PR" '[ "$out" = "7 merged 88" ]'
reset
out="$( SWARM_POLICY_MERGE_AUTHORITY=human OPEN_PULLS=$tmp/open88.json landing_merge_reconcile )"
check "landing_merge_reconcile is a no-op under MERGE_AUTHORITY=human" '[ -z "$out" ]'
check "human reconcile makes no merge POST" '! grep -q "^MERGED$" "$CALLS_LOG"'

# ===========================================================================
# #114 — the ORPHANED green agent PR deadlock. A worker SIGKILLed after opening
# its PR (before close-report) hides its issue from the ready list, so n==0 and
# landing_stage's reconcile never runs. landing_sweep_orphans is the idle-path
# sweep run-swarm.sh fires on the no-ready-tasks tick to break that deadlock.
# ===========================================================================

# --- landing_note_pr_opened: a provisional pr-opened runlog breadcrumb -------
reset
runlog="$tmp/runlog.txt"; : > "$runlog"
SWARM_RUNLOG="$runlog" landing_note_pr_opened Matou/coa "7,9" 1000
check "landing_note_pr_opened writes exactly ONE runlog line" '[ "$(wc -l < "$runlog")" = "1" ]'
check "the breadcrumb reason is pr-opened" 'grep -q "reason=pr-opened" "$runlog"'
check "the breadcrumb carries the repo + ready set" 'grep -q "repo=Matou/coa ready=\[7,9\]" "$runlog"'

# --- landing_issue_has_live_claim: the janitor-agreeing unclaimed predicate ---
reset
CLAIMED='[{"name":"agent-working"},{"name":"ready-for-agent"}]'
FREE='[{"name":"ready-for-agent"}]'
check "live claim: agent-working present -> rc 0 (leave the PR alone)" \
  'ISSUE_LABELS=$CLAIMED landing_issue_has_live_claim 7'
check "no claim: agent-working absent -> rc 1 (the sweep may act)" \
  '! ISSUE_LABELS=$FREE landing_issue_has_live_claim 7'

# open agent PR #88 (agent/issue-7); its combined status + claim state drive the sweep.
# --- landing_sweep_orphans -----------------------------------------------------
# no-op outside pr + agent-after-green (push-mode / human repos are untouched)
reset
out="$( SWARM_POLICY_LANDING=push SWARM_POLICY_MERGE_AUTHORITY=agent-after-green OPEN_PULLS=$tmp/open88.json landing_sweep_orphans )"
check "sweep is a no-op under push-mode" '[ -z "$out" ]'
out="$( SWARM_POLICY_LANDING=pr SWARM_POLICY_MERGE_AUTHORITY=human OPEN_PULLS=$tmp/open88.json landing_sweep_orphans )"
check "sweep is a no-op under MERGE_AUTHORITY=human" '[ -z "$out" ]'

# an issue that STILL carries a live claim (an in-flight worker) is left alone
reset
out="$( SWARM_POLICY_LANDING=pr SWARM_POLICY_MERGE_AUTHORITY=agent-after-green \
        OPEN_PULLS=$tmp/open88.json STATUS_JSON=$tmp/green.json \
        ISSUE_LABELS='[{"name":"agent-working"}]' landing_sweep_orphans )"
check "sweep SKIPS an issue with a live claim (no line emitted)" '[ -z "$out" ]'
check "sweep makes NO merge on a claimed issue" '! grep -q "^MERGED$" "$CALLS_LOG"'

# green + UNCLAIMED but NO gates-passed marker (the orphan whose worker was
# killed before close-report) -> NOT merged (#206). The sweep still emits a line
# so the caller knows work exists, but a bare green orphan is never auto-merged.
reset
out="$( SWARM_POLICY_LANDING=pr SWARM_POLICY_MERGE_AUTHORITY=agent-after-green \
        OPEN_PULLS=$tmp/open88.json STATUS_JSON=$tmp/green.json PR_COMMENTS=$tmp/unmarked.json \
        ISSUE_LABELS='[{"name":"ready-for-agent"}]' landing_sweep_orphans )"
check "sweep does NOT merge a green orphan lacking the gates-passed marker" '[ "$out" = "7 no-close-report" ]'
check "sweep makes NO merge POST on an unmarked orphan" '! grep -q "^MERGED$" "$CALLS_LOG"'

# green + UNCLAIMED + gates-passed marker -> merged (a verified PR whose merge was
# left for a later pass), with an audit comment naming the sweep
reset
out="$( SWARM_POLICY_LANDING=pr SWARM_POLICY_MERGE_AUTHORITY=agent-after-green \
        OPEN_PULLS=$tmp/open88.json STATUS_JSON=$tmp/green.json PR_COMMENTS=$tmp/marked.json \
        ISSUE_LABELS='[{"name":"ready-for-agent"}]' landing_sweep_orphans )"
check "sweep merges a green marked UNCLAIMED PR" '[ "$out" = "7 merged 88" ]'
check "sweep POSTs the merge to pulls/88/merge" 'grep -q "POST .*/pulls/88/merge" "$CALLS_LOG"'
check "sweep leaves an audit comment naming the sweep" 'grep -q "idle landing sweep (#114)" "$BODIES_LOG"'

# green + marked but DRIFTED (merge POST fails, PR no longer mergeable) -> close the PR so #N re-arms
reset
out="$( SWARM_POLICY_LANDING=pr SWARM_POLICY_MERGE_AUTHORITY=agent-after-green \
        OPEN_PULLS=$tmp/open88.json STATUS_JSON=$tmp/green.json PR_COMMENTS=$tmp/marked.json MERGE_CODE=405 PR_MERGEABLE=false \
        ISSUE_LABELS='[{"name":"ready-for-agent"}]' landing_sweep_orphans )"
check "sweep reports closed-drifted for a green-but-unmergeable PR" '[ "$out" = "7 closed-drifted 88" ]'
check "sweep PATCH-closes the drifted PR #88" 'grep -q "PR_CLOSED 88" "$CALLS_LOG"'
check "the drift-close comment names the re-arm" 'grep -q "re-arms for a fresh worker" "$BODIES_LOG"'

# a TRANSIENT merge failure (branch still mergeable) is NOT closed — retried next tick
reset
out="$( SWARM_POLICY_LANDING=pr SWARM_POLICY_MERGE_AUTHORITY=agent-after-green \
        OPEN_PULLS=$tmp/open88.json STATUS_JSON=$tmp/green.json PR_COMMENTS=$tmp/marked.json MERGE_CODE=500 PR_MERGEABLE=true \
        ISSUE_LABELS='[{"name":"ready-for-agent"}]' landing_sweep_orphans )"
check "a transient merge failure (still mergeable) is left as merge-failed" '[ "$out" = "7 merge-failed 88 500" ]'
check "no PR close on a transient merge failure" '! grep -q "PR_CLOSED" "$CALLS_LOG"'

# a PENDING unclaimed PR still emits a line — so the caller knows work exists and
# never reports no-ready-tasks while an unclaimed open agent PR is around
reset
out="$( SWARM_POLICY_LANDING=pr SWARM_POLICY_MERGE_AUTHORITY=agent-after-green \
        OPEN_PULLS=$tmp/open88.json STATUS_JSON=$tmp/pending.json \
        ISSUE_LABELS='[{"name":"ready-for-agent"}]' landing_sweep_orphans )"
check "sweep emits a line for a PENDING unclaimed PR (work still exists)" '[ "$out" = "7 pending" ]'
check "sweep makes no merge on a pending PR" '! grep -q "^MERGED$" "$CALLS_LOG"'

# ===========================================================================
# #207 — the push-mode rebase-conflict ladder (landing_push_main_with_rescue). A
# conflict-resolved HEAD must NEVER go straight to main: re-test on the pinned
# suite, route GREEN → a rescue PR, RED → a park; a limit/auth refusal defers
# quietly. push / rebase / claude / notify are all shimmed.
# ===========================================================================
# A drivable completion seam for the resolver: $REBASE_IN_PROGRESS says whether
# the headless claude actually finished the rebase.
landing_rebase_in_progress() { [ "${REBASE_IN_PROGRESS:-}" = 1 ]; }
clear207() { : > "$GIT_PUSHES"; : > "$CALLS_LOG"; : > "$BODIES_LOG"; : > "$NOTIFY_LOG"; : > "$CLAUDE_ARGV"; : > "$TIMEOUT_LOG"; }

# --- clean push: the first push to main succeeds -> lands, no rebase, no claude
clear207
rc=0; ( MAIN_PUSH_RC=0 landing_push_main_with_rescue coa ) >/dev/null 2>&1 || rc=$?
check "#207 clean push lands HEAD on main (rc 0)" '[ "$rc" = 0 ]'
check "#207 clean push pushes HEAD:main" 'grep -q "push origin HEAD:main" "$GIT_PUSHES"'
check "#207 clean push invokes no resolver, parks nothing, opens no PR" \
  '[ ! -s "$CLAUDE_ARGV" ] && ! grep -q "rescue-" "$GIT_PUSHES" && ! grep -q "^PR_CREATED$" "$CALLS_LOG"'

# --- #2119: the SHA-preserving-promote flag. run-swarm.sh's success-path #283
# reconcile may run ONLY when the promote was a clean fast-forward or a no-op
# (`git push origin HEAD:main` succeeded on the FIRST try, SHAs preserved) — a
# rebase landing rewrites the worker SHAs onto main, so a by-SHA reachability
# check would false-reopen genuinely-landed work. landing_push_main_with_rescue
# publishes that signal as LANDING_PROMOTE_CLEAN. Called OUTSIDE a subshell (the
# real callers are too) so the test reads the global it sets; the function owns
# the var — it clears a stale value on entry and sets 1 only on first-try success.
clear207
LANDING_PROMOTE_CLEAN=stale
MAIN_PUSH_RC=0 landing_push_main_with_rescue coa >/dev/null 2>&1 || true
check "#2119 a first-try push to main marks the promote SHA-preserving (LANDING_PROMOTE_CLEAN=1)" \
  '[ "$LANDING_PROMOTE_CLEAN" = 1 ]'

clear207
LANDING_PROMOTE_CLEAN=stale
MAIN_PUSH_RC=1 REBASE_RC=0 landing_push_main_with_rescue coa >/dev/null 2>&1 || true
check "#2119 a rebase landing clears LANDING_PROMOTE_CLEAN (reconcile must skip it)" \
  '[ -z "$LANDING_PROMOTE_CLEAN" ]'

# --- conflict -> PR: push-to-main fails, rebase conflicts, claude resolves, GREEN
clear207
rc=0; ( MAIN_PUSH_RC=1 REBASE_RC=1 REBASE_IN_PROGRESS=0 LANDING_TEST_CMD=true \
        OPEN_PULLS="$tmp/no-pulls.json" landing_push_main_with_rescue coa ) >/dev/null 2>&1 || rc=$?
check "#207 conflict+green opens a rescue PR" 'grep -q "^PR_CREATED$" "$CALLS_LOG"'
check "#207 conflict+green pushes the rescue branch with the hook bypassed (--no-verify, #400)" \
  'grep -q "push --no-verify origin HEAD:refs/heads/sandcastle/rescue-" "$GIT_PUSHES"'
check "#207 conflict+green NEVER pushes the conflict HEAD to main (only the initial failed attempt)" \
  '[ "$(grep -c "push origin HEAD:main" "$GIT_PUSHES")" = "1" ]'
check "#207 conflict+green's PR carries the #207 rescue title" 'grep -q "Rebase-conflict rescue" "$BODIES_LOG"'
check "#207 conflict+green notifies the PR route" 'grep -q "resolved → PR" "$NOTIFY_LOG"'
check "#207 conflict+green fails the land so main is untouched (rc 1)" '[ "$rc" = 1 ]'

# --- conflict + RED tests -> parked on rescue, paged, NOT pushed, NO PR
clear207
rc=0; ( MAIN_PUSH_RC=1 REBASE_RC=1 REBASE_IN_PROGRESS=0 LANDING_TEST_CMD=false \
        landing_push_main_with_rescue coa ) >/dev/null 2>&1 || rc=$?
check "#207 conflict+red parks on a rescue branch with the hook bypassed (--no-verify, #400)" \
  'grep -q "push --no-verify origin HEAD:refs/heads/sandcastle/rescue-" "$GIT_PUSHES"'
check "#207 conflict+red opens NO PR" '! grep -q "^PR_CREATED$" "$CALLS_LOG"'
check "#207 conflict+red never pushes the resolved HEAD to main" \
  '[ "$(grep -c "push origin HEAD:main" "$GIT_PUSHES")" = "1" ]'
check "#207 conflict+red pages a FAILED re-test" 'grep -q "FAILED its re-test" "$NOTIFY_LOG"'
check "#207 conflict+red fails the land (rc 1)" '[ "$rc" = 1 ]'

# --- #400: the resolved-conflict rescue park must NOT be stoppable by a LOCAL
# pre-push hook — it pushes with the hook bypassed (--no-verify), like its two
# sibling parks. With the hook bypassed a red suite / flake / hook fault on the
# resolved tree can never strand the resolved work. The conflict+green/red cases
# above already prove the park push carries --no-verify and the branch is created.
# When the park push GENUINELY fails, the alarm/reason must reflect the CLASSIFIED
# cause: "forge unreachable" + the unreachable reason ONLY for a transport fault.
#
# transport fatal on the rescue push -> the honest forge-unreachable reason/alarm.
clear207; SWARM_EXIT_REASON=""
MAIN_PUSH_RC=1 REBASE_RC=1 REBASE_IN_PROGRESS=0 LANDING_TEST_CMD=true \
  OPEN_PULLS="$tmp/no-pulls.json" RESCUE_PUSH_RC=1 \
  RESCUE_PUSH_STDERR="fatal: unable to access 'https://git.x/r': Could not resolve host: git.x" \
  landing_push_main_with_rescue coa >/dev/null 2>&1 || true
check "#400 resolved-park transport failure uses --no-verify for the rescue push" \
  'grep -q "push --no-verify origin HEAD:refs/heads/sandcastle/rescue-" "$GIT_PUSHES"'
check "#400 resolved-park transport failure sets the unreachable reason" \
  '[ "$SWARM_EXIT_REASON" = "rebase-resolved-rescue-unreachable" ]'
check "#400 resolved-park transport failure alarms the forge is unreachable (branch does NOT exist)" \
  'grep -q "forge is unreachable" "$NOTIFY_LOG" && grep -q "does NOT exist" "$NOTIFY_LOG"'
check "#400 resolved-park transport failure opens no PR (the push failed first)" \
  '! grep -q "^PR_CREATED$" "$CALLS_LOG"'

# a NON-transport park failure (a server rejection / generic refusal) must NOT be
# mislabelled "forge unreachable" -> a distinct honest reason + alarm.
clear207; SWARM_EXIT_REASON=""
MAIN_PUSH_RC=1 REBASE_RC=1 REBASE_IN_PROGRESS=0 LANDING_TEST_CMD=true \
  OPEN_PULLS="$tmp/no-pulls.json" RESCUE_PUSH_RC=1 \
  RESCUE_PUSH_STDERR="error: failed to push some refs to 'origin'" \
  landing_push_main_with_rescue coa >/dev/null 2>&1 || true
check "#400 resolved-park non-transport failure sets a distinct (not unreachable) reason" \
  '[ "$SWARM_EXIT_REASON" = "rebase-resolved-rescue-rejected" ]'
check "#400 resolved-park non-transport failure never claims the forge is unreachable" \
  '! grep -q "forge is unreachable" "$NOTIFY_LOG"'
check "#400 resolved-park non-transport failure denies a transport fault but still says the branch does NOT exist" \
  'grep -q "NOT a transport fault" "$NOTIFY_LOG" && grep -q "does NOT exist" "$NOTIFY_LOG"'

# --- limit refusal -> quiet DEFER, nothing pushed, no PR, no rescue branch
clear207
rc=0; ( MAIN_PUSH_RC=1 REBASE_RC=1 REBASE_IN_PROGRESS=1 \
        CLAUDE_REFUSAL="You've hit your weekly limit · resets Aug 1" \
        landing_push_main_with_rescue coa ) >/dev/null 2>&1 || rc=$?
check "#207 limit refusal pushes nothing to main beyond the initial attempt" \
  '[ "$(grep -c "push origin HEAD:main" "$GIT_PUSHES")" = "1" ]'
check "#207 limit refusal parks on NO rescue branch (defer, not a page)" '! grep -q "rescue-" "$GIT_PUSHES"'
check "#207 limit refusal opens no PR" '! grep -q "^PR_CREATED$" "$CALLS_LOG"'
check "#207 limit refusal defers quietly (hourglass, never a rotating_light page)" \
  'grep -q "deferred — Claude usage limit" "$NOTIFY_LOG" && ! grep -q "rotating_light" "$NOTIFY_LOG"'
check "#207 limit refusal fails the land (rc 1)" '[ "$rc" = 1 ]'

# --- no pinned test command -> cannot verify -> park, never land (fail closed)
clear207
rc=0; ( MAIN_PUSH_RC=1 REBASE_RC=1 REBASE_IN_PROGRESS=0 landing_push_main_with_rescue coa ) >/dev/null 2>&1 || rc=$?
check "#207 unset LANDING_TEST_CMD parks on a rescue branch (--no-verify, #400), never main (fail closed)" \
  'grep -q "push --no-verify origin HEAD:refs/heads/sandcastle/rescue-" "$GIT_PUSHES" && [ "$(grep -c "push origin HEAD:main" "$GIT_PUSHES")" = "1" ]'
check "#207 unset LANDING_TEST_CMD opens no PR" '! grep -q "^PR_CREATED$" "$CALLS_LOG"'

# --- resolver ran but could NOT finish the rebase (not a limit) -> honest park.
# #364: the resolver must have RUN (produced output) — an EMPTY log + rebase still
# mid-flight is now the could-not-START `unusable` signature (a defer), so a genuine
# "ran but gave up" case emits narration (CLAUDE_REFUSAL text that matches no limit/
# auth/usage signature) to stay a `failed` park, not a quiet defer.
clear207
rc=0; ( MAIN_PUSH_RC=1 REBASE_RC=1 REBASE_IN_PROGRESS=1 ANCESTOR_RC=1 \
        CLAUDE_REFUSAL="I attempted the merge but the conflict is beyond what I can reconcile." \
        landing_push_main_with_rescue coa ) >/dev/null 2>&1 || rc=$?
check "#207 resolver-failed falls through to the honest rescue park" \
  'grep -q "push --no-verify origin HEAD:refs/heads/sandcastle/rescue-" "$GIT_PUSHES"'
check "#207 resolver-failed opens no PR, never pushes the HEAD to main" \
  '! grep -q "^PR_CREATED$" "$CALLS_LOG" && [ "$(grep -c "push origin HEAD:main" "$GIT_PUSHES")" = "1" ]'
check "#207 resolver-failed fails the land (rc 1)" '[ "$rc" = 1 ]'

# --- #383: a FAILED resolve KEEPS the resolver's log in the run's evidence dir.
# Every path above rm -f'd the log, so all three policy-generators strands
# (2026-11-20) were undiagnosable — nobody could read WHY landing_resolve_classified
# gave up. On a `failed` resolve the log is preserved and the park alarm names where.
clear207
rm -rf "$tmp/evidence"
rc=0; ( MAIN_PUSH_RC=1 REBASE_RC=1 REBASE_IN_PROGRESS=1 ANCESTOR_RC=1 \
        LANDING_RESOLVE_LOG_DIR="$tmp/evidence" \
        CLAUDE_REFUSAL="I attempted the merge but the conflict is beyond what I can reconcile." \
        landing_push_main_with_rescue coa ) >/dev/null 2>&1 || rc=$?
check "#383 a failed resolve keeps the resolver log in the evidence dir" \
  '[ -n "$(ls "$tmp/evidence"/landing-resolve-* 2>/dev/null)" ]'
check "#383 the kept resolver log carries the resolver's output" \
  'grep -q "beyond what I can reconcile" "$tmp/evidence"/landing-resolve-* 2>/dev/null'
check "#383 the park alarm names where the resolver log was kept" \
  'grep -q "log is kept at" "$NOTIFY_LOG"'
check "#383 a kept-log failed resolve still parks on a rescue branch (unchanged)" \
  'grep -q "push --no-verify origin HEAD:refs/heads/sandcastle/rescue-" "$GIT_PUSHES"'

# A REFUSED resolve (usage limit / auth) is self-explaining — its log is still
# removed; ONLY the undiagnosable `failed` case is kept (#383).
clear207
rm -rf "$tmp/evidence"
rc=0; ( MAIN_PUSH_RC=1 REBASE_RC=1 REBASE_IN_PROGRESS=1 \
        LANDING_RESOLVE_LOG_DIR="$tmp/evidence" \
        CLAUDE_REFUSAL="You've hit your weekly limit · resets Aug 1" \
        landing_push_main_with_rescue coa ) >/dev/null 2>&1 || rc=$?
check "#383 a refused (limit) resolve keeps NO log (only a failed resolve is kept)" \
  '[ -z "$(ls "$tmp/evidence"/landing-resolve-* 2>/dev/null)" ]'

# --- the resolver's invocation: a bounded allowlist, NO --dangerously-skip-permissions
check "#207 resolver passes --allowedTools" 'grep -q -- "--allowedTools" "$CLAUDE_ARGV"'
check "#207 resolver passes --permission-mode acceptEdits" 'grep -q -- "--permission-mode acceptEdits" "$CLAUDE_ARGV"'
check "#207 resolver NEVER passes --dangerously-skip-permissions" \
  '! grep -q "dangerously-skip-permissions" "$CLAUDE_ARGV"'

# ===========================================================================
# #364 — the resolver's argv was broken on EVERY consumer: the prompt rode as a
# TRAILING positional after the VARIADIC --allowedTools, which swallowed it, so the
# CLI saw no prompt and exited in <1s — the #207 resolver NEVER ran once. And the
# argv usage-error was classified `failed`, so it PAGED a park instead of deferring.
# The old test (run-swarm-landing case 6) ran with NO claude on PATH, so it never
# exercised the argv at all (GOTCHAS #314's shape: green where written, dead where
# it matters). Here a stub claude PARSES ITS OWN ARGV the way the CLI does — a
# prompt after --allowedTools is swallowed → usage error, exit 1 — so the test reds
# if the prompt ever drifts back behind --allowedTools.
# ===========================================================================
# Stub claude: resolve ONLY when the prompt reaches it BEFORE --allowedTools.
cat > "$tmp/bin/claude" <<'SH'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "${CLAUDE_ARGV:-/dev/null}"
# #395: record the commit editor the resolver was handed in its ENVIRONMENT.
printf '%s\n' "${GIT_EDITOR-unset}" > "${CLAUDE_EDITOR_SEEN:-/dev/null}"
# emulate the variadic --allowedTools: a positional AFTER it is swallowed.
idx=0; allowed_idx=-1; prompt_idx=-1
for a in "$@"; do
  [ "$a" = "--allowedTools" ] && allowed_idx=$idx
  case "$a" in *"mid-rebase with conflicts"*) prompt_idx=$idx ;; esac
  idx=$((idx + 1))
done
if [ "$prompt_idx" -lt 0 ] || { [ "$allowed_idx" -ge 0 ] && [ "$prompt_idx" -gt "$allowed_idx" ]; }; then
  echo "Error: Input must be provided either through stdin or as a prompt argument when using --print" >&2
  exit 1
fi
: > "${RESOLVE_DONE:?}"   # a valid invocation advances the rebase to completion
exit 0
SH
chmod +x "$tmp/bin/claude"
export RESOLVE_DONE="$tmp/resolve-done"
export CLAUDE_EDITOR_SEEN="$tmp/claude-editor-seen"
# the real completion seam now reads whether the stub actually resolved — NOT an env
# knob — so only a correctly-delivered prompt can produce a `resolved` verdict.
landing_rebase_in_progress() { [ ! -e "${RESOLVE_DONE:-/nonexistent}" ]; }

# --- the fixed argv: prompt before --allowedTools -> the resolver RUNS and resolves
clear207; rm -f "$RESOLVE_DONE" "$CLAUDE_EDITOR_SEEN"
# (#395: GIT_EDITOR is UNSET for this run, so the editor the stub sees can only be
# the one the resolver's invocation sets — never one inherited from the test's caller.)
rc=0; ( unset GIT_EDITOR; MAIN_PUSH_RC=1 REBASE_RC=1 LANDING_TEST_CMD=true \
        OPEN_PULLS="$tmp/no-pulls.json" landing_push_main_with_rescue coa ) >/dev/null 2>&1 || rc=$?
check "#364 the prompt reaches claude BEFORE --allowedTools (not swallowed)" \
  'grep -q -- "-p .*mid-rebase with conflicts" "$CLAUDE_ARGV"'
check "#364 a valid invocation resolves the conflict (the resolver actually runs)" \
  '[ -e "$RESOLVE_DONE" ]'
check "#364 conflict+resolved+green routes to a rescue PR" 'grep -q "^PR_CREATED$" "$CALLS_LOG"'
check "#364 conflict+resolved never pushes the resolved HEAD to main" \
  '[ "$(grep -c "push origin HEAD:main" "$GIT_PUSHES")" = "1" ]'

# --- #395: the resolver was refused its OWN last command. The prompt asked for
# 'GIT_EDITOR=true git rebase --continue'; the allowlist grants `Bash(git rebase:*)`,
# and a command that starts with an environment assignment does not match it. So
# every conflict was merged, staged, and then left mid-rebase -> `failed` -> a park
# and a page. The editor is now silenced in the resolver's ENVIRONMENT and the
# prompt names only command shapes the allowlist matches as written. A stub cannot
# emulate the CLI's permission matcher, so these pin the two halves of the contract:
# what the resolver is handed, and what it is asked to type.
check "#395 the resolver runs with GIT_EDITOR=true in its environment" \
  '[ "$(cat "$CLAUDE_EDITOR_SEEN" 2>/dev/null)" = "true" ]'
check "#395 the prompt asks for NO environment-prefixed command" \
  '! grep -Eq "[A-Z_]+=[^ ]+ git " "$CLAUDE_ARGV"'
check "#395 the prompt asks for a plain git rebase --continue" \
  'grep -q "run .git rebase --continue." "$CLAUDE_ARGV"'
check "#395 the prompt tells the resolver to run each git command bare and alone" \
  'grep -q "BARE and ALONE" "$CLAUDE_ARGV"'
check "#395 the allowlist is NOT widened (still exactly the #207 verbs)" \
  '[ "$LANDING_RESOLVE_ALLOWED_TOOLS" = "Edit,Write,Bash(git add:*),Bash(git rebase:*),Bash(git status:*),Bash(git diff:*)" ]'
check "#395 every git command the prompt names is one the allowlist grants" \
  'for v in add status diff rebase; do case "$LANDING_RESOLVE_ALLOWED_TOOLS" in *"Bash(git $v:*)"*) ;; *) exit 1 ;; esac; done'

# --- #374: the resolver prompt describes the POST-#196/#287 STATUS.md shape.
# It used to tell the resolver to "keep both milestone-log entries" and "merge
# the one-line header" — neither of which exists since #196/#287 (the milestone
# log moved to docs/journal/; docs-budget-test asserts NO dated header line). A
# resolver told to merge a file that no longer looks like that, under a byte
# budget with ~2 bytes spare, parked and paged. The prompt now names the real
# surface (per-ticket rows, docs/journal/) and the budget it must stay under.
check "#374 the resolver prompt no longer names the removed STATUS.md milestone-log" \
  '! grep -qi "milestone-log\|milestone log" "$CLAUDE_ARGV"'
check "#374 the resolver prompt points STATUS.md history at the per-change journal" \
  'grep -qi "journal" "$CLAUDE_ARGV"'
check "#374 the resolver prompt tells it to stay under the byte budget" \
  'grep -qi "budget" "$CLAUDE_ARGV"'
# #47: the prompt must state the doctrine in its own words — NO vendor-excluded
# doc path (docs/**) in the live string, or it 404s in every consumer.
check "#374 the resolver prompt names no docs/ path (judgement-call-prompts #47)" \
  '! grep -q "docs/" "$CLAUDE_ARGV"'

# --- the OLD broken argv would be swallowed: prove the stub rejects it so a revert
#     to the trailing-positional order can never silently pass again.
clear207; rm -f "$RESOLVE_DONE"
"$tmp/bin/claude" -p --model m --permission-mode acceptEdits \
  --allowedTools Edit,Write "This git checkout is mid-rebase with conflicts. do it" >/dev/null 2>"$tmp/old-argv.err" && rc=0 || rc=$?
check "#364 the stub REJECTS a prompt that follows --allowedTools (the pre-fix bug)" \
  '[ "$rc" = 1 ] && [ ! -e "$RESOLVE_DONE" ]'
check "#364 a swallowed prompt emits the CLI's usage error" \
  'grep -q "Input must be provided" "$tmp/old-argv.err"'

# --- the unusable detector (pure, over a pre-written log): an argv/usage-error log
#     or a bad-model log reads UNUSABLE; an EMPTY log + rebase still mid-flight reads
#     unusable (silent death); a genuine narration stays NOT-unusable so the
#     classifier's `failed` default (park+page) holds (positive-only, #346 discipline).
#     Driven against landing_resolve_unusable directly — landing_resolve_classified
#     RE-RUNS the resolver and would overwrite the log we hand it.
landing_rebase_in_progress() { return 0; }   # rebase still mid-flight (nothing resolved)
usage_log="$tmp/usage.log"
printf 'Error: Input must be provided either through stdin or as a prompt argument when using --print\n' > "$usage_log"
check "#364 unusable: a usage-error log (the pre-fix argv bug) reads unusable" \
  'landing_resolve_unusable "$usage_log"'
bad_model_log="$tmp/badmodel.log"
printf 'error: Invalid model: claude-nope\n' > "$bad_model_log"
check "#364 unusable: a bad --model log reads unusable" \
  'landing_resolve_unusable "$bad_model_log"'
empty_log="$tmp/empty.log"; : > "$empty_log"
check "#364 unusable: an EMPTY log + rebase still mid-flight reads unusable (silent death)" \
  'landing_resolve_unusable "$empty_log"'
real_fail_log="$tmp/realfail.log"; printf 'I tried but the conflict is too tangled to resolve.\n' > "$real_fail_log"
check "#364 unusable: a genuine unresolved narration is NOT unusable (failed default preserved)" \
  '! landing_resolve_unusable "$real_fail_log"'
# and an empty log with the rebase ALREADY DONE is not unusable either (it resolved).
landing_rebase_in_progress() { return 1; }
check "#364 unusable: an empty log with the rebase complete is NOT unusable" \
  '! landing_resolve_unusable "$empty_log"'

# --- claude ABSENT -> unusable -> quiet DEFER (hourglass), never a rescue park/page.
# Keep $tmp/bin on PATH (the git + notify shims live there) but REMOVE the claude
# shim; /usr/bin:/bin carry no claude, so `command -v claude` fails (case 6's
# convention). The block-end below recreates the default claude shim.
rm -f "$tmp/bin/claude"
clear207; SWARM_EXIT_REASON=""; rc=0
( PATH="$tmp/bin:/usr/bin:/bin" MAIN_PUSH_RC=1 REBASE_RC=1 landing_push_main_with_rescue coa ) >/dev/null 2>&1 || rc=$?
# run again un-subshelled to read the reason the function set
clear207; SWARM_EXIT_REASON=""
PATH="$tmp/bin:/usr/bin:/bin" MAIN_PUSH_RC=1 REBASE_RC=1 landing_push_main_with_rescue coa >/dev/null 2>&1 || true
check "#364 claude absent fails the land (rc 1)" '[ "$rc" = 1 ]'
check "#364 claude absent defers quietly (resolver-unusable, NOT push-parked-on-rescue)" \
  '[ "$SWARM_EXIT_REASON" = "rebase-rescue-resolver-unusable" ]'
check "#364 claude absent parks NO rescue branch (defer, not a page)" \
  '! grep -q "rescue-" "$GIT_PUSHES"'
check "#364 claude absent opens no PR" '! grep -q "^PR_CREATED$" "$CALLS_LOG"'
check "#364 claude absent is a quiet defer (could-not-START), never a rotating_light page" \
  'grep -q "could not START" "$NOTIFY_LOG" && ! grep -q "rotating_light" "$NOTIFY_LOG"'

# restore the default claude shim + the env-knob completion seam for later cases.
cat > "$tmp/bin/claude" <<'SH'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "${CLAUDE_ARGV:-/dev/null}"
[ -n "${CLAUDE_REFUSAL:-}" ] && printf '%s\n' "$CLAUDE_REFUSAL"
exit 0
SH
chmod +x "$tmp/bin/claude"
landing_rebase_in_progress() { [ "${REBASE_IN_PROGRESS:-}" = 1 ]; }

# ===========================================================================
# #346 — a LOCAL pre-push hook refusal must NOT be alarmed as a transport fault
# (push-rescue-unreachable). landing_classify_push_failure tells the three cases
# apart from the captured push output; the hook case short-circuits the ladder,
# parks with --no-verify, and names the hook + its output. The forge is up.
# ===========================================================================
# --- the classifier (pure): transport fatals, server ref-rejections, hook refusal
check "#346 classify: a transport fatal reads transport" \
  '[ "$(landing_classify_push_failure "fatal: unable to access '\''https://git.x/r'\'': Could not resolve host: git.x")" = transport ]'
check "#346 classify: a connection refusal reads transport" \
  '[ "$(landing_classify_push_failure "ssh: connect to host git.x port 22: Connection refused
fatal: Could not read from remote repository.")" = transport ]'
check "#346 classify: a stale-main rejection reads rejected" \
  '[ "$(landing_classify_push_failure " ! [rejected]        HEAD -> main (fetch first)
error: failed to push some refs to '\''origin'\''")" = rejected ]'
check "#346 classify: a non-fast-forward reads rejected" \
  '[ "$(landing_classify_push_failure "error: failed to push some refs
hint: Updates were rejected because the tip of your current branch is behind")" = rejected ]'
check "#346 classify: a local hook refusal (no transport, no ref-reject) reads hook" \
  '[ "$(landing_classify_push_failure "✖ TypeScript gate failed (exit 3)
error: failed to push some refs to '\''origin'\''")" = hook ]'
check "#346 classify: empty/unknown output defaults to rejected (ladder preserved)" \
  '[ "$(landing_classify_push_failure "")" = rejected ]'

# --- hook refusal, forge up, park succeeds -> distinct reason + hook-named alarm
HOOK_ERR="✖ TypeScript gate failed (exit 3)
error: failed to push some refs to 'origin'"
clear207; SWARM_EXIT_REASON=""
rc=0; ( MAIN_PUSH_RC=1 MAIN_PUSH_STDERR="$HOOK_ERR" landing_push_main_with_rescue coa ) >/dev/null 2>&1 || rc=$?
# run again un-subshelled to read the reason the function set
clear207; SWARM_EXIT_REASON=""
MAIN_PUSH_RC=1 MAIN_PUSH_STDERR="$HOOK_ERR" landing_push_main_with_rescue coa >/dev/null 2>&1 || true
check "#346 hook refusal fails the land (rc 1)" '[ "$rc" = 1 ]'
check "#346 hook refusal sets the distinct reason (NOT push-rescue-unreachable)" \
  '[ "$SWARM_EXIT_REASON" = "push-refused-by-local-hook" ]'
check "#346 hook refusal runs NO rebase resolver (short-circuits the ladder)" '[ ! -s "$CLAUDE_ARGV" ]'
check "#346 hook refusal attempts only ONE push to main, then the rescue park" \
  '[ "$(grep -c "push origin HEAD:main" "$GIT_PUSHES")" = "1" ]'
check "#346 hook refusal parks on a rescue branch with the hook bypassed (--no-verify)" \
  'grep -q "push --no-verify origin HEAD:refs/heads/sandcastle/rescue-" "$GIT_PUSHES"'
check "#346 hook refusal names the LOCAL pre-push hook and denies a transport fault" \
  'grep -q "LOCAL pre-push hook" "$NOTIFY_LOG" && grep -q "forge was reachable" "$NOTIFY_LOG"'
check "#346 hook refusal surfaces the hook's own output in the alarm" \
  'grep -q "TypeScript gate failed" "$NOTIFY_LOG"'
check "#346 hook refusal never claims the forge is unreachable" \
  '! grep -q "forge is unreachable" "$NOTIFY_LOG"'

# --- hook refusal, forge up, but the park push itself fails -> no false branch claim
clear207; SWARM_EXIT_REASON=""
MAIN_PUSH_RC=1 MAIN_PUSH_STDERR="$HOOK_ERR" RESCUE_PUSH_RC=1 \
  landing_push_main_with_rescue coa >/dev/null 2>&1 || true
check "#346 hook refusal + failed park sets the rescue-unreachable-flavoured reason" \
  '[ "$SWARM_EXIT_REASON" = "push-refused-by-local-hook-rescue-unreachable" ]'
check "#346 hook refusal + failed park asserts the commits are in the workdir, not a branch" \
  'grep -q "ONLY in the runner workdir" "$NOTIFY_LOG" && ! grep -q "parked on .sandcastle/rescue" "$NOTIFY_LOG"'

# --- a GENUINE transport failure is unchanged: it still reaches the transport
#     ladder (never the hook short-circuit). Forge down, nothing stale, park down.
clear207; SWARM_EXIT_REASON=""
MAIN_PUSH_RC=1 MAIN_PUSH_STDERR="fatal: unable to access 'https://git.x/r': Could not resolve host: git.x" \
  REBASE_RC=0 ANCESTOR_RC=1 RESCUE_PUSH_RC=1 \
  landing_push_main_with_rescue coa >/dev/null 2>&1 || true
check "#346 a transport failure still reaches the transport reason (push-rescue-unreachable), never the hook reason" \
  '[ "$SWARM_EXIT_REASON" = "push-rescue-unreachable" ]'

# ===========================================================================
# #193 — the push-mode HOST-LAND boundary. The worker pushes a per-run worker
# branch; the HOST promotes it to main ONLY after verify. When verify flagged a
# protected-path breach (VERIFY_PP_VIOLATION=1), the land seam must NOT push main
# — it parks HEAD on a rescue branch and reds the run. git/push/notify shimmed.
# landing_stage calls verdict_stage (verdict-lib is NOT sourced here); no-op it.
# ===========================================================================
verdict_stage() { :; }
clear207; SWARM_EXIT_REASON=""; rc=0
VERIFY_PP_VIOLATION=1 SWARM_POLICY_LANDING=push landing_stage coa '[{"number":7}]' start >/dev/null 2>&1 || rc=$?
check "#193 breach: the land seam fails the run (rc 1)" '[ "$rc" = 1 ]'
check "#193 breach: NOTHING is pushed to main" '! grep -q "push origin HEAD:main" "$GIT_PUSHES"'
check "#193 breach: the worker's commits are PARKED on a rescue branch (never lost)" \
  'grep -q "push origin HEAD:refs/heads/sandcastle/rescue-" "$GIT_PUSHES"'
check "#193 breach: the exit reason names the protected-path violation" \
  '[ "$SWARM_EXIT_REASON" = "protected-path-violation" ]'
check "#193 breach: the refusal alarms so a human triages" 'grep -q "did NOT land" "$NOTIFY_LOG"'
# no breach flagged -> the guard is transparent (a clean push-mode land proceeds)
clear207; SWARM_EXIT_REASON=""
VERIFY_PP_VIOLATION="" SWARM_POLICY_LANDING=push MAIN_PUSH_RC=0 \
  landing_stage coa '[{"number":7}]' start >/dev/null 2>&1 || true
check "#193 no breach: the land seam pushes HEAD to main as usual" \
  'grep -q "push origin HEAD:main" "$GIT_PUSHES"'
check "#193 no breach: no rescue branch is parked on a clean land" \
  '! grep -q "refs/heads/sandcastle/rescue-" "$GIT_PUSHES"'

# ===========================================================================
# #347 — a push run with NO commits of its own must NEVER push to main. Two runs
# sharing one workdir (the shared checkout) left a run whose worker committed
# nothing with a SIBLING run's commit on HEAD, which it then pushed — landing
# another run's work under its own name. start_sha..HEAD empty (AHEAD=0) is the
# provable "nothing of ours" signal: the land seam refuses the push, cleanly.
# ===========================================================================
clear207; SWARM_EXIT_REASON=""; rc=0
VERIFY_PP_VIOLATION="" SWARM_POLICY_LANDING=push AHEAD=0 \
  landing_stage coa '[{"number":7}]' start >/dev/null 2>&1 || rc=$?
check "#347 no-own-commits: the push run does NOT push main" \
  '! grep -q "push origin HEAD:main" "$GIT_PUSHES"'
check "#347 no-own-commits: nothing is parked on a rescue branch either (nothing to land)" \
  '! grep -q "refs/heads/sandcastle/rescue-" "$GIT_PUSHES"'
check "#347 no-own-commits: the land seam returns clean (a no-op, not a red)" '[ "$rc" = 0 ]'
# control: a push run WITH its own commits (AHEAD=1, the shim default) still lands.
clear207; SWARM_EXIT_REASON=""
VERIFY_PP_VIOLATION="" SWARM_POLICY_LANDING=push MAIN_PUSH_RC=0 AHEAD=1 \
  landing_stage coa '[{"number":7}]' start >/dev/null 2>&1 || true
check "#347 control: a push run WITH its own commits still pushes main" \
  'grep -q "push origin HEAD:main" "$GIT_PUSHES"'

# --- #2119: the land-SUCCESS reconcile. A first-try promote can be a NO-OP
# "Everything up-to-date" (the worker commit never reached the runner HEAD): the
# push returns 0, landing_stage returns 0, main never advanced, and the two
# failure-path reconciles in run-swarm.sh never run. landing_stage must re-run
# the #283 reconcile on that success path, gated on the SHA-preserving
# LANDING_PROMOTE_CLEAN flag, reading the exported EXECUTE_ATTEMPTS_FILE.
# LABELS_JSON carries ready-for-session so the reopen can re-queue the issue.
s2119_setup() {
  clear207; SWARM_EXIT_REASON=""
  export LABELS_JSON='[{"id":48,"name":"agent-blocked"},{"id":70,"name":"ready-for-session"}]'
  export EXECUTE_ATTEMPTS_FILE="$tmp/s2119-attempts.log"
  printf 'SANDCASTLE_ATTEMPT issue=7 outcome=success commits=deadbee\n' > "$EXECUTE_ATTEMPTS_FILE"
}

# stranded: a clean no-op promote (MAIN_PUSH_RC=0 sets the flag) + commits NOT on
# main (ANCESTOR_RC=1) + the issue reads closed -> landing_stage reopens it.
s2119_setup
VERIFY_PP_VIOLATION="" SWARM_POLICY_LANDING=push MAIN_PUSH_RC=0 ANCESTOR_RC=1 ISSUE_STATE=closed \
  landing_stage coa '[{"number":7}]' start >/dev/null 2>&1 || true
check "#2119 a no-op promote on the SUCCESS path reopens the stranded close (PATCH /issues/7)" \
  'grep -qE "PATCH .*/issues/7$" "$CALLS_LOG"'
check "#2119 the success-path reopen names the stranded commit" 'grep -q "deadbee" "$BODIES_LOG"'

# landed: the SAME success path but the commits ARE on main (ANCESTOR_RC=0) ->
# a clean fast-forward genuinely landed, so nothing is reopened (no false green).
s2119_setup
VERIFY_PP_VIOLATION="" SWARM_POLICY_LANDING=push MAIN_PUSH_RC=0 ANCESTOR_RC=0 ISSUE_STATE=closed \
  landing_stage coa '[{"number":7}]' start >/dev/null 2>&1 || true
check "#2119 a land whose commits ARE on main is NOT reopened on the success path" \
  '! grep -qE "PATCH .*/issues/7$" "$CALLS_LOG"'

# pr mode: landing_stage returns 0 via the PR path and never sets the flag, so
# the success-path reconcile is skipped even with a stranded attempt line.
s2119_setup
SWARM_POLICY_LANDING=pr ANCESTOR_RC=1 ISSUE_STATE=closed \
  landing_stage coa '[{"number":7}]' start >/dev/null 2>&1 || true
check "#2119 pr mode never runs the success-path reconcile (flag unset)" \
  '! grep -qE "PATCH .*/issues/7$" "$CALLS_LOG"'
# --- #391: the #347 no-own-commits exit must run the SAME reconcile. A shared
# checkout reset to origin/main between adoption and the land leaves HEAD at the
# run's base: start_sha..HEAD is empty, the #347 guard returns 0 — and it returned
# BEFORE the #2119 reconcile, so a ticket close-report closed against the worker
# branch stayed `closed, success` with its commit on no branch but the worker's.
s2119_setup
VERIFY_PP_VIOLATION="" SWARM_POLICY_LANDING=push AHEAD=0 ANCESTOR_RC=1 ISSUE_STATE=closed \
  landing_stage coa '[{"number":7}]' start >/dev/null 2>&1 || true
check "#391 a no-own-commits land reopens the close its run left stranded (PATCH /issues/7)" \
  'grep -qE "PATCH .*/issues/7$" "$CALLS_LOG"'
check "#391 the no-own-commits reconcile still pushes nothing to main" \
  '! grep -q "push origin HEAD:main" "$GIT_PUSHES"'
# nothing stranded (the worker closed nothing): the same exit stays a silent no-op.
s2119_setup; : > "$EXECUTE_ATTEMPTS_FILE"
VERIFY_PP_VIOLATION="" SWARM_POLICY_LANDING=push AHEAD=0 ANCESTOR_RC=1 ISSUE_STATE=closed \
  landing_stage coa '[{"number":7}]' start >/dev/null 2>&1 || true
check "#391 a no-own-commits land with no closes reopens nothing" \
  '! grep -qE "PATCH .*/issues/" "$CALLS_LOG"'
# --- #393: a REBASED land that pushed nothing. The #2119 reconcile runs only for
# a first-try (SHA-preserving) promote, so a land that went through the rebase
# ladder was never checked at all. When the checkout is reset under the push
# (a peer's `reset --hard origin/main` during the minutes-long pre-push gate),
# git pushes whatever HEAD is by then — nothing — and still exits 0: the run read
# "completed" and #137 stayed closed with its commit on the worker branch only
# (2026-11-28). The ladder now records the SHA it meant to push; if that SHA is
# not on origin/main after a "successful" push, the closes are reopened.
s2119_setup
VERIFY_PP_VIOLATION="" SWARM_POLICY_LANDING=push MAIN_PUSH_RC_SEQ="1 0" REBASE_RC=0 ANCESTOR_RC=1 ISSUE_STATE=closed \
  landing_stage coa '[{"number":7}]' start >/dev/null 2>&1 || true
check "#393 a rebased land whose push moved nothing reopens the stranded close (PATCH /issues/7)" \
  'grep -qE "PATCH .*/issues/7$" "$CALLS_LOG"'
check "#393 the reopen says the rebased promote did not advance main" \
  'grep -q "rebased promote did not advance main" "$BODIES_LOG"'
# #403: the rebase-retry ladder's `git fetch origin main` is BOUNDED — it ran
# through git_net, so a fetch wedged in connect/TLS/credential-helper can no
# longer hold the slot for the whole run limit (the hang class #401 bounded).
check "#393/#403 the rebase-retry ladder's fetch origin main goes through git_net (bounded)" \
  'grep -q "git fetch origin main" "$TIMEOUT_LOG"'
# the ordinary rebased land: the pushed SHA IS on main -> nothing is reopened,
# though the worker's ORIGINAL sha (rewritten by the rebase) is on no branch.
s2119_setup
VERIFY_PP_VIOLATION="" SWARM_POLICY_LANDING=push MAIN_PUSH_RC_SEQ="1 0" REBASE_RC=0 ANCESTOR_RC=0 ISSUE_STATE=closed \
  landing_stage coa '[{"number":7}]' start >/dev/null 2>&1 || true
check "#393 a rebased land that DID reach main reopens nothing" \
  '! grep -qE "PATCH .*/issues/" "$CALLS_LOG"'
unset EXECUTE_ATTEMPTS_FILE
export LABELS_JSON='[{"id":48,"name":"agent-blocked"}]'

# ===========================================================================
# #283 — the false-green reconcile. A push-mode close-report closes its issue
# against the PUSHED worker branch INSIDE the sandbox, before the HOST lands main.
# When the host's land rolls back (a protected-path breach, a push that parked),
# main never carries the commits yet the issue reads `closed` with a success
# comment. landing_reopen_stranded_closes must REOPEN only the genuinely stranded
# close (commits NOT on main) and only while it still reads `closed`. git/curl
# shimmed; merge-base --is-ancestor exits ANCESTOR_RC (default 1 = NOT on main).
# ===========================================================================
reopen_setup() { # reopen_setup — a fresh attempts file + the ready-for-session/landing-pending labels on the tracker
  reset
  export LABELS_JSON='[{"id":48,"name":"agent-blocked"},{"id":70,"name":"ready-for-session"},{"id":71,"name":"landing-pending"},{"id":73,"name":"ready-for-human"}]'
  ATTEMPTS="$tmp/attempts.log"
}

# stranded: commits NOT on main (ANCESTOR_RC=1) AND the issue reads closed ->
# reopen (PATCH state:open), relabel ready-for-session, comment, echo "<N> reopened".
reopen_setup
printf 'SANDCASTLE_ATTEMPT issue=444 outcome=success commits=deadbee\n' > "$ATTEMPTS"
out="$(ISSUE_STATE=closed ANCESTOR_RC=1 SWARM_EXIT_REASON=protected-path-violation \
  landing_reopen_stranded_closes "$ATTEMPTS" coa origin/main 2>/dev/null)"
check "#283 stranded close reopens its issue (PATCH state:open)" \
  'grep -qE "PATCH .*/issues/444$" "$CALLS_LOG"'
check "#283 the reopen PATCH body carries state:open" \
  'grep -q "\"state\":\"open\"" "$BODIES_LOG"'
check "#283 the reopened issue is relabelled ready-for-session" \
  'grep -q "^LABELED$" "$CALLS_LOG" && grep -q "\"labels\":\[70\]" "$BODIES_LOG"'
check "#283 the reopen comment names the false-green seam and the stranded commit" \
  'grep -q "did NOT land" "$BODIES_LOG" && grep -q "deadbee" "$BODIES_LOG"'
check "#283 the reconcile echoes the reopened issue" '[ "$out" = "444 reopened" ]'
# #382: a reopened stranded close drops the landing-pending marker (id 71) BEFORE
# re-labelling, so the reopened ticket is immediately pickable (its name no longer
# makes the landing-mode resolver skip it, and list-ready-tasks stops counting it
# as a still-unmet dependency).
check "#382 a reopened stranded close drops landing-pending (DELETE label 71)" \
  'grep -qE "DELETE .*/issues/444/labels/71$" "$CALLS_LOG"'
# #283/#399 the default (protected-path) reason does NOT relabel ready-for-human —
# only the rebase-resolved-to-pr reason diverts out of the session lane.
check "#399 a default-reason stranded close is NOT relabelled ready-for-human" \
  '! grep -q "\"labels\":\[73\]" "$BODIES_LOG"'

# #399 a rebase-resolved-to-pr land has TWO owners for the same work — the rescue
# PR and this reopened ticket. The ticket must still reopen (so the work is never
# lost if the PR is abandoned) but must NOT re-enter a swarm/session lane, or a
# session rebuilds and lands it on main before the PR is read. Reopen to
# ready-for-human (id 73), never ready-for-session (70), and link the PR.
reopen_setup
printf 'SANDCASTLE_ATTEMPT issue=444 outcome=success commits=deadbee\n' > "$ATTEMPTS"
out="$(ISSUE_STATE=closed ANCESTOR_RC=1 SWARM_EXIT_REASON=rebase-resolved-to-pr \
  LANDING_RESCUE_PR_NUMBER=101 LANDING_RESCUE_BRANCH=sandcastle/rescue-x \
  landing_reopen_stranded_closes "$ATTEMPTS" coa origin/main 2>/dev/null)"
check "#399 a rebase-resolved-to-pr stranded close still reopens its issue" \
  'grep -qE "PATCH .*/issues/444$" "$CALLS_LOG" && grep -q "\"state\":\"open\"" "$BODIES_LOG"'
check "#399 the reopen is relabelled ready-for-human (id 73), never ready-for-session (70)" \
  'grep -q "\"labels\":\[73\]" "$BODIES_LOG" && ! grep -q "\"labels\":\[70\]" "$BODIES_LOG"'
check "#399 the reopen comment references the rescue PR number" \
  'grep -q "rescue PR #101" "$BODIES_LOG"'
check "#399 the reopen comment points a human at reviewing/merging it, not re-queuing a lane" \
  'grep -q "ready-for-human" "$BODIES_LOG" && grep -q "closed unmerged, re-queue" "$BODIES_LOG"'
check "#399 the reconcile still echoes the reopened issue" '[ "$out" = "444 reopened" ]'

# #399 the PR number degrades to the rescue branch name when the number is absent
# (a best-effort surface — a missing PR reference never aborts the reconcile).
reopen_setup
printf 'SANDCASTLE_ATTEMPT issue=444 outcome=success commits=deadbee\n' > "$ATTEMPTS"
ISSUE_STATE=closed ANCESTOR_RC=1 SWARM_EXIT_REASON=rebase-resolved-to-pr \
  LANDING_RESCUE_PR_NUMBER='' LANDING_RESCUE_BRANCH=sandcastle/rescue-x \
  landing_reopen_stranded_closes "$ATTEMPTS" coa origin/main >/dev/null 2>&1
check "#399 a missing PR number degrades the comment to the rescue branch name" \
  'grep -q "rescue branch .sandcastle/rescue-x" "$BODIES_LOG" && grep -q "\"labels\":\[73\]" "$BODIES_LOG"'

# --- #366: the reopen drops THIS run's own swarm claim. The run doing the
# reconcile is the run that posted the claim, and it is over; left behind, the
# claim outranks every session-runner for the claim TTL (dev-factory #359 sat
# ready-for-session, unclaimable, for 2h05m). Only an exact run= match on a SWARM
# claim goes: a peer run, a session claim with the same number (its run= is a
# pid), a longer number with the same prefix, and prose that quotes a claim stay.
cat > "$tmp/claims.json" <<'JSON'
[{"id":9001,"body":"swarm-claim host=mac run=28842\n(automated multi-host claim — lowest live claim id works this ticket)"},
 {"id":9002,"body":"swarm-claim host=elite run=28843\n(automated multi-host claim)"},
 {"id":9003,"body":"swarm-claim host=ws run=28842 session-ttl=7500\n(automated multi-host claim)"},
 {"id":9004,"body":"a note quoting swarm-claim host=mac run=28842"},
 {"id":9005,"body":"swarm-claim host=mac run=288421\n(automated multi-host claim)"}]
JSON
reopen_setup
printf 'SANDCASTLE_ATTEMPT issue=444 outcome=success commits=deadbee\n' > "$ATTEMPTS"
PR_COMMENTS="$tmp/claims.json" SWARM_RUN_ID=28842 ISSUE_STATE=closed ANCESTOR_RC=1 \
  landing_reopen_stranded_closes "$ATTEMPTS" coa origin/main >/dev/null 2>&1
check "#366 a reopened stranded close has this run's swarm claim deleted" \
  'grep -qE "^DELETE .*/issues/comments/9001$" "$CALLS_LOG"'
check "#366 a peer run's claim is left alone" \
  '! grep -qE "^DELETE .*/issues/comments/9002$" "$CALLS_LOG"'
check "#366 a session claim with the same number is left alone (its run= is a pid)" \
  '! grep -qE "^DELETE .*/issues/comments/9003$" "$CALLS_LOG"'
check "#366 prose quoting a claim, and a longer run number, are left alone" \
  '! grep -qE "^DELETE .*/issues/comments/900[45]$" "$CALLS_LOG"'
check "#366 exactly one comment is deleted" \
  '[ "$(grep -cE "^DELETE .*/issues/comments/" "$CALLS_LOG")" = 1 ]'

# no run id (unset or 0) -> the reopen still happens, nothing is deleted.
for rid in "" 0; do
  reopen_setup
  printf 'SANDCASTLE_ATTEMPT issue=444 outcome=success commits=deadbee\n' > "$ATTEMPTS"
  PR_COMMENTS="$tmp/claims.json" SWARM_RUN_ID="$rid" ISSUE_STATE=closed ANCESTOR_RC=1 \
    landing_reopen_stranded_closes "$ATTEMPTS" coa origin/main >/dev/null 2>&1
  check "#366 with run id '$rid' the reopen happens and no claim is deleted" \
    'grep -qE "PATCH .*/issues/444$" "$CALLS_LOG" && ! grep -qE "^DELETE .*/issues/comments/" "$CALLS_LOG"'
done

# a close that DID land is not reopened, so its claim is not touched either.
reopen_setup
printf 'SANDCASTLE_ATTEMPT issue=444 outcome=success commits=deadbee\n' > "$ATTEMPTS"
PR_COMMENTS="$tmp/claims.json" SWARM_RUN_ID=28842 ISSUE_STATE=closed ANCESTOR_RC=0 \
  landing_reopen_stranded_closes "$ATTEMPTS" coa origin/main >/dev/null 2>&1
check "#366 a close that landed keeps its claim (nothing reopened, nothing deleted)" \
  '! grep -qE "^DELETE .*/issues/comments/" "$CALLS_LOG"'

# landed: the SAME closed issue but its commits ARE on main (ANCESTOR_RC=0) ->
# the close genuinely landed, so it is LEFT closed (no reopen, no echo).
reopen_setup
printf 'SANDCASTLE_ATTEMPT issue=444 outcome=success commits=deadbee\n' > "$ATTEMPTS"
out="$(ISSUE_STATE=closed ANCESTOR_RC=0 landing_reopen_stranded_closes "$ATTEMPTS" coa origin/main 2>/dev/null)"
check "#283 a close whose commits landed on main is NOT reopened" \
  '! grep -qE "PATCH .*/issues/444$" "$CALLS_LOG" && [ -z "$out" ]'

# already open: stranded commits but the issue is not closed -> never re-PATCH.
reopen_setup
printf 'SANDCASTLE_ATTEMPT issue=444 outcome=success commits=deadbee\n' > "$ATTEMPTS"
out="$(ISSUE_STATE=open ANCESTOR_RC=1 landing_reopen_stranded_closes "$ATTEMPTS" coa origin/main 2>/dev/null)"
check "#283 an already-open issue is left untouched" \
  '! grep -qE "PATCH .*/issues/444$" "$CALLS_LOG" && [ -z "$out" ]'

# a non-success attempt (refused/parked) is never reopened.
reopen_setup
printf 'SANDCASTLE_ATTEMPT issue=444 outcome=refused commits=deadbee\n' > "$ATTEMPTS"
out="$(ISSUE_STATE=closed ANCESTOR_RC=1 landing_reopen_stranded_closes "$ATTEMPTS" coa origin/main 2>/dev/null)"
check "#283 a non-success attempt line is ignored" \
  '! grep -qE "PATCH .*/issues/444$" "$CALLS_LOG" && [ -z "$out" ]'

# an absent/empty attempts file -> a clean no-op, rc 0.
reset; rc=0
landing_reopen_stranded_closes "$tmp/does-not-exist" coa origin/main >/dev/null 2>&1 || rc=$?
check "#283 an absent attempts file is a clean no-op (rc 0)" '[ "$rc" = 0 ]'

# --- #372: a re-worked ALREADY-LANDED ticket is NOT reopened. Its success close
# records a commit that is not on main (ANCESTOR_RC=1) yet carries nothing new —
# the fix is already byte-identical on main under a different SHA, so the "land"
# was a correct no-op. Two shapes of this no-op, each a distinct guard:
#   (a) the claimed commit no longer EXISTS as an object (CATFILE_RC=1) — it was
#       never a real tip on a surviving branch, so it cannot be stranded;
#   (b) the claimed commit exists but its diff vs main is EMPTY (DIFF_QUIET_RC=0)
#       — its tree is byte-identical to main, nothing to strand.
# Both must skip the reopen and echo nothing, while the genuinely-stranded default
# (CATFILE_RC=0 + DIFF_QUIET_RC=1, asserted above) still reopens.
reopen_setup
printf 'SANDCASTLE_ATTEMPT issue=444 outcome=success commits=354f9df\n' > "$ATTEMPTS"
out="$(ISSUE_STATE=closed ANCESTOR_RC=1 CATFILE_RC=1 \
  landing_reopen_stranded_closes "$ATTEMPTS" coa origin/main 2>/dev/null)"
check "#372 a close whose claimed commit no longer exists is NOT reopened" \
  '! grep -qE "PATCH .*/issues/444$" "$CALLS_LOG" && [ -z "$out" ]'

reopen_setup
printf 'SANDCASTLE_ATTEMPT issue=444 outcome=success commits=354f9df\n' > "$ATTEMPTS"
out="$(ISSUE_STATE=closed ANCESTOR_RC=1 CATFILE_RC=0 DIFF_QUIET_RC=0 \
  landing_reopen_stranded_closes "$ATTEMPTS" coa origin/main 2>/dev/null)"
check "#372 a close whose commit has an empty diff vs main is NOT reopened" \
  '! grep -qE "PATCH .*/issues/444$" "$CALLS_LOG" && [ -z "$out" ]'

# the genuinely-stranded default (commit exists + real diff vs main) must STILL
# reopen under the #372 guards — the guards only ADD skip branches, never remove
# a real stranded reopen (#372 acceptance: existing #283 behaviour unchanged).
reopen_setup
printf 'SANDCASTLE_ATTEMPT issue=444 outcome=success commits=realone\n' > "$ATTEMPTS"
out="$(ISSUE_STATE=closed ANCESTOR_RC=1 CATFILE_RC=0 DIFF_QUIET_RC=1 \
  landing_reopen_stranded_closes "$ATTEMPTS" coa origin/main 2>/dev/null)"
check "#372 a genuinely stranded close (exists + real diff) still reopens" \
  'grep -qE "PATCH .*/issues/444$" "$CALLS_LOG" && [ "$out" = "444 reopened" ]'

# ===========================================================================
# #359 — the SUCCESS-path promote. landing_promote_landed is the inverse of the
# #283 reopen: for a close that genuinely landed it clears the landing-pending mark
# (gap A) and re-arms the agent-blocked dependants the ticket was blocking whose
# every OTHER blocker is now met (gap B). #382: gap A keys on the ISSUE STATE (a
# success close STILL reading `closed` here landed, whatever its SHAs) — NOT on the
# by-SHA ancestry test, which a rebase land defeats; gap B stays on the by-SHA
# landed guard (ANCESTOR_RC=0). git/curl shimmed: merge-base --is-ancestor exits
# ANCESTOR_RC; the issue's state is $ISSUE_STATE; the dependant set comes from
# BLOCKS_JSON (/blocks) and each dependant's own blockers from DEPS_JSON.
# ===========================================================================
promote_setup() {
  reset
  export LABELS_JSON='[{"id":48,"name":"agent-blocked"},{"id":70,"name":"ready-for-session"},{"id":71,"name":"landing-pending"},{"id":72,"name":"ready-for-agent"}]'
  export ISSUE_STATE=closed   # a just-landed ticket reads closed; the reopen guard overrides inline
  PATTEMPTS="$tmp/promote-attempts.log"
  printf 'SANDCASTLE_ATTEMPT issue=7 outcome=success commits=deadbee\n' > "$PATTEMPTS"
  unset BLOCKS_JSON DEPS_JSON
}
printf '%s\n' '[]' > "$tmp/blocks-none.json"
printf '%s\n' '[{"number":52,"state":"open","labels":[{"name":"agent-blocked"}]}]' > "$tmp/blocks-52.json"
printf '%s\n' '[{"number":53,"state":"open","labels":[{"name":"ready-for-human"}]}]' > "$tmp/blocks-53.json"
printf '%s\n' '[{"number":7,"state":"closed","labels":[]}]' > "$tmp/deps-met.json"
printf '%s\n' '[{"number":7,"state":"closed","labels":[]},{"number":60,"state":"open","labels":[]}]' > "$tmp/deps-unmet.json"

# gap A: a landed close that is STILL closed clears its landing-pending mark — on a
# SHA-preserving (fast-forward) land, where the claimed commits ARE on main.
promote_setup
BLOCKS_JSON="$tmp/blocks-none.json" ANCESTOR_RC=0 \
  landing_promote_landed "$PATTEMPTS" coa origin/main >/dev/null 2>&1 || true
check "#359 gap A: a landed close clears its landing-pending mark (DELETE label 71)" \
  'grep -qE "DELETE .*/issues/7/labels/71$" "$CALLS_LOG"'

# #382 the fix: a REBASE land clears it too. The host rewrote the worker's SHAs onto
# main, so the claimed commit reads as NOT an ancestor (ANCESTOR_RC=1) — the old
# by-SHA gate left the mark on for ever, stalling the queue. The close still reads
# `closed`, so gap A now clears it.
promote_setup
BLOCKS_JSON="$tmp/blocks-none.json" ANCESTOR_RC=1 \
  landing_promote_landed "$PATTEMPTS" coa origin/main >/dev/null 2>&1 || true
check "#382 gap A: a REBASE-landed close (commits not reachable by SHA) still clears landing-pending" \
  'grep -qE "DELETE .*/issues/7/labels/71$" "$CALLS_LOG"'

# gap A guard: a success close the #283 reconcile already REOPENED (reads `open`)
# clears nothing here — the reopen path (#382 item B) owns the mark there, so the
# two never both act on one close.
promote_setup
BLOCKS_JSON="$tmp/blocks-none.json" ANCESTOR_RC=0 ISSUE_STATE=open \
  landing_promote_landed "$PATTEMPTS" coa origin/main >/dev/null 2>&1 || true
check "#382 gap A: a success close that was reopened (reads open) clears no landing-pending" \
  '! grep -qE "DELETE .*/issues/7/labels/71$" "$CALLS_LOG"'

# gap B: an agent-blocked dependant (#52) whose only blocker is the just-landed
# #7 (now closed and clear) is re-armed agent-blocked -> ready-for-agent.
promote_setup
out359="$(BLOCKS_JSON="$tmp/blocks-52.json" DEPS_JSON="$tmp/deps-met.json" ANCESTOR_RC=0 \
  landing_promote_landed "$PATTEMPTS" coa origin/main 2>/dev/null)"
check "#359 gap B: the agent-blocked dependant drops agent-blocked (DELETE label 48)" \
  'grep -qE "DELETE .*/issues/52/labels/48$" "$CALLS_LOG"'
check "#359 gap B: the dependant is re-armed ready-for-agent (POST labels [72])" \
  'grep -q "\"labels\":\[72\]" "$BODIES_LOG"'
check "#359 gap B: the re-arm comment names the landed dependency" \
  'grep -q "the dependency #7 has landed" "$BODIES_LOG"'
check "#359 gap B: landing_promote_landed echoes the re-armed dependant" \
  'printf "%s" "$out359" | grep -q "re-armed #52"'

# gap B negative: a dependant with ANOTHER still-open blocker (#60) is left blocked.
promote_setup
BLOCKS_JSON="$tmp/blocks-52.json" DEPS_JSON="$tmp/deps-unmet.json" ANCESTOR_RC=0 \
  landing_promote_landed "$PATTEMPTS" coa origin/main >/dev/null 2>&1 || true
check "#359 gap B: a dependant with another unmet blocker is left agent-blocked" \
  '! grep -qE "DELETE .*/issues/52/labels/48$" "$CALLS_LOG"'

# gap B negative: a dependant blocked for ANOTHER reason (not agent-blocked) is
# untouched — check 2's "a ticket blocked for any other reason does not".
promote_setup
BLOCKS_JSON="$tmp/blocks-53.json" DEPS_JSON="$tmp/deps-met.json" ANCESTOR_RC=0 \
  landing_promote_landed "$PATTEMPTS" coa origin/main >/dev/null 2>&1 || true
check "#359 gap B: a dependant blocked for another reason is not re-armed" \
  '! grep -qE "DELETE .*/issues/53/labels" "$CALLS_LOG"'

# an absent attempts file -> a clean no-op, rc 0 (the promote never reds a run).
reset; rc=0
landing_promote_landed "$tmp/does-not-exist" coa origin/main >/dev/null 2>&1 || rc=$?
check "#359 landing_promote_landed with no attempts file is a clean no-op (rc 0)" '[ "$rc" = 0 ]'
unset BLOCKS_JSON DEPS_JSON
unset LABELS_JSON

echo "landing-lib: $pass passed, $fail failed"
[ "$fail" -eq 0 ]
