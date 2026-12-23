#!/usr/bin/env bash
# Offline orchestrator test: stub agent, chat unset (posts go to stderr),
# fixture workdir. Run: bash .sandcastle/tests/heal-test.sh
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
fail() { echo "FAIL: $1" >&2; exit 1; }
# Signature helpers, to assert WHICH signature a run keyed on (#235).
. "$here/../heal-lib.sh"

# The rendered heal prompt lives at the harness root. Factory-side the suite runs
# from <factory>/tests and the rendered copy is the self-pin under .sandcastle/;
# consumer-side the suite is vendored into <repo>/.sandcastle/tests/ and the
# rendered copy is its DIRECT parent (the harness dir already IS .sandcastle) —
# resolve whichever exists so the suite is green from either layout (#139), and
# fail LOUDLY (never a silent empty/default heal prompt) if neither is present.
heal_prompt_file="$here/../.sandcastle/heal-prompt.md"
[ -f "$heal_prompt_file" ] || heal_prompt_file="$here/../heal-prompt.md"
[ -f "$heal_prompt_file" ] || fail "no rendered heal-prompt.md at $here/../.sandcastle/ or $here/../ — cannot run the suite"

work="$(mktemp -d)"; trap 'rm -rf "$work"' EXIT
# #116: heal.sh mirrors a heal run row + limit-pause park edges into swarm.db;
# redirect every host-state path into $work and arm the leak tripwire at the seam
# (every per-invocation SWARM_DB below stays under $work, so it passes).
# shellcheck source=test-env.sh
. "$here/test-env.sh"; test_env_hermetic "$work"
mkdir -p "$work/wd/.sandcastle/logs" "$work/state"
git init -q "$work/wd"
# #186: pin a test-controlled PUSH policy so heal's default scenarios never
# source the HOST repo's real swarm-policy.sh — vendored into a LANDING=pr
# consumer the unset seam flipped heal into the #167 no-land path and the
# first-run "repaired=1" assertion RED'd. The #167 pr/push scenarios pass their
# own SWARM_POLICY_FILE via "$@", which env honours over this default.
printf 'LANDING=push\n' > "$work/policy-push-default.sh"
export SWARM_POLICY_FILE="$work/policy-push-default.sh"
# #2048: pin the runner-journal unit + the per-repo workdir lock to hermetic,
# absent paths so the DEFAULT scenarios never read matou-workstation's real
# forgejo-runner-swarm journal or a stray /tmp workdir lock. The AC3/AC4
# scenarios at the end override these deliberately. Exported once so every
# `env ... bash heal.sh` block inherits them (none of them -u these).
export HEAL_RUNNER_UNIT="heal-test-no-such-runner.service"
export HEAL_WORKDIR_LOCK="$work/absent-workdir-lock"
# #339: host_runner_file now resolves this host's .runner via the
# ONBOARD_HOST_RUNNER_DIR default ($HOME/forgejo-runner/.runner), which EXISTS on
# a factory-onboarded box (e.g. matou-workstation). Pin it to an absent sandbox
# dir so the DEFAULT scenarios never read the host's real runner uuid; the #336
# scenarios set SWARM_RUNNER_FILE explicitly (which wins), and the #339 scenario
# below overrides this to a dir it controls.
export ONBOARD_HOST_RUNNER_DIR="$work/absent-forgejo-runner"
echo "boom: unmistakable error line 12345" > "$work/wd/.sandcastle/logs/x-worker.log"

run_heal() {
  # Pin the swarm verdict to a guaranteed-absent path so these scenarios degrade
  # deterministically and never read whatever /tmp verdict the host happens to
  # hold; the dedicated #235 block below exercises the present-verdict path.
  # Scrub the #510 two-account tokens from the baseline: the "without a standby"
  # scenario (line ~205) proves the healer DEFERS when no standby is configured,
  # but a workstation host running the two-account failover carries
  # CLAUDE_CODE_OAUTH_TOKEN_B in its ambient env — leaked in, it makes the healer
  # fail over instead of defer and reds that assertion (#586). The failover
  # scenario re-sets both explicitly (a later NAME=VALUE overrides -u), so this
  # only clears the ambient leak.
  # Same lesson one level in (#79): limit-lib's markers are HOST-GLOBAL paths by
  # design, so a host that is genuinely limit-parked while the suite runs made
  # every agent-path scenario here bail at the #253 gate ("deferred — Claude
  # usage limit window") and read as a code red. Pin them into $work; the
  # failover scenarios still name their own.
  # Same class one file over (#90): HOST_CAPACITY_DRIVE_WANTED defaults to a
  # host-global path, so a real rehearsal drive waiting while the suite runs made
  # heal.sh yield at the #663 drive gate before ever reaching the stub agent. Pin
  # it (and the healer's own defer count) into $work too — run_heal_ci must too.
  # Same class again (#102): the per-repo-tag healer lock defaults to a
  # host-global /tmp path, so two suite runs on one box (two agents, two
  # worktrees, a cron tick beside a dev) contended for one file and the loser
  # exited "another healer holds the lock" with no diagnosis — a red that
  # depended on who else was on the host. Pin it into $work; the concurrent-lock
  # block below names its own.
  env -u MATTERMOST_URL -u MATTERMOST_BOT_TOKEN -u MATTERMOST_CHANNEL_ID \
    -u CLAUDE_CODE_OAUTH_TOKEN -u CLAUDE_CODE_OAUTH_TOKEN_B \
    CLAUDE_LIMIT_MARKER="$work/ambient-limit-marker" \
    CLAUDE_ACTIVE_MARKER="$work/ambient-active-marker" \
    HEAL_MODE=hook WORKFLOW=swarm RUN_URL=http://x/runs/1 \
    HEAL_WORKDIR="$work/wd" HEALER_STATE="$work/state" SWARM_DB="$work/swarm.db" \
    SWARM_VERDICT_PATH="$work/absent-swarm-verdict" \
    HEAL_AGENT_CMD="bash $here/fixtures/stub-agent.sh" \
    HEAL_PROMPT_FILE="$heal_prompt_file" \
    FORGEJO_TOKEN=dummy FORGEJO_API=http://127.0.0.1:9/api/v1/repos/x/y \
    HOST_CAPACITY_DRIVE_WANTED="$work/absent-drive-wanted" \
    HEALER_DRIVE_DEFER_COUNT="$work/healer-defer-count" \
    HEALER_LOCK="$work/healer.lock" \
    "$@" bash "$here/../heal.sh" 2>&1
}

