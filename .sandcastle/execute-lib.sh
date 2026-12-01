#!/usr/bin/env bash
# execute-lib.sh — the EXECUTE seam of run-swarm.sh (#2): the
# `pnpm run sandcastle` worker loop and the four distinct shapes its failure
# can take.
#
# limit-lib.sh and cancel-lib.sh own the DETECTORS — one definition each, shared
# with rehearsal-report.sh and session-runner.sh, because two copies drift (on
# 2026-07-29 an inline grep here looked for the literal "hit your limit" while
# the agent printed "hit your WEEKLY limit"; the guard missed and 70 queued runs
# went red in 92 minutes). What lived inline in run-swarm.sh, and lives here now,
# is the LOOP around them: classify → fail over once → notice with an hourly
# dedupe → pick one of three exits.
#
#   operator cancel (#612)  clean stop, never paged to the healer
#   auth-dead (#632)        failover once, then a NAMED halt, never a red
#   usage limit (#510)      failover once, then the quiet hourly park
#   anything else           the generic red, log LEFT for the verdict (#235)
#
# The ORDER is load-bearing and is asserted by the test: cancel first (a
# deliberate stop is never an incident), then auth BEFORE limit — a dead token
# must never wait out a "reset" that will never come, and must never fall
# through to the generic red either, which pages the healer on a signature that
# degrades to the workflow name alone (the "near-unparseable" class 2f0d3a6
# already ruled out for the rehearsal path; this is its mirror for the swarm).
#
# Callers must have sourced limit-lib.sh, cancel-lib.sh, verdict-lib.sh and
# swarm-db-lib.sh. Offline-tested by tests/execute-lib-test.sh with a shimmed
# pnpm + notify.

if [ -z "${__SWARM_EXECUTE_LIB:-}" ]; then
__SWARM_EXECUTE_LIB=1

_EXECUTE_HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

# The notifier this seam announces through. Overridable so an offline test never
# posts anywhere.
EXECUTE_NOTIFY="${EXECUTE_NOTIFY:-$_EXECUTE_HERE/notify-mattermost.sh}"

# The auth-dead hourly notice-dedupe marker. Repo-agnostic on purpose, matching
# the limit marker (#238): the Claude auth session is one host-global thing, so
# one repo's outage correctly suppresses the other's redundant first notice.
# Under the host-global state dir (#205), a sibling of the limit/active markers,
# so a reboot no longer silently resets the auth-dead notice-dedupe window.
EXECUTE_AUTH_MARKER="${EXECUTE_AUTH_MARKER:-${HOST_CAPACITY_STATE_DIR:-$HOME/swarm/state}/matou-swarm-claude-auth-dead}"
EXECUTE_AUTH_TTL="${EXECUTE_AUTH_TTL:-3600}"

# The rc that means "stop the run CLEANLY" — the caller exits 0. Distinct from
# rc 1 (the generic red) so run-swarm's three-way exit is a case, not a guess.
EXECUTE_RC_STOP=100

# The .sandcastle dir whose secrets/ main.mts mounts into every worker (#198).
# run-swarm.sh sets it; a failover rewrites secrets/claude_oauth_token here so
# the retry's worker (its claude-fence shim reads the file) uses the account we
# just flipped to. Empty in a bare offline execute-lib test — the rewrite then
# no-ops, keeping the file write optional.
EXECUTE_SECRETS_DIR="${EXECUTE_SECRETS_DIR:-}"

# #111: main.mts prints this marker line when the run ended while a rehearsal
# drive's reservation stood — its 2 s poller mirrored the reservation into the
# sandbox, list-ready-tasks.sh answered [] and the loop completed after its
# current task. The run is a SUCCESS (workers ran, work lands as usual); only
# the exit reason differs, so run-swarm's verdict names the yield rather than
# `completed`. Set on the success path; empty otherwise.
EXECUTE_YIELDED_TO_DRIVE=""
SANDCASTLE_YIELDED_TO_DRIVE_RE='^SANDCASTLE_YIELDED_TO_DRIVE run='
execute_drive_yield_hit() { grep -qE "$SANDCASTLE_YIELDED_TO_DRIVE_RE" "$1" 2>/dev/null; }

