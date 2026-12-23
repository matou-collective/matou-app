#!/usr/bin/env bash
# Run Sandcastle over the ready tasks, land the results, and post a Mattermost
# summary. Run from the repo checkout root; assumes the origin remote is
# authenticated for push (the workflow checkout sets this up).
#
# THE ORCHESTRATOR, and nothing else. Since #2 this file is a thin sequence of
# calls into one library per seam — the shape the 2026-08-15 factory-
# reengineering survey named when it called run-swarm.sh the patch magnet (598
# lines, 22 distinct responsibilities, 12 exit points hand-maintaining
# SWARM_EXIT_REASON):
#
#   preflight   preflight-lib.sh   self-tests, policy, model — all fail CLOSED
#   identity    identity-lib.sh    identity_apply, the #31 contract seam
#   schedule    schedule-lib.sh    drive yield, janitor, ready set, fleet pick, debounce
#   provision   provision-lib.sh   .env, secrets, stores, install, image, nix
#   execute     execute-lib.sh     the worker loop + cancel/auth/limit failover
#   verify      verify-lib.sh      worker births (#435), protected paths (#445)
#   land        landing-lib.sh     landing_stage — push ladder or PR-per-issue
#   report      report-lib.sh      sweep, run summary, D5 self-rearm
#
# Each library is independently unit-tested offline (tests/<name>-lib-test.sh),
# which is the point: before #2, three of these stages' logic could only be
# tested by keeping a byte-for-byte COPY of the block beside it (debounce-test.sh,
# nix-store-test.sh, run-swarm-env-guard-test.sh) — a copy free to drift from its
# original silently. Everything the run decides now lives in exactly one place.
#
# What stays HERE is what genuinely belongs to the orchestrator: the run's own
# identity (repo tag, run id), the EXIT/signal traps that finalise every trace,
# and the ORDER of the stages.
#
# Env: FORGEJO_TOKEN, FORGEJO_API, CLAUDE_CODE_OAUTH_TOKEN (+ optional
#      CLAUDE_CODE_OAUTH_TOKEN_B standby — #510 failover, host/org env ONLY,
#      never .sandcastle/.env and never forwarded to workers),
#      MATTERMOST_URL/MATTERMOST_BOT_TOKEN/MATTERMOST_CHANNEL_ID (optional),
#      REPO_SLUG (optional),
#      RUN_URL (optional Actions run link).
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# ── primitive libs (shared with the healer, the session runner, the reporter) ──
# shellcheck source=limit-lib.sh
. "$here/limit-lib.sh"
# shellcheck source=git-net-lib.sh
. "$here/git-net-lib.sh"
# #393: no git network call below may hang on a silent forge — arm the stall
# timeout once, here, so every git child (verify, the land ladder, sweeps) has it.
git_net_guard
# shellcheck source=fence-lib.sh
. "$here/fence-lib.sh"
# shellcheck source=sweep-lib.sh
. "$here/sweep-lib.sh"
# shellcheck source=verdict-lib.sh
. "$here/verdict-lib.sh"
# shellcheck source=runlog-lib.sh
. "$here/runlog-lib.sh"
# shellcheck source=model-lib.sh
. "$here/model-lib.sh"
# shellcheck source=swarm-db-lib.sh
# swarm.db trace MIRROR (#447): best-effort SQLite front-end. Every writer
# swallows its own failure — a mirror we cannot write must never red a run.
. "$here/swarm-db-lib.sh"
# shellcheck source=cancel-lib.sh
. "$here/cancel-lib.sh"
# shellcheck source=protected-paths-lib.sh
. "$here/protected-paths-lib.sh"
# shellcheck source=env-allowlist-lib.sh
. "$here/env-allowlist-lib.sh"
# shellcheck source=host-capacity-lib.sh
. "$here/host-capacity-lib.sh"
# shellcheck source=fleet-slot-report-lib.sh
. "$here/fleet-slot-report-lib.sh"
# shellcheck source=policy-lib.sh
. "$here/policy-lib.sh"
# shellcheck source=claim-lib.sh
. "$here/claim-lib.sh"
# ── the per-seam stage libs (#2) ──────────────────────────────────────────────
# shellcheck source=preflight-lib.sh
. "$here/preflight-lib.sh"
# shellcheck source=schedule-lib.sh
. "$here/schedule-lib.sh"
# shellcheck source=swarm-yield-lib.sh
. "$here/swarm-yield-lib.sh"
# shellcheck source=provision-lib.sh
. "$here/provision-lib.sh"
# shellcheck source=execute-lib.sh
. "$here/execute-lib.sh"
# shellcheck source=verify-lib.sh
. "$here/verify-lib.sh"
# shellcheck source=landing-lib.sh
. "$here/landing-lib.sh"
# shellcheck source=report-lib.sh
. "$here/report-lib.sh"

