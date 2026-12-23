#!/usr/bin/env bash
# Offline test for verify-lib.sh — the VERIFY seam of run-swarm.sh (#2): the two
# questions asked AFTER the sandcastle run says "success" and BEFORE anything
# lands.
#
#   1. Did a worker ever actually SPAWN? (#435's green wedge) A non-empty ready
#      set that concludes green with ZERO worker births is the stall that twice
#      cost hours of pure archaeology — fail LOUD instead of green-and-empty.
#   2. Did a worker edit the MACHINERY that judges its work? (#445) Fingerprint
#      `.sandcastle/`+`.forgejo/` before and after, attribute, roll back, refuse
#      to push.
#
# runlog-lib.sh owns the wedge predicate, protected-paths-lib.sh the fingerprint
# /rollback and fence-lib.sh the container bound — each with its own test. What
# lived inline in run-swarm.sh, and lives here, is the watcher lifecycle and the
# two rulings built on those primitives.
#
# Run: bash .sandcastle/tests/verify-lib-test.sh
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
sc="$here/.."

fail() { echo "FAIL: $1" >&2; exit 1; }
pass=0
tmp="$(mktemp -d)"; trap 'rm -rf "$tmp"' EXIT
mkdir -p "$tmp/bin"
# Sandbox the protected-path snapshot tmproot under $tmp so the suite never
# writes into the real /tmp tmpfs (and so the reaper group below is isolated) — #761.
export VERIFY_PP_TMPROOT="$tmp/pp-snapshots"

. "$sc/runlog-lib.sh"
. "$sc/fence-lib.sh"
. "$sc/protected-paths-lib.sh"
. "$sc/verdict-lib.sh"
. "$sc/git-net-lib.sh"   # #401: verify's host-side git fetch/push run through git_net's wall-clock ceiling
. "$sc/verify-lib.sh"

export VERIFY_NOTIFY="$tmp/bin/notify.sh"
cat > "$VERIFY_NOTIFY" <<'SH'
#!/usr/bin/env bash
printf '%s\n---\n' "$1" >> "${NOTIFY_LOG:?}"
SH
chmod +x "$VERIFY_NOTIFY"
export NOTIFY_LOG="$tmp/notify.log"
swarmdb_wedge() { printf 'wedge %s %s\n' "$1" "$2" >> "$tmp/db.log"; }
swarmdb_event() { printf 'event %s %s\n' "$3" "$4" >> "$tmp/db.log"; }
swarmdb()       { printf 'swarmdb %s\n' "$*" >> "$tmp/db.log"; }

# ── 0. the host-side network calls run through git_net's wall-clock ceiling (#401)
# A bare `git fetch origin main` here once hung 38+ min holding a heavy slot: the
# stall config git_net_guard sets cannot see a call wedged before any transfer.
grep -qE 'git_net +-C "\$workspace" +fetch' "$sc/verify-lib.sh" \
  || fail "verify's origin refresh must run through git_net, not bare git (#401)"
grep -qE 'git_net +push origin "HEAD:refs/heads/\$rescue"' "$sc/verify-lib.sh" \
  || fail "verify's rescue park must run through git_net, not bare git (#401)"
# the entry point must source git-net-lib.sh BEFORE verify-lib.sh so git_net is defined
awk '/git-net-lib\.sh/{n=NR} /verify-lib\.sh/{v=NR} END{exit !(n && v && n<v)}' "$sc/run-swarm.sh" \
  || fail "run-swarm.sh must source git-net-lib.sh before verify-lib.sh (#401)"
pass=$((pass+1))

# ── 1. counting worker births ─────────────────────────────────────────────
# Sandcastle starts each iteration's worker as `docker run -d --name
# sandcastle-<uuid>`, so a `create` event whose name begins `sandcastle-` is
# proof a worker actually spawned. The earlier unnamed nix-seed containers must
# never be counted.
cap="$tmp/births"
cat > "$cap" <<'EOF'
sandcastle-worker-20260823-101112-a1b2c3
/sandcastle-worker-20260823-101500-d4e5f6
some-unrelated-container
sandcastle-worker-20260823-101112-a1b2c3
EOF
[ "$(verify_worker_count "$cap")" = 3 ] || fail "3 sandcastle-* creations expected, got $(verify_worker_count "$cap")"
[ "$(verify_born_workers "$cap" | wc -l)" = 2 ] || fail "2 DISTINCT worker names expected"
verify_born_workers "$cap" | grep -q 'unrelated' && fail "a non-sandcastle container must never count as a worker"
: > "$cap"
[ "$(verify_worker_count "$cap")" = 0 ] || fail "an empty capture counts 0, not empty-string"
[ "$(verify_worker_count "$tmp/never-written")" = 0 ] || fail "an absent capture counts 0"
pass=$((pass+1))

