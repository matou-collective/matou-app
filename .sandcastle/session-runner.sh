#!/usr/bin/env bash
# session-runner — drains the ready-for-session queue unattended (#538,
# ADR 0174). The workstation already runs unattended claude with host standing
# (healer, reporter); this extends that SAME standing from "heal reds" to
# "work the session queue" — it is not a new credential grant to sandboxed
# workers, and swarm workers still never see ready-for-session (their queue
# reads only ready-for-agent).
#
# One tick: kill switch → lock → limit park → pick the first workable ticket
# (priority first, then oldest; skip deferred/agent-blocked/agent-working/
# blocked-by-open-deps/cooling-down — NOT no-triage, which only keeps triage
# automation off a ticket and never parks one that carries a ready label, #390) → claim with agent-working
# → run ONE headless claude session against a DEDICATED checkout → judge the
# outcome by the ticket itself (closed or no longer ready-for-session =
# advanced). Two unadvanced attempts escalate: agent-blocked + a ticket
# comment naming the log. Limit refusals ride the #510 two-account failover
# and park the host when both windows are gone — never counted as a ticket
# failure.
#
# Crontab (one line per enrolled repo on the host — the env file and the
# per-repo checkout path are the host's, sourced/rendered, never defaulted
# here):
#   */10 * * * * . <swarm-home>/env.sh && <swarm-home>/<owner>/<repo>/.sandcastle/session-runner.sh >> <swarm-home>/session-runner-<repo>.log 2>&1
#
# Kill switch: SESSION_RUNNER=0 in env, or touch the off-file
# (.sandcastle/session-runner.off by default) — checked before ANY network.
# Rollout knob: SESSION_RUNNER_PICK=<n> pins the pick to one ticket.
# Host affinity (#89): a ticket whose body carries `<!-- session-host: <name> -->`
# is picked ONLY by a host it names (no marker = any host, so nothing existing
# changes). Skipped at pick time, so a wrong-host skip burns no attempt.
# SESSION_RUNNER_HOST=<name> overrides the name this host answers to.
#
# The fleet dispatcher (ADR 0010): when the dispatcher allocates session work, it
# OFFERS this host one ticket and the host's offer waiter (session-offer-wait.sh)
# runs this script with SESSION_RUNNER_OFFER=<n>. The tick then works that ticket
# or nothing — and every rule below still applies to it: this host KEEPS THE VETO.
# A refusal is written to SESSION_RUNNER_DECLINE_FILE as one line
# `<scope> <retry-after-seconds> <reason>` (scope = ticket | repo | host), which
# the waiter sends back so the dispatcher stops offering it here for that long.
# A plain cron tick (no offer) on a host the dispatcher is allocating session work
# for — a fresh acknowledgement says so — does its housekeeping (self-refresh,
# stale-claim sweep) and then stands down instead of picking; with no such
# acknowledgement it picks for itself exactly as before, so stopping the
# dispatcher changes nothing here but the latency.
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

# ── log stamping (#121): give the fleet monitor's session history a WHEN ──────
# Every line this runner emits carries an ISO-8601 UTC stamp
# (`2026-09-02T04:10:11Z session-runner: …`) so the Session tab can interleave
# and time completed sessions instead of falling back to file mtime. ONE seam,
# not per-echo edits: route the whole script's stdout+stderr through a
# `while read` stamper. The stamp is a PREFIX — the `session-runner: ` marker
# stays intact, so the fleet-tui parser (fleet-tui/sessionq.py session_history,
# `.search()`) and operator greps still key on it. Off-switch for callers that
# stamp their own log layer: SESSION_RUNNER_NO_STAMP=1.
if [ -z "${SESSION_RUNNER_NO_STAMP:-}" ]; then
  exec > >(while IFS= read -r sr_line; do
      printf '%s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$sr_line"
    done) 2>&1
fi
SESSION_RUNNER_PROMPT_FILE="${SESSION_RUNNER_PROMPT_FILE:-$here/session-runner-prompt.md}"

# ── offered by the fleet dispatcher (ADR 0010) ───────────────────────────────
# An offer names ONE ticket number; anything else is not an offer and is ignored
# loudly (never worked as "any ticket"). sr_decline records why this host will
# not take the offered ticket — a no-op on a plain cron tick, so every call site
# below costs an un-offered tick nothing.
SESSION_RUNNER_OFFER="${SESSION_RUNNER_OFFER:-}"
SESSION_RUNNER_DECLINE_FILE="${SESSION_RUNNER_DECLINE_FILE:-}"
case "$SESSION_RUNNER_OFFER" in
  ''|*[!0-9]*) [ -z "$SESSION_RUNNER_OFFER" ] || { echo "session-runner: SESSION_RUNNER_OFFER='$SESSION_RUNNER_OFFER' is not a ticket number — refusing to run"; exit 2; } ;;
esac
sr_decline() { # <scope: ticket|repo|host> <retry-after-seconds> <reason>
  [ -n "$SESSION_RUNNER_OFFER" ] && [ -n "$SESSION_RUNNER_DECLINE_FILE" ] || return 0
  printf '%s %s %s\n' "$1" "$2" "$3" >"$SESSION_RUNNER_DECLINE_FILE" 2>/dev/null || true
}

# ── kill switch: before any API call ─────────────────────────────────────────
SESSION_RUNNER_OFF_FILE="${SESSION_RUNNER_OFF_FILE:-$here/session-runner.off}"
if [ "${SESSION_RUNNER:-1}" = "0" ] || [ -f "$SESSION_RUNNER_OFF_FILE" ]; then
  echo "session-runner: kill switch is on — quiet tick"
  sr_decline repo 1800 "the session-runner kill switch is on for this repo"
  exit 0
fi

# shellcheck source=limit-lib.sh
. "$here/limit-lib.sh"
# shellcheck source=git-net-lib.sh
. "$here/git-net-lib.sh"       # git_net_guard (#393): a stall timeout on every git network call below — a silent forge fails the call instead of hanging the tick
git_net_guard
# shellcheck source=session-host-lib.sh
. "$here/session-host-lib.sh"  # host affinity for the queue (#89): session_host_marker/_match/_self — pure, no network.
# shellcheck source=model-lib.sh
. "$here/model-lib.sh"        # SWARM_MODEL — swarm.config is the ONE model source (#448); before this the session claude call passed no --model and ran on the host user's CLI default
# shellcheck source=swarm-db-lib.sh
. "$here/swarm-db-lib.sh"     # the swarm.db trace mirror (#447): a session it ACTUALLY starts records into the SAME host db the swarm uses, so monitors see it (#81). Best-effort — a mirror it cannot write never reds a tick.
# shellcheck source=claim-lib.sh
. "$here/claim-lib.sh"        # cross-host claim arbitration (#125): the swarm's own leader election (claim_post/claim_won/_claim_comments) so two hosts draining one ready-for-session queue don't both spend a full session on one ticket — matching the swarm's bound, not a distributed CAS.