: "${FORGEJO_TOKEN:?}"
: "${FORGEJO_API:?}"
repo_slug="${REPO_SLUG:-${FORGEJO_API##*/repos/}}"
# One runner now serves TWO repos. Any /tmp state that is per-repo must carry the
# repo in its name, or the two repos clobber each other's stamps (#238). Slashes
# aren't valid in a path segment, so flatten the slug: "Owner/repo" -> "Owner-repo".
repo_tag="${repo_slug//\//-}"

# ── identity ────────────────────────────────────────────────────────────────
# Factory git identity (#19): every headless commit path stamps GIT_AUTHOR_*/
# GIT_COMMITTER_* from ONE place (swarm-identity.sh) so commits record which
# machinery made them instead of inheriting the host user's ~/.gitconfig. Pin
# REPO_SLUG to THIS run's repo (the runner serves several) before sourcing, and
# source AFTER the FORGEJO_API guard above so swarm-identity's `:=` defaults can
# never mask a missing API. identity_apply fails LOUD with the regenerate command
# if a pin bump needs a newer identity layer than this consumer regenerated,
# instead of dying later on `command not found` (#31). `worker` covers this
# host's reconcile/rescue commits AND the value main.mts forwards into each
# worker container.
export REPO_SLUG="$repo_slug"
# shellcheck source=identity-lib.sh
. "$here/identity-lib.sh"
# shellcheck source=swarm-identity.sh
. "${SWARM_IDENTITY_FILE:-$here/swarm-identity.sh}"
identity_apply worker || exit 2

# ── schedule: yield to a ready rehearsal drive (#663/#664/#30) ──────────────
# Placed BEFORE the EXIT trap / verdict / preflight below so a yield is a clean
# exit 0, not a recorded run: a worker already INSIDE a ticket is a different
# process (a live sibling run) and finishes untouched.
if schedule_drive_yield "${SWARM_DRIVE_DEFER_COUNT:-${HOST_CAPACITY_STATE_DIR:-$HOME/swarm/state}/matou-swarm-drive-defer-count}"; then
  # #1733: record ONE always-on runlog line (#435) for this pre-work yield —
  # reason=yielded-to-drive, the same reason the POST-work yield (#111) records.
  # This exit path sits ABOVE the EXIT trap / verdict machinery so a yield stays a
  # clean exit 0 and is never a recorded RUN — but that also meant it left NO
  # host-side trace at all, exactly what made #1732 impossible to see on
  # elitebook-03: schedule_drive_yield found the reservation, exit 0, silence. The
  # runlog is host-side and always-on (unlike the verdict, written only on a red
  # RUN), so appending here restores the trace WITHOUT writing a verdict — the
  # healer's verdict path and the drive-yield seam's "no verdict file" invariant
  # are untouched. The ready set is unknown at this point (nothing listed yet) and
  # the yield is instantaneous, so ready=[] and duration=0. The runner name is not
  # resolved this early, so the line carries host= only (the runlog is host-local,
  # so its very presence names the box) — the pinned runlog_line format is intact.
  yield_at="$(date +%s)"
  runlog_append "${SWARM_RUNLOG:-$HOME/swarm/logs/run-swarm-verdicts.log}" \
    "$(runlog_line "$yield_at" "$yield_at" "$repo_slug" "" yielded-to-drive 0 "${SWARM_RUN_ID:-}") host=${SWARM_HOST:-$(hostname 2>/dev/null || echo unknown)}"
  exit 0
fi