# ── 2. the #435 green wedge ───────────────────────────────────────────────
run_verify() { # run_verify <capture> <ready-count> -> RC
  RC=0
  verify_workers "$1" "$2" "7,9" run-1 1700000000 Acme/widget >"$tmp/out" 2>&1 || RC=$?
}

# healthy: workers born → rc 0, and each born worker is mirrored as a FINALISED
# processes row (the contrast that makes an open wedge row legible)
rm -f "$tmp/db.log" "$NOTIFY_LOG"
printf 'sandcastle-a\nsandcastle-b\n' > "$cap"
run_verify "$cap" 2
[ "$RC" = 0 ] || fail "a run with workers must pass verify, got $RC"
[ "$(grep -c 'proc-open' "$tmp/db.log" || true)" = 2 ] || fail "each born worker needs a finalised processes row: $(cat "$tmp/db.log")"
grep -q wedge "$tmp/db.log" 2>/dev/null && fail "a healthy run must not write a wedge row"
[ ! -s "$NOTIFY_LOG" ] || fail "a healthy run announces nothing here"
[ ! -f "$cap" ] || fail "the capture file must be cleaned up"
pass=$((pass+1))

# the wedge: a NON-empty ready set, sandcastle green, ZERO births → fail loud
rm -f "$tmp/db.log" "$NOTIFY_LOG"; : > "$cap"
SWARM_EXIT_REASON=""
run_verify "$cap" 2
[ "$RC" = 1 ] || fail "a green run with no worker must fail LOUD, got $RC"
[ "$SWARM_EXIT_REASON" = "no-worker-spawned" ] || fail "the wedge's reason must be named, got '$SWARM_EXIT_REASON'"
grep -q '435 green wedge' <<<"${VERDICT_STAGE:-}" || fail "the verdict stage must key on the wedge, got '${VERDICT_STAGE:-}'"
grep -q 'wedge run-1 7,9' "$tmp/db.log" || fail "the wedge must leave its swarm.db evidence: $(cat "$tmp/db.log")"
grep -q 'spawned no worker' "$NOTIFY_LOG" || fail "the wedge must alarm: $(cat "$NOTIFY_LOG")"
grep -q 'debounce stamp is cleared' "$NOTIFY_LOG" || fail "the notice must say the next trigger retries"
pass=$((pass+1))

# an EMPTY ready set is not this wedge (run-swarm exits before verify), and a
# capture that never existed (docker unavailable) is not a wedge either — a
# build/run that needed docker already failed loud
rm -f "$tmp/db.log" "$NOTIFY_LOG"; : > "$cap"
run_verify "$cap" 0
[ "$RC" = 0 ] || fail "an empty ready set must never be read as a wedge"
grep -q wedge "$tmp/db.log" 2>/dev/null && fail "an empty ready set must not write a wedge row"
pass=$((pass+1))

# ── 3. the watcher lifecycle ──────────────────────────────────────────────
# A LIVE `docker events` stream survives a 3h run where a post-hoc --since query
# could age out of the daemon's event buffer. --since replays from the run's
# start too, so a worker born in the millisecond before the stream attaches is
# still caught.
cat > "$tmp/bin/docker" <<'SH'
#!/usr/bin/env bash
echo "docker $*" >> "${DOCKER_LOG:?}"
case "${1:-}" in
  events) printf 'sandcastle-from-stream\n'; sleep 30 ;;
  *) : ;;
esac
SH
chmod +x "$tmp/bin/docker"
export DOCKER_LOG="$tmp/docker.log"
cap2="$tmp/births2"; : > "$cap2"; : > "$DOCKER_LOG"
PATH="$tmp/bin:$PATH" verify_watch_start "$cap2" 1700000000
[ -n "$VERIFY_EVENTS_PID" ] || fail "the birth watcher must be started when docker is present"
[ -n "$VERIFY_FENCE_PID" ] || fail "the D3 container fence watcher must be started alongside it (#568)"
for _ in 1 2 3 4 5 6 7 8 9 10; do [ -s "$cap2" ] && break; sleep 0.3; done
grep -q sandcastle-from-stream "$cap2" || fail "the stream's births must land in the capture file"
grep -q -- '--since 1700000000' "$DOCKER_LOG" || fail "the stream must replay from the run's start (no startup race)"
grep -q -- 'event=create' "$DOCKER_LOG" || fail "the stream must filter to container creations"
verify_watch_stop
[ -z "$VERIFY_EVENTS_PID" ] || fail "stopping must clear the pid so the EXIT trap never re-kills a dead one"
[ -z "$VERIFY_FENCE_PID" ] || fail "stopping must clear the fence pid too"
pass=$((pass+1))