# shellcheck disable=SC1091
if [ -z "${FORGEJO_TOKEN:-}" ] && [ -f "$here/.env" ]; then . "$here/.env"; fi
: "${FORGEJO_TOKEN:?}"
# shellcheck source=identity-lib.sh
. "$here/identity-lib.sh"     # identity_require — the contract seam (#31)
# shellcheck source=swarm-identity.sh
. "${SWARM_IDENTITY_FILE:-$here/swarm-identity.sh}"   # FORGEJO_API / REPO_SLUG — this repo's identity (ADR 0180 / #571)
# shellcheck source=landing-lib.sh
. "$here/landing-lib.sh"      # landing_mode_for (#164) — how a ticket lands: push or pr. Sources forgejo-lib.sh + policy-lib.sh (both guarded, safe beside the model-lib.sh source above). No side effects beyond defining functions.
# Load the repo's LANDING policy so landing_mode_for below honours a pr-DEFAULT
# repo, not just the per-ticket `landing-pr` label (idss ADR 0267). SWARM_POLICY_FILE
# is the same TEST-only seam list-ready-tasks.sh uses; unset in production, so this
# reads the consumer's real swarm-policy.sh and defaults LANDING=push (byte-identical
# to before in a push repo, where only a labelled ticket resolves to pr).
policy_load "${SWARM_POLICY_FILE:-}"
# Host state is REPO-SCOPED (#35, ADR 0004 point 6). Two enrolled repos on one
# host must not share a lock (a host-global lock let one repo's in-flight
# session absorb every OTHER repo's tick for a whole SESSION_RUNNER_TIMEOUT with
# no rotation — Ben's starvation report) NOR a state dir (its fail-$n/attempt-$n
# counters are keyed by ISSUE NUMBER alone, which is per-repo: a host-global dir
# escalated repo A's issue 3 under repo B's issue 3). Key all three by REPO_SLUG
# (sanitised — '/' cannot appear in a filename). Host-wide heavy concurrency is
# STILL capped at 2 by the shared host capacity pool below; this only stops the
# host-global lock in FRONT of that pool from starving a peer. Each keeps its
# ${VAR:=…} override form: a caller pinning the old shared path still wins, and
# pre-change fail-*/attempt-* under the old dir are simply orphaned (they carry
# no repo attribution — the correct outcome, no migration).
sr_slug="${REPO_SLUG//\//-}"
# Issue numbers are per-repo (#35/#36), so this must NOT default to any product's
# number: a baked-in default silently filters that issue out of EVERY consumer's
# ready-for-session queue. Default it EMPTY — an unset value filters nothing (the
# select below is a no-op when $drive is "") — and let a repo that runs a standing
# drive declare its own number from its identity layer, exactly as
# list-ready-tasks.sh already does (#43).
: "${REHEARSAL_DRIVE_ISSUE:=}"
# Prefix for the repo-scoped /tmp derivations below (the lock, the drive-defer
# counter). Overridable so the offline suite can exercise the REAL repo-scoped
# derivation logic (test 13, #35) inside its own temp dir instead of littering
# the live host's /tmp with one leaked lock per suite run (#58). Production
# leaves it /tmp; a caller pinning the full SESSION_RUNNER_LOCK still wins the
# `:=` below, so no existing override changes.
: "${SESSION_RUNNER_TMP:=/tmp}"
: "${SESSION_RUNNER_STATE:=$HOME/.local/state/matou-session-runner-$sr_slug}"
: "${SESSION_RUNNER_CHECKOUT:=$HOME/session-runner/${REPO_SLUG##*/}}"
: "${SESSION_RUNNER_REPO:=https://git.matou.nz/${REPO_SLUG}.git}"
: "${SESSION_RUNNER_LOCK:=$SESSION_RUNNER_TMP/matou-session-runner-$sr_slug.lock}"
# Belt to the outer lock (#78, GOTCHAS 25). SESSION_RUNNER_LOCK is keyed by the
# REPO_SLUG *spelling*, but SESSION_RUNNER_CHECKOUT is keyed by the BARE repo
# name (`##*/`) — so two invocations whose slug differs while the checkout
# matches, or one with SESSION_RUNNER_LOCK pinned by an env file and one on the
# default, take DIFFERENT outer locks over the SAME tree. The second tick's
# `git reset --hard` + `clean -fd` (below) then silently destroy the first,
# still-live session's uncommitted work. This second guard is keyed off the
# CHECKOUT PATH itself, so the invariant is one-lock-per-CHECKOUT, not
# one-lock-per-slug-spelling: any two invocations that resolve the same
# SESSION_RUNNER_CHECKOUT contend here however they were invoked. flock releases
# on process death, so a crashed session leaves no stale owner to reap — a later
# tick simply takes it. Same ${VAR:=…} override form as the paths above, and it
# rides the same SESSION_RUNNER_TMP prefix so the offline suite never leaves an
# owner-lock file in the live host's real /tmp either (#58).
: "${SESSION_RUNNER_OWNER_LOCK:=$SESSION_RUNNER_TMP/matou-session-runner-owner${SESSION_RUNNER_CHECKOUT//\//-}.lock}"
: "${SESSION_RUNNER_TIMEOUT:=7200}"
: "${SESSION_RUNNER_COOLDOWN:=3600}"
# Release-path nudge (#45): the command to fire once a heavy session ends and its
# pooled slot is freed, so the slot is consumed by the STALEST repo within ~a
# minute instead of waiting up to a full backstop (15m) / cron (30m) window. The
# host renders this to its own <home>/factory-cron/backstop-tick.sh path (which
# now dispatches stalest-first, #45) — never defaulted to any host here (a path
# is host state; the empty default fires nothing and keeps offline ticks quiet).
: "${SESSION_RUNNER_NUDGE:=}"
mkdir -p "$SESSION_RUNNER_STATE/logs"

api() { curl -sf --max-time 30 -H "Authorization: token $FORGEJO_TOKEN" "$@"; }
# The message is DATA, never a command: emit the fallback with printf '%s\n'
# (not echo) so a leading '-'/backslash — or a ':shortcode:' — reaches the log
# verbatim and can never be interpreted as a flag or escape (#27).
notify() { bash "$here/notify-mattermost.sh" "$1" >/dev/null 2>&1 || printf 'session-runner: (notice) %s\n' "$1"; }

# session_runner_nudge — after a heavy session ends and its slot is freed, fire
# ONE backstop tick so the freed slot is consumed by the stalest repo fast (#45).
# Best-effort and time-bounded: a nudge that finds the slot already re-taken just
# loses like any other probe (#238's never-camp posture), and it must never delay
# or fail the tick. No-op when SESSION_RUNNER_NUDGE is unset (offline ticks, and
# a host that has not rendered a backstop). Called from exactly one choke point —
# the post-session outcome path — so a yielded/absorbed/parked tick never nudges.
session_runner_nudge() {
  [ -n "$SESSION_RUNNER_NUDGE" ] || return 0
  echo "session-runner: nudging the host backstop so the freed slot is consumed fast (#45)"
  timeout 120 bash -c "$SESSION_RUNNER_NUDGE" >/dev/null 2>&1 || true
}