# ── the run's own trace ─────────────────────────────────────────────────────
# Drop a stage/exit verdict on failure so the healer keys the incident signature
# on the run's REAL failing stage, not on worker chain-of-thought prose (#235).
# Cleared here so a verdict on disk always belongs to this run. The EXIT trap is
# armed NOW — before `pnpm install` (the #142 lockfile break) and the image build
# — so those early failures leave a verdict too; the worktree sweep only runs
# once the run is far enough in to have created worktrees (SWEEP_ARMED, below).
# #574: repo-tagged default — two repos share this host (#238) and would stomp
# each other's verdict file without it.
verdict_begin "${SWARM_VERDICT_PATH:-/tmp/matou-$repo_tag-swarm-verdict.txt}"
verdict_stage "startup (list ready tasks, debounce)"
SWEEP_ARMED=""
# Host-side exit-reason log (#435). Every exit path lands ONE line here so the
# next green-and-empty stall is readable off disk instead of an Actions job log
# the REST API hangs on. Initialised now — before the trap arms — so an early
# `set -e` death still logs (reason falls back to the current verdict stage).
run_started="$(date +%s)"
ready_nums=""            # set once the ready set is known
stamp=""                 # the per-repo debounce stamp path, set below
stamp_written=""         # this run WROTE a fresh debounce stamp (took the run path)
worker_ran=""            # a worker container was confirmed born this run
worker_births=""         # the birth-watcher capture file (cleaned on every exit)
SWARM_EXIT_REASON=""     # set at each intentional exit; else derived from the stage
# The swarm.db run id (#447): unique per run, per repo, per host. SWARM_RUN_ID is
# the Actions run number when present; the pid keeps a cron/host run unique too.
run_db_id="${repo_tag}-${SWARM_RUN_ID:-$run_started}-$$"
swarm_trigger="${SWARM_TRIGGER:-${GITHUB_EVENT_NAME:-unknown}}"
# The executing pool host + runner name (#135). `swarm` is a multi-host runner
# pool, so every trace this run leaves — the on-failure verdict, the host runlog
# row, the swarm.db rows — must say WHICH box it ran on: without it a healer on
# the OTHER host gathers only empty local artefacts and files an undiagnosable
# ticket. SWARM_HOST is the pool-claim name (it survives a container, where
# `hostname` is a random id); `hostname` is the bare-host fallback. The runner
# name comes from the Actions-provided RUNNER_NAME (the consumer's swarm.yml
# forwards `runner.name`), else this host's .runner registration file resolved by
# host_runner_file (host-capacity-lib.sh) the way the factory actually writes it —
# $HOME/forgejo-runner/.runner, NOT the old `${SWARM_RUNNER_FILE:-$HOME/.runner}`
# default that named a path onboarding never creates, so the host/cron path
# silently lost the runner name (#339) — else unknown.
swarm_exec_host="${SWARM_HOST:-$(hostname 2>/dev/null || echo unknown)}"
swarm_exec_runner="${RUNNER_NAME:-}"
[ -z "$swarm_exec_runner" ] && [ -f "$(host_runner_file)" ] \
  && swarm_exec_runner="$(jq -r '.name // empty' "$(host_runner_file)" 2>/dev/null || true)"
[ -n "$swarm_exec_runner" ] || swarm_exec_runner=unknown
# One row per run — written NOW so even a run that dies in early startup, or is
# killed before it lists tasks, leaves a started-but-open trace (finalised by the
# EXIT trap below). Best-effort; migrates the db idempotently on first touch.
swarmdb_run_start "$run_db_id" "$repo_slug" "$swarm_trigger" "$run_started" "$swarm_exec_host"
# Stamp the executing host onto this run's swarm.db trace (#135) so a fleet
# reader (or a healer on another box) can attribute the run to a host without
# cross-referencing the Actions job log. Best-effort like every mirror write.
swarmdb_event "$run_db_id" "" host "host=$swarm_exec_host runner=$swarm_exec_runner"
# The host-capacity slot holder (slot-aware fleet) is written further down,
# once this run KNOWS it has a ticket (#301): a leg that lists nothing, or
# stands down for the fleet, holds its slot for seconds and must not paint a
# ticket-shaped card on the Floor for it.