# docker unavailable → no watcher, no false failure (the wedge check is simply
# skipped rather than reding a run)
: > "$cap2"
PATH="$tmp/empty-bin" verify_watch_start "$cap2" 1700000000 2>/dev/null || true
[ -z "$VERIFY_EVENTS_PID" ] || fail "no docker must mean no watcher, not a crash"
[ -z "$VERIFY_WATCHING" ] || fail "no docker must record that nothing is being watched"
verify_watch_stop
# …and with nothing watched, an empty capture is NOT a wedge: we simply could
# not verify. Reading "0 births" as a wedge here would red every run on a host
# without docker, where a build that needed it has already failed loud.
rm -f "$tmp/db.log" "$NOTIFY_LOG"; : > "$cap2"
run_verify "$cap2" 2
[ "$RC" = 0 ] || fail "an unverifiable run must not be called a wedge, got $RC"
[ ! -s "$NOTIFY_LOG" ] || fail "an unverifiable run must not alarm: $(cat "$NOTIFY_LOG")"
VERIFY_WATCHING=1   # restore for anything after this group
pass=$((pass+1))

# ── 4. the protected-path boundary (#445) ─────────────────────────────────
# PP_ENFORCE defaults ON (#193): once the worker stopped pushing main from the
# sandbox, the rollback genuinely keeps a machinery edit off main. A consumer
# can still opt out with PP_ENFORCE=0 (asserted below).
ws="$tmp/ws"; mkdir -p "$ws/.sandcastle" "$ws/src"
printf 'harness\n' > "$ws/.sandcastle/run-swarm.sh"
printf 'product\n' > "$ws/src/app.ts"

VERIFY_PP_BEFORE=""; PP_ENFORCE=0 verify_pp_snapshot "$ws"
[ -z "$VERIFY_PP_BEFORE" ] || fail "PP_ENFORCE off must take no snapshot at all"
PP_ENFORCE=0 verify_protected_paths "$ws" run-1 Acme/widget || fail "PP_ENFORCE off must be a silent no-op"
pass=$((pass+1))

# the DEFAULT (#193): with PP_ENFORCE unset, the boundary is ON — a snapshot is
# taken and an untouched-tree pass returns silent 0 (no rollback, no alarm).
VERIFY_PP_BEFORE=""; ( unset PP_ENFORCE; verify_pp_snapshot "$ws" )
VERIFY_PP_BEFORE=""; unset PP_ENFORCE; verify_pp_snapshot "$ws"
[ -n "$VERIFY_PP_BEFORE" ] || fail "the DEFAULT must fingerprint the machinery (PP_ENFORCE on by default, #193)"
PP_ENFORCE=1 verify_pp_snapshot "$ws"   # restore the explicit-on baseline for the scenarios below
pass=$((pass+1))

# the per-repo OPT-OUT (#208): with no PP_ENFORCE in the environment, the policy
# key PROTECTED_PATH_ENFORCE=off (exported by policy_load as
# SWARM_POLICY_PROTECTED_PATH_ENFORCE) suppresses the boundary for that repo —
# no snapshot, a silent no-op even when a machinery file changed under it.
VERIFY_PP_BEFORE=""
( unset PP_ENFORCE; SWARM_POLICY_PROTECTED_PATH_ENFORCE=off verify_pp_snapshot "$ws" )
VERIFY_PP_BEFORE=""
unset PP_ENFORCE; SWARM_POLICY_PROTECTED_PATH_ENFORCE=off verify_pp_snapshot "$ws"
[ -z "$VERIFY_PP_BEFORE" ] || fail "the policy opt-out must take no snapshot (PROTECTED_PATH_ENFORCE=off, #208)"
printf 'worker edited the harness while the repo opted OUT\n' > "$ws/.sandcastle/run-swarm.sh"
SWARM_POLICY_PROTECTED_PATH_ENFORCE=off verify_protected_paths "$ws" run-1 Acme/widget \
  || fail "the policy opt-out must be a silent no-op (PROTECTED_PATH_ENFORCE=off, #208)"