# Loud, not silent (#31): one Mattermost line when a tick dies BEFORE it can
# claim — but rate-limited per fault signature like the healer, so a runner
# broken for hours posts once per cooldown, not once per */10 tick. The #31
# hazard is a drainer that fails every tick without a trace; the identity seam
# below is its first caller. Signature = the message folded to a stable key; a
# stamp under state gates the repeat.
SESSION_RUNNER_ALARM_COOLDOWN="${SESSION_RUNNER_ALARM_COOLDOWN:-21600}"   # 6h
session_runner_alarm() {
  local msg="$1" sig stamp
  sig="$(printf '%s' "$msg" | cksum | tr -cd '0-9')"
  stamp="$SESSION_RUNNER_STATE/alarm-$sig"
  if [ -f "$stamp" ] && [ $(( $(date +%s) - $(stat -c %Y "$stamp") )) -le "$SESSION_RUNNER_ALARM_COOLDOWN" ]; then
    echo "session-runner: (alarm within cooldown, not reposting) $msg"
    return 0
  fi
  : > "$stamp"
  notify ":rotating_light: **session-runner: dead tick before claiming** — $msg"
}

# ── identity contract seam (#31): the harness calls swarm_git_identity, defined
#    in the consumer-owned (vendor-excluded) swarm-identity.sh. If a pin bump
#    needs a newer identity layer than the consumer regenerated, fail LOUD here
#    — before the lock, the pool, any claim — and post ONE rate-limited alarm,
#    never die mid-tick on `command not found` after ~15 silent claim-flickering
#    ticks (the #31 outage). ────────────────────────────────────────────────
if ! id_err="$(identity_require 2>&1)"; then
  echo "session-runner: $id_err" >&2
  session_runner_alarm "$id_err"
  sr_decline repo 3600 "identity layer does not satisfy the harness contract"
  exit 2
fi

# ── one at a time: a session in flight absorbs this tick ─────────────────────
exec 9>"$SESSION_RUNNER_LOCK"
if ! flock -n 9; then
  echo "session-runner: session in flight — tick absorbed"
  sr_decline repo 300 "a session for this repo is already in flight on this host"
  exit 0
fi

# ── belt: one live session per CHECKOUT (#78, GOTCHAS 25) ────────────────────
# The outer lock above is keyed by slug; this one is keyed by the checkout, so a
# tick that slipped past a differently-keyed outer lock (a divergent slug
# spelling, one caller with SESSION_RUNNER_LOCK pinned and one not) still cannot
# reset/clean a tree another session is live in. Checked HERE — before the pick,
# the claim, and the reset/clean below — never after, so no destructive git runs
# against an owned tree. Non-blocking (never camp) and held for the session's
# whole life (the fd stays open to process exit); flock releases on death, so a
# crashed session leaves no stale owner and a later tick simply takes it.
exec {sr_owner_fd}>"$SESSION_RUNNER_OWNER_LOCK"
if ! flock -n "$sr_owner_fd"; then
  echo "session-runner: another live session owns the checkout — tick absorbed"
  sr_decline repo 300 "another live session owns this repo's session checkout"
  exit 0
fi

# ── self-refresh BEFORE the pick (#319) ──────────────────────────────────────
# The dedicated checkout's fetch/reset used to run only AFTER a ticket was picked
# (the clone+reset block was down by the session). A script version that SKIPS
# every queued ticket therefore never picked, never reset, and so never replaced
# itself: a behaviour change to the pick/skip rules could not reach a host whose
# queue was all skip-tickets — exactly the case #302 was built for, and hosts ran
# a week-old runner because of it. Refresh the checkout to origin/main HERE, on
# EVERY tick that holds the owner lock, not only a picking one. If THIS entrypoint
# changed, re-exec the fresh copy so the new rules apply THIS tick, not next cron.
#
# Held under the per-checkout owner lock taken just above, so no live session's
# tree is reset mid-flight (GOTCHAS 25 / #78 — an owned-checkout tick absorbed
# above and never reaches here). The whole refresh is a FUNCTION so bash parses
# its body — the reset and the re-exec decision — into memory BEFORE `git reset
# --hard` can rewrite this very file on disk: were these lines read from the file
# after the reset, a changed entrypoint would corrupt what bash reads next. If
# the file is unchanged the reset leaves its bytes identical and the rest of the
# script reads safely; if it changed we exec the fresh copy and never read more
# of the rewritten file. (A ROOT change still reaches the factory's own vendored
# self-copy only on a human re-vendor — GOTCHAS 4 — but a dedicated SESSION
# checkout tracking origin/main is meant to refresh, which is the whole point.)
sr_entry="${BASH_SOURCE[0]}"
sr_entry_hash="$( { sha1sum "$sr_entry" 2>/dev/null || true; } | awk '{print $1}')"
sr_self_refresh() { # "$@" — forwarded to the re-exec'd fresh runner
  if [ ! -d "$SESSION_RUNNER_CHECKOUT/.git" ]; then
    git_net clone -q "$SESSION_RUNNER_REPO" "$SESSION_RUNNER_CHECKOUT" \
      || { echo "session-runner: clone failed — quiet tick"; return 0; }
  fi
  git_net -C "$SESSION_RUNNER_CHECKOUT" fetch -q origin || true
  git -C "$SESSION_RUNNER_CHECKOUT" reset -q --hard origin/main || true
  git -C "$SESSION_RUNNER_CHECKOUT" clean -qfd || true
  # Wire the factory pre-push drift gate into this real (non-sandbox) checkout so
  # a session that edits a factory-vendored file (FACTORY_MANIFEST, ADR 0180) is
  # blocked BEFORE the push, not by a red seam on main (idss #932, GOTCHAS 79).
  # Same knob the sandbox sets in main.mts. Best-effort: a config hiccup must not
  # fail the tick.
  git -C "$SESSION_RUNNER_CHECKOUT" config core.hooksPath .sandcastle/git-hooks || true
  [ -z "${SESSION_RUNNER_REEXECED:-}" ] || return 0   # already a re-exec — never loop
  local canon="$SESSION_RUNNER_CHECKOUT/.sandcastle/session-runner.sh" fresh
  [ -f "$canon" ] || return 0                         # no vendored copy to re-exec (test/odd layout)
  fresh="$( { sha1sum "$canon" 2>/dev/null || true; } | awk '{print $1}')"
  [ -n "$fresh" ] && [ "$fresh" != "$sr_entry_hash" ] || return 0   # unchanged → keep running this process
  echo "session-runner: the entrypoint changed on refresh — re-execing the fresh runner before the pick (#319)"
  export SESSION_RUNNER_REEXECED=1
  # Drop the locks THIS process holds so the fresh exec re-acquires them cleanly.
  # exec inherits these fds AND their flocks; the fresh runner opens a NEW fd for
  # the owner lock, and flock conflicts across two open descriptions of one file
  # in the same process — so without closing them first the re-exec would
  # self-block on its own inherited owner lock and absorb the tick. The locks are
  # non-blocking, so the microsecond gap is harmless (a racing peer just absorbs
  # its own tick).
  exec 9>&- || true
  eval "exec ${sr_owner_fd}>&-" || true
  exec bash "$canon" "$@"
}
sr_self_refresh "$@"