on_exit() {
  local ec=$?
  verify_watch_stop
  [ -n "$worker_births" ] && rm -f "$worker_births" 2>/dev/null || true
  [ -n "${sandcastle_attempts:-}" ] && rm -f "$sandcastle_attempts" 2>/dev/null || true   # #283 attempt capture
  [ -n "${SWARM_HOST_ATTEMPTS_SINK:-}" ] && rm -f "$SWARM_HOST_ATTEMPTS_SINK" 2>/dev/null || true   # #2112 persisted sink
  rm -rf "${VERIFY_PP_RUNDIR:-}" "${VERIFY_PP_BEFORE:-}" "${VERIFY_PP_AFTER:-}" 2>/dev/null || true   # #445 snapshots (#761: one per-run dir holds both)
  rm -f "${VERIFY_PP_BEFORE_DIRTY:-}" 2>/dev/null || true   # #2104 before-dirty set (in VERIFY_PP_RUNDIR; belt-and-braces)
  verdict_write "$ec"
  # Stamp the executing host onto the on-failure verdict (#135). verdict_write
  # only wrote a file on a NON-zero exit, so a clean run leaves none and this is
  # a no-op there. Prepend the host/runner lines (BEFORE stage=) so the healer's
  # stage/error parser — which keys on `stage=` and the `--- error lines ---`
  # block — is untouched, while a healer that finds this verdict on another pool
  # host can name the box the fault ran on instead of reading an empty bundle.
  if [ -s "${VERDICT_PATH:-/nonexistent}" ]; then
    { echo "host=$swarm_exec_host"; echo "runner=$swarm_exec_runner"; cat "$VERDICT_PATH"; } \
      > "$VERDICT_PATH.hoststamp" 2>/dev/null \
      && mv "$VERDICT_PATH.hoststamp" "$VERDICT_PATH" 2>/dev/null \
      || rm -f "$VERDICT_PATH.hoststamp" 2>/dev/null || true
  fi
  local reason="${SWARM_EXIT_REASON:-}"
  [ -n "$reason" ] || reason="died-in:${VERDICT_STAGE:-unknown}"
  # #157: carry the failing stage into the TASK LOG on stderr. The verdict, the
  # runlog row and the swarm.db rows all land on the HOST — the actions_log an
  # operator reads off a red tick does NOT. A silent death printed NOTHING
  # between the policy line and `RUN exit status 1`, so the healer keyed the
  # empty log to one signature and silenced it, taking any genuine red that
  # later collapsed onto the same blank-log signature with it. One line names
  # the stage + reason (+ the captured error) so the cause is legible off the
  # log alone.
  if [ "$ec" -ne 0 ]; then
    echo "run-swarm: RUN FAILED — exit $ec in stage '${VERDICT_STAGE:-unknown}' (reason=$reason)${VERDICT_ERROR:+ — ${VERDICT_ERROR}}" >&2
  fi
  # #135: the host runlog row carries the executing host + runner too, appended
  # after runlog_line's pinned format (so runlog-lib's unit test is unaffected).
  runlog_append "${SWARM_RUNLOG:-$HOME/swarm/logs/run-swarm-verdicts.log}" \
    "$(runlog_line "$run_started" "$(date +%s)" "$repo_slug" "$ready_nums" "$reason" "$ec" "${SWARM_RUN_ID:-}") host=$swarm_exec_host runner=$swarm_exec_runner"
  # Mirror the finalised verdict into swarm.db, closing the run row and any open
  # attempt (kills-finalise invariant: nothing reads 'running' forever). Runs on
  # EVERY exit path including the SIGTERM/SIGINT route below.
  swarmdb_run_end "$run_db_id" "$reason" "$reason" "$ec" "$(date +%s)"
  # Release the ticket holder labelled above (slot-aware fleet) — harmless
  # rm -f when HOST_CAPACITY_HELD_SLOT was never set.
  host_capacity_holder_clear "${HOST_CAPACITY_HELD_SLOT:-/nonexistent}"
  # Invalidate the debounce stamp when this run wrote a fresh one but never
  # confirmed a worker (#435): a stamp left by a run that died quietly — or one
  # that concluded green-and-empty — would coalesce away the very next genuine
  # retry. A run that DID spawn a worker keeps its stamp so a burst of identical
  # triggers still coalesces. The coalesce path never sets stamp_written, so its
  # existing stamp is preserved and debouncing keeps working.
  if [ -n "$stamp_written" ] && [ -z "$worker_ran" ] && [ -n "$stamp" ]; then
    rm -f "$stamp"
  fi
  # From here on the run could have created worktrees (SWEEP_ARMED, set below).
  if [ -n "$SWEEP_ARMED" ]; then report_sweep "$PWD" "$repo_slug"; fi
}
trap on_exit EXIT
# Kills finalise the trace (#447, invariant 2). Actions cancellation and the
# 180-minute timeout send SIGTERM (then SIGKILL); by default bash would die
# WITHOUT running the EXIT trap, leaving the run's swarm.db + runlog rows reading
# 'running' forever. Route both signals through a clean exit so on_exit fires and
# finalises. 143 = 128+SIGTERM, 130 = 128+SIGINT (the conventional codes).
# `(exit "$2")` sets $? so on_exit's `local ec=$?` reads the signal code, not the
# last command's; `trap - EXIT` stops the final `exit` from re-running on_exit.
on_signal() { SWARM_EXIT_REASON="killed:$1"; trap - EXIT; (exit "$2"); on_exit; exit "$2"; }
trap 'on_signal SIGTERM 143' TERM
trap 'on_signal SIGINT 130' INT

# ── limit-park gate (#103) ──────────────────────────────────────────────────
# A host already parked on a Claude usage limit must touch NOTHING on the
# tracker. Before this gate a parked run still listed, claimed (`agent-working`
# on), paid the refusal, released (`agent-working` off) every ready ticket —
# and each toggle was an `issues` event that queued another run under the
# concurrency group, which re-toggled them again: one park cycle over four
# tickets fanned out into 2,700 queued no-op runs across four repos
# (2026-08-26). A FRESH marker (younger than CLAUDE_LIMIT_TTL) exits here, after
# the trap is armed so the verdict/runlog/swarm.db row still say
# `claude-limit-parked`; a STALE marker falls through so execute-lib's
# claude_limit_sweep can stamp the unpark edge and retry the account.
if claude_limit_parked; then
  echo "run-swarm: Claude usage limit — host parked $(( $(date +%s) - $(stat -c %Y "$(claude_limit_marker_path)") ))s ago; touching nothing (no list, no claim)"
  SWARM_EXIT_REASON="claude-limit-parked"
  exit 0