# #403: a transparent `timeout` shim records every `timeout … <cmd>` then runs
# the wrapped command. git_net is the only caller that runs a git op as
# `timeout … git …`, so TIMEOUT_LOG carrying `git … clone` PROVES run_agent's
# repair-checkout clone went through git_net. It execs through, so the agent's
# own `timeout … $HEAL_AGENT_CMD` still runs exactly as before.
netbin403="$work/netbin403"; mkdir -p "$netbin403"
cat >"$netbin403/timeout" <<'SH'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "${TIMEOUT_LOG:-/dev/null}"
while [ $# -gt 0 ]; do case "$1" in -*) shift ;; *) break ;; esac; done
shift
exec "$@"
SH
chmod +x "$netbin403/timeout"
: >"$work/t403.log"

# 1st hook: new signature → stub agent runs, diagnosis posted, ledger written
out="$(run_heal PATH="$netbin403:$PATH" TIMEOUT_LOG="$work/t403.log")"
echo "$out" | grep -q "CLASS: harness-infra" || fail "first run should post the diagnosis"
grep -q "git .*clone -q" "$work/t403.log" \
  || fail "#403: run_agent's repair-checkout clone must go through git_net: $(cat "$work/t403.log")"
[ "$(ls "$work/state" | wc -l)" -eq 1 ] || fail "one ledger entry expected"
sig="$(ls "$work/state")"
grep -q "repaired=1" "$work/state/$sig" || fail "ACTION-TAKEN != none should mark repaired=1"

# 2nd hook, same fault, still in cooldown, already repaired → escalate, NO agent
out="$(run_heal SWARM_HOST=box1)"
echo "$out" | grep -qi "recurred after a repair" || fail "repaired recurrence should escalate"
echo "$out" | grep -q "stub agent ran" && fail "escalation must not re-run the agent"
# --- #79: the escalation names the host it actually RAN on, never a literal ---
# The 2026-08-24 pings all read "on matou-workstation" while the healer was
# running on another box in the pool, so every evidence path pointed at a
# directory that does not exist there (and a product's box was baked into a
# vendored harness file — CLAUDE.md's blast-radius rule).
echo "$out" | grep -q "evidence: .* on box1" || fail "the escalation must name the healer's own host (got: $out)"
echo "$out" | grep -q "matou-workstation" && fail "no hardcoded host may appear in healer post text (#79)"

# --- #79: escalate-repaired latches, exactly like escalate-noisy -------------
# It used to set NOTHING: `repaired=1` short-circuits ledger_decide ahead of the
# reply cap, so every later recurrence inside the cooldown re-pinged @ben — one
# ping per red run, one run every ~2 minutes, indefinitely (the storm this
# ticket closes). Say it once, then go quiet for the rest of the window.
grep -q "escalated=1" "$work/state/$sig" || fail "escalate-repaired must set the silence latch (#79)"
for n in 3 4 5; do
  out="$(run_heal)"
  echo "$out" | grep -q "already escalated and silenced" \
    || fail "recurrence $n after a repaired escalation must post nothing (#79), got: $out"
  echo "$out" | grep -q "@ben" && fail "recurrence $n must not re-ping @ben (#79)"
done

# fresh state; dry-run flows through to the report path, and must NOT mark
# the incident repaired (a dry run changes nothing, so the loop-breaker must
# stay armed for a real attempt later)
rm -f "$work/state/$sig"
out="$(run_heal HEAL_DRY_RUN=1)"
echo "$out" | grep -q "\[dry-run\]" || fail "dry-run posts must be prefixed"
grep -q "repaired=1" "$work/state/$sig" && fail "dry-run must not mark repaired=1"

# The 2026-07-29 storm, end to end: a fault that recurs forever in DRY-RUN.
# `repaired` stays 0 (asserted above), so escalate-repaired can never fire —
# the reply cap is the only brake. It must reply HEAL_MAX_REPLIES times, then
# escalate exactly once, then say nothing at all. Before the cap, this loop
# posted "still failing" on every single run: 70 times in 92 minutes.
rm -f "$work/state/"*
replies=0; escalations=0; silences=0
for _ in 1 2 3 4 5 6 7 8; do
  out="$(run_heal HEAL_DRY_RUN=1 HEAL_MAX_REPLIES=3)"
  echo "$out" | grep -q "still failing"        && replies=$((replies+1))
  echo "$out" | grep -q "going quiet on it"    && escalations=$((escalations+1))
  echo "$out" | grep -q "already escalated and silenced" && silences=$((silences+1))
done
# run 1 investigates (posts the diagnosis), runs 2-4 reply, run 5 escalates,
# runs 6-8 are silent.
[ "$replies" -eq 3 ]     || fail "expected exactly 3 capped replies, got $replies"
[ "$escalations" -eq 1 ] || fail "expected exactly ONE escalation, got $escalations"
[ "$silences" -eq 3 ]    || fail "expected the last 3 runs to post nothing, got $silences"
sig2="$(ls "$work/state" | head -1)"
grep -q "repaired=1" "$work/state/$sig2" && fail "the storm path must never mark a dry run repaired"

# --- #79: a filed ticket is an ACTION, but it is not a repair ----------------
# On 2026-08-24 the diagnosis's only action was "filed ready-for-agent ticket
# #77" — nothing on the host or in the repo changed, so the fault recurred on
# every run and each recurrence carried no new information. Marking it
# `repaired` put it on the loop-breaker path (one @ben ping per recurrence back
# then); it belongs on the normal reply-cap ladder: three thread replies, ONE
# escalation, then silence — and the replies say a ticket is already filed.
rm -f "$work/state/"*
replies=0; escalations=0; pings=0; silences=0; repaired_recur=0
for _ in 1 2 3 4 5 6 7 8; do
  out="$(run_heal HEAL_MAX_REPLIES=3 STUB_ACTION='filed ready-for-agent ticket #77')"
  echo "$out" | grep -q "still failing"        && replies=$((replies+1))
  echo "$out" | grep -q "going quiet on it"    && escalations=$((escalations+1))
  echo "$out" | grep -q "already escalated and silenced" && silences=$((silences+1))
  echo "$out" | grep -q "@ben"                 && pings=$((pings+1))
  echo "$out" | grep -qi "recurred after a repair" && repaired_recur=$((repaired_recur+1))
done
tsig="$(ls "$work/state" | head -1)"
grep -q "repaired=1" "$work/state/$tsig" && fail "filing a ticket must NOT mark the signature repaired (#79)"
grep -q "ticketed=1" "$work/state/$tsig" || fail "a filed-ticket outcome must be recorded as ticketed=<n> (#79)"
[ "$repaired_recur" -eq 0 ] || fail "a ticketed fault must never take the repaired path, got $repaired_recur"
[ "$replies" -eq 3 ]     || fail "a ticketed fault must ride the reply cap (3 replies), got $replies"
[ "$escalations" -eq 1 ] || fail "a ticketed fault must escalate exactly once, got $escalations"
[ "$silences" -eq 3 ]    || fail "a ticketed fault must then go silent, got $silences"
[ "$pings" -eq 1 ]       || fail "a ticketed fault must ping @ben exactly once per window, got $pings"
# the thread replies point at the ticket rather than repeating an unexplained
# "still failing" — the recurrence is expected until the fix lands
out="$(run_heal HEAL_MAX_REPLIES=99 STUB_ACTION='filed ready-for-agent ticket #77')"
echo "$out" | grep -qi "already escalated and silenced" || fail "the latch must still hold with a raised cap"
rm -f "$work/state/"*
run_heal STUB_ACTION='filed ready-for-agent ticket #77' >/dev/null
out="$(run_heal STUB_ACTION='filed ready-for-agent ticket #77')"
echo "$out" | grep -q "still failing" || fail "the second sighting of a ticketed fault must thread-reply"
echo "$out" | grep -qi "ticket" || fail "a ticketed fault's reply should say a ticket is already filed (#79)"

# a real repair (the default stub action) still takes the repaired path
rm -f "$work/state/"*
run_heal >/dev/null
rsig="$(ls "$work/state" | head -1)"
grep -q "repaired=1" "$work/state/$rsig" || fail "a genuine repair must still mark repaired=1"

# --- #167: a pr-DEFAULT repo gates the healer off main ------------------------
# The healer half of #164/#165's known gap. idss ADR 0267 makes every landing on
# main reviewed. The healer's agent can commit a harness-infra repair and push it
# straight to main — an unattended bypass of the PR rail. heal.sh cannot intercept
# a git push inside the agent's own claude session without killing the diagnosis,
# so its gate is the incident PROMPT: in a pr-default repo the agent is told to
# diagnose + ESCALATE, never push a repair, and the ledger never marks the fault
# repaired (nothing landed on main). SWARM_POLICY_FILE is the same test-only seam
# session-runner uses; LANDING=push (the default) is byte-identical to before.
rm -rf "$work/state"; mkdir -p "$work/state"
echo "boom: unmistakable error line 12345" > "$work/wd/.sandcastle/logs/x-worker.log"
prpol="$work/policy-pr.sh";   printf 'LANDING=pr\n'   > "$prpol"
pushpol="$work/policy-push.sh"; printf 'LANDING=push\n' > "$pushpol"
prcap="$work/heal-167-prompt"
cat > "$work/land-agent.sh" <<'EOF'
#!/usr/bin/env bash
printf '%s' "$1" > "${PCAP:?}"
ev="$(printf '%s' "$1" | sed -n 's/^- Evidence directory: \([^ ]*\).*/\1/p' | head -1)"
cat > "$ev/diagnosis.md" <<'D'
CLASS: harness-infra
CONFIDENCE: high
ACTION-TAKEN: rebased and pushed the lockfile fix to main
ESCALATE: no

**Root cause** — stub.
D
echo "stub agent ran"
EOF
chmod +x "$work/land-agent.sh"
# pr-default: the incident prompt carries the no-land directive, and a non-ticket
# "repair" is NOT recorded as repaired (nothing can land on main here).
out="$(run_heal SWARM_POLICY_FILE="$prpol" HEAL_AGENT_CMD="bash $work/land-agent.sh" PCAP="$prcap")"
grep -q "REVIEWS every landing on main" "$prcap" \
  || fail "#167: a pr-default repo must tell the agent not to push a repair to main (got: $(cat "$prcap" 2>/dev/null))"
prsig="$(ls "$work/state")"
grep -q "repaired=1" "$work/state/$prsig" \
  && fail "#167: a pr-default repo must NOT mark a fault repaired — nothing landed on main"
# push-default (today's factory/idss): byte-identical — no directive, real repair marked
rm -rf "$work/state"; mkdir -p "$work/state"
out="$(run_heal SWARM_POLICY_FILE="$pushpol" HEAL_AGENT_CMD="bash $work/land-agent.sh" PCAP="$prcap")"
grep -q "REVIEWS every landing on main" "$prcap" \
  && fail "#167: a push-default repo must carry NO landing directive (byte-identical to before)"
pushsig="$(ls "$work/state")"
grep -q "repaired=1" "$work/state/$pushsig" \
  || fail "#167: a push repo still marks a genuine repair repaired=1"

# --- #197: a moved ci fault re-triggers investigation ------------------------
# ci has no readable log API; the seam script leaves a verdict at a well-known
# host path. Two consecutive ci failures with DIFFERENT faults must produce two
# investigations with distinct signatures — not a "still failing" one-liner (the
# 2026-07-30 masking). The same fault recurring stays unchanged (AC2). No
# readable verdict → degrade, but say so (AC3).
rm -f "$work/state/"*
verdict="$work/seam-verdict.txt"
# shellcheck disable=SC2120 # optional env-override args are passed through via "$@"; callers may pass none.
run_heal_ci() {
  env -u MATTERMOST_URL -u MATTERMOST_BOT_TOKEN -u MATTERMOST_CHANNEL_ID \
    HEAL_MODE=hook WORKFLOW=ci RUN_URL=http://x/runs/9 \
    HEAL_WORKDIR="$work/wd" HEALER_STATE="$work/state" SWARM_DB="$work/swarm.db" \
    SEAM_VERDICT_PATH="$verdict" \
    CLAUDE_LIMIT_MARKER="$work/ambient-limit-marker" \
    CLAUDE_ACTIVE_MARKER="$work/ambient-active-marker" \
    HEAL_AGENT_CMD="bash $here/fixtures/stub-agent.sh" \
    HEAL_PROMPT_FILE="$heal_prompt_file" \
    FORGEJO_TOKEN=dummy FORGEJO_API=http://127.0.0.1:9/api/v1/repos/x/y \
    HOST_CAPACITY_DRIVE_WANTED="$work/absent-drive-wanted" \
    HEALER_DRIVE_DEFER_COUNT="$work/healer-defer-count" \
    HEALER_LOCK="$work/healer.lock" \
    "$@" bash "$here/../heal.sh" 2>&1
}
printf 'stage=Go: build/vet/test/lint\nexit=1\n--- error lines ---\nwiring_test.go:41:2: err shadows builtin (revive)\n' > "$verdict"
out="$(run_heal_ci)"
echo "$out" | grep -q "CLASS: harness-infra" || fail "first ci failure should investigate"
[ "$(ls "$work/state" | wc -l)" -eq 1 ] || fail "one ledger entry after the first ci failure"
# the stub marked this incident repaired=1; a DIFFERENT fault must NOT match it —
# a fresh investigation, a new signature, not escalate-repaired/reply-recurring.
printf 'stage=Go: build/vet/test/lint\nexit=1\n--- error lines ---\nconfig.go:88:3: this value of x is never used (SA4010) (staticcheck)\n' > "$verdict"
out="$(run_heal_ci)"
echo "$out" | grep -q "CLASS: harness-infra" || fail "a moved ci fault must re-investigate (post a fresh diagnosis)"
echo "$out" | grep -qiE "still failing|recurred after a repair" && fail "a moved ci fault must NOT be treated as the same incident"
[ "$(ls "$work/state" | wc -l)" -eq 2 ] || fail "a moved ci fault must create a second, distinct signature"
# the same fault recurring (already repaired) → escalate, unchanged, no new agent
out="$(run_heal_ci)"
echo "$out" | grep -qi "recurred after a repair" || fail "the same ci fault recurring must escalate as before"
echo "$out" | grep -q "CLASS: harness-infra" && fail "the same ci fault must not re-investigate"
[ "$(ls "$work/state" | wc -l)" -eq 2 ] || fail "the same ci fault must not create a new signature"
# no readable verdict at all → degrade, but say so in the post (AC3)
rm -f "$verdict" "$work/state/"*
out="$(run_heal_ci)"
echo "$out" | grep -qi "signature degraded to workflow name" || fail "a degraded ci signature must be flagged in the post"

# --- #235: swarm signatures are stage-aware, never worker-prose-derived -------
# The Sandcastle worker log is saturated with "error"/"failed" prose (a worker
# narrating an unrelated, already-closed ticket). Before #235, error_line grepped
# it and minted a phantom signature from whatever the newest stale log said. Now
# run-swarm.sh drops a stage/exit verdict and the signature keys on THAT; with no
# verdict it degrades to the workflow name and says so — never back to the prose.
rm -f "$work/state/"*
swarm_verdict="$work/swarm-verdict.txt"
printf 'thinking: no local Go to check — the error path failed, Failed again\nfatal: still narrating #198 which is already closed\n' \
  > "$work/wd/.sandcastle/logs/x-worker.log"
prosesig="$(compute_signature swarm "$(grep -hE 'error|Error|ERR|failed|Failed|timed out|fatal' "$work/wd/.sandcastle/logs/x-worker.log" | tail -1)")"
run_heal_swarm() {
  env -u MATTERMOST_URL -u MATTERMOST_BOT_TOKEN -u MATTERMOST_CHANNEL_ID \
    HEAL_MODE=hook WORKFLOW=swarm RUN_URL=http://x/runs/7 \
    HEAL_WORKDIR="$work/wd" HEALER_STATE="$work/state" SWARM_DB="$work/swarm.db" \
    SWARM_VERDICT_PATH="$swarm_verdict" \
    CLAUDE_LIMIT_MARKER="$work/ambient-limit-marker" \
    CLAUDE_ACTIVE_MARKER="$work/ambient-active-marker" \
    HEAL_AGENT_CMD="bash $here/fixtures/stub-agent.sh" \
    HEAL_PROMPT_FILE="$heal_prompt_file" \
    FORGEJO_TOKEN=dummy FORGEJO_API=http://127.0.0.1:9/api/v1/repos/x/y \
    HOST_CAPACITY_DRIVE_WANTED="$work/absent-drive-wanted" \
    HEALER_DRIVE_DEFER_COUNT="$work/healer-defer-count" \
    "$@" bash "$here/../heal.sh" 2>&1
}
# a stage marker present → the marker-derived signature, NOT the prose one
printf 'stage=pnpm install (frozen lockfile)\nexit=1\n--- error lines ---\nnpm error Missing: prettier from lock file\n' > "$swarm_verdict"
markersig="$(compute_signature swarm "$(seam_verdict_signal "$swarm_verdict")")"
out="$(run_heal_swarm)"
[ -f "$work/state/$markersig" ] || fail "swarm signature must key on the stage marker, not worker prose"
[ ! -f "$work/state/$prosesig" ] || fail "swarm signature must NOT be minted from worker chain-of-thought prose"
echo "$out" | grep -qi "signature degraded" && fail "a fresh swarm verdict must NOT flag the signature degraded"
[ "$markersig" != "$prosesig" ] || fail "test bug: marker and prose signatures must differ to be meaningful"

# prose alone (no verdict) → degrade to the workflow name, flagged degraded
rm -f "$swarm_verdict" "$work/state/"*
degraded="$(compute_signature swarm "")"
out="$(run_heal_swarm)"
[ -f "$work/state/$degraded" ] || fail "with no verdict the swarm signature must degrade to the workflow name alone"
[ ! -f "$work/state/$prosesig" ] || fail "the degrade path must NOT fall back to grepping worker prose"
echo "$out" | grep -qi "signature degraded to workflow name" || fail "a degraded swarm signature must be flagged in the post"

# a STALE verdict (older than the run window) is not this run's — degrade, say so
rm -f "$work/state/"*
printf 'stage=pnpm install (frozen lockfile)\nexit=1\n--- error lines ---\nnpm error Missing: prettier from lock file\n' > "$swarm_verdict"
touch -d '5 hours ago' "$swarm_verdict"
out="$(run_heal_swarm)"
[ -f "$work/state/$degraded" ] || fail "a stale swarm verdict must be ignored (degrade to the workflow name)"
echo "$out" | grep -qi "signature degraded to workflow name" || fail "a stale swarm verdict must flag the signature degraded"
rm -f "$swarm_verdict"

# --- #34: a SIGKILL'd (probable OOM) heavy job leaves a breadcrumb, no verdict ---
# The verdict seam is EXIT-trap-driven and a SIGKILL is untrappable, so a
# resource-killed run writes no verdict — before this fix the healer degraded to
# the bare workflow name (`sha1("swarm|")`) and burned a full investigation on a
# NON-fault. Now verdict-lib.sh drops an eager breadcrumb at each stage; with a
# fresh breadcrumb but no verdict the healer keys the signature on the killed
# STAGE, DOWNGRADES (no investigation agent), and posts a low-severity note.
rm -f "$swarm_verdict" "$work/state/"*
bcrumb="$swarm_verdict.breadcrumb"
printf 'stage=sandcastle run (workers)\nstatus=running\n' > "$bcrumb"
killedsig="$(compute_signature swarm "killed mid-stage :: sandcastle run (workers)")"
out="$(run_heal_swarm)"
[ -f "$work/state/$killedsig" ] || fail "a killed run must key the signature on the breadcrumb's stage (#34)"
[ ! -f "$work/state/$degraded" ] || fail "a killed run must NOT mint the bare workflow-name signature (#34)"
echo "$out" | grep -qi "probable resource kill" || fail "a killed run must post a probable-resource-kill note (#34)"
echo "$out" | grep -q "stub agent ran" && fail "a killed run must NOT burn an investigation agent (#34)"

# a STALE breadcrumb (older than the run window) is a prior run's — it must NOT
# trigger the kill path; degrade to the bare workflow name exactly as before.
rm -f "$work/state/"*
touch -d '5 hours ago' "$bcrumb"
out="$(run_heal_swarm)"
[ -f "$work/state/$degraded" ] || fail "a stale breadcrumb must degrade to the workflow name, not the kill path (#34)"
[ ! -f "$work/state/$killedsig" ] || fail "a stale breadcrumb must NOT be read as this run's kill (#34)"
echo "$out" | grep -qi "signature degraded to workflow name" || fail "a stale breadcrumb must still flag the signature degraded (#34)"
rm -f "$bcrumb"

# --- #10: smoke-drive is a verdict-bearing workflow too ---------------------
# The reader half of matou-app#46: a consumer's smoke driver writes the same
# stage/exit marker run-swarm.sh does, at /tmp/matou-<tag>-smoke-drive-verdict.txt.
# verdict_path used to return empty for `smoke-drive`, so a red smoke lap fell
# through to the prose grep and minted a signature from an unrelated worker
# session. Pin: the marker keys the signature, and its absence degrades (never
# prose), exactly like swarm.
rm -f "$work/state/"*
smoke_verdict="$work/smoke-drive-verdict.txt"
# shellcheck disable=SC2120 # optional env-override args are passed through via "$@"; callers may pass none.
run_heal_smoke() {
  env -u MATTERMOST_URL -u MATTERMOST_BOT_TOKEN -u MATTERMOST_CHANNEL_ID \
    HEAL_MODE=hook WORKFLOW=smoke-drive RUN_URL=http://x/runs/8 \
    HEAL_WORKDIR="$work/wd" HEALER_STATE="$work/state" SWARM_DB="$work/swarm.db" \
    SMOKE_DRIVE_VERDICT_PATH="$smoke_verdict" \
    CLAUDE_LIMIT_MARKER="$work/ambient-limit-marker" \
    CLAUDE_ACTIVE_MARKER="$work/ambient-active-marker" \
    HEAL_AGENT_CMD="bash $here/fixtures/stub-agent.sh" \
    HEAL_PROMPT_FILE="$heal_prompt_file" \
    FORGEJO_TOKEN=dummy FORGEJO_API=http://127.0.0.1:9/api/v1/repos/x/y \
    HOST_CAPACITY_DRIVE_WANTED="$work/absent-drive-wanted" \
    HEALER_DRIVE_DEFER_COUNT="$work/healer-defer-count" \
    "$@" bash "$here/../heal.sh" 2>&1
}
printf 'stage=registration\nexit=1\n--- error lines ---\n1) [chromium] › e2e-registration.spec.ts:732 › register and approve a second member\n' > "$smoke_verdict"
smokesig="$(compute_signature smoke-drive "$(seam_verdict_signal "$smoke_verdict")")"
smokeprose="$(compute_signature smoke-drive "$(grep -hE 'error|Error|ERR|failed|Failed|timed out|fatal' "$work/wd/.sandcastle/logs/x-worker.log" | tail -1)")"
out="$(run_heal_smoke)"
[ -f "$work/state/$smokesig" ] || fail "smoke-drive signature must key on the driver's verdict marker (#10)"
[ ! -f "$work/state/$smokeprose" ] || fail "smoke-drive signature must NOT be minted from worker prose"
echo "$out" | grep -qi "signature degraded" && fail "a fresh smoke-drive verdict must NOT flag the signature degraded"
rm -f "$work/state/"* "$smoke_verdict"
smokedeg="$(compute_signature smoke-drive "")"
out="$(run_heal_smoke)"
[ -f "$work/state/$smokedeg" ] || fail "with no smoke-drive verdict the signature must degrade to the workflow name"
[ ! -f "$work/state/$smokeprose" ] || fail "the smoke-drive degrade path must NOT grep worker prose"
echo "$out" | grep -qi "signature degraded to workflow name" || fail "a degraded smoke-drive signature must be flagged in the post"

# --- #127: pr-e2e is a verdict-bearing workflow too --------------------------
# The reader half of matou-app#294: the consumer's run-pr-e2e.sh writes the same
# stage/exit marker (via verdict-lib.sh) at /tmp/matou-<tag>-pr-e2e-verdict.txt.
# verdict_path used to return empty for `pr-e2e`, so a red feature-e2e fell
# through to the (now-removed) prose grep and keyed the signature on an unrelated
# swarm worker session (matou-app pr-e2e run 11299 keyed dd2093951aa5 on a
# sentence from an unrelated SUCCESS). Pin: the marker (the failing spec) keys the
# signature; the same spec → the same signature, a different spec → a different
# one; and its absence degrades (never prose), exactly like swarm/smoke-drive.
rm -f "$work/state/"*
pre2e_verdict="$work/pr-e2e-verdict.txt"
# shellcheck disable=SC2120 # optional env-override args are passed through via "$@"; callers may pass none.
run_heal_pre2e() {
  env -u MATTERMOST_URL -u MATTERMOST_BOT_TOKEN -u MATTERMOST_CHANNEL_ID \
    HEAL_MODE=hook WORKFLOW=pr-e2e RUN_URL=http://x/runs/9 \
    HEAL_WORKDIR="$work/wd" HEALER_STATE="$work/state" SWARM_DB="$work/swarm.db" \
    PR_E2E_VERDICT_PATH="$pre2e_verdict" \
    CLAUDE_LIMIT_MARKER="$work/ambient-limit-marker" \
    CLAUDE_ACTIVE_MARKER="$work/ambient-active-marker" \
    HEAL_AGENT_CMD="bash $here/fixtures/stub-agent.sh" \
    HEAL_PROMPT_FILE="$heal_prompt_file" \
    FORGEJO_TOKEN=dummy FORGEJO_API=http://127.0.0.1:9/api/v1/repos/x/y \
    HOST_CAPACITY_DRIVE_WANTED="$work/absent-drive-wanted" \
    HEALER_DRIVE_DEFER_COUNT="$work/healer-defer-count" \
    "$@" bash "$here/../heal.sh" 2>&1
}
# a fresh verdict naming the failing spec → the marker-derived signature (AC1)
printf 'stage=pr-e2e\nexit=1\n--- error lines ---\niterating tree for state: no read key\n' > "$pre2e_verdict"
pre2esig="$(compute_signature pr-e2e "$(seam_verdict_signal "$pre2e_verdict")")"
pre2eprose="$(compute_signature pr-e2e "$(grep -hE 'error|Error|ERR|failed|Failed|timed out|fatal' "$work/wd/.sandcastle/logs/x-worker.log" | tail -1)")"
out="$(run_heal_pre2e)"
[ -f "$work/state/$pre2esig" ] || fail "pr-e2e signature must key on the run-pr-e2e.sh verdict marker (#127)"
[ ! -f "$work/state/$pre2eprose" ] || fail "pr-e2e signature must NOT be minted from worker prose (#127)"
echo "$out" | grep -qi "signature degraded" && fail "a fresh pr-e2e verdict must NOT flag the signature degraded"
[ "$pre2esig" != "$pre2eprose" ] || fail "test bug: pr-e2e marker and prose signatures must differ to be meaningful"
# same failing spec on a second red run → the SAME signature (AC2)
rm -f "$work/state/"*
out="$(run_heal_pre2e)"
[ -f "$work/state/$pre2esig" ] || fail "the same pr-e2e failing spec must key the SAME signature (#127 AC2)"
# a DIFFERENT failing spec → a DIFFERENT signature (AC2)
rm -f "$work/state/"*
printf 'stage=pr-e2e\nexit=1\n--- error lines ---\n1) [chromium] › e2e-checkout.spec.ts:88 › guest checkout\n' > "$pre2e_verdict"
pre2esig2="$(compute_signature pr-e2e "$(seam_verdict_signal "$pre2e_verdict")")"
[ "$pre2esig2" != "$pre2esig" ] || fail "test bug: the two pr-e2e specs must yield different signatures"
out="$(run_heal_pre2e)"
[ -f "$work/state/$pre2esig2" ] || fail "a different pr-e2e failing spec must key a DIFFERENT signature (#127 AC2)"
[ ! -f "$work/state/$pre2esig" ] || fail "a moved pr-e2e fault must NOT reuse the prior spec's signature (#127 AC2)"
# no pr-e2e verdict at all → degrade to the workflow name, never prose
rm -f "$work/state/"* "$pre2e_verdict"
pre2edeg="$(compute_signature pr-e2e "")"
out="$(run_heal_pre2e)"
[ -f "$work/state/$pre2edeg" ] || fail "with no pr-e2e verdict the signature must degrade to the workflow name (#127)"
[ ! -f "$work/state/$pre2eprose" ] || fail "the pr-e2e degrade path must NOT grep worker prose (#127)"
echo "$out" | grep -qi "signature degraded to workflow name" || fail "a degraded pr-e2e signature must be flagged in the post"

# --- #162: verify is a verdict-bearing workflow too --------------------------
# The reader half of matou-app#228: the consumer's run-verify.sh writes the same
# stage/exit marker (via verdict-lib.sh) at /tmp/matou-<tag>-verify-verdict.txt.
# verdict_path used to return empty for `verify`, so a red verify fell through to
# the (now-removed) prose grep and keyed the signature on an unrelated swarm
# worker session (matou-app verify run 12813 keyed 02207d14cad0 on a
# "**Verified in sandbox:** npm run test:script" line from an unrelated older
# worker log). Pin: the marker (the failing stage) keys the signature; the same
# fault -> the same signature, a different fault -> a different one; and its
# absence degrades (never prose), exactly like swarm/smoke-drive/pr-e2e.
rm -f "$work/state/"*
verify_verdict="$work/verify-verdict.txt"
# shellcheck disable=SC2120 # optional env-override args are passed through via "$@"; callers may pass none.
run_heal_verify() {
  env -u MATTERMOST_URL -u MATTERMOST_BOT_TOKEN -u MATTERMOST_CHANNEL_ID \
    HEAL_MODE=hook WORKFLOW=verify RUN_URL=http://x/runs/12 \
    HEAL_WORKDIR="$work/wd" HEALER_STATE="$work/state" SWARM_DB="$work/swarm.db" \
    VERIFY_VERDICT_PATH="$verify_verdict" \
    CLAUDE_LIMIT_MARKER="$work/ambient-limit-marker" \
    CLAUDE_ACTIVE_MARKER="$work/ambient-active-marker" \
    HEAL_AGENT_CMD="bash $here/fixtures/stub-agent.sh" \
    HEAL_PROMPT_FILE="$heal_prompt_file" \
    FORGEJO_TOKEN=dummy FORGEJO_API=http://127.0.0.1:9/api/v1/repos/x/y \
    HOST_CAPACITY_DRIVE_WANTED="$work/absent-drive-wanted" \
    HEALER_DRIVE_DEFER_COUNT="$work/healer-defer-count" \
    "$@" bash "$here/../heal.sh" 2>&1
}
# a fresh verdict naming the failing stage -> the marker-derived signature (AC1).
# The exact run-12813 fault: the core.bare=true wedge in the shared workdir.
printf 'stage=git sync (fetch/checkout/reset)\nexit=128\n--- error lines ---\nfatal: this operation must be run in a work tree\n' > "$verify_verdict"
verifysig="$(compute_signature verify "$(seam_verdict_signal "$verify_verdict")")"
verifyprose="$(compute_signature verify "$(grep -hE 'error|Error|ERR|failed|Failed|timed out|fatal' "$work/wd/.sandcastle/logs/x-worker.log" | tail -1)")"
out="$(run_heal_verify)"
[ -f "$work/state/$verifysig" ] || fail "verify signature must key on the run-verify.sh verdict marker (#162)"
[ ! -f "$work/state/$verifyprose" ] || fail "verify signature must NOT be minted from worker prose (#162)"
echo "$out" | grep -qi "signature degraded" && fail "a fresh verify verdict must NOT flag the signature degraded"
[ "$verifysig" != "$verifyprose" ] || fail "test bug: verify marker and prose signatures must differ to be meaningful"
# same failing stage on a second red run -> the SAME signature (AC2)
rm -f "$work/state/"*
out="$(run_heal_verify)"
[ -f "$work/state/$verifysig" ] || fail "the same verify fault must key the SAME signature (#162 AC2)"
# a DIFFERENT failing stage -> a DIFFERENT signature (AC2)
rm -f "$work/state/"*
printf 'stage=check-verifications\nexit=1\n--- error lines ---\nverification check failed for #401\n' > "$verify_verdict"
verifysig2="$(compute_signature verify "$(seam_verdict_signal "$verify_verdict")")"
[ "$verifysig2" != "$verifysig" ] || fail "test bug: the two verify faults must yield different signatures"
out="$(run_heal_verify)"
[ -f "$work/state/$verifysig2" ] || fail "a different verify fault must key a DIFFERENT signature (#162 AC2)"
[ ! -f "$work/state/$verifysig" ] || fail "a moved verify fault must NOT reuse the prior signature (#162 AC2)"
# no verify verdict at all -> degrade to the workflow name, never prose
rm -f "$work/state/"* "$verify_verdict"
verifydeg="$(compute_signature verify "")"
out="$(run_heal_verify)"
[ -f "$work/state/$verifydeg" ] || fail "with no verify verdict the signature must degrade to the workflow name (#162)"
[ ! -f "$work/state/$verifyprose" ] || fail "the verify degrade path must NOT grep worker prose (#162)"
echo "$out" | grep -qi "signature degraded to workflow name" || fail "a degraded verify signature must be flagged in the post"

# --- #127: an UNWIRED workflow keys on a stable no-verdict line, never prose --
# A workflow with no verdict_path entry at all (a watchdog-detected name, or a
# runner whose verdict seam is not yet vendored) used to fall through to the
# prose grep of the swarm worker tail — minting a fresh phantom signature from
# whatever unrelated "error"/"failed" narration the newest log carried. It now
# keys on a stable `no verdict for workflow <w>` line, so the signature is
# constant and unmistakably unwired, and a red never borrows unrelated prose.
rm -f "$work/state/"*
printf 'thinking: an unrelated error, Failed, fatal narration from another run\n' \
  > "$work/wd/.sandcastle/logs/x-worker.log"
unwiredprose="$(compute_signature feature-lint "$(grep -hE 'error|Error|ERR|failed|Failed|timed out|fatal' "$work/wd/.sandcastle/logs/x-worker.log" | tail -1)")"
unwiredsig="$(compute_signature feature-lint "no verdict for workflow feature-lint")"
out="$(env -u MATTERMOST_URL -u MATTERMOST_BOT_TOKEN -u MATTERMOST_CHANNEL_ID \
  HEAL_MODE=hook WORKFLOW=feature-lint RUN_URL=http://x/runs/10 \
  HEAL_WORKDIR="$work/wd" HEALER_STATE="$work/state" SWARM_DB="$work/swarm.db" \
  CLAUDE_LIMIT_MARKER="$work/ambient-limit-marker" \
  CLAUDE_ACTIVE_MARKER="$work/ambient-active-marker" \
  HEAL_AGENT_CMD="bash $here/fixtures/stub-agent.sh" \
  HEAL_PROMPT_FILE="$heal_prompt_file" \
  FORGEJO_TOKEN=dummy FORGEJO_API=http://127.0.0.1:9/api/v1/repos/x/y \
  HOST_CAPACITY_DRIVE_WANTED="$work/absent-drive-wanted" \
  HEALER_DRIVE_DEFER_COUNT="$work/healer-defer-count" \
  bash "$here/../heal.sh" 2>&1)"
[ -f "$work/state/$unwiredsig" ] || fail "an unwired workflow must key on the stable no-verdict line (#127)"
[ ! -f "$work/state/$unwiredprose" ] || fail "an unwired workflow must NOT mint a signature from worker prose (#127)"
rm -f "$work/wd/.sandcastle/logs/"*.log
echo "boom: unmistakable error line 12345" > "$work/wd/.sandcastle/logs/x-worker.log"

# fresh state; agent that never writes diagnosis.md → healer posts plain alert
rm -f "$work/state/"* "$work/wd/.sandcastle/logs/"*.log
echo "boom: unmistakable error line 12345" > "$work/wd/.sandcastle/logs/x-worker.log"
out="$(run_heal HEAL_AGENT_CMD=true)"
echo "$out" | grep -qi "healer could not produce a diagnosis" || fail "agent failure must fall back to a plain alert"

# 5th: watchdog-mode exit-status regression, locking in the fix to the
# `[ "$found" -eq 0 ] && echo ...` tail (was the script's last-executed
# command, so its failure leaked as heal.sh's own exit code — see the task-4
# report). This offline harness's FORGEJO_API is unreachable, so a real
# watchdog run always trips the api-latency incident (found=1) — exercise
# that path for real. The found=0 "all healthy" tail isn't reachable offline
# without a live 2xx endpoint, so its exact line shape is regressed directly.
rm -f "$work/state/"*
if out="$(run_heal HEAL_MODE=watchdog)"; then ec=0; else ec=$?; fi
[ "$ec" -eq 0 ] || fail "watchdog run that handles an incident (found=1) must exit 0, got $ec"
echo "$out" | grep -q "incident wf=forgejo-api" || fail "expected the offline harness's unreachable API to trip the api-latency incident"

if out2="$(bash -c 'set -euo pipefail; found=0; if [ "$found" -eq 0 ]; then echo "heal: watchdog — all healthy"; fi')"; then ec=0; else ec=$?; fi
[ "$ec" -eq 0 ] || fail "found=0 watchdog tail pattern must exit 0"
echo "$out2" | grep -q "watchdog — all healthy" || fail "found=0 watchdog tail pattern must print the healthy message"

# --- #1462: the watchdog tells an auth fault from a timeout ------------------
# The old probe wrote `api_seconds=timeout` on ANY curl failure, so a fast 401
# (an expired/mis-synced token — a repairable harness-infra fault) was
# indistinguishable from a genuine remote stall. A curl stub on PATH drives a
# fast 401: the incident must still trip, but the evidence now records http=401
# and curl_exit=0, and NOT `api_seconds=timeout`.
stub_dir="$(mktemp -d)"
cat > "$stub_dir/curl" <<'STUB'
#!/usr/bin/env bash
printf '401 0.050'   # a fast 401, exactly as curl's -w '%{http_code} %{time_total}' prints
exit 0
STUB
chmod +x "$stub_dir/curl"
rm -f "$work/state/"*
out="$(run_heal HEAL_MODE=watchdog PATH="$stub_dir:$PATH")"
echo "$out" | grep -q "incident wf=forgejo-api" || fail "#1462: a fast 401 must still trip the api incident, got: $out"
ev="$(echo "$out" | sed -n 's/^heal: evidence at \([^ ]*\).*/\1/p' | head -1)"
[ -f "$ev/api-timing.txt" ] || fail "#1462: no api-timing.txt in the evidence dir ($ev)"
grep -qx 'api_http=401'      "$ev/api-timing.txt" || fail "#1462: a 401 must be recorded as api_http=401, got: $(cat "$ev/api-timing.txt")"
grep -qx 'api_curl_exit=0'   "$ev/api-timing.txt" || fail "#1462: a 401 is curl exit 0, got: $(cat "$ev/api-timing.txt")"
grep -q  '^api_seconds=timeout' "$ev/api-timing.txt" && fail "#1462: a 401 must NOT be recorded as api_seconds=timeout"
rm -rf "$stub_dir"

# --- #325: the API probe reads the read the harness actually depends on --------
# The healer's probe used actions/tasks?limit=1 while the claim prefetch's hot
# read is limit=100 — a ~4-7x-cheaper cost class, so the bundle reported "API
# healthy" while the limit=100 read was blowing its 20 s cap. The probe must now
# read the SAME shape claim_alive_runs (claim-lib.sh) does, so api-timing.txt
# reflects the read that actually fails. A curl stub on PATH records every URL.
probe_dir="$(mktemp -d)"; probe_calls="$work/probe-calls.txt"; : > "$probe_calls"
cat > "$probe_dir/curl" <<STUB
#!/usr/bin/env bash
url=""
for a in "\$@"; do url="\$a"; done
echo "\$url" >> "$probe_calls"
printf '200 1.100'
exit 0
STUB
chmod +x "$probe_dir/curl"
rm -f "$work/state/"*
run_heal HEAL_MODE=watchdog PATH="$probe_dir:$PATH" >/dev/null 2>&1 || true
grep -q 'actions/tasks?limit=100&page=1' "$probe_calls" \
  || fail "#325: the API probe must read actions/tasks?limit=100&page=1 (claim_alive_runs's hot read, not the 4-7x-cheaper limit=1), got: $(cat "$probe_calls")"
grep -q 'actions/tasks?limit=1&page=1' "$probe_calls" \
  && fail "#325: the API probe must NOT read the cheap limit=1 shape — it hides the degradation (got: $(cat "$probe_calls"))"
rm -rf "$probe_dir"

# failover (#510): the agent's FIRST call answers the weekly-limit line; the
# SECOND — after the flip to the standby account — diagnoses normally. With a
# standby token configured the heal rides over: no deferral, diagnosis posted,
# the active-account marker names B, and the host is NOT parked. Markers point
# at temp paths so the scenario never touches the real /tmp markers.
flipstub="$work/flip-stub.sh"
cat > "$flipstub" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
n=$(( $(cat "${FLIP_COUNT:?}" 2>/dev/null || echo 0) + 1 )); echo "$n" > "$FLIP_COUNT"
if [ "$n" = 1 ]; then
  echo "You've hit your weekly limit · resets Aug 15, 8am (UTC)"
  exit 1
fi
exec bash "${REAL_STUB:?}" "$1"
EOF
chmod +x "$flipstub"
rm -rf "$work/state"; mkdir -p "$work/state"
echo 0 > "$work/flip-count"
out="$(run_heal HEAL_AGENT_CMD="bash $flipstub" FLIP_COUNT="$work/flip-count" \
  REAL_STUB="$here/fixtures/stub-agent.sh" \
  CLAUDE_CODE_OAUTH_TOKEN=tok-A CLAUDE_CODE_OAUTH_TOKEN_B=tok-B \
  CLAUDE_ACTIVE_MARKER="$work/active-marker" CLAUDE_LIMIT_MARKER="$work/limit-marker")"
echo "$out" | grep -q "failed over to account B" || fail "a limit on A with a standby must fail over"
echo "$out" | grep -q "CLASS: harness-infra" || fail "the retried diagnosis must post after the failover"
[ "$(cat "$work/active-marker")" = "B" ] || fail "the active-account marker must name B after the failover"
[ -f "$work/limit-marker" ] && fail "a successful ride-over must NOT park the host"

# and WITHOUT a standby the same first answer defers exactly as before — the
# host parks, no diagnosis is forced.
rm -rf "$work/state"; mkdir -p "$work/state"
rm -f "$work/active-marker" "$work/limit-marker"
echo 0 > "$work/flip-count"
out="$(run_heal HEAL_AGENT_CMD="bash $flipstub" FLIP_COUNT="$work/flip-count" \
  REAL_STUB="$here/fixtures/stub-agent.sh" \
  CLAUDE_ACTIVE_MARKER="$work/active-marker" CLAUDE_LIMIT_MARKER="$work/limit-marker")"
echo "$out" | grep -qi "deferred — Claude usage limit" || fail "a limit without a standby must defer as before"
[ -f "$work/limit-marker" ] || fail "the deferral must park the host"

# --- #19: the healer exports the factory git identity to the agent ----------
# heal.sh's diagnosis clones ~/swarm/... into /tmp/heal-fix and commits there;
# without an explicit identity those commits inherit the host user's ~/.gitconfig
# (Cherese on matou-workstation). Assert the agent process sees GIT_AUTHOR_NAME
# naming the healer class + host, sourced from swarm-identity.sh — never the
# host gitconfig. SWARM_HOST/REPO_SLUG pinned so the assertion is host-agnostic.
rm -f "$work/state/"*
idcap="$work/heal-git-identity"
cat > "$work/id-agent.sh" <<'EOF'
#!/usr/bin/env bash
{ echo "GIT_AUTHOR_NAME=${GIT_AUTHOR_NAME:-}"
  echo "GIT_AUTHOR_EMAIL=${GIT_AUTHOR_EMAIL:-}"
  echo "GIT_COMMITTER_NAME=${GIT_COMMITTER_NAME:-}"
  echo "GIT_COMMITTER_EMAIL=${GIT_COMMITTER_EMAIL:-}"; } > "${IDCAP:?}"
EOF
chmod +x "$work/id-agent.sh"
run_heal HEAL_AGENT_CMD="bash $work/id-agent.sh" IDCAP="$idcap" \
  SWARM_HOST=box1 REPO_SLUG=Acme/widget >/dev/null 2>&1 || true
grep -q "^GIT_AUTHOR_NAME=Acme Swarm (healer@box1)$" "$idcap" \
  || fail "the healer must export GIT_AUTHOR_NAME naming the healer class + host (got: $(cat "$idcap" 2>/dev/null))"
grep -q "^GIT_COMMITTER_NAME=Acme Swarm (healer@box1)$" "$idcap" \
  || fail "the healer's committer identity must match the author"
grep -q "^GIT_AUTHOR_EMAIL=swarm@" "$idcap" || fail "the healer must export a factory author email"

# --- drive reservation (#663/#664/#30): the healer's investigation is a heavy
# (claude-calling) consumer, so a FRESH reservation makes it stand down — exit 0,
# no agent run, no ledger touched — and climb its own consecutive-defer count; an
# EXPIRED (mtime > TTL) reservation does not. ---
rm -rf "$work/state"; mkdir -p "$work/state"
drive="$work/drive-wanted"; hdefer="$work/healer-defer-count"
rm -f "$hdefer"; : > "$drive"
out="$(run_heal HOST_CAPACITY_DRIVE_WANTED="$drive" HEALER_DRIVE_DEFER_COUNT="$hdefer")"
echo "$out" | grep -qi "yielding this run to a ready drive" || fail "a standing reservation must make the healer yield (got: $out)"
echo "$out" | grep -q "skipped 1 consecutive tick(s)" || fail "the first deferred tick must read skipped 1 (got: $out)"
echo "$out" | grep -q "stub agent ran" && fail "a drive-yield must stop BEFORE the investigation agent runs (got: $out)"
[ "$(ls "$work/state" | wc -l)" -eq 0 ] || fail "a drive-yield must not touch the ledger"
[ "$(cat "$hdefer")" = 1 ] || fail "the first deferred tick must leave a defer count of 1, got: $(cat "$hdefer" 2>/dev/null)"
out="$(run_heal HOST_CAPACITY_DRIVE_WANTED="$drive" HEALER_DRIVE_DEFER_COUNT="$hdefer")"
echo "$out" | grep -q "skipped 2 consecutive tick(s)" || fail "the count must climb on a second consecutive defer (got: $out)"
# expired reservation → the healer proceeds (agent runs), and the counter resets.
touch -d '@1' "$drive"
out="$(run_heal HOST_CAPACITY_DRIVE_WANTED="$drive" HEALER_DRIVE_DEFER_COUNT="$hdefer")"
echo "$out" | grep -qi "yielding this run to a ready drive" && fail "an expired reservation must NOT make the healer yield (got: $out)"
echo "$out" | grep -q "CLASS: harness-infra" || fail "an expired reservation must let the investigation proceed (got: $out)"
[ -f "$hdefer" ] && fail "proceeding past the reservation must reset the consecutive-defer counter"

# --- #92: a heal that actually invokes claude is recorded as a run in swarm.db ---
# The investigation is a claude call — a pooled heavy slot up to 15 min — that
# used to leave swarm.db empty, so heal time was invisible to the machine
# timeline, the util bar, and any later reconstruction of host activity. A heal
# that reaches the agent must open a `heal`-trigger run row + a claude process
# row, close them on exit with the investigation's outcome as verdict, and write
# a `heal` event pointing at the evidence dir. A heal that never reaches claude
# (a downgraded kill) records NOTHING. swarm.db needs python3; skip cleanly when
# it is absent (the mirror is best-effort — the run must not depend on it).
if command -v python3 >/dev/null 2>&1; then
  db92="$work/heal-trace.db"
  # Robust to a db that was never created (the negative case writes nothing, so
  # the file / tables may not exist): a missing db or table reads as empty.
  sqval() { python3 - "$db92" "$1" <<'PY'
import sqlite3, sys, os
try:
    row = sqlite3.connect(sys.argv[1]).execute(sys.argv[2]).fetchone()
    print("" if row is None or row[0] is None else row[0])
except sqlite3.OperationalError:
    print("")
PY
  }
  rm -f "$db92"; rm -rf "$work/state"; mkdir -p "$work/state"
  echo "boom: unmistakable error line 12345" > "$work/wd/.sandcastle/logs/x-worker.log"
  run_heal SWARM_DB="$db92" >/dev/null
  [ "$(sqval "SELECT count(*) FROM runs WHERE trigger='heal'")" = 1 ] \
    || fail "an investigating heal must open exactly one heal-trigger run row (#92)"
  [ "$(sqval "SELECT verdict FROM runs WHERE trigger='heal'")" = diagnosed ] \
    || fail "a produced diagnosis must close the run with verdict 'diagnosed' (#92)"
  [ -n "$(sqval "SELECT ended_at FROM runs WHERE trigger='heal'")" ] \
    || fail "the heal run must be finalised on exit (ended_at set) (#92)"
  [ "$(sqval "SELECT count(*) FROM processes WHERE kind='claude'")" = 1 ] \
    || fail "an investigating heal must open a claude process row (#92)"
  [ -n "$(sqval "SELECT ended_at FROM processes WHERE kind='claude'")" ] \
    || fail "the claude process row must be closed on exit (#92)"
  [ "$(sqval "SELECT count(*) FROM events WHERE kind='heal'")" = 1 ] \
    || fail "an investigating heal must write exactly one heal event (#92)"
  ev92="$(sqval "SELECT evidence FROM events WHERE kind='heal'")"
  case "$ev92" in /tmp/matou-heal-x-y.*) ;; *) fail "the heal event must point at the evidence dir (got: $ev92) (#92)";; esac

  # a heal that never reaches claude (a downgraded SIGKILL, #34) records NOTHING:
  # the trace choke point is the claude call, not the script's entry.
  rm -f "$db92"; rm -rf "$work/state"; mkdir -p "$work/state"
  swarm_verdict="$work/heal92-verdict.txt"
  printf 'stage=sandcastle run (workers)\nstatus=running\n' > "$swarm_verdict.breadcrumb"
  run_heal_swarm SWARM_DB="$db92" >/dev/null
  [ "$(sqval "SELECT count(*) FROM runs")" = 0 ] || [ -z "$(sqval "SELECT count(*) FROM runs")" ] \
    || fail "a downgraded kill (no claude call) must open NO run row (#92)"
  [ "$(sqval "SELECT count(*) FROM events WHERE kind='heal'")" = 0 ] || [ -z "$(sqval "SELECT count(*) FROM events WHERE kind='heal'")" ] \
    || fail "a heal that never invokes claude must write NO heal event (#92)"
  rm -f "$swarm_verdict.breadcrumb" "$swarm_verdict"