# ── join the host capacity pool: a live session-runner session runs a
#    headless claude call exactly like a swarm/triage worker, so it now
#    counts against the SAME 2-slot host-wide pool instead of being
#    invisible to it (a live session and a live swarm worker could
#    otherwise both run concurrently, unbounded). Held for the same span
#    SESSION_RUNNER_LOCK already covers — process exit releases both fds.
# shellcheck source=host-capacity-lib.sh
. "$here/host-capacity-lib.sh"
# The slot report + the dispatcher's acknowledgement (ADR 0009 / ADR 0010). A
# harness copy that predates the session lane has no session half; guard the
# call so this script still runs beside an older lib during a pin bump.
# shellcheck source=fleet-slot-report-lib.sh
[ -f "$here/fleet-slot-report-lib.sh" ] && . "$here/fleet-slot-report-lib.sh"
# Stand down (ADR 0010 decision 5): a plain cron tick on a host the dispatcher is
# allocating session work for takes NO slot and makes NO pick — it would only
# race the dispatcher for a slot the dispatcher has already counted. It still
# runs the housekeeping below (the limit sweep, the stale-claim sweep). An
# offered tick, and the manual SESSION_RUNNER_PICK knob, are never stood down.
sr_stand_down=0
if [ -z "$SESSION_RUNNER_OFFER" ] && [ -z "${SESSION_RUNNER_PICK:-}" ] \
   && command -v fleet_slot_report_session_acked_fresh >/dev/null 2>&1 \
   && fleet_slot_report_session_acked_fresh; then
  sr_stand_down=1
fi
# Drive reservation (#663 producer / #664 consumer): a waiting rehearsal drive
# needs EVERY host lock at once and yields the instant one is busy, so it loses
# to anything that claims in the gap — unboundedly. Stand down BEFORE taking a
# slot; this tick is idempotent and costs nothing deferred. Work already running
# is untouched, and the predicate is TTL-bounded so an abandoned reservation
# expires instead of absorbing every tick forever. The consecutive-defer count
# is session-runner's OWN (not the drive's) — its */10 cadence differs from
# swarm's and triage's, so each consumer tracks its own streak (#664).
SESSION_RUNNER_DRIVE_DEFER_COUNT="${SESSION_RUNNER_DRIVE_DEFER_COUNT:-$SESSION_RUNNER_TMP/matou-session-runner-$sr_slug-drive-defer-count}"
if [ "$sr_stand_down" = 0 ]; then
  if host_capacity_drive_wanted; then
    n="$(host_capacity_consumer_defer_bump "$SESSION_RUNNER_DRIVE_DEFER_COUNT")"
    echo "session-runner: a rehearsal drive has reserved host capacity (#663) — deferring to a ready drive — skipped $n consecutive tick(s)"
    sr_decline host 300 "a rehearsal drive has reserved this host's capacity"
    exit 0
  fi
  host_capacity_consumer_defer_reset "$SESSION_RUNNER_DRIVE_DEFER_COUNT"
  if ! host_capacity_acquire_heavy; then
    echo "session-runner: host capacity pool exhausted — tick absorbed"
    sr_decline host 60 "no free heavy slot on this host (both taken since the last slot report)"
    exit 0
  fi
fi

# ── the host-global limit guard every claude caller rides (#253/#510) ────────
# A session tick is also a limit-park EXIT observer (#100): if the marker is
# stale, close its window with a paired unpark event before deciding to proceed.
claude_limit_sweep
if claude_limit_parked; then
  echo "session-runner: host is limit-parked — quiet tick"
  sr_decline host 900 "this host is parked on the Claude usage limit"
  exit 0
fi

# ── label ids, LOUD on a missing label (never guess an id) ───────────────────
labels_json="$(api "$FORGEJO_API/labels?limit=50")" \
  || { echo "session-runner: cannot read labels — quiet tick"; sr_decline repo 120 "this host could not read the repo's labels"; exit 0; }
label_id() {
  jq -er --arg n "$1" '.[] | select(.name == $n) | .id' <<<"$labels_json" \
    || { echo "session-runner: label '$1' missing on the repo" >&2; return 1; }
}
aw_id="$(label_id agent-working)"
ab_id="$(label_id agent-blocked)"
# ready-for-session's id — the runner drops it from a pr-mode ticket once its PR is
# open (#302), so a drained-by-PR ticket leaves the session lane (the Floor/Board
# Session column) instead of being re-picked every tick. Present by construction
# (the queue read below filters on this very label), so label_id resolves it; a
# repo somehow missing it fails loud here exactly like the two above.
rfs_id="$(label_id ready-for-session)"

# This host's name (pure, no network) — needed by the stale-claim sweep below to
# attribute and clean THIS host's own cross-host claim markers (#125), and reused
# for the pick's host affinity (#89) and the claim arbitration further down.
sr_host="$(session_host_self)"

# session_runner_escalate <issue-number> <note-sentence> — two attempts without
# progress: agent-blocked + a ticket comment + one Mattermost line. Shared by the
# post-session outcome path AND the stale-claim sweep (#63), so a session that
# DIED without its EXIT trap firing is accounted identically to one that ran
# without advancing — the two-failure escalation fires on genuine repeat deaths
# either way.
session_runner_escalate() {
  local n="$1" note="$2"
  echo "session-runner: escalating #$n — two attempts without progress"
  jq -n --argjson l "$ab_id" '{labels: [$l]}' \
    | api -X POST -H 'Content-Type: application/json' -d @- \
        "$FORGEJO_API/issues/$n/labels" >/dev/null || true
  jq -n --arg b "session-runner: two unattended attempts did not advance this ticket — labelled \`agent-blocked\` for a human look (ADR 0174 escalation). $note Remove \`agent-blocked\` (and the stale fail counter if re-arming by hand) to let the runner retry." '{body: $b}' \
    | api -X POST -H 'Content-Type: application/json' -d @- \
        "$FORGEJO_API/issues/$n/comments" >/dev/null || true
  notify ":rotating_light: **session-runner escalated #$n** — two attempts, no progress; \`agent-blocked\`, human look needed. $note"
}