fi

# ── preflight ───────────────────────────────────────────────────────────────
preflight_gate "$repo_slug" || exit 1
# SWARM_POLICY_FILE is the test-only seam the in-sandbox scripts already honour
# (claim-next-task.sh, list-ready-tasks.sh, close-report.sh); unset in production
# → the consumer's real swarm-policy.sh.
preflight_policy_gate "$repo_slug" "${SWARM_POLICY_FILE:-}" || exit 1

# ── schedule ────────────────────────────────────────────────────────────────
# The janitor runs BEFORE listing so re-armed tickets rejoin this very run's queue.
schedule_janitor_rearm
# #52: the ready-list read is a Forgejo GET on the happy path — a transient 5xx/
# timeout that outlives list-ready-tasks.sh's retries must NOT die keyed on the
# stale "preflight self-tests (#446)" stage with an empty error block (GOTCHAS
# #7's implicit-`set -e` sibling). schedule-lib names the stage and captures the
# failing read as the verdict's error line; it needs the run's own shell's
# VERDICT_* (the EXIT trap reads them), so it takes an out-file, not `$(...)`.
ready_file="$(mktemp)"
if ! schedule_list_ready_or_verdict "$ready_file"; then
  # #157: a ready-list read that fails even after list-ready-tasks.sh's own
  # retry/backoff is a transient forge blip, not work this host can do — the
  # cron backstops it. Reddening here was worse than useless: the cause landed
  # only in the on-disk verdict, the task log went blank, and the healer
  # silenced the whole blank-log signature. Say what happened on stderr (the
  # captured cause rides the verdict_error schedule_list_ready_or_verdict has
  # already set) and stand down clean instead. A persistent outage then idles
  # every tick, loudly, until the forge recovers — never a silent red.
  echo "run-swarm: ready-list read failed after retries (${VERDICT_ERROR:-transient forge error}) — nothing to do this tick; standing down clean (the cron retries)" >&2
  rm -f "$ready_file"
  SWARM_EXIT_REASON="list-ready-transient"
  exit 0
fi
ready="$(cat "$ready_file")"
rm -f "$ready_file"
ready_nums="$(schedule_ready_nums "$ready")"
n="$(schedule_ready_count "$ready")"
if [ "$n" -eq 0 ]; then
  # pr-mode + agent-after-green (#114): even with ZERO ready tasks, an orphaned
  # green agent PR — a worker SIGKILLed after opening its PR, before close-report
  # — must still land. Its issue is HIDDEN from the ready list (an open agent PR
  # looks in-flight), so a no-ready-tasks tick is the ONLY tick that can act. The
  # janitor above already stripped agent-working off dead claims, so the sweep
  # skips any PR whose issue still carries a live claim. A no-op (empty output)
  # under push-mode / MERGE_AUTHORITY=human, preserving today's behaviour there.
  swept="$(landing_sweep_orphans || true)"
  if [ -n "$swept" ]; then
    echo "run-swarm: no ready tasks, but the landing sweep acted on unclaimed agent PR(s):"
    printf '%s\n' "$swept"
    SWARM_EXIT_REASON="landing-swept"
  else
    echo "run-swarm: no ready tasks"
    SWARM_EXIT_REASON="no-ready-tasks"
  fi
  exit 0
fi
echo "run-swarm: $n ready task(s):"
schedule_ready_listing "$ready"

# ── schedule: the fleet pick (#301) ─────────────────────────────────────────
# ONE ticket, chosen fleet-wide (schedule-lib.sh has the three ways a leg learns
# it). Standing down here is a clean, named exit before any slot holder, stamp
# or provisioning — the fleet queue watcher owns the dispatch.
pick_file="$(mktemp)"
schedule_fleet_pick "$ready" "$repo_slug" "$pick_file" \
  || { rm -f "$pick_file"; echo "run-swarm: $SCHEDULE_FLEET_NOTE"; SWARM_EXIT_REASON="$SCHEDULE_FLEET_REASON"; exit 0; }