fi

# --- #202: the healer records the diagnosis call's token spend ----------------
# heal.sh now runs claude with `--output-format json`; a reached, non-limit
# diagnosis turns the result's `.usage` block into ONE aggregate spend row via
# the shared swarm-db-lib helper, so the healer's token burn is visible to the
# fleet Spend tab and the executing host is on the run row (spend-by --group host).
if command -v python3 >/dev/null 2>&1 && command -v jq >/dev/null 2>&1; then
  db202="$work/heal-spend.db"
  s202() { python3 - "$db202" "$1" <<'PY'
import sqlite3, sys
try:
    row = sqlite3.connect(sys.argv[1]).execute(sys.argv[2]).fetchone()
    print("" if row is None or row[0] is None else row[0])
except sqlite3.OperationalError:
    print("")
PY
  }
  # A stub that mimics `claude --output-format json`: it writes the diagnosis
  # file (so the run earns verdict 'diagnosed') and prints ONE JSON result object
  # with a usage block to stdout — which heal.sh captures to agent-out.log.
  jstub="$work/json-agent.sh"
  cat > "$jstub" <<'SH'
#!/usr/bin/env bash
set -euo pipefail
prompt="$1"
ev="$(printf '%s' "$prompt" | sed -n 's/^- Evidence directory: \([^ ]*\).*/\1/p' | head -1)"
cat > "$ev/diagnosis.md" <<EOF
CLASS: harness-infra
CONFIDENCE: high
ACTION-TAKEN: none
ESCALATE: no