_execute_notify() { bash "$EXECUTE_NOTIFY" "$1" || true; }

# _execute_notice_due <marker> <ttl> — 0 iff a notice should be posted now (and
# stamps the marker). A queued-trigger burst against one outage must not become
# its own storm: the marker is only re-stamped when a notice actually goes out,
# so it stays fresh through an ongoing outage and goes stale once it clears.
_execute_notice_due() {
  local marker="$1" ttl="$2"
  if [ ! -f "$marker" ] || [ $(( $(date +%s) - $(stat -c %Y "$marker") )) -gt "$ttl" ]; then
    mkdir -p "$(dirname "$marker")" 2>/dev/null || true   # marker moved off /tmp (#205)
    touch "$marker"
    return 0
  fi
  return 1
}

# execute_classify <log> -> cancel | auth | limit | failed
# The one place the ordering above is expressed. Pure (reads the log only).
execute_classify() {
  if swarm_cancel_hit "$1"; then echo cancel
  elif claude_auth_failed "$1"; then echo auth
  elif claude_limit_hit "$1"; then echo limit
  else echo failed
  fi
}

# _execute_capture_attempts <log> — preserve this run's SANDCASTLE_ATTEMPT
# protocol lines into EXECUTE_ATTEMPTS_FILE so the host's false-green reconcile
# (landing_reopen_stranded_closes) can read them AFTER execute_sandcastle_run
# returns (#283). A no-op when the caller wired no capture file; NEVER touches
# the log itself (the caller owns whether to clean or keep it). Reads BOTH the
# stdout log AND the host-mounted sink (EXECUTE_ATTEMPTS_SINK) and `sort -u`s
# them: the log grep alone was swallowed when a worker piped close-report
# through `| tail`/`| head` (run 57327 stranded #2099, #2106), while a line on
# both channels dedupes to one row. Called on BOTH exits a worker can leave a
# stranded close on — the clean success AND the generic red (#328): a worker can
# push its branch and close its issue against it, then this stage reds for an
# unrelated reason, two stages before run-swarm reaches a #283 reconcile seam;
# without the capture here that reconcile sees an empty file and the close outlives
# an unlanded commit. (Before #329 the archetype was LANDING=push's own post-run
# merge-to-head SyncError; #329 moved that merge out of the Sandcastle lifecycle
# into the land seam's rescue ladder, so it now parks rather than reds here.)
_execute_capture_attempts() {
  local log="$1"
  [ -n "${EXECUTE_ATTEMPTS_FILE:-}" ] || return 0
  {
    grep -hE '^SANDCASTLE_ATTEMPT ' "$log" 2>/dev/null || true
    if [ -n "${EXECUTE_ATTEMPTS_SINK:-}" ] && [ -r "$EXECUTE_ATTEMPTS_SINK" ]; then
      grep -hE '^SANDCASTLE_ATTEMPT ' "$EXECUTE_ATTEMPTS_SINK" 2>/dev/null || true
    fi
  } | sort -u > "$EXECUTE_ATTEMPTS_FILE" 2>/dev/null || true
}