# ── stale-claim sweep (#63) ──────────────────────────────────────────────────
# A session that died without its EXIT trap firing (SIGKILL/OOM/reboot class)
# leaves its agent-working claim on the ticket forever; the picker excludes
# agent-working, so the ticket goes INVISIBLE to every future tick — silently,
# until an operator spots it by eye. Reclaim it before the pick: for each
# ready-for-session issue still carrying agent-working, release the claim iff
# THIS host owns the attempt. Ownership is proven by LOCAL state alone —
# SESSION_RUNNER_STATE is both repo-scoped AND host-local (#35), so an
# attempt-$n marker existing here means THIS host (not a peer host, not another
# repo) ran that attempt; a claim with no local marker belongs to a peer's slot
# or another repo and is left untouched. We hold the repo-scoped flock above, so
# no session of OURS is live. Only reclaim a marker older than
# SESSION_RUNNER_TIMEOUT + slack — a younger one is a live session on a slow
# ticket, never swept. A reclaim IS the failed attempt it was (bump fail-$n), so
# the two-failure escalation still fires on genuine repeat deaths.
SESSION_RUNNER_STALE_SLACK="${SESSION_RUNNER_STALE_SLACK:-300}"
stale_after=$(( SESSION_RUNNER_TIMEOUT + SESSION_RUNNER_STALE_SLACK ))
# Claim TTL for the cross-host arbitration below (#1412): a `swarm-claim` comment
# older than this is a TOMBSTONE, not a live contender. A session is bounded by
# SESSION_RUNNER_TIMEOUT, so a claim that has outlived timeout+slack cannot be a
# running session — the same ceiling this stale agent-working sweep already uses
# to prove a claim dead, reused so a dead peer's lingering claim on a
# ready-for-session ticket (which no sweep visits) cannot outrank a live claim.
SESSION_RUNNER_CLAIM_TTL="${SESSION_RUNNER_CLAIM_TTL:-$stale_after}"
sweep_queue="$(api "$FORGEJO_API/issues?state=open&type=issues&labels=ready-for-session&limit=50")" || sweep_queue=""
if [ -n "$sweep_queue" ]; then
  sweep_now="$(date +%s)"
  for sn in $(jq -r '[.[] | select(([.labels[].name] | index("agent-working")) != null)] | .[].number' <<<"$sweep_queue" 2>/dev/null || true); do
    am="$SESSION_RUNNER_STATE/attempt-$sn"
    [ -f "$am" ] || continue                                   # no local marker → a peer host / another repo owns this claim
    [ $(( sweep_now - $(stat -c %Y "$am") )) -gt "$stale_after" ] || continue   # younger than timeout+slack → a live slow session
    echo "session-runner: #$sn carries a stale agent-working claim (attempt older than ${stale_after}s, no live session) — releasing and counting the failed attempt (#63)"
    api -X DELETE "$FORGEJO_API/issues/$sn/labels/$aw_id" >/dev/null 2>&1 || true
    # Also drop THIS host's stale cross-host claim marker (#125): releasing
    # agent-working takes the ticket off every future sweep (the sweep only
    # visits agent-working tickets), so a `swarm-claim host=<us>` comment left
    # behind would make every future picker LOSE the lowest-id arbitration to a
    # dead session and wedge the ticket forever. A peer host's stale marker is
    # cleaned by that peer's own sweep; agent-working hides the ticket until then.
    for scid in $(api "$FORGEJO_API/issues/$sn/comments" \
        | jq -r --arg h "$sr_host" '.[] | select((.body // "") | startswith("swarm-claim host=" + $h + " ")) | .id' 2>/dev/null || true); do
      api -X DELETE "$FORGEJO_API/issues/comments/$scid" >/dev/null 2>&1 || true
    done
    sfails=$(( $(cat "$SESSION_RUNNER_STATE/fail-$sn" 2>/dev/null || echo 0) + 1 ))
    echo "$sfails" > "$SESSION_RUNNER_STATE/fail-$sn"
    if [ "$sfails" -ge 2 ]; then
      session_runner_escalate "$sn" "The prior session left no exit trace (SIGKILL/OOM/reboot class); its stale claim was swept (#63)."
    fi
  done
fi

# ── stood down: the dispatcher allocates this host's session work ────────────
if [ "$sr_stand_down" = 1 ]; then
  echo "session-runner: the fleet dispatcher allocates this host's session work (fresh acknowledgement, ADR 0010) — tick stands down after housekeeping"
  exit 0
fi

# ── pick: priority first, then oldest; hard filters in jq, per-ticket checks
#    (deps, cooldown, fail cap) in the loop ────────────────────────────────────
if [ -n "${SESSION_RUNNER_PICK:-}" ]; then
  candidates="$SESSION_RUNNER_PICK"
else
  queue="$(api "$FORGEJO_API/issues?state=open&type=issues&labels=ready-for-session&limit=50")" \
    || { echo "session-runner: cannot read the queue — quiet tick"; sr_decline repo 120 "this host could not read the session queue"; exit 0; }
  candidates="$(jq -r --arg drive "$REHEARSAL_DRIVE_ISSUE" '
    [ .[]
      | select(.state == "open")
      | select( (.number | tostring) != $drive )
      | select( ([.labels[].name] | index("deferred"))      == null )
      | select( ([.labels[].name] | index("agent-blocked")) == null )
      | select( ([.labels[].name] | index("agent-working")) == null )
    ]
    | sort_by((if ([.labels[].name] | index("priority")) != null then 0 else 1 end), .number)
    | .[].number' <<<"$queue")"
  # An offered tick (ADR 0010) works the OFFERED ticket or nothing. It must still
  # be a candidate by this host's own read of the queue — the same label filter
  # as any tick — so a ticket relabelled since the dispatcher read it is declined,
  # never worked on the dispatcher's word.
  if [ -n "$SESSION_RUNNER_OFFER" ]; then
    if grep -qx "$SESSION_RUNNER_OFFER" <<<"$candidates"; then
      candidates="$SESSION_RUNNER_OFFER"
      echo "session-runner: offered #$SESSION_RUNNER_OFFER by the fleet dispatcher (ADR 0010)"
    else
      echo "session-runner: offered #$SESSION_RUNNER_OFFER is not workable by this host's read of the queue — declined"
      sr_decline ticket 600 "not in this host's workable session queue (relabelled, claimed or closed since it was offered)"
      candidates=""
    fi
  fi
fi

# sr_issue_body <n> — the ticket's body, from the queue read we already hold
# (the list endpoint carries `.body`, so the host filter below costs ZERO extra
# API calls on the normal path). Only the SESSION_RUNNER_PICK rollout path,
# which skips the queue read entirely, pays a fetch. A body we cannot read is
# empty — i.e. "any host", the pre-#89 behaviour, never a hard fail.
sr_issue_body() {
  local n="$1" b=""
  if [ -n "${queue:-}" ]; then
    b="$(jq -r --arg n "$n" '.[] | select((.number|tostring) == $n) | .body // ""' <<<"$queue" 2>/dev/null || true)"
    [ -n "$b" ] && { printf '%s\n' "$b"; return 0; }
  fi
  api "$FORGEJO_API/issues/$n" | jq -r '.body // ""' 2>/dev/null || true
}