**Root cause** — json-stub diagnosis.
EOF
printf '%s\n' '{"type":"result","is_error":false,"result":"done","model":"claude-opus-5","usage":{"input_tokens":4321,"output_tokens":99,"cache_creation_input_tokens":12,"cache_read_input_tokens":34}}'
SH
  chmod +x "$jstub"
  rm -f "$db202"; rm -rf "$work/state"; mkdir -p "$work/state"
  echo "boom: unmistakable error line 20226" > "$work/wd/.sandcastle/logs/x-worker.log"
  run_heal SWARM_DB="$db202" SWARM_HOST=box9 HEAL_AGENT_CMD="bash $jstub" >/dev/null
  [ "$(s202 "SELECT count(*) FROM spend")" = 1 ] \
    || fail "202: a reached heal diagnosis must record exactly one spend row (got: $(s202 "SELECT count(*) FROM spend"))"
  [ "$(s202 "SELECT input_tokens FROM spend")" = 4321 ] \
    || fail "202: the heal spend row must carry the usage block's input_tokens"
  [ "$(s202 "SELECT output_tokens FROM spend")" = 99 ] \
    || fail "202: the heal spend row must carry the usage block's output_tokens"
  [ "$(s202 "SELECT cache_read_tokens FROM spend")" = 34 ] \
    || fail "202: the heal spend row must carry the usage block's cache_read tokens"
  [ "$(s202 "SELECT model FROM spend")" = claude-opus-5 ] \
    || fail "202: the heal spend row must carry the billing model from the result"
  [ "$(s202 "SELECT s.run_id = r.run_id FROM spend s JOIN runs r ON s.run_id=r.run_id WHERE r.trigger='heal'")" = 1 ] \
    || fail "202: the heal spend row must tie to the heal run row via run_id"
  [ "$(s202 "SELECT host FROM runs WHERE trigger='heal'")" = box9 ] \
    || fail "202: the heal run row must carry the executing host (spend-by --group host)"

  # a limit refusal is NOT a spent diagnosis: it exits before the spend record,
  # so no spend row lands (the host is parked instead).
  rm -f "$db202" "$work/limit-marker"; rm -rf "$work/state"; mkdir -p "$work/state"
  limstub="$work/limit-agent.sh"
  cat > "$limstub" <<'SH'