# execute_sandcastle_run <log> <run-db-id> <repo-slug> <repo-tag>
#   rc 0                 workers ran; the caller proceeds to the verify stage
#   rc $EXECUTE_RC_STOP  a clean, NAMED halt (cancel / auth-dead / limit park) —
#                        the caller exits 0; nothing was started or lost
#   rc 1                 the generic red; the log is left for verdict_write
#
# Sets SWARM_EXIT_REASON on every non-success path (run-swarm's EXIT trap reads
# it, falling back to died-in:<stage> when unset).
execute_sandcastle_run() {
  local log="$1" run_db_id="$2" repo_slug="$3" repo_tag="$4"
  local attempt=1

  # #574: main.mts (the sandcastle orchestrator — runs on THIS host, so it needs
  # no docker-forwarded env, just its own process env) records the RunResult it
  # captures against this SAME run id, or its attempts/spend/events rows would
  # land under a different run_id than the `runs` row swarmdb_run_start opened
  # and never join up with everything else run-swarm writes.
  export SWARM_DB_RUN_ID="$run_db_id"
  # #329: the per-run worker branch name. Generated + exported HERE — on the HOST,
  # before `pnpm run sandcastle` — so main.mts hands it to Sandcastle's branch
  # strategy AND the host knows the ref it must adopt after the run
  # (execute_adopt_worker_branch). Per-run-unique; `:=` lets a caller/test inject.
  : "${SWARM_WORKER_BRANCH:=sandcastle/worker/$(date -u +%Y%m%d%H%M%S)-$$}"
  export SWARM_WORKER_BRANCH
  # Exit observer for a prior limit-park (#100): if the host marker is present but
  # STALE (the window ended), close its window with a paired unpark event before
  # this run — every swarm worker tick is a chance to stamp the exit exactly once.
  claude_limit_sweep "$run_db_id"
  # The captured log feeds the verdict's error lines if this stage fails (#235).
  verdict_stage "sandcastle run (workers)" "$log"
  # Two-account failover (#510): start on the host's active account (a fresh B
  # marker means a prior caller already failed over — don't pay a failed attempt
  # to rediscover it).
  claude_select_token

  while ! pnpm run sandcastle 2>&1 | tee "$log"; do
    case "$(execute_classify "$log")" in
      cancel)
        _execute_cancel "$log" "$run_db_id" "$repo_slug" "$repo_tag"
        return "$EXECUTE_RC_STOP" ;;
      auth)
        if [ "$attempt" = 1 ] && _execute_failover auth "$log" "$run_db_id" "$repo_slug"; then
          attempt=2; : > "$log"; continue
        fi
        _execute_auth_halt "$log" "$run_db_id" "$repo_slug"
        return "$EXECUTE_RC_STOP" ;;
      limit)
        if [ "$attempt" = 1 ] && _execute_failover limit "$log" "$run_db_id" "$repo_slug"; then
          attempt=2; : > "$log"; continue
        fi
        _execute_limit_park "$log" "$run_db_id" "$repo_slug"
        return "$EXECUTE_RC_STOP" ;;
      *)
        # Leave $log in place — the EXIT trap's verdict_write reads it. But FIRST
        # preserve any close-report attempt lines (#328): a worker may already
        # have closed its issue against the pushed worker branch before the red
        # (e.g. LANDING=push's post-run merge-to-head SyncError), and the host's
        # #283 reconcile on this red path needs them to reopen the stranded close.
        _execute_capture_attempts "$log"
        SWARM_EXIT_REASON="sandcastle-run-failed"
        return 1 ;;
    esac
  done
  if execute_drive_yield_hit "$log"; then
    EXECUTE_YIELDED_TO_DRIVE=1
    echo "run-swarm: a rehearsal drive reserved host capacity mid-run — this run finished its current task and claimed nothing more (#111); the drive fires next, the swarm resumes on its next trigger"
  fi
  # #283: preserve this run's SANDCASTLE_ATTEMPT protocol lines before the log is
  # cleaned. The host's false-green reconcile (landing_reopen_stranded_closes)
  # needs them AFTER this function returns — if the post-run verify rolls the land
  # back, every issue a sandbox close-report closed against the worker branch is
  # stranded and must be reopened. (The same capture rides the generic-red path —
  # #328 — where the log is instead LEFT for the verdict.)
  _execute_capture_attempts "$log"
  rm -f "$log"
  # #329: under LANDING=push the worker ran on the per-run NAMED branch above, so
  # Sandcastle performed NO merge onto `main`. Adopt its commits onto HEAD now — a
  # conflict-free local move — so verify_protected_paths fingerprints the worker's
  # tree and landing owns the only rebase (the GOTCHAS 66 ladder, where a stale-base
  # conflict parks). Fail-loud: a branch that exists but cannot be adopted returns
  # the generic red, so run-swarm's #283 reconcile reopens any stranded close rather
  # than verify/land a tree that is not the worker's.
  if [ "${SWARM_POLICY_LANDING:-}" = push ]; then
    execute_adopt_worker_branch "$SWARM_WORKER_BRANCH" || return 1
  fi
  return 0
}