pick=""
for n in $candidates; do
  # host affinity (#89) FIRST — cheapest check, and the one that must never
  # reach the fail counter: a ticket pinned to another host's standing is not
  # this host's failed attempt, it is not this host's ticket at all. Skipping
  # here (before the claim, the attempt marker and fail-$n) is what stops a
  # correctly-labelled ticket walking itself to agent-blocked on two hosts that
  # could never have done it.
  sr_want="$(session_host_marker "$(sr_issue_body "$n")")"
  if ! session_host_match "$sr_want" "$sr_host"; then
    echo "session-runner: #$n is declared for host(s) '$sr_want' — this host is '$sr_host'; skipped (not an attempt, #89)"
    sr_decline ticket 21600 "the ticket is declared for host(s) '$sr_want' (session-host marker)"
    continue
  fi
  # cooling down after a failed attempt? (mtime-fresh attempt marker)
  am="$SESSION_RUNNER_STATE/attempt-$n"
  if [ "$SESSION_RUNNER_COOLDOWN" -gt 0 ] && [ -f "$am" ] \
     && [ $(( $(date +%s) - $(stat -c %Y "$am") )) -le "$SESSION_RUNNER_COOLDOWN" ]; then
    echo "session-runner: #$n cooling down — skipped"
    sr_decline ticket "$(( SESSION_RUNNER_COOLDOWN - ( $(date +%s) - $(stat -c %Y "$am") ) ))" "cooling down after an attempt on this host that did not advance it"
    continue
  fi
  # already escalated? (belt to agent-blocked's braces)
  if [ -f "$SESSION_RUNNER_STATE/fail-$n" ] && [ "$(cat "$SESSION_RUNNER_STATE/fail-$n")" -ge 2 ]; then
    echo "session-runner: #$n failed twice — escalated, skipped"
    sr_decline ticket 86400 "two attempts on this host did not advance it (escalated)"
    continue
  fi
  # how the ticket lands (#164): push or pr. #302 lets the session WORK a pr-mode
  # ticket — the prompt branches on the mode resolved here, opening the ticket's PR
  # through the rail (land-pr.sh) instead of pushing main, so pr-default repos drain
  # without a human opening each PR by hand. landing_mode_for resolves BOTH the
  # per-ticket `landing-pr` label and a pr-DEFAULT repo. Only the UNRESOLVABLE case
  # stays a skip: #165's fail-CLOSED posture (an unreadable ticket, or an
  # off-allowlist landing-* label) must never risk landing a ticket the wrong way,
  # so it is skipped — not this runner's ticket, NOT a failed attempt (no claim/
  # attempt marker/fail-$n) — rather than guessed.
  if ! sr_landing="$(landing_mode_for "$n" 2>/dev/null)"; then
    echo "session-runner: #$n — cannot resolve how it lands; skipped rather than risk landing it the wrong way (#165/#302, not an attempt)"
    sr_decline ticket 1800 "this host cannot resolve how the ticket lands (push or pr)"
    continue
  fi
  if [ "$sr_landing" = pr ]; then
    # Already handed to review? A pr-mode ticket with an OPEN agent PR is past the
    # session's job (a human merges it), so it does not belong in the session
    # queue. Drop ready-for-session — it leaves the Session lane and is never
    # re-picked — and skip it, not an attempt. This also self-heals a session
    # SIGKILLed after it opened the PR but before the outcome path could unqueue
    # it, so no second full session is ever spent reopening the same PR.
    if sr_existing_pr="$(landing_open_pr_for "$n" 2>/dev/null)" && [ -n "$sr_existing_pr" ]; then
      echo "session-runner: #$n already has an open PR (#$sr_existing_pr) — handed to review; dropping ready-for-session, skipped (#302, not an attempt)"
      api -X DELETE "$FORGEJO_API/issues/$n/labels/$rfs_id" >/dev/null 2>&1 || true
      sr_decline ticket 3600 "the ticket already has an open pull request (handed to review)"
      continue
    fi
  fi
  open_deps="$(api "$FORGEJO_API/issues/$n/dependencies?limit=50" \
    | jq '[.[] | select(.state == "open")] | length')" \
    || { echo "session-runner: #$n dependency check failed — skipped (never run on an unverified frontier)"; sr_decline ticket 120 "this host could not read the ticket's dependencies"; continue; }
  [ "$open_deps" = "0" ] || { echo "session-runner: #$n blocked by $open_deps open issue(s) — skipped"; sr_decline ticket 300 "blocked by $open_deps open issue(s)"; continue; }
  pick="$n"; break
done
[ -n "$pick" ] || { echo "session-runner: nothing workable in the session queue — quiet tick"; exit 0; }
# An offered ticket that got this far is being taken: drop anything a skipped
# sibling wrote (there is none on an offered tick, but the file must not carry a
# stale refusal of a ticket this host goes on to claim).
[ -z "$SESSION_RUNNER_DECLINE_FILE" ] || : >"$SESSION_RUNNER_DECLINE_FILE" 2>/dev/null || true

issue="$(api "$FORGEJO_API/issues/$pick")" || { echo "session-runner: cannot read #$pick — quiet tick"; sr_decline ticket 120 "this host could not read the ticket"; exit 0; }
title="$(jq -r '.title' <<<"$issue")"
body="$(jq -r '.body' <<<"$issue")"
echo "session-runner: picked #$pick — $title"

# ── claim: agent-working, released on every exit path ────────────────────────
claimed=0
sr_claim_id=""   # the cross-host claim marker comment id (#125), set at arbitration below
release_claim() {
  [ "$claimed" = 1 ] || return 0
  # Drop the cross-host claim marker (#125) first, then the label — so NO exit
  # path (a lost race, a limit park, a graceful advance, a trapped signal) leaves
  # an orphan `swarm-claim` comment that would make every future picker lose the
  # lowest-id arbitration to us.
  if [ -n "${sr_claim_id:-}" ]; then
    curl -sf --max-time 30 -X DELETE -H "Authorization: token $FORGEJO_TOKEN" \
      "$FORGEJO_API/issues/comments/$sr_claim_id" >/dev/null 2>&1 || true
  fi
  curl -sf --max-time 30 -X DELETE -H "Authorization: token $FORGEJO_TOKEN" \
    "$FORGEJO_API/issues/$pick/labels/$aw_id" >/dev/null 2>&1 || true
  claimed=0
}
# swarm.db trace (#447/#81): a session it ACTUALLY starts opens a run row +
# a live-session process row below (set session_recorded=1 at that choke point).
# The EXIT trap finalises them — the SAME kills-finalise discipline run-swarm
# uses (swarm-db.py invariant 2): a graceful exit closes the process row and
# stamps the run verdict; a SIGKILL/OOM/reboot leaves the process row OPEN
# (ended_at NULL = believed alive = the #435 wedge marker every monitor already
# reads). A tick that never started a session (kill switch, absorbed, parked,
# nothing workable) records NOTHING — session_recorded stays 0 (no per-empty
# -tick noise, the ticket's own requirement).
session_recorded=0
sr_run_db_id=""
sr_verdict=""       # set at each intentional post-start exit; else derived
sr_on_exit() {
  local ec=$?
  release_claim
  # Belt-and-braces (slot-aware fleet): the normal path already clears the
  # holder sidecar via host_capacity_release_heavy; a limit-park/timeout exit
  # (line ~472) leaves the process's flock to the kernel but the sidecar FILE
  # survives it — clear it here too so no exit path orphans a stale holder.
  # Idempotent (safe when nothing is held) and best-effort, like this trap's
  # other cleanup.
  host_capacity_holder_clear_held 2>/dev/null || true
  [ "$session_recorded" = 1 ] || return 0
  # A session that ends WITHOUT reaching the release above (a limit park, a
  # trapped signal) still frees its slot now: release it and say so, so the
  # dispatcher does not carry a dead session until the host's next tick.
  if [ -n "${HOST_CAPACITY_HELD_SLOT:-}" ]; then
    host_capacity_release_heavy 2>/dev/null || true
    command -v fleet_slot_report_emit >/dev/null 2>&1 && fleet_slot_report_emit end >/dev/null 2>&1 || true
  fi
  local now reason
  now="$(date +%s)"
  reason="${sr_verdict:-died-in:session}"
  swarmdb proc-close --run "$sr_run_db_id" --ref "$$" --ended "$now"
  swarmdb_run_end "$sr_run_db_id" "$reason" "$reason" "$ec" "$now"
}
trap sr_on_exit EXIT
# Kills finalise the trace (invariant 2): a graceful SIGTERM/SIGINT (systemd
# stop, an operator ^C) is routed through the EXIT trap so the process row
# closes cleanly, exactly as run-swarm routes its own signals. An untrappable
# SIGKILL/OOM/reboot cannot reach here — its open row is the wedge marker, by
# design. 143 = 128+SIGTERM, 130 = 128+SIGINT.
sr_on_signal() { sr_verdict="killed:$1"; trap - EXIT; (exit "$2"); sr_on_exit; exit "$2"; }
trap 'sr_on_signal SIGTERM 143' TERM
trap 'sr_on_signal SIGINT 130' INT
jq -n --argjson l "$aw_id" '{labels: [$l]}' \
  | api -X POST -H 'Content-Type: application/json' -d @- \
      "$FORGEJO_API/issues/$pick/labels" >/dev/null \
  || { echo "session-runner: could not claim #$pick — quiet tick"; sr_decline ticket 120 "this host could not post its claim on the ticket"; exit 0; }