#!/usr/bin/env bash
# A usage block is present on purpose: if the limit short-circuit FAILED to fire
# before the spend record, a spend row WOULD land — so count=0 proves the park
# path ran first, not merely that the result lacked usage.
printf '%s\n' '{"type":"result","result":"You'"'"'ve hit your weekly limit · resets Aug 1","usage":{"input_tokens":500,"output_tokens":5}}'
exit 1
SH
  chmod +x "$limstub"
  echo "boom: unmistakable error line 20227" > "$work/wd/.sandcastle/logs/x-worker.log"
  run_heal SWARM_DB="$db202" CLAUDE_LIMIT_MARKER="$work/limit-marker" HEAL_AGENT_CMD="bash $limstub" >/dev/null 2>&1 || true
  [ "$(s202 "SELECT count(*) FROM spend")" = 0 ] || [ -z "$(s202 "SELECT count(*) FROM spend")" ] \
    || fail "202: a limit-refused heal must record NO spend row (not a spent diagnosis)"
fi

# --- #102: the healer lock path is env-overridable, so concurrent suite runs on
# one host stop contending for a single /tmp file. While one lock is HELD, a
# healer pointed at the SAME path bails with no diagnosis, but one pointed at a
# DISTINCT path proceeds and diagnoses — proving distinct paths don't collide.
# The default still keeps one-healer-per-repo-tag mutual exclusion (the point of
# the lock); this only makes the path pinnable, exactly like the marker paths.
rm -rf "$work/state"; mkdir -p "$work/state"
echo "boom: unmistakable error line 12345" > "$work/wd/.sandcastle/logs/x-worker.log"
held="$work/held.lock"
exec 9>"$held"; flock -n 9 || fail "test setup could not take the held lock (#102)"
out="$(run_heal HEALER_LOCK="$held")"
echo "$out" | grep -q "another healer holds the lock" \
  || fail "a healer sharing a held lock path must bail (#102, got: $out)"
echo "$out" | grep -q "CLASS:" && fail "a locked-out healer must post NO diagnosis (#102, got: $out)"
[ "$(ls "$work/state" | wc -l)" -eq 0 ] || fail "a locked-out healer must not touch the ledger (#102)"
out="$(run_heal HEALER_LOCK="$work/other.lock")"
echo "$out" | grep -q "CLASS: harness-infra" \
  || fail "a healer with a distinct lock path must proceed while another lock is held (#102, got: $out)"
exec 9>&-

# --- #123: every agent-issued docker run must be reapable -------------------
# The heal-prompt tells the agent to stamp `--label matou.factory=heal --label
# matou.run=<heal-run-id>` on every docker run it issues during a bisect, so
# #122's label reap fires at HEAL_REAP_CEILING instead of waiting out the 3h
# image belt. heal.sh hands it the concrete run id in the incident block and
# wraps the agent in `timeout --kill-after` so the agent's cleanup trap runs on
# SIGTERM before the hard kill. Assert the LIVE prompt carries the label
# instruction + a concrete `Heal run id`, and that the source uses --kill-after.
rm -rf "$work/state"; mkdir -p "$work/state"
echo "boom: unmistakable error line 12345" > "$work/wd/.sandcastle/logs/x-worker.log"
pcap="$work/heal-prompt-capture"
cat > "$work/prompt-agent.sh" <<'EOF'
#!/usr/bin/env bash
printf '%s' "$1" > "${PCAP:?}"
ev="$(printf '%s' "$1" | sed -n 's/^- Evidence directory: \([^ ]*\).*/\1/p' | head -1)"
cat > "$ev/diagnosis.md" <<'D'
CLASS: harness-infra
CONFIDENCE: high
ACTION-TAKEN: none
ESCALATE: no

**Root cause** — stub.
D
EOF
chmod +x "$work/prompt-agent.sh"
run_heal HEAL_AGENT_CMD="bash $work/prompt-agent.sh" PCAP="$pcap" >/dev/null 2>&1 || true
grep -q -- '--label matou.factory=heal --label matou.run=<heal-run-id>' "$pcap" \
  || fail "the heal prompt must instruct every docker run to carry matou.factory=heal + matou.run (#123)"
grep -qE '^- Heal run id: heal-.*-[0-9]+-[0-9]+$' "$pcap" \
  || fail "the incident block must hand the agent a concrete Heal run id for the matou.run label (#123, got: $(grep -i 'heal run id' "$pcap" 2>/dev/null))"
grep -q 'timeout --kill-after=30 900' "$here/../heal.sh" \
  || fail "heal.sh must wrap the agent timeout with --kill-after so a cleanup trap runs before the hard kill (#123)"

# --- #135: a failing leg that ran on the OTHER pool host leaves no local
# evidence — the healer must say so explicitly, not hand the agent empty files.
# swarm is a multi-host runner pool; when the fault ran elsewhere gather_evidence
# finds no fresh worker log and no fresh verdict locally. It must (a) stamp its
# OWN host into the bundle, and (b) write the explicit "ran on another pool host"
# line into worker-logs.txt / run-verdict.txt instead of leaving them empty.
rm -rf "$work/state"; mkdir -p "$work/state"
rm -f "$work/wd/.sandcastle/logs/"*.log        # no host-local worker log for this run
capdir="$work/ev-capture"
cat > "$work/capture-agent.sh" <<'EOF'
#!/usr/bin/env bash
ev="$(printf '%s' "$1" | sed -n 's/^- Evidence directory: \([^ ]*\).*/\1/p' | head -1)"
mkdir -p "${CAPDIR:?}"
cp "$ev/worker-logs.txt" "$ev/run-verdict.txt" "$ev/healer-host.txt" "$ev/runner-journal.txt" "$CAPDIR/" 2>/dev/null || true
cat > "$ev/diagnosis.md" <<'D'
CLASS: harness-infra
CONFIDENCE: high
ACTION-TAKEN: none
ESCALATE: no

**Root cause** — stub.
D
EOF
chmod +x "$work/capture-agent.sh"
rm -rf "$capdir"
run_heal HEAL_AGENT_CMD="bash $work/capture-agent.sh" CAPDIR="$capdir" SWARM_HOST=box9 >/dev/null 2>&1 || true
grep -q "ran on another swarm pool host" "$capdir/worker-logs.txt" 2>/dev/null \
  || fail "#135: worker-logs.txt must carry the explicit 'ran on another pool host' line when no local evidence exists (got: $(cat "$capdir/worker-logs.txt" 2>/dev/null))"
grep -q "ran on another swarm pool host" "$capdir/run-verdict.txt" 2>/dev/null \
  || fail "#135: run-verdict.txt must carry the explicit line instead of being empty/absent"
grep -q "^healer-host: box9$" "$capdir/healer-host.txt" 2>/dev/null \
  || fail "#135: the bundle must record the healer's own host (got: $(cat "$capdir/healer-host.txt" 2>/dev/null))"