# execute_adopt_worker_branch <branch> — push mode's post-run host adoption of the
# worker's per-run named branch (#329). branch-strategy.mts pins a NAMED branch for
# LANDING=push too, so Sandcastle performs NO post-run merge onto `main` (the
# conflict-prone step that ran INSIDE withSandboxLifecycle, two stages before
# run-swarm's GOTCHAS 66 ladder, turning a stale-base STATUS.md collision into a
# hard red + a mid-merge workdir — GOTCHAS 72's push-side recurrence). The worker's
# commits sit on refs/heads/<branch>; move HEAD onto them with a `git reset` (NOT a
# merge/ff — all that matters is that $PWD now carries the worker's tree) so
# verify_protected_paths fingerprints that tree and landing_push_main_with_rescue
# rebases it onto the LIVE origin/main inside the ladder, where the conflict PARKS.
#   rc 0  adopted — or nothing to adopt (no branch name, or the worker committed
#         nothing so the ref was never created: HEAD stays at the run's base,
#         exactly as a zero-commit merge-to-head left it; landing finds nothing)
#   rc 1  the branch EXISTS but the reset failed — fail LOUD (the caller reds and
#         reopens any stranded close), never silently verify/land a foreign tree
execute_adopt_worker_branch() {
  local branch="${1:-}"
  [ -n "$branch" ] || return 0
  git rev-parse --verify --quiet "refs/heads/$branch" >/dev/null 2>&1 || return 0
  if ! git reset --hard "refs/heads/$branch" >/dev/null 2>&1; then
    SWARM_EXIT_REASON="worker-branch-adopt-failed"
    echo "run-swarm: #329 could not adopt worker branch refs/heads/$branch onto HEAD — refusing to verify/land a tree that is not the worker's" >&2
    return 1
  fi
  return 0
}

# _execute_cancel — a deliberate operator cancel (the TUI's Cancel action, via
# main.mts's AbortController) reads as a distinct, UNALARMED stop: never the
# generic sandcastle-run-failed fallback, and never paged to the healer
# (verdict_write only fires on a non-zero exit).
_execute_cancel() {
  local log="$1" run_db_id="$2" repo_slug="$3" repo_tag="$4" reason
  reason="$(swarm_cancel_hit_reason "$log")"
  _execute_notify ":stop_sign: **Swarm run cancelled** in \`$repo_slug\` — operator cancel via the factory TUI${reason:+ ($reason)}. In-flight work for this run's current iteration is NOT recorded in swarm.db (ADR 0186); its ticket will be picked back up by the next janitor sweep."
  swarmdb_event "$run_db_id" "" cancelled "operator cancel${reason:+: $reason}" "$repo_tag"
  rm -f "$log"
  echo "run-swarm: run cancelled by operator${reason:+ ($reason)}"
  SWARM_EXIT_REASON="cancelled:operator"
}

# _execute_failover <auth|limit> — flip to the standby account and announce it.
# rc 1 (no side effects) when no standby is configured, so the caller falls
# through to its halt/park path. Callers retry ONCE; a second refusal means both
# windows are exhausted.
_execute_failover() {
  local kind="$1" log="$2" run_db_id="$3" repo_slug="$4" from hint
  from="$(claude_active_account)"
  claude_failover || return 1
  # Rewrite the mounted Claude secret so the retry's worker reads the account we
  # just flipped to (#198) — claude_failover re-exported CLAUDE_CODE_OAUTH_TOKEN,
  # but the sandbox sees the token only through the file its shim reads, not the
  # host env. provision-lib owns the 0600 write; a no-op when neither a secrets
  # dir nor provisioning is wired in (a bare offline test).
  if [ -n "${EXECUTE_SECRETS_DIR:-}" ] && declare -F provision_write_claude_secret >/dev/null 2>&1; then
    provision_write_claude_secret "$EXECUTE_SECRETS_DIR"
  fi
  if [ "$kind" = auth ]; then
    hint="$(_execute_auth_line "$log")"
    _execute_notify ":arrows_counterclockwise: **Swarm failover — Claude account $from auth-dead** in \`$repo_slug\` (${hint:-not logged in}) — retrying once on account $(claude_active_account)."
    swarmdb_event "$run_db_id" "" auth-failover "Claude account $from auth-dead — failed over to $(claude_active_account)" "${hint:-not logged in}"
  else
    hint="$(claude_limit_reset_hint "$log")"
    _execute_notify ":arrows_counterclockwise: **Swarm failover — Claude account $from limited** in \`$repo_slug\` (${hint:-reset time unknown}) — retrying once on account $(claude_active_account)."
    swarmdb_event "$run_db_id" "" limit-failover "Claude account $from limited — failed over to $(claude_active_account)" "${hint:-reset time unknown}"
  fi
}