# an explicit PP_ENFORCE in the environment still WINS over the policy opt-out.
VERIFY_PP_BEFORE=""
PP_ENFORCE=1 SWARM_POLICY_PROTECTED_PATH_ENFORCE=off verify_pp_snapshot "$ws"
[ -n "$VERIFY_PP_BEFORE" ] || fail "an explicit PP_ENFORCE=1 must override the policy opt-out (#208)"
printf 'harness\n' > "$ws/.sandcastle/run-swarm.sh"   # restore the clean baseline
PP_ENFORCE=1 verify_pp_snapshot "$ws"
pass=$((pass+1))

# enforce ON, machinery untouched → silent pass
rm -f "$tmp/db.log" "$NOTIFY_LOG"
PP_ENFORCE=1 verify_pp_snapshot "$ws"
[ -n "$VERIFY_PP_BEFORE" ] || fail "PP_ENFORCE on must fingerprint the machinery before any worker runs"
printf 'product changed by the worker\n' > "$ws/src/app.ts"   # ordinary work — not protected
cat > "$tmp/bin/git" <<'SH'
#!/usr/bin/env bash
echo "git $*" >> "${GIT_LOG:?}"
SH
chmod +x "$tmp/bin/git"
export GIT_LOG="$tmp/git.log"; : > "$GIT_LOG"
PATH="$tmp/bin:$PATH" PP_ENFORCE=1 verify_protected_paths "$ws" run-1 Acme/widget \
  || fail "an untouched machinery tree must pass the boundary"
[ ! -s "$NOTIFY_LOG" ] || fail "a silent boundary must announce nothing: $(cat "$NOTIFY_LOG")"
grep -q 'push origin HEAD:refs/heads/sandcastle/rescue-' "$GIT_LOG" \
  && fail "a clean run must not park a rescue branch: $(cat "$GIT_LOG")"
[ -z "$VERIFY_PP_VIOLATION" ] || fail "a clean boundary must leave VERIFY_PP_VIOLATION unset (#193)"
pass=$((pass+1))

# enforce ON, a worker edited the machinery → rolled back, NOT pushed, parked
rm -f "$tmp/db.log" "$NOTIFY_LOG"; : > "$GIT_LOG"; SWARM_EXIT_REASON=""
PP_ENFORCE=1 verify_pp_snapshot "$ws"
printf 'worker edited the harness that judges it\n' > "$ws/.sandcastle/run-swarm.sh"
RC=0
PATH="$tmp/bin:$PATH" PP_ENFORCE=1 verify_protected_paths "$ws" run-1 Acme/widget >"$tmp/pp.out" 2>&1 || RC=$?
[ "$RC" = 1 ] || fail "a protected-path violation must red the run, got $RC"
[ "$SWARM_EXIT_REASON" = "protected-path-violation" ] || fail "the reason must be named, got '$SWARM_EXIT_REASON'"
[ "$VERIFY_PP_VIOLATION" = 1 ] || fail "a breach must raise VERIFY_PP_VIOLATION for the landing seam's last-line-of-defense (#193)"
[ "$(cat "$ws/.sandcastle/run-swarm.sh")" = harness ] || fail "the worker's machinery change must be ROLLED BACK"
grep -q 'protected-path violation' "$NOTIFY_LOG" || fail "the violation must alarm: $(cat "$NOTIFY_LOG")"
grep -q 'ready-for-session' "$NOTIFY_LOG" || fail "the alarm must name the escape path (ADR 0174)"
grep -q 'push origin HEAD:refs/heads/sandcastle/rescue-' "$GIT_LOG" \
  || fail "the commits must be PARKED on a rescue branch, never pushed to main: $(cat "$GIT_LOG")"
grep -q 'push origin HEAD:main' "$GIT_LOG" && fail "a breach must NEVER reach main"
grep -q 'protected-path-violation' "$tmp/db.log" || fail "the violation must be traced in swarm.db"
pass=$((pass+1))