echo "run-swarm: $SCHEDULE_FLEET_NOTE"
ready="$(cat "$pick_file")"; rm -f "$pick_file"
ready_nums="$(schedule_ready_nums "$ready")"; n="$(schedule_ready_count "$ready")"
swarmdb_event "$run_db_id" "" ready-set "$n ready task(s)" "[$ready_nums]"
# Label the host-capacity slot the workflow won for this run (slot-aware
# fleet). The workflow holds the flock inline and exports the path. A fleet
# pick (#301) IS the ticket this run works, so ref names it and the Floor shows
# the ticket on its slot from claim time — swarm.db attempts land only at run
# END. With no pick (no fleet view) the claim happens in the sandbox, so
# ref=run and the monitor resolves the issue from the claim sink (#350), else
# the run's ready-set/attempts.
#
# #2106: the run-scoped WRITABLE attempts sink main.mts mounts at /run/host-attempts
# (unlike the read-only host-signals mount below). close-report.sh appends its
# SANDCASTLE_ATTEMPT line here — the sandbox->host channel the #283 reconcile reads
# independently of how the worker pipes close-report's stdout — and #350:
# claim-next-task.sh appends the ticket it WON (claimed.log) the moment it wins.
# Named HERE, before the holder write, so the holder records it (attempts_dir)
# and main.mts and the execute seam below agree on the same host dir.
SWARM_HOST_ATTEMPTS_DIR="${SWARM_HOST_ATTEMPTS_DIR:-${TMPDIR:-/tmp}/matou-host-attempts-$run_db_id}"
export SWARM_HOST_ATTEMPTS_DIR
host_capacity_holder_write "${HOST_CAPACITY_HELD_SLOT:-}" ticket "${SCHEDULE_FLEET_PICK:-run}" "$repo_slug" swarm-worker "$run_db_id" "" "" "" "$SWARM_HOST_ATTEMPTS_DIR"
# This run just took a heavy slot — tell the dispatcher at once (ADR 0009 / #354
# ruling A, the `take` send point). Best-effort and a no-op until a host
# declares FLEET_DISPATCHER_URL; `|| true` so it can never end the run.
fleet_slot_report_emit take || true

stamp="$(schedule_stamp_path "$repo_tag")"
# #213: fold origin/main's head SHA into the debounce digest so a landed fix on
# a byte-identical ready-set re-arms immediately instead of coalescing away for
# the whole window. git-setup.sh has already fetched origin/main into this
# workdir; an absent ref (fresh clone) yields an empty head and the historical
# ready-only digest.
debounce_head="$(git rev-parse origin/main 2>/dev/null || true)"
debounce="$(schedule_debounce_decide "$ready" "$stamp" "$SWARM_DEBOUNCE" "$debounce_head")"
if [ "${debounce%% *}" = coalesce ]; then
  echo "run-swarm: same $n ready task(s) attempted ${debounce#* }s ago — coalescing this trigger"
  SWARM_EXIT_REASON="coalesced"
  exit 0
fi
stamp_written=1   # from here a quiet death without a worker must clear the stamp (#435)

# The run-scoped host-signals dir main.mts mounts read-only at /run/host-signals
# (#111). Named HERE, before the gates, so preflight_landing_gate can drop the
# run's landing into it; main.mts honours SWARM_HOST_SIGNALS_DIR, mkdir -p's it,
# and removes it on exit.
SWARM_HOST_SIGNALS_DIR="${SWARM_HOST_SIGNALS_DIR:-${TMPDIR:-/tmp}/matou-host-signals-$run_db_id}"
export SWARM_HOST_SIGNALS_DIR
# #2106: SWARM_HOST_ATTEMPTS_DIR (the WRITABLE /run/host-attempts sink) is named
# above, at the slot-holder write (#350), so the holder can point at it.
preflight_model_gate "$repo_slug" "$ready" || exit 1
preflight_landing_gate "$repo_slug" "$ready" || exit 1

# #301: mirror the fleet pick into the sandbox (/run/host-signals/fleet-pick)
# so the in-sandbox lister answers exactly that ticket, or [] once it is gone —
# claim-next-task.sh then claims it or nothing. No pick (a host with no fleet
# view) → no number file → no single-issue fast path.
# #327/#381: ALSO mirror the host's verified task OBJECT(s) as fleet-pick-task on
# EVERY path — with a pick $ready is the single-element pick array; with NO fleet
# view it is the host's full verified ready-set — so the in-sandbox lister emits
# the host's verdict with ZERO forge reads either way. #327 proved even the
# two-read #2145 fast path overran CLAIM_LISTER_MAX_TIME on a slow forge; #381
# proved the no-pick FULL-PAGE path RED's the claim leg with rc 124 the same way,
# because the mirror was still gated on a pick.
# #381 safety: the fleet-pick-task fast path emits the mirror with zero forge
# reads and so SKIPS the in-sandbox run-landing parity filter (idss ADR 0267).
# The host-side lister never applied that filter (its signal dir is sandbox-only),
# so the raw no-pick $ready still carries PR-landing tickets — mirroring it raw
# would hand a push run a PR ticket (#327 left this path unmirrored for exactly
# this reason). Narrow it HOST-side to what the in-sandbox filter would keep,
# using the run-landing preflight_landing_gate just resolved. For a WITH-pick run
# $ready is already the single pick, so this is a no-op there (byte-identical to
# #327). preflight_landing_gate runs FIRST so SWARM_RUN_LANDING is set.
schedule_fleet_pick_signal "$SWARM_HOST_SIGNALS_DIR" "$(schedule_apply_run_landing "$ready" "${SWARM_RUN_LANDING:-push}")"