# ...and a run WITH host-local worker logs (executed HERE) is UNCHANGED: no
# spurious remote line, but the healer-host stamp is still present.
rm -rf "$work/state"; mkdir -p "$work/state"
echo "boom: unmistakable error line 12345" > "$work/wd/.sandcastle/logs/x-worker.log"
rm -rf "$capdir"
run_heal HEAL_AGENT_CMD="bash $work/capture-agent.sh" CAPDIR="$capdir" SWARM_HOST=box9 >/dev/null 2>&1 || true
grep -q "ran on another swarm pool host" "$capdir/worker-logs.txt" 2>/dev/null \
  && fail "#135: a run with host-local worker logs must NOT be flagged as running on another host"
grep -q "^healer-host: box9$" "$capdir/healer-host.txt" 2>/dev/null \
  || fail "#135: the healer-host stamp must be present even on a local run"

# --- #147: watchdog mode leaves RUN_URL unset — the no-local-evidence block
# must not die on `RUN_URL: unbound variable` under `set -u`. healer.yml's
# hourly watchdog job (unlike ci.yml's healer step) never exports RUN_URL, and
# a healthy sweep with no fresh local worker log is EXACTLY where the
# no-local-evidence branch fires. Reproduce it: watchdog mode, RUN_URL genuinely
# unset, no host-local worker log — the run must reach the no-local-evidence
# artefact write and exit 0, with the runid falling back to SWARM_RUN_ID/watchdog.
rm -rf "$work/state"; mkdir -p "$work/state"
rm -f "$work/wd/.sandcastle/logs/"*.log        # no host-local worker log for this run
capdir="$work/ev-capture-147"; rm -rf "$capdir"
if out="$(env -u MATTERMOST_URL -u MATTERMOST_BOT_TOKEN -u MATTERMOST_CHANNEL_ID \
      -u CLAUDE_CODE_OAUTH_TOKEN -u CLAUDE_CODE_OAUTH_TOKEN_B -u RUN_URL -u SWARM_RUN_ID \
      CLAUDE_LIMIT_MARKER="$work/ambient-limit-marker" \
      CLAUDE_ACTIVE_MARKER="$work/ambient-active-marker" \
      HEAL_MODE=watchdog \
      HEAL_WORKDIR="$work/wd" HEALER_STATE="$work/state" SWARM_DB="$work/swarm.db" \
      SWARM_VERDICT_PATH="$work/absent-swarm-verdict" \
      HEAL_AGENT_CMD="bash $work/capture-agent.sh" CAPDIR="$capdir" \
      HEAL_PROMPT_FILE="$heal_prompt_file" \
      FORGEJO_TOKEN=dummy FORGEJO_API=http://127.0.0.1:9/api/v1/repos/x/y \
      HOST_CAPACITY_DRIVE_WANTED="$work/absent-drive-wanted" \
      HEALER_DRIVE_DEFER_COUNT="$work/healer-defer-count" \
      HEALER_LOCK="$work/healer.lock" SWARM_HOST=box9 \
      bash "$here/../heal.sh" 2>&1)"; then ec=0; else ec=$?; fi
[ "$ec" -eq 0 ] || fail "#147: watchdog run with RUN_URL unset must exit 0, got $ec (out: $out)"
echo "$out" | grep -q "RUN_URL: unbound variable" \
  && fail "#147: the no-local-evidence block must not dereference RUN_URL bare under set -u"
grep -q "ran on another swarm pool host" "$capdir/worker-logs.txt" 2>/dev/null \
  || fail "#147: the no-local-evidence artefact must still be written when RUN_URL is unset (got: $(cat "$capdir/worker-logs.txt" 2>/dev/null))"
grep -q "run watchdog" "$capdir/worker-logs.txt" 2>/dev/null \
  || fail "#147: with RUN_URL and SWARM_RUN_ID unset the runid must fall back to 'watchdog' (got: $(cat "$capdir/worker-logs.txt" 2>/dev/null))"

# --- #188: the failing run's OWN job log lands in the bundle as job-log.txt ----
# A host/DNS fault leaves a single decisive line in the job log, readable with
# the ordinary repo token at `<run-url>/jobs/<leg>/attempt/1/logs` (the
# `/attempt/1/` segment is mandatory). On a cross-host failure (#135) this is the
# ONLY fault text the bundle can carry. A stub curl on PATH serves the log on the
# job-log route and exec's the real curl for every other call (probe_api/tasks),
# so the rest of the run is unchanged.
jl_dir="$(mktemp -d)"; realcurl="$(command -v curl)"
jl_log="$work/jl-log.txt"
printf 'Could not resolve host: git.matou.nz\n' > "$jl_log"
cat > "$jl_dir/curl" <<STUB
#!/usr/bin/env bash
url=""
for a in "\$@"; do url="\$a"; done
case "\$url" in
  *"/jobs/"*"/attempt/1/logs")
     leg="\${url%/attempt/1/logs}"; leg="\${leg##*/jobs/}"
     # JOBLOG_OK_LEGS, when set, is an explicit space-separated set of legs that
     # serve a log (everything else 404s) — lets a test model a non-contiguous
     # job matrix (a gap, #304). Otherwise fall back to the MAX_OK threshold.
     if [ -n "\${JOBLOG_OK_LEGS:-}" ]; then
       ok=404
       for L in \$JOBLOG_OK_LEGS; do [ "\$L" = "\$leg" ] && ok=200; done
       if [ "\$ok" = 200 ]; then cat "\$JOBLOG_FILE"; printf '\n200'; else printf '\n404'; fi
     elif [ "\$leg" -le "\${JOBLOG_MAX_OK:-0}" ] 2>/dev/null; then
       cat "\$JOBLOG_FILE"; printf '\n200'
     else
       printf '\n404'
     fi
     exit 0 ;;
  *) exec "$realcurl" "\$@" ;;
esac
STUB
chmod +x "$jl_dir/curl"

# hook mode: RUN_URL set, leg 0 serves the log → job-log.txt carries the fault
# text, built from the job-log route under RUN_URL, and the heal still exits 0.
rm -rf "$work/state"; mkdir -p "$work/state"
echo "boom: unmistakable error line 12345" > "$work/wd/.sandcastle/logs/x-worker.log"
jlcap="$work/jl-capture"; rm -rf "$jlcap"
cat > "$work/jl-agent.sh" <<'EOF'
#!/usr/bin/env bash
ev="$(printf '%s' "$1" | sed -n 's/^- Evidence directory: \([^ ]*\).*/\1/p' | head -1)"
mkdir -p "${JLCAP:?}"; cp "$ev/job-log.txt" "$JLCAP/" 2>/dev/null || true
cat > "$ev/diagnosis.md" <<'D'
CLASS: harness-infra
CONFIDENCE: high
ACTION-TAKEN: none
ESCALATE: no

**Root cause** — stub.
D
EOF
chmod +x "$work/jl-agent.sh"
if out="$(run_heal PATH="$jl_dir:$PATH" JOBLOG_FILE="$jl_log" JOBLOG_MAX_OK=0 \
    HEAL_AGENT_CMD="bash $work/jl-agent.sh" JLCAP="$jlcap")"; then ec=0; else ec=$?; fi
[ "$ec" -eq 0 ] || fail "#188: a heal that fetched the job log must exit 0, got $ec"
grep -q "Could not resolve host: git.matou.nz" "$jlcap/job-log.txt" 2>/dev/null \
  || fail "#188: job-log.txt must carry the failing leg's own log line (got: $(cat "$jlcap/job-log.txt" 2>/dev/null))"
grep -q "jobs/0/attempt/1/logs" "$jlcap/job-log.txt" 2>/dev/null \
  || fail "#188: job-log.txt must name the leg it fetched (route includes /attempt/1/)"

# a matrix run: legs 0 AND 1 both served → both legs land, attributable per leg.
rm -rf "$work/state" "$jlcap"; mkdir -p "$work/state"
run_heal PATH="$jl_dir:$PATH" JOBLOG_FILE="$jl_log" JOBLOG_MAX_OK=1 \
  HEAL_AGENT_CMD="bash $work/jl-agent.sh" JLCAP="$jlcap" >/dev/null 2>&1 || true
grep -q "job 0 (attempt 1)" "$jlcap/job-log.txt" 2>/dev/null \
  || fail "#188: a matrix bundle must carry leg 0's log"
grep -q "job 1 (attempt 1)" "$jlcap/job-log.txt" 2>/dev/null \
  || fail "#188: a matrix bundle must carry every leg's log (leg 1 missing)"

# #304: a matrix whose failing leg sits ABOVE a gap must not be skipped. Forgejo
# job indices are not contiguous (run 24158 served leg 0 → 200, leg 1 → 404, leg
# 2 → 200); the old code broke on leg 1's 404 and never probed leg 2. Serve legs
# 0 and 2 but 404 leg 1, and assert leg 2's log still lands in the bundle.
rm -rf "$work/state" "$jlcap"; mkdir -p "$work/state"
run_heal PATH="$jl_dir:$PATH" JOBLOG_FILE="$jl_log" JOBLOG_OK_LEGS="0 2" \
  HEAL_AGENT_CMD="bash $work/jl-agent.sh" JLCAP="$jlcap" >/dev/null 2>&1 || true
grep -q "job 0 (attempt 1)" "$jlcap/job-log.txt" 2>/dev/null \
  || fail "#304: leg 0's log must still land"
grep -q "job 2 (attempt 1)" "$jlcap/job-log.txt" 2>/dev/null \
  || fail "#304: a matrix with a 404 gap at leg 1 must still fetch leg 2 (the failing leg above the gap)"

# fail-soft (AC3): leg 0 returns 404 → a one-line note, NOT a silent empty file,
# and the heal run still exits 0 (a missing log never reds the healer).
rm -rf "$work/state" "$jlcap"; mkdir -p "$work/state"
if out="$(run_heal PATH="$jl_dir:$PATH" JOBLOG_FILE="$jl_log" JOBLOG_MAX_OK=-1 \
    HEAL_AGENT_CMD="bash $work/jl-agent.sh" JLCAP="$jlcap")"; then ec=0; else ec=$?; fi
[ "$ec" -eq 0 ] || fail "#188: a 404 on the job log must leave the heal run green (exit 0), got $ec"
grep -qi "job log unavailable (HTTP 404)" "$jlcap/job-log.txt" 2>/dev/null \
  || fail "#188 AC3: a 404 must leave the explicit 'job log unavailable' note (got: $(cat "$jlcap/job-log.txt" 2>/dev/null))"

# honesty (AC4): watchdog mode with no run url for the suspect run must SAY the
# log was not fetched, never leave a silent empty job-log.txt. The offline
# harness's unreachable API trips the forgejo-api incident, which has no run.
rm -rf "$work/state" "$jlcap"; mkdir -p "$work/state"
run_heal HEAL_MODE=watchdog PATH="$jl_dir:$PATH" JOBLOG_FILE="$jl_log" \
  HEAL_AGENT_CMD="bash $work/jl-agent.sh" JLCAP="$jlcap" >/dev/null 2>&1 || true
grep -qi "job log not fetched" "$jlcap/job-log.txt" 2>/dev/null \
  || fail "#188 AC4: an incident with no run url must say the job log was not fetched (got: $(cat "$jlcap/job-log.txt" 2>/dev/null))"

# ratchet (AC1): heal.sh builds the job-log URL from the run url + the job-log
# route, and never writes a literal actions/runs string (which would trip the
# actions-endpoint ratchet). The dedicated ratchet test proves the whole file;
# this pins the job-log route shape in particular.
grep -q 'jobs/\$leg/attempt/1/logs' "$here/../heal.sh" \
  || fail "#188 AC1: heal.sh must build the job-log route from the run url"
rm -rf "$jl_dir"

# --- #203: the off-file is honoured at runtime, without a workflow re-render ---
# HEAL=0 or the off-file ($HOME/swarm/state/heal.off by default, overridable)
# makes the healer exit 0 BEFORE gathering evidence, invoking the agent, or
# touching the ledger — exactly the before-any-network posture session-runner.off
# takes, and the gap HEAL_DRY_RUN could not close (it needs the workflow
# re-rendered). test_env_hermetic points HEAL_OFF_FILE under $work so the host's
# real off-file (if any) never leaks into the suite.
rm -rf "$work/state"; mkdir -p "$work/state"
echo "boom: unmistakable error line 12345" > "$work/wd/.sandcastle/logs/x-worker.log"
offf="$work/heal.off"; : > "$offf"
out="$(run_heal HEAL_OFF_FILE="$offf")"
echo "$out" | grep -qi "kill switch is on" || fail "#203: the off-file must make the healer announce a quiet tick (got: $out)"
echo "$out" | grep -q "stub agent ran" && fail "#203: the off-file must yield BEFORE the agent runs (got: $out)"
echo "$out" | grep -q "CLASS:" && fail "#203: an off healer must post NO diagnosis"
[ "$(ls "$work/state" | wc -l)" -eq 0 ] || fail "#203: an off healer must not touch the ledger"
rm -f "$offf"
# HEAL=0 in env yields identically, off-file absent
out="$(run_heal HEAL=0 HEAL_OFF_FILE="$offf")"
echo "$out" | grep -qi "kill switch is on" || fail "#203: HEAL=0 must yield the same quiet tick (got: $out)"
[ "$(ls "$work/state" | wc -l)" -eq 0 ] || fail "#203: HEAL=0 must not touch the ledger"
# and with the off-file absent and HEAL unset the healer runs as normal
out="$(run_heal HEAL_OFF_FILE="$offf")"
echo "$out" | grep -q "CLASS: harness-infra" || fail "#203: with no off-file the healer must run normally (got: $out)"