# #321: a truncated before-snapshot DEGRADES the boundary to unenforced (loud),
# never a false RED or a false rollback. A /tmp wall makes the before-snapshot's
# blob copies fail; trusting that truncated baseline would read untouched
# machinery as `appeared` and delete it. Instead the boundary no-ops this run.
rm -f "$tmp/db.log" "$NOTIFY_LOG"; : > "$GIT_LOG"; SWARM_EXIT_REASON=""
printf 'harness\n' > "$ws/.sandcastle/run-swarm.sh"   # restore the baseline
failbin="$tmp/failbin"; mkdir -p "$failbin"
realcp="$(command -v cp)"
cat > "$failbin/cp" <<SH
#!/usr/bin/env bash
case "\$*" in *"/blobs/"*) exit 1 ;; esac
exec "$realcp" "\$@"
SH
chmod +x "$failbin/cp"
# the before-snapshot is taken under the failing cp → it is detectably truncated
PATH="$failbin:$PATH" PP_ENFORCE=1 verify_pp_snapshot "$ws"
[ -n "$VERIFY_PP_BEFORE_TRUNCATED" ] \
  || fail "verify_pp_snapshot must flag a truncated before-snapshot (#321)"
# a worker then edits the machinery; a sound run would RED + roll back, but the
# baseline is untrustworthy, so the boundary degrades instead of false-attributing
printf 'worker edited the harness\n' > "$ws/.sandcastle/run-swarm.sh"
RC=0
PATH="$tmp/bin:$PATH" PP_ENFORCE=1 verify_protected_paths "$ws" run-1 Acme/widget >"$tmp/pp.out" 2>"$tmp/pp.err" || RC=$?
[ "$RC" = 0 ] || fail "a truncated before-snapshot must DEGRADE (return 0), not red the run (#321), got $RC"
[ -z "$VERIFY_PP_VIOLATION" ] || fail "a degraded boundary must NOT raise VERIFY_PP_VIOLATION (#321)"
[ "$(cat "$ws/.sandcastle/run-swarm.sh")" = "worker edited the harness" ] \
  || fail "a degraded boundary must NOT roll back against a truncated baseline (#321)"
grep -q 'DEGRADED' "$tmp/pp.err" || fail "the degrade must log loud to stderr (#321): $(cat "$tmp/pp.err")"
grep -q 'DEGRADED' "$NOTIFY_LOG" || fail "the degrade must alarm (#321): $(cat "$NOTIFY_LOG")"
grep -q 'protected-path-degraded' "$tmp/db.log" || fail "the degrade must be traced in swarm.db (#321)"
[ ! -s "$GIT_LOG" ] || fail "a degraded boundary must not park a rescue branch (#321): $(cat "$GIT_LOG")"
VERIFY_PP_BEFORE_TRUNCATED=""   # clear for the groups below
printf 'harness\n' > "$ws/.sandcastle/run-swarm.sh"
pass=$((pass+1))

# ── 3. snapshot dirs are rooted in one reapable per-run tree (#761) ──────────
# A run SIGKILLed between the before- and after-snapshot leaks its snapshot dir —
# no EXIT trap catches SIGKILL. Two of those (2.7G + 2.4G of cp'd cache blobs)
# survived two days and walled the /tmp tmpfs user quota, redding an unrelated
# post-step. The snapshots now live under one tmproot in a `run-<pid>-*` dir that
# the NEXT run's reaper removes once that owning PID is dead.
rm -rf "$VERIFY_PP_TMPROOT"
PP_ENFORCE=1 verify_pp_snapshot "$ws"
case "$VERIFY_PP_BEFORE" in
  "$VERIFY_PP_TMPROOT"/run-$$-*/before) : ;;
  *) fail "the before-snapshot must live under the reapable per-run tree, got $VERIFY_PP_BEFORE" ;;
esac
[ -d "$VERIFY_PP_BEFORE" ] || fail "the before-snapshot dir must exist under the per-run tree"
# #2104's before-dirty set shares the per-run dir, so the same teardown + reap cover it
[ "$VERIFY_PP_BEFORE_DIRTY" = "$VERIFY_PP_RUNDIR/before-dirty" ] && [ -f "$VERIFY_PP_BEFORE_DIRTY" ] \
  || fail "the #2104 before-dirty set must live in the per-run dir, got $VERIFY_PP_BEFORE_DIRTY"
pass=$((pass+1))

# the reaper removes an orphan left by a DEAD run while sparing a live peer.
dead=999999; while kill -0 "$dead" 2>/dev/null; do dead=$((dead+1)); done
mkdir -p "$VERIFY_PP_TMPROOT/run-$dead-orphan/blobs" "$VERIFY_PP_TMPROOT/run-$$-live/blobs"
PP_ENFORCE=1 verify_pp_snapshot "$ws"   # calls the reaper on entry
[ ! -d "$VERIFY_PP_TMPROOT/run-$dead-orphan" ] || fail "a dead run's orphaned snapshot must be reaped (#761)"
[ -d "$VERIFY_PP_TMPROOT/run-$$-live" ] || fail "a live run's snapshot must NOT be reaped (PID still alive)"
pass=$((pass+1))