# Web URL of the repo (FORGEJO_API is <server>/api/v1/repos/<slug>).
repo_web="${FORGEJO_API%%/api/*}/$repo_slug"

# This "picking up N task(s)" post is purely informational, but until here the
# stage is still schedule-lib's "list ready tasks" (nothing re-keys it between
# the listing and provision below), so a fault in this window mis-keys the
# healer onto a stage that PASSED — and the notify itself is a `curl -sf` that
# exits 22 on a 5xx from the chat front door. Two fixes for one shape (#1424,
# GOTCHAS 56, the implicit-`set -e` sibling of #52 one hop later): re-key the
# stage to "notify + provision", and GUARD the notify `|| true` — the settled
# best-effort idiom of every other notify call site (a chat brownout must never
# red a run that has claimable work). SWARM_NOTIFY is the offline-test seam
# (the EXECUTE_NOTIFY/REPORT_NOTIFY pattern) a test shims to a 5xx post.
verdict_stage "notify + provision"
bash "${SWARM_NOTIFY:-$here/notify-mattermost.sh}" ":inbox_tray: **Swarm picking up $n task(s)** in \`$repo_slug\`:
$(jq -r '.[] | "- [#\(.number) \(.title)](\(.url))"' <<<"$ready")" || true

# ── provision ───────────────────────────────────────────────────────────────
provision_env_materialize "$here" || { SWARM_EXIT_REASON="env-allowlist-violation"; exit 1; }
provision_store_dirs "$here"
provision_pnpm_store_guard "$here" || exit 1
provision_mount_dirs "$here"
# #198: select the active Claude account's token BEFORE provision writes it to
# the mounted secret file — each worker's claude-fence shim reads that file, so
# it must already carry the SELECTED account (not the raw primary). A failover
# mid-run rewrites it (execute-lib via EXECUTE_SECRETS_DIR). A no-op on a
# single-account host, where CLAUDE_CODE_OAUTH_TOKEN is already the one token.
claude_select_token
EXECUTE_SECRETS_DIR="$here"
provision_write_secrets "$here"
provision_install_and_build
provision_seed_nix "$here/nix-store" "$PWD"

# From here on the run can create worktrees, so arm the post-run sweep (the trap
# itself was installed up top so an early install/build failure still verdicts).
SWEEP_ARMED=1
start_sha="$(git rev-parse HEAD)"
# #206: drop the run's START sha where every sandbox sees it read-only
# (/run/host-signals/start-sha). close-report's gate 1 uses it for start..head
# membership + the #<issue> subject check. Best-effort — gate 1 degrades to
# reachability-only if the signal is absent (an old pin / an odd checkout).
[ -n "${SWARM_HOST_SIGNALS_DIR:-}" ] &&
  printf '%s\n' "$start_sha" > "$SWARM_HOST_SIGNALS_DIR/start-sha" 2>/dev/null || true
verify_pp_snapshot "$PWD"