claimed=1

# ── cross-host claim arbitration (#125): before the expensive checkout+session ─
# agent-working is an ADDITIVE label POST, not a compare-and-swap, so two hosts
# draining one ready-for-session queue can both pick THIS ticket in the same
# window and both claim it — a full standing session wasted on the loser (it only
# discovers the collision after its session, on the rebase). Adopt the swarm's
# own leader election (claim-lib.sh) so both fleets speak ONE claim language:
# post a `swarm-claim host= run=` marker, re-read every claim on the ticket, and
# proceed only if OURS is the lowest one. A loser RELEASES (marker + label) and
# stands down cheaply, BEFORE the clone/reset and the claude call — a lost race
# is NOT a failed attempt, so no attempt marker, no fail-$n, no escalation, no
# swarm.db row. The run population here is the session-runners' own, not the
# swarm's, so every present claim counts as a live contender (a peer session-
# runner's run= is a pid, never a swarm run number): the arbitration reduces to
# lowest-comment-id-wins — the host-id/timestamp tiebreak that does not depend on
# the swarm run population. This shrinks the race to one round-trip; it is not a
# distributed CAS (unavailable over Forgejo labels — the swarm's own protocol
# carries the same residual non-atomicity), matching the swarm's bound.
# The 4th argument marks this as a SESSION claim with its own ttl (#348): run=
# here is a pid, so the swarm janitor must age the claim, never look the pid up
# among swarm runs — it used to sweep a live session's claim on its second pass,
# and a second host then started a full session on the same ticket.
sr_claim_id="$(claim_post "$pick" "$sr_host" "$$" "$SESSION_RUNNER_CLAIM_TTL" 2>/dev/null || true)"
if [ -n "$sr_claim_id" ] && [ "$sr_claim_id" != null ]; then
  # Alive-set = every run whose claim comment is YOUNGER than the claim TTL
  # (#1412). Counting EVERY present claim as live — as this did — let one dead
  # peer's lingering `swarm-claim` comment (a TOMBSTONE: no sweep reaps it once
  # the ticket is back to ready-for-session, since janitor_sweep and the #63
  # stale-claim sweep both only visit agent-working) outrank every future live
  # claim by its lower comment id, forever (#1373 sat ready-for-session for an
  # hour). TTL-expiring the tombstone drops it from the set, so claim_won skips
  # it and a live claim can win; a genuinely live peer's claim is fresh and still
  # wins the race. Our own just-posted claim is fresh by construction and, either
  # way, short-circuits claim_won by id. A forge blip building the set falls back
  # to '[]' (claim_won then rests on the own-id short-circuit), never a wedge.
  sr_alive="$(claim_fresh_runs "$pick" "$SESSION_RUNNER_CLAIM_TTL" 2>/dev/null || echo '[]')"
  if ! claim_won "$pick" "$sr_claim_id" "${sr_alive:-[]}"; then
    echo "session-runner: #$pick — a peer host's claim outranks ours (#125); standing down before the session (a lost race is not a failed attempt)"
    sr_decline ticket 600 "a peer host's claim on the ticket outranks this host's"
    release_claim
    exit 0
  fi
  echo "session-runner: #$pick — won the cross-host claim ($sr_claim_id); proceeding (#125)"
  # Re-assert agent-working now the claim comment exists (#348). The label went
  # on a few seconds BEFORE the claim was posted, and in that gap a swarm
  # janitor pass sees a label with no claim behind it and removes it as an
  # orphan. The POST is additive and idempotent; best-effort, never a wedge.
  jq -n --argjson l "$aw_id" '{labels: [$l]}' \
    | api -X POST -H 'Content-Type: application/json' -d @- \
        "$FORGEJO_API/issues/$pick/labels" >/dev/null 2>&1 || true
else
  # claim_post failed (a forge blip): can't arbitrate, so fall back to today's
  # behaviour and run — the rare unarbitrated race is the pre-#125 status quo,
  # never a wedge. Normalise the id to empty so release_claim skips the marker
  # DELETE (there is nothing to delete).
  sr_claim_id=""
  echo "session-runner: #$pick — could not post a cross-host claim marker; proceeding unarbitrated (#125)"
fi

# ── dedicated checkout (NEVER the shared swarm checkout — peers work there) ──
# The clone + fetch + reset --hard origin/main + clean + core.hooksPath wiring now
# runs in sr_self_refresh at the TOP of the tick (#319), under the same per-
# checkout owner lock, so the checkout is already at origin/main here — whether or
# not this tick picked a ticket. A tick that reaches this point won the claim and
# is about to run the session against that already-refreshed tree.

# ── the session: one headless claude, riding the #510 failover ───────────────
# Stamp the factory git identity (#19) so the session's commits carry
# "…(session-runner@<host>)", never the host user's ~/.gitconfig. Belt to the
# identity_require seam's braces (#31): a stamp that claims the contract but is
# missing the symbol still names the fix instead of `command not found`.
command -v swarm_git_identity >/dev/null || {
  echo "identity: swarm_git_identity missing from swarm-identity.sh — re-run: onboard.sh identity ${REPO_SLUG:-<owner/repo>} .sandcastle/swarm-identity.sh" >&2
  exit 2
}
swarm_git_identity session-runner
ts="$(date -u +%Y%m%dT%H%M%SZ)"
log="$SESSION_RUNNER_STATE/logs/run-$pick-$ts.log"
touch "$SESSION_RUNNER_STATE/attempt-$pick"
# Label the pooled slot this session holds (slot-aware fleet): the fleet
# monitor reads <slot>.holder to show what each slot is busy with — a session
# writes no swarm.db run row, so without this it is invisible there.
host_capacity_holder_write "${HOST_CAPACITY_HELD_SLOT:-}" session "$pick" "$REPO_SLUG" session-runner
# Tell the fleet dispatcher this slot is now taken by a session (ADR 0009 ruling
# A's `take` moment, ADR 0010): without it the dispatcher learns of a session
# only at the host's next two-minute tick and can offer the slot away meanwhile.
# Best-effort and silent with no dispatcher declared — it never fails a tick.
# ONLY under a DECLARED host name (SWARM_HOST or HOST_NAME, the registry's name):
# a session cron line sets neither on every host, and the report's fallback — the
# machine's own hostname — is not the name the fleet knows the host by, so a
# report sent under it shows the dispatcher a host that does not exist, with
# free slots it would dispatch swarm work to. No declared name = no report; the
# host's own queue tick reports this slot within its cadence, as it always did.
sr_slot_report() {
  [ -n "${SWARM_HOST:-${HOST_NAME:-}}" ] || return 0
  command -v fleet_slot_report_emit >/dev/null 2>&1 && fleet_slot_report_emit "$1" >/dev/null 2>&1 || true
}
sr_slot_report take
prompt="$(cat "$SESSION_RUNNER_PROMPT_FILE")