# --- #203: swarm-lock.txt probes EVERY capacity slot, not just slot 1 ---------
# The heal charter gates a `reset --hard origin/main` of the shared workdir on
# swarm-lock.txt saying `free`. A worker holding slot 2 is just as much a live
# user of that checkout as a slot-1 worker, so probing only slot 1 let the healer
# reset the workdir out from under a slot-2 worker. With slot 2 held the probe
# must report `held` (the reset permission is withheld); with every slot free it
# reports `free`.
rm -rf "$work/state"; mkdir -p "$work/state"
echo "boom: unmistakable error line 12345" > "$work/wd/.sandcastle/logs/x-worker.log"
lockcap="$work/lock-capture"
cat > "$work/lock-agent.sh" <<'EOF'
#!/usr/bin/env bash
ev="$(printf '%s' "$1" | sed -n 's/^- Evidence directory: \([^ ]*\).*/\1/p' | head -1)"
cp "$ev/swarm-lock.txt" "${LOCKCAP:?}" 2>/dev/null || true
cat > "$ev/diagnosis.md" <<'D'
CLASS: harness-infra
CONFIDENCE: high
ACTION-TAKEN: none
ESCALATE: no

**Root cause** — stub.
D
EOF
chmod +x "$work/lock-agent.sh"
slot1="$work/slot1.lock"; slot2="$work/slot2.lock"
# slot 2 held (slot 1 free) → the probe must report held
exec 6>"$slot2"; flock -n 6 || fail "#203 test setup could not take slot 2"
rm -f "$lockcap"
run_heal HOST_CAPACITY_SLOTS="$slot1 $slot2" \
  HEAL_AGENT_CMD="bash $work/lock-agent.sh" LOCKCAP="$lockcap" >/dev/null 2>&1 || true
[ "$(cat "$lockcap" 2>/dev/null)" = held ] \
  || fail "#203: a slot-2-held state must make swarm-lock.txt report held (got: $(cat "$lockcap" 2>/dev/null))"
exec 6>&-
# every slot free → free
rm -f "$lockcap" "$work/state/"*
run_heal HOST_CAPACITY_SLOTS="$slot1 $slot2" \
  HEAL_AGENT_CMD="bash $work/lock-agent.sh" LOCKCAP="$lockcap" >/dev/null 2>&1 || true
[ "$(cat "$lockcap" 2>/dev/null)" = free ] \
  || fail "#203: all slots free must make swarm-lock.txt report free (got: $(cat "$lockcap" 2>/dev/null))"

# --- #203: an escalation is NOT latched when the post is not delivered --------
# escalated=1 used to be set whether or not the @ben ping reached Mattermost, so
# a 5xx brownout during the one ping silenced the signature for the whole
# cooldown. Now the latch keys on a DELIVERED post (notify-mattermost.sh exit 0);
# a send that ERRORS (HEAL_NOTIFY_CMD stub exits non-zero, exactly as curl -f on
# a 5xx makes notify-mattermost.sh exit) leaves escalated unset and the escalate
# branch retries next tick.
rm -rf "$work/state"; mkdir -p "$work/state"
echo "boom: unmistakable error line 12345" > "$work/wd/.sandcastle/logs/x-worker.log"
notify5xx="$work/notify-5xx.sh"
cat > "$notify5xx" <<'EOF'
#!/usr/bin/env bash
# Simulate a Mattermost 5xx: echo the message to stderr (so the test can see
# WHICH branch posted) but exit non-zero — exactly how curl -f on a 5xx makes
# notify-mattermost.sh exit non-zero under set -e, which post() swallows.
printf '%s\n' "$1" >&2
exit 22
EOF
chmod +x "$notify5xx"
# run 1 investigates + repairs (repaired=1 from the default stub prose)
run_heal HEAL_NOTIFY_CMD="bash $notify5xx" >/dev/null 2>&1 || true
sig5="$(ls "$work/state")"
grep -q "repaired=1" "$work/state/$sig5" || fail "#203 test setup: first run should mark repaired=1"
# run 2 recurs → escalate-repaired, but the ping 5xx's → NOT latched
out="$(run_heal HEAL_NOTIFY_CMD="bash $notify5xx" SWARM_HOST=box1)"
echo "$out" | grep -qi "recurred after a repair" || fail "#203: a repaired recurrence must still take the escalate-repaired branch"
echo "$out" | grep -qi "not delivered" || fail "#203: an undelivered escalation must say so (got: $out)"
grep -q "escalated=1" "$work/state/$sig5" \
  && fail "#203: a 5xx escalation post must NOT latch escalated=1 (got: $(cat "$work/state/$sig5"))"
# run 3: still escalate-repaired (retried), NOT silent — the brownout did not
# silence the signature. This time the post DELIVERS (default no-chat notify,
# exit 0), so it latches.
out="$(run_heal SWARM_HOST=box1)"
echo "$out" | grep -qi "recurred after a repair" || fail "#203: an un-latched signature must retry the escalation, not go silent (got: $out)"
echo "$out" | grep -qi "already escalated and silenced" && fail "#203: the signature must not be silenced while the ping never delivered"
grep -q "escalated=1" "$work/state/$sig5" || fail "#203: a DELIVERED escalation must latch escalated=1"
# run 4: now silent (delivered latch holds)
out="$(run_heal SWARM_HOST=box1)"
echo "$out" | grep -qi "already escalated and silenced" || fail "#203: once delivered, the escalation latch must hold (got: $out)"

# --- #203: the heal agent operates in a throwaway clone, not the shared workdir
# run_agent clones $WORKDIR into a disposable checkout and runs the agent THERE,
# so a wedged/aborted repair can never corrupt a running worker's checkout. The
# agent's cwd must be the clone, never $WORKDIR; the incident prompt must name
# the repair checkout and tell the agent to commit there and not push itself; and
# the clone must be cleaned up on exit (no leak under /tmp).
rm -rf "$work/state"; mkdir -p "$work/state"
echo "boom: unmistakable error line 12345" > "$work/wd/.sandcastle/logs/x-worker.log"
cwdcap="$work/cwd-capture"; pcap203="$work/prompt-203"
cat > "$work/cwd-agent.sh" <<'EOF'
#!/usr/bin/env bash
pwd > "${CWDCAP:?}"
printf '%s' "$1" > "${PCAP:?}"
ev="$(printf '%s' "$1" | sed -n 's/^- Evidence directory: \([^ ]*\).*/\1/p' | head -1)"
cat > "$ev/diagnosis.md" <<'D'
CLASS: harness-infra
CONFIDENCE: high
ACTION-TAKEN: none
ESCALATE: no

**Root cause** — stub.
D
EOF
chmod +x "$work/cwd-agent.sh"
clone_glob="/tmp/matou-heal-clone-x-y."
run_heal HEAL_AGENT_CMD="bash $work/cwd-agent.sh" CWDCAP="$cwdcap" PCAP="$pcap203" >/dev/null 2>&1 || true
agent_cwd="$(cat "$cwdcap" 2>/dev/null)"
[ -n "$agent_cwd" ] || fail "#203: the agent cwd was not captured"
[ "$agent_cwd" != "$work/wd" ] || fail "#203: the agent must NOT run in the shared workdir (ran in: $agent_cwd)"
case "$agent_cwd" in ${clone_glob}*) ;; *) fail "#203: the agent must run in a throwaway clone (ran in: $agent_cwd)";; esac
grep -q "Repair checkout:" "$pcap203" || fail "#203: the incident prompt must name the repair checkout"
grep -q "Do NOT \`git push\` yourself" "$pcap203" || fail "#203: the incident prompt must tell the agent not to push itself"
# the specific throwaway clone the agent ran in must be gone (cleaned on exit)
[ ! -d "$agent_cwd" ] || fail "#203: the throwaway clone must be cleaned up on exit (still present: $agent_cwd)"

# --- #203: a committed repair lands ONLY through the rails; an over-cap diff is
# refused (not pushed), and the signature is NOT marked repaired. The repair
# clone's origin is a real bare remote so the happy path exercises heal_push.
rm -rf "$work/state"; mkdir -p "$work/state"
remote="$work/remote.git"; git init -q --bare "$remote"
wd2="$work/wd2"; git clone -q "$remote" "$wd2" 2>/dev/null
git -C "$wd2" config user.email t@t; git -C "$wd2" config user.name t
mkdir -p "$wd2/.sandcastle/logs"
printf 'base\n' > "$wd2/infra.txt"
git -C "$wd2" add -A; git -C "$wd2" commit -qm base; git -C "$wd2" push -q origin HEAD:main 2>/dev/null
git -C "$wd2" branch -q -M main 2>/dev/null || true
echo "boom: unmistakable error line 12345" > "$wd2/.sandcastle/logs/x-worker.log"
# a committing agent: writes diagnosis AND commits $COMMIT_LINES lines of infra.txt
cat > "$work/commit-agent.sh" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
ev="$(printf '%s' "$1" | sed -n 's/^- Evidence directory: \([^ ]*\).*/\1/p' | head -1)"
cat > "$ev/diagnosis.md" <<'D'
CLASS: harness-infra
CONFIDENCE: high
ACTION-TAKEN: committed an infra fix in the repair clone
ESCALATE: no

**Root cause** — stub repair.
D
# commit in the current directory (the throwaway clone heal.sh cd'd us into)
git config user.email healer@test; git config user.name healer
n="${COMMIT_LINES:?}"; i=0
while [ "$i" -lt "$n" ]; do echo "line $i" >> infra.txt; i=$((i+1)); done
git add -A; git commit -qm "repair"
echo "commit agent ran"
EOF
chmod +x "$work/commit-agent.sh"
run_heal_wd2() {
  env -u MATTERMOST_URL -u MATTERMOST_BOT_TOKEN -u MATTERMOST_CHANNEL_ID \
    -u CLAUDE_CODE_OAUTH_TOKEN -u CLAUDE_CODE_OAUTH_TOKEN_B \
    CLAUDE_LIMIT_MARKER="$work/ambient-limit-marker" \
    CLAUDE_ACTIVE_MARKER="$work/ambient-active-marker" \
    HEAL_MODE=hook WORKFLOW=swarm RUN_URL=http://x/runs/1 \
    HEAL_WORKDIR="$wd2" HEALER_STATE="$work/state" SWARM_DB="$work/swarm.db" \
    SWARM_VERDICT_PATH="$work/absent-swarm-verdict" \
    HEAL_PROMPT_FILE="$heal_prompt_file" \
    FORGEJO_TOKEN=dummy FORGEJO_API=http://127.0.0.1:9/api/v1/repos/x/y \
    HOST_CAPACITY_DRIVE_WANTED="$work/absent-drive-wanted" \
    HEALER_DRIVE_DEFER_COUNT="$work/healer-defer-count" \
    HEALER_LOCK="$work/healer.lock" \
    "$@" bash "$here/../heal.sh" 2>&1
}
# happy path: a small in-cap diff lands on the bare remote
rm -rf "$work/state"; mkdir -p "$work/state"
out="$(run_heal_wd2 HEAL_AGENT_CMD="bash $work/commit-agent.sh" COMMIT_LINES=2 HEAL_LINE_CAP=400)"
echo "$out" | grep -qi "repair landed on main through the rails" || fail "#203: an in-cap repair must land through heal_push (got: $out)"
hsig="$(ls "$work/state")"
grep -q "repaired=1" "$work/state/$hsig" || fail "#203: a landed repair must mark repaired=1"
git -C "$remote" log --oneline main 2>/dev/null | grep -q "repair" || fail "#203: the repair commit must be present on the bare remote"
# over-cap path: the rails refuse, nothing lands, repaired stays 0, @ben pinged
rm -rf "$work/state"; mkdir -p "$work/state"
remote_before="$(git -C "$remote" rev-parse main 2>/dev/null)"
out="$(run_heal_wd2 HEAL_AGENT_CMD="bash $work/commit-agent.sh" COMMIT_LINES=50 HEAL_LINE_CAP=5)"
echo "$out" | grep -qi "refused by the rails" || fail "#203 AC: an over-cap repair must be refused by the rails (got: $out)"
echo "$out" | grep -qi "exceeded the diff rails" || fail "#203: an over-cap repair must escalate for a human-landed PR"
osig="$(ls "$work/state")"
grep -q "repaired=1" "$work/state/$osig" && fail "#203: an over-cap (refused) repair must NOT mark repaired=1"
[ "$(git -C "$remote" rev-parse main 2>/dev/null)" = "$remote_before" ] \
  || fail "#203: an over-cap repair must leave the remote main unchanged (nothing landed)"

# --- #203: dedup decisions are observable across hosts via swarm.db events ----
# The per-host file ledger decides dedup, but a sibling host cannot see it. Every
# incident decision now mirrors a `heal-dedup` event into swarm.db carrying the
# signature, workflow, decision and the HEALER'S HOST — so the fleet monitor,
# reading every host's events, observes pool-wide dedup. swarm.db needs python3;
# skip cleanly when absent (the mirror is best-effort).
if command -v python3 >/dev/null 2>&1; then
  dbd="$work/dedup.db"
  ddval() { python3 - "$dbd" "$1" <<'PY'
import sqlite3, sys
try:
    row = sqlite3.connect(sys.argv[1]).execute(sys.argv[2]).fetchone()
    print("" if row is None or row[0] is None else row[0])
except sqlite3.OperationalError:
    print("")
PY
  }
  rm -f "$dbd"; rm -rf "$work/state"; mkdir -p "$work/state"
  echo "boom: unmistakable error line 12345" > "$work/wd/.sandcastle/logs/x-worker.log"
  # run 1 (investigate) then run 2 (escalate-repaired) on a named host
  run_heal SWARM_DB="$dbd" SWARM_HOST=box7 >/dev/null 2>&1 || true
  run_heal SWARM_DB="$dbd" SWARM_HOST=box7 >/dev/null 2>&1 || true
  [ "$(ddval "SELECT count(*) FROM events WHERE kind='heal-dedup'")" -ge 2 ] \
    || fail "#203: each incident decision must mirror a heal-dedup event (#203)"
  det="$(ddval "SELECT detail FROM events WHERE kind='heal-dedup' ORDER BY id DESC LIMIT 1")"
  case "$det" in *"host=box7"*) ;; *) fail "#203: the heal-dedup event must record the healer host for cross-host observability (got: $det)";; esac
  case "$det" in *"decision="*) ;; *) fail "#203: the heal-dedup event must record the dedup decision (got: $det)";; esac
  rm -f "$dbd"