# _execute_auth_line <log> — the CLI's own refusal wording, for the notice.
_execute_auth_line() {
  grep -ihoE "${CLAUDE_AUTH_RE}[^\"]*" "$1" | head -1
}

# _execute_auth_halt — BOTH accounts (or the only account) are auth-dead. A
# clean, named halt: no worker was lost, queued tickets stay ready and pick back
# up once the token is refreshed. Mirrors the #510 limit park exactly.
_execute_auth_halt() {
  local log="$1" run_db_id="$2" repo_slug="$3" line headline
  line="$(_execute_auth_line "$log")"
  if claude_standby_available; then
    headline="**Swarm halted — BOTH Claude accounts auth-dead** in \`$repo_slug\` — re-login required"
  else
    headline="**Swarm halted — Claude account $(claude_active_account) auth-dead** in \`$repo_slug\` — re-login required"
  fi
  if _execute_notice_due "$EXECUTE_AUTH_MARKER" "$EXECUTE_AUTH_TTL"; then
    _execute_notify ":rotating_light: $headline (${line:-not logged in}). No worker was lost; queued tickets stay ready and pick back up once the token is refreshed."
  fi
  swarmdb_event "$run_db_id" "" auth-dead "$headline" "${line:-not logged in}"
  rm -f "$log"
  echo "run-swarm: Claude auth refusal — $headline"
  SWARM_EXIT_REASON="claude-auth-dead"
}

# _execute_limit_park — the subscription window is exhausted. Every agent
# invocation would fail instantly and a queued trigger backlog would drain as one
# red alert per minute (the 2026-07-25 18:41–20:00 storm). Post ONE hourly-deduped
# notice and exit green — nothing was started, nothing is lost, the limit
# self-heals. The marker is GLOBAL by design (#238): one subscription window is
# shared across every repo.
#
# The notice NAMES the host and the account(s) by fingerprint (#402). With a
# standby configured, reaching the park means the active account was limited, we
# failed over, and the standby was ALSO limited within this run's retry — so the
# host has NO usable account and the standby gave no cover: that is the LOUDER
# escalation (a :rotating_light: alarm, not the quiet single-account hourglass),
# and it surfaces the two tokens as a likely-shared limit (claude_limit_both_note).
# A pool-wide outage is every host posting its own such alarm, deduped ONCE per
# episode here by claude_limit_parked and re-armed when the window resets.
_execute_limit_park() {
  local log="$1" run_db_id="$2" repo_slug="$3" hint headline icon host
  hint="$(claude_limit_reset_hint "$log")"
  host="${SWARM_HOST:-$(hostname 2>/dev/null || echo unknown)}"
  if claude_standby_available; then
    icon=":rotating_light:"
    headline="**Swarm paused — NO usable Claude account on \`$host\`** in \`$repo_slug\` ($(claude_limit_both_note); ${hint:-reset time unknown})"
  else
    icon=":hourglass_flowing_sand:"
    headline="**Swarm paused — Claude usage limit on \`$host\`** in \`$repo_slug\` (account $(claude_active_account) \`$(claude_active_fp)\`; ${hint:-reset time unknown})"
  fi
  if ! claude_limit_parked; then
    # claude_limit_park stamps the account into the marker and records the paired
    # park edge to swarm.db (#100) — one entry per outage, not one per re-hit.
    claude_limit_park "$run_db_id" "${hint:-reset time unknown}"
    _execute_notify "$icon $headline. Queued runs will drain quietly until it resets; no work was started or lost."
  fi
  rm -f "$log"
  echo "run-swarm: Claude usage limit — pausing quietly"
  SWARM_EXIT_REASON="claude-limit-parked"
}

fi