Ticket #$pick: $title

Landing mode for this ticket (resolved by the runner): $sr_landing

$body"
claude_select_token

# ── swarm.db: THIS is the choke point where a session actually starts ─────────
# One run row (trigger `session`, repo-scoped so the fleet monitor's per-repo
# reads attribute it), one live-session process row (kind `session`, ref the pid
# — ended_at NULL = believed alive), and one attempt row for the ticket (issue
# known at claim). Success is EARNED (invariant 1): the attempt inserts at the
# DB DEFAULT 'fail' and is promoted to 'success' only on the advanced outcome
# below; a limit-park / not-advanced / death keeps 'fail'. Spend IS recorded now
# (#94): the claude call below runs with `--output-format json`, whose usage block
# becomes ONE aggregate `spend` row attributed to the active account — closing the
# #81 gap where a session's real account budget was invisible to the Usage tab.
sr_run_db_id="session-$sr_slug-$(date +%s)-$$"
sr_started="$(date +%s)"
# The executing host (#202), stamped on the run row so spend groups per-device
# (`spend-by --group …,host`). SWARM_HOST is the pool-claim name; `hostname` the
# bare-host fallback — the same formula run-swarm.sh uses.
sr_host="${SWARM_HOST:-$(hostname 2>/dev/null || echo unknown)}"
swarmdb_run_start "$sr_run_db_id" "$REPO_SLUG" session "$sr_started" "$sr_host"
swarmdb proc-open --run "$sr_run_db_id" --kind session --ref "$$" \
  --command "session-runner #$pick — $title" --started "$sr_started"
swarmdb attempt --run "$sr_run_db_id" --issue "$pick" --started "$sr_started"
session_recorded=1

# `--output-format json` so the call's usage block is captured for the #94 spend
# row: the JSON result lands in $result, diagnostics in $log, and the JSON is then
# folded into $log so the operator log AND the limit scan below still see the full
# session output whichever stream a refusal lands in.
result="$SESSION_RUNNER_STATE/logs/run-$pick-$ts.result.json"
attempt=1
while :; do
  ( cd "$SESSION_RUNNER_CHECKOUT" && timeout "$SESSION_RUNNER_TIMEOUT" claude --model "$SWARM_MODEL" \
      --permission-mode acceptEdits --allowedTools "Edit,Write,Bash,WebFetch,WebSearch" \
      --output-format json -p "$prompt" ) > "$result" 2>"$log" || true
  cat "$result" >> "$log" 2>/dev/null || true
  if claude_limit_hit "$log"; then
    if [ "$attempt" = 1 ] && claude_failover; then
      attempt=2
      echo "session-runner: Claude account limited — failed over to account $(claude_active_account); retrying once"
      continue
    fi
    claude_limit_park
    sr_decline host 900 "this host hit the Claude usage limit and parked"
    sr_verdict="limit-parked"   # not a ticket failure; the run row records why the session ended without advancing
    echo "session-runner: Claude usage limit — parked the host; #$pick is untouched (not a failure)"
    notify ":hourglass_flowing_sand: **session-runner parked — Claude limit** while holding #$pick; claim released, the ticket re-queues after the window."
    exit 0
  fi
  break
done

# ── spend: attribute the session's token usage to the active account (#94) ────
# #81 recorded the run/process/attempt rows but NO spend, so every completed
# session's real account budget was invisible to the fleet Usage tab. The
# `--output-format json` result captured above carries the call's usage block;
# turn it into ONE aggregate spend row via the shared swarm-db-lib helper
# (triage/heal adopt the same helper next, #91/#92) — the same account-attributed
# shape record-run-result.sh writes for swarm iterations. Best-effort: a
# usage-less / unparseable result writes nothing and never reds the tick.
sr_account="$(claude_active_account)"
if [ "$(swarmdb_spend_from_result "$sr_run_db_id" "$pick" "$sr_account" "$result")" = 1 ]; then
  echo "session-runner: recorded the session's token spend for account $sr_account (#94)"
fi

# ── freed slot → one backstop nudge (#45) ────────────────────────────────────
# The heavy claude session is done: release the pooled slot NOW (process exit
# would too, but an explicit release lets the nudge's backstop tick see the slot
# already free) and fire exactly ONE backstop nudge. Only a COMPLETED session
# reaches here — every yield/absorb/limit-park path exited above — so this is
# one nudge per session end, none on a yielded or absorbed tick.
host_capacity_release_heavy
sr_slot_report end   # the freed slot, in seconds rather than at the next tick (ADR 0010)
session_runner_nudge

# ── outcome: the ticket itself is the verdict ────────────────────────────────
after="$(api "$FORGEJO_API/issues/$pick")" || after=""
state_after="$(jq -r '.state // "unknown"' <<<"$after")"
still_session="$(jq -r '[.labels[].name] | index("ready-for-session") != null' <<<"$after" 2>/dev/null || echo true)"
# pr-mode (#302): the session lands through a pull request a HUMAN merges — it does
# NOT close the ticket (close-report leaves it open) and need not relabel. An OPEN
# agent PR for this ticket IS the advance: the work is handed to review. Recognise
# it, drop ready-for-session so the drained ticket leaves the session lane (never
# re-picked), and fall into the advanced path below. A push-mode ticket is judged
# exactly as before (closed, or ready-for-session already gone). Guarded on the
# push outcomes so a pr ticket the session DID close/relabel is not double-handled.
if [ "$sr_landing" = pr ] && [ "$state_after" != closed ] && [ "$still_session" != false ]; then
  if sr_opened_pr="$(landing_open_pr_for "$pick" 2>/dev/null)" && [ -n "$sr_opened_pr" ]; then
    echo "session-runner: #$pick — opened PR #$sr_opened_pr; dropping ready-for-session (handed to review, #302)"
    api -X DELETE "$FORGEJO_API/issues/$pick/labels/$rfs_id" >/dev/null 2>&1 || true
    still_session=false
  fi
fi
if [ "$state_after" = "closed" ] || [ "$still_session" = "false" ]; then
  echo "session-runner: #$pick outcome: advanced (state=$state_after, ready-for-session=$still_session)"
  rm -f "$SESSION_RUNNER_STATE/fail-$pick"
  # Success is EARNED — promote the attempt from its DEFAULT 'fail' (invariant 1).
  swarmdb attempt --run "$sr_run_db_id" --issue "$pick" --status success --close-outcome advanced
  sr_verdict="advanced"
  notify ":white_check_mark: **session-runner** worked #$pick — $title (state=$state_after). Log: \`$log\` on the workstation."
  exit 0
fi

sr_verdict="not-advanced"   # the attempt keeps its DEFAULT 'fail' — success was never earned
fails=$(( $(cat "$SESSION_RUNNER_STATE/fail-$pick" 2>/dev/null || echo 0) + 1 ))
echo "$fails" > "$SESSION_RUNNER_STATE/fail-$pick"
echo "session-runner: #$pick outcome: not advanced (attempt $fails)"
if [ "$fails" -ge 2 ]; then
  session_runner_escalate "$pick" "Latest session log: \`$log\` on the workstation."
else
  notify ":warning: **session-runner** attempt $fails on #$pick did not advance it — cooling down, will retry. Log: \`$log\`."
fi
exit 0