fi

# --- #2048 AC3: the healer reads the runner's REAL systemd unit ---------------
# The unit varies by pool host; this one is `forgejo-runner-swarm.service`, not
# the bare `forgejo-runner` the healer hardcoded — so runner-journal.txt came
# back EMPTY on every incident, and that journal is exactly what named the host
# and the degraded window in the 2026-10-16 latency incident. Shim systemd so
# detection resolves the swarm unit and journals it; the bare name yields
# nothing (the old bug).
shimdir="$(mktemp -d)"
cat > "$shimdir/systemctl" <<'EOF'
#!/usr/bin/env bash
# list-units for the forgejo-runner glob → the swarm unit (real-ish output shape)
printf '  forgejo-runner-swarm.service loaded active running Forgejo Actions runner (swarm)\n'
EOF
cat > "$shimdir/journalctl" <<'EOF'
#!/usr/bin/env bash
# emit a journal line ONLY for the swarm unit; the bare `forgejo-runner` the
# healer used to query yields nothing — exactly the EMPTY bundle this fixes.
unit=""; prev=""
for a in "$@"; do [ "$prev" = -u ] && unit="$a"; prev="$a"; done
case "$unit" in
  forgejo-runner-swarm*) echo 'Oct 16 12:36:39 pool-host forgejo-runner[2547855]: level=error msg="failed to fetch task: deadline exceeded"' ;;
  *) : ;;
esac
EOF
chmod +x "$shimdir/systemctl" "$shimdir/journalctl"
rm -rf "$work/state"; mkdir -p "$work/state"
rm -f "$work/wd/.sandcastle/logs/"*.log
capdir="$work/ev-runner-journal"; rm -rf "$capdir"
# HEAL_RUNNER_UNIT= (empty) re-enables detection; PATH shims systemd.
run_heal HEAL_RUNNER_UNIT= PATH="$shimdir:$PATH" \
  HEAL_AGENT_CMD="bash $work/capture-agent.sh" CAPDIR="$capdir" SWARM_HOST=box9 >/dev/null 2>&1 || true
grep -q "failed to fetch task: deadline exceeded" "$capdir/runner-journal.txt" 2>/dev/null \
  || fail "#2048 AC3: runner-journal.txt must carry the forgejo-runner-swarm journal (got: $(cat "$capdir/runner-journal.txt" 2>/dev/null))"
grep -q "runner unit: forgejo-runner-swarm" "$capdir/runner-journal.txt" 2>/dev/null \
  || fail "#2048 AC3: the healer must resolve the forgejo-runner-swarm unit, not the bare forgejo-runner (got: $(cat "$capdir/runner-journal.txt" 2>/dev/null))"
rm -rf "$shimdir"

# --- #336: pool-locality is decided by the FAILING LEG's OWN job-log runner uuid,
# never by repo-scoped siblings --------------------------------------------------
# On `swarm` (a multi-host pool) the old boolean job_ran_here keyed on repo-scoped
# signals ALONE (a fresh workdir-lock mtime / the runner journal naming the repo).
# Both ALSO fire for the host's OTHER green runs of the SAME repo in the window,
# so on a genuine cross-host fault it returned "here" and the bundle asserted the
# confident WRONG "NOT a leg on another pool host" (coa#186: an out-of-disk
# bens-mac-04 leg whose job log named a DIFFERENT runner uuid). The tri-state
# job_locality decides from the leg's OWN job-log runner uuid vs this host's
# `.runner` uuid, and never asserts the negative on evidence that cannot
# distinguish the two. All three scenarios copy the three locality artefacts the
# diagnosis agent reads first.
# A fresh job-log curl stub (the #188 block's jl_dir was removed above): serve
# JOBLOG_FILE on the job-log route, exec the real curl for every other call.
jl_dir="$(mktemp -d)"; realcurl="$(command -v curl)"
cat > "$jl_dir/curl" <<STUB
#!/usr/bin/env bash
url=""
for a in "\$@"; do url="\$a"; done
case "\$url" in
  *"/jobs/"*"/attempt/1/logs")
     leg="\${url%/attempt/1/logs}"; leg="\${leg##*/jobs/}"
     if [ "\$leg" -le "\${JOBLOG_MAX_OK:-0}" ] 2>/dev/null; then cat "\$JOBLOG_FILE"; printf '\n200'; else printf '\n404'; fi
     exit 0 ;;
  *) exec "$realcurl" "\$@" ;;
esac
STUB
chmod +x "$jl_dir/curl"
cat > "$work/loc-agent.sh" <<'EOF'
#!/usr/bin/env bash
ev="$(printf '%s' "$1" | sed -n 's/^- Evidence directory: \([^ ]*\).*/\1/p' | head -1)"
mkdir -p "${LOCCAP:?}"
cp "$ev/worker-logs.txt" "$ev/run-verdict.txt" "$ev/no-local-evidence.txt" "$LOCCAP/" 2>/dev/null || true
cat > "$ev/diagnosis.md" <<'D'
CLASS: harness-infra
CONFIDENCE: high
ACTION-TAKEN: none
ESCALATE: no

**Root cause** — stub.
D
EOF
chmod +x "$work/loc-agent.sh"

# This host's own runner-registration file: `.runner` JSON carrying our uuid.
myrunner="$work/dot-runner.json"
printf '{"uuid":"4ff4a71f-1111-2222-3333-444444444444","name":"swarm-01"}\n' > "$myrunner"

# (1) `here`: the failing leg's job log names THIS host's runner uuid → the
# confident pre-Sandcastle-fault message is kept.
rm -rf "$work/state"; mkdir -p "$work/state"
rm -f "$work/wd/.sandcastle/logs/"*.log          # no fresh local worker log
jl_here="$work/jl-here.txt"
printf 'Oct 16 12:34:01 runner 4ff4a71f-1111-2222-3333-444444444444 picked up task 278090\nboom: something failed before Sandcastle span\n' > "$jl_here"
capdir="$work/ev-loc-here"; rm -rf "$capdir"
run_heal PATH="$jl_dir:$PATH" JOBLOG_FILE="$jl_here" JOBLOG_MAX_OK=0 \
  SWARM_RUNNER_FILE="$myrunner" \
  HEAL_AGENT_CMD="bash $work/loc-agent.sh" LOCCAP="$capdir" SWARM_HOST=box9 >/dev/null 2>&1 || true
grep -q "THIS repo's job ran on this host" "$capdir/worker-logs.txt" 2>/dev/null \
  || fail "#336 here: a job-log runner uuid that matches this host's .runner must keep the confident local-fault message (got: $(cat "$capdir/worker-logs.txt" 2>/dev/null))"
grep -q "NOT a leg on another pool host" "$capdir/worker-logs.txt" 2>/dev/null \
  || fail "#336 here: the confident 'NOT a leg on another pool host' negative is earned only here"
grep -q "ran on another swarm pool host" "$capdir/worker-logs.txt" 2>/dev/null \
  && fail "#336 here: a matching uuid must NOT be blamed on another pool host"

# (2) `elsewhere` DESPITE a fresh workdir lock: the repo-scoped lock fires (a green
# sibling), but the failing leg's job log names a DIFFERENT runner uuid → the leg
# ran on another pool host, and NO artefact claims it ran here. This is coa#186.
rm -rf "$work/state"; mkdir -p "$work/state"
rm -f "$work/wd/.sandcastle/logs/"*.log
lockfresh="$work/workdir-lock-fresh"; : > "$lockfresh"   # a green sibling's fresh checkout this window
jl_other="$work/jl-other.txt"
printf 'Oct 16 12:36:39 runner 73a6c98a-9999-8888-7777-666666666666 picked up task 278090\nmkdir /home/swarm/.cache/act: no space left on device\n' > "$jl_other"
capdir="$work/ev-loc-elsewhere"; rm -rf "$capdir"
run_heal PATH="$jl_dir:$PATH" JOBLOG_FILE="$jl_other" JOBLOG_MAX_OK=0 \
  SWARM_RUNNER_FILE="$myrunner" HEAL_WORKDIR_LOCK="$lockfresh" \
  HEAL_AGENT_CMD="bash $work/loc-agent.sh" LOCCAP="$capdir" SWARM_HOST=box9 >/dev/null 2>&1 || true
grep -q "ran on another swarm pool host" "$capdir/worker-logs.txt" 2>/dev/null \
  || fail "#336 elsewhere: a job-log runner uuid that is NOT ours resolves to elsewhere even with a fresh workdir lock (got: $(cat "$capdir/worker-logs.txt" 2>/dev/null))"
grep -q "THIS repo's job ran on this host" "$capdir/worker-logs.txt" 2>/dev/null \
  && fail "#336 elsewhere: a fresh repo-scoped lock must NOT earn the 'ran here' claim for a leg whose job log names another runner (coa#186)"
grep -q "NOT a leg on another pool host" "$capdir/no-local-evidence.txt" 2>/dev/null \
  && fail "#336 elsewhere: the confident negative must not leak into no-local-evidence.txt"

# (3) `unknown` (undecidable): repo-scoped signals fire (fresh workdir lock) but
# the failing leg's job log carries NO runner uuid to compare → the artefact must
# DECLINE to assert "NOT a leg on another pool host", not guess either way.
rm -rf "$work/state"; mkdir -p "$work/state"
rm -f "$work/wd/.sandcastle/logs/"*.log
jl_nouuid="$work/jl-nouuid.txt"
printf 'Could not resolve host: git.matou.nz\nsome generic failure with no runner identity\n' > "$jl_nouuid"
capdir="$work/ev-loc-unknown"; rm -rf "$capdir"
run_heal PATH="$jl_dir:$PATH" JOBLOG_FILE="$jl_nouuid" JOBLOG_MAX_OK=0 \
  SWARM_RUNNER_FILE="$myrunner" HEAL_WORKDIR_LOCK="$lockfresh" \
  HEAL_AGENT_CMD="bash $work/loc-agent.sh" LOCCAP="$capdir" SWARM_HOST=box9 >/dev/null 2>&1 || true
grep -q "could not determine which pool host ran this leg" "$capdir/worker-logs.txt" 2>/dev/null \
  || fail "#336 unknown: a fresh repo-scoped signal with no job-log uuid must resolve to undecidable (got: $(cat "$capdir/worker-logs.txt" 2>/dev/null))"
grep -q "NOT a leg on another pool host" "$capdir/worker-logs.txt" 2>/dev/null \
  && fail "#336 unknown: the undecidable artefact must NOT assert the confident negative"
grep -q "ran on another swarm pool host" "$capdir/worker-logs.txt" 2>/dev/null \
  && fail "#336 unknown: the undecidable artefact must NOT assert the leg ran elsewhere either"
# (4) #339: the RESOLUTION ORDER itself — SWARM_RUNNER_FILE UNSET, the onboarding
# default present. Every scenario above pins SWARM_RUNNER_FILE explicitly, which
# is exactly why the old `${SWARM_RUNNER_FILE:-$HOME/.runner}` default was never
# exercised and `here` was dead on every factory-onboarded host. Here the host's
# .runner lives at <ONBOARD_HOST_RUNNER_DIR>/.runner (how onboarding registers
# it), SWARM_RUNNER_FILE is empty, and the failing leg's job log names THAT uuid
# → host_runner_file must find the onboarding-default file and `here` must fire.
rm -rf "$work/state"; mkdir -p "$work/state"
rm -f "$work/wd/.sandcastle/logs/"*.log
onboarddir="$work/forgejo-runner"; mkdir -p "$onboarddir"
printf '{"uuid":"4ff4a71f-1111-2222-3333-444444444444","name":"swarm-01"}\n' > "$onboarddir/.runner"
jl_onboard="$work/jl-onboard.txt"
printf 'Oct 16 12:34:01 runner 4ff4a71f-1111-2222-3333-444444444444 picked up task 278090\nboom: something failed before Sandcastle span\n' > "$jl_onboard"
capdir="$work/ev-loc-onboard"; rm -rf "$capdir"
run_heal PATH="$jl_dir:$PATH" JOBLOG_FILE="$jl_onboard" JOBLOG_MAX_OK=0 \
  SWARM_RUNNER_FILE= ONBOARD_HOST_RUNNER_DIR="$onboarddir" \
  HEAL_AGENT_CMD="bash $work/loc-agent.sh" LOCCAP="$capdir" SWARM_HOST=box9 >/dev/null 2>&1 || true
grep -q "THIS repo's job ran on this host" "$capdir/worker-logs.txt" 2>/dev/null \
  || fail "#339: with SWARM_RUNNER_FILE unset, host_runner_file must resolve <ONBOARD_HOST_RUNNER_DIR>/.runner so a matching uuid still earns 'here' (got: $(cat "$capdir/worker-logs.txt" 2>/dev/null))"
grep -q "NOT a leg on another pool host" "$capdir/worker-logs.txt" 2>/dev/null \
  || fail "#339: the onboarding-default resolution must reach the confident local-fault negative"
rm -rf "$jl_dir"

echo "heal.sh: 35 scenarios passed"