# ── 5. #2104: a peer reset mid-run is scored an upstream advance, not a breach ─
# The boundary fingerprints the SHARED workdir before and after the worker. A
# peer job's `reset --hard origin/main` lands a commit that arrived mid-run into
# that tree (run 57327: #1252's ts-gate.sh), which the pure byte compare blamed
# on the worker and ROLLED BACK — deleting a file main owns. With a real git
# repo wired, verify-lib resolves attribution against origin/main: an upstream
# advance is exonerated, a divergent worker edit is still caught.
command -v git >/dev/null 2>&1 && {
  gi() { git -C "$1" "${@:2}"; }
  origin="$tmp/origin.git"; git init -q --bare "$origin"
  seed="$tmp/seed"; mkdir -p "$seed/.sandcastle"
  gi "$seed" init -q; gi "$seed" config user.email t@t; gi "$seed" config user.name t
  printf 'harness\n' > "$seed/.sandcastle/run-swarm.sh"
  gi "$seed" add -A; gi "$seed" commit -qm base
  base="$(gi "$seed" rev-parse HEAD)"
  gi "$seed" remote add origin "$origin"; gi "$seed" push -q origin HEAD:main
  git -C "$origin" symbolic-ref HEAD refs/heads/main   # the bare default avoids a clone warning
  # origin/main ADVANCES mid-run: a heal lands ts-gate.sh (the #1252 shape)
  printf 'ts gate\n' > "$seed/.sandcastle/ts-gate.sh"
  gi "$seed" add -A; gi "$seed" commit -qm add-ts-gate; gi "$seed" push -q origin HEAD:main

  gws="$tmp/gws"; git clone -q "$origin" "$gws"
  gi "$gws" config user.email t@t; gi "$gws" config user.name t
  gi "$gws" checkout -q "$base"   # the worker started from BEFORE ts-gate.sh existed

  # (a) the upstream advance is exonerated — no false red, nothing deleted
  rm -f "$tmp/db.log" "$NOTIFY_LOG"; SWARM_EXIT_REASON=""; VERIFY_PP_VIOLATION=""
  PP_ENFORCE=1 verify_pp_snapshot "$gws"
  gi "$gws" reset --hard -q origin/main        # the peer reset materialises ts-gate.sh
  [ -f "$gws/.sandcastle/ts-gate.sh" ] || fail "setup: the peer reset must land ts-gate.sh"
  RC=0
  PP_ENFORCE=1 verify_protected_paths "$gws" run-1 Acme/widget >"$tmp/pp5.out" 2>&1 || RC=$?
  [ "$RC" = 0 ] || fail "#2104: an upstream advance must PASS the boundary, got $RC: $(cat "$tmp/pp5.out")"
  [ -z "$VERIFY_PP_VIOLATION" ] || fail "#2104: an upstream advance must not raise a violation"
  [ -f "$gws/.sandcastle/ts-gate.sh" ] || fail "#2104: the upstream file must NOT be deleted (the #2099 loss)"
  grep -q 'protected-path violation' "$NOTIFY_LOG" 2>/dev/null && fail "#2104: an upstream advance must not alarm"
  pass=$((pass+1))

  # (b) a genuine worker edit in the same repo is STILL caught and rolled back
  rm -f "$NOTIFY_LOG"; SWARM_EXIT_REASON=""; VERIFY_PP_VIOLATION=""
  gi "$gws" reset --hard -q origin/main
  PP_ENFORCE=1 verify_pp_snapshot "$gws"
  printf 'harness HACKED by the worker\n' > "$gws/.sandcastle/run-swarm.sh"   # diverges from origin/main
  RC=0
  PP_ENFORCE=1 verify_protected_paths "$gws" run-1 Acme/widget >"$tmp/pp5b.out" 2>&1 || RC=$?
  [ "$RC" = 1 ] || fail "#2104: a divergent worker edit must still FAIL the boundary, got $RC"
  [ "$VERIFY_PP_VIOLATION" = 1 ] || fail "#2104: a real breach must raise VERIFY_PP_VIOLATION"
  [ "$(cat "$gws/.sandcastle/run-swarm.sh")" = harness ] || fail "#2104: the worker edit must be ROLLED BACK to origin/main"
  pass=$((pass+1))
}

echo "verify-lib: $pass groups passed"