# ── execute ─────────────────────────────────────────────────────────────────
sandcastle_log="$(mktemp)"
# #283: where execute-lib preserves this run's SANDCASTLE_ATTEMPT lines before it
# cleans the sandcastle log — the false-green reconcile below reads them if the
# post-run verify rolls the land back. Cleaned by the EXIT trap.
sandcastle_attempts="$(mktemp)"
export EXECUTE_ATTEMPTS_FILE="$sandcastle_attempts"
# #2106/#2112: the host side of the attempts sink the sandbox wrote. close-report.sh
# appends its SANDCASTLE_ATTEMPT line to the WRITABLE mount (SWARM_HOST_ATTEMPTS_DIR),
# which execute-lib unions with the sandcastle-log grep so a worker that `| tail`'d
# close-report's stdout no longer starves the reconcile. #2112: that run-scoped mount
# is rmSync'd by main.mts's driveMirrorStop on EVERY exit path, and execute-lib reads
# the sink only AFTER `pnpm run sandcastle` (main.mts) returns — so a sink INSIDE the
# mount is already gone by then and the union silently degrades back to the very log
# grep #2106 set out to stop trusting. main.mts instead PERSISTS the captured sink to
# this host file BEFORE its teardown — a path OUTSIDE the mount that survives into the
# post-run read. Both names point at the same file: main.mts writes
# SWARM_HOST_ATTEMPTS_SINK, execute-lib reads EXECUTE_ATTEMPTS_SINK. Cleaned by the
# EXIT trap.
SWARM_HOST_ATTEMPTS_SINK="$(mktemp)"   # plain assign: no SC2155 (fires only on export/local)
export SWARM_HOST_ATTEMPTS_SINK EXECUTE_ATTEMPTS_SINK="$SWARM_HOST_ATTEMPTS_SINK"
worker_births="$(mktemp)"
verify_watch_start "$worker_births" "$run_started"
run_rc=0
execute_sandcastle_run "$sandcastle_log" "$run_db_id" "$repo_slug" "$repo_tag" || run_rc=$?
# #328: the generic red (log feeds verdict_write) can arrive AFTER a sandbox
# close-report already closed its issue against the pushed worker branch — notably
# LANDING=push's own post-run merge-to-head SyncError, which reds HERE, two stages
# before landing_stage. #283's reconcile was wired only onto the two LATER exits
# (verify_protected_paths and landing_stage below), so it never fired on this
# earlier death and a close outlived an unlanded commit (#324). main never gained
# the commits on this path, so reopen every stranded close here too — same call,
# same guard (a commit that DID land is left closed; an empty attempts file no-ops).
case "$run_rc" in
  0) ;;                          # workers ran — on to verify
  "$EXECUTE_RC_STOP") exit 0 ;;  # cancel / auth-dead / limit park: clean, named
  *) landing_reopen_stranded_closes "$sandcastle_attempts" "$repo_slug" origin/main || true; exit 1 ;;
esac

# ── verify ──────────────────────────────────────────────────────────────────
# The run said "success" — but did a worker ever actually spawn? Stop the birth
# watcher and count sandcastle-* container creations.
verify_watch_stop
verify_workers "$worker_births" "$n" "$ready_nums" "$run_db_id" "$run_started" "$repo_slug" || exit 1
worker_births=""   # consumed — keep the trap from re-removing it
worker_ran=1       # a worker was confirmed born (or docker was unavailable to verify)
# #213: a worker was confirmed born — this repo made a real claim, so it is no
# longer starving. Clear the per-repo consecutive-swarm-yield streak, its
# once-per-episode signal marker, and this repo's want-file (stop asking peers
# to yield their slot to us). Mirrors run-triage.sh's triage_yield_reset on a
# real triage pass. Best-effort: a reset failure must never red a run that did
# its work.
swarm_yield_reset || true
# #283: a protected-path breach rolls the land back here — the host never
# promotes the worker branch to main — but a sandbox close-report has already
# closed its issue against that worker branch. Reopen every such stranded close
# BEFORE exiting, so the queue never carries a `closed success` whose commits
# are not on main (the inverse of #244; the #272/#273/#278 silent loss).
verify_protected_paths "$PWD" "$run_db_id" "$repo_slug" || {
  landing_reopen_stranded_closes "$sandcastle_attempts" "$repo_slug" origin/main || true
  exit 1
}

# ── land ────────────────────────────────────────────────────────────────────
# A land that could not advance main (landing_pp_breach_guard, or a push parked on
# a rescue branch) leaves the same stranded closes — reconcile them too (#283).
landing_stage "$repo_slug" "$ready" "$start_sha" || {
  landing_reopen_stranded_closes "$sandcastle_attempts" "$repo_slug" origin/main || true
  exit 1
}
# #359: the land advanced main. For each close whose commits ARE now on main,
# clear its landing-pending mark (so dependents it held become claimable, gap A)
# and re-arm any agent-blocked dependant it was blocking (gap B). The SUCCESS-path
# counterpart of the #283 reopen above: same attempts file, inverted ancestry
# guard, so a stranded close is reopened and a landed one promotes its dependants.
landing_promote_landed "$sandcastle_attempts" "$repo_slug" origin/main || true

# ── report ──────────────────────────────────────────────────────────────────
report_post_summary "$repo_slug" "$repo_web" "$n" "$start_sha" "$ready" \
  "$LANDING_OPENED_PRS" "$LANDING_MERGED_PRS"
report_self_rearm "$worker_ran" "$repo_slug" "$sandcastle_attempts"

if [ -n "${EXECUTE_YIELDED_TO_DRIVE:-}" ]; then
  SWARM_EXIT_REASON="yielded-to-drive"   # #111: finished its current task, then stood down for the drive
else
  SWARM_EXIT_REASON="completed"
fi
