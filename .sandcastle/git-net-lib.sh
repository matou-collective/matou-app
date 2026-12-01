#!/usr/bin/env bash
# git-net-lib.sh — a stall timeout on every git network call the harness makes
# (#393). Sourced by the entry points (run-swarm.sh, session-runner.sh), which
# call git_net_guard once; every git child they spawn then inherits it.
#
# WHY: git has NO default network timeout. A forge that accepts the connection
# and then stops answering holds `git fetch`/`git push` forever. On 2026-11-28
# two push-mode runs sat 40+ minutes inside verify's `git fetch -q origin main`
# AFTER their workers had closed their tickets — the closes outlived unlanded
# commits, and each run held a host slot until the workflow's 180-minute limit.
# Every such call in the harness is already written to SURVIVE a failed fetch
# (`|| true`, a retry, a park); what none of them could survive was one that
# never returned.
#
# HOW: http.lowSpeedLimit / http.lowSpeedTime — git aborts an HTTP transfer that
# stays below LIMIT bytes/second for TIME seconds, which covers the silent
# server (0 B/s) from the moment the request is sent. Injected through git's
# GIT_CONFIG_COUNT/KEY/VALUE environment, so it reaches every git process below
# the caller with no write to any config file, and is appended to (never
# replaces) entries a caller already injected.
#
# Knob: GIT_NET_STALL_SECONDS (default 120). 120 s is far above a slow-but-alive
# forge and far below the minutes a hung call used to cost; non-numeric or 0
# falls back to the default (0 would DISABLE the check — never what a caller
# reaching for this lib means).
#
# WHY THE STALL CONFIG IS NOT ENOUGH (#401): http.lowSpeedTime only covers an
# HTTP transfer ALREADY IN FLIGHT — git aborts once it has a request on the wire
# and the bytes stop. A call wedged BEFORE any byte moves is invisible to it: a
# TCP connect or TLS handshake that never completes, or a credential helper that
# blocks (git waits on the helper subprocess, no transfer, no low-speed window to
# trip). One such fetch sat 38+ minutes in a host's verify step holding a heavy
# slot with the stall config set and doing nothing. git_net (below) wraps the git
# process in a hard wall-clock ceiling so a call that never returns is ended
# whatever phase it is stuck in; the stall config remains the faster first line
# for in-flight stalls.

# git_net_guard — export the stall config. Idempotent: a second call (a lib
# sourced twice, a nested entry point) adds nothing.
git_net_guard() {
  local secs="${GIT_NET_STALL_SECONDS:-120}" n="${GIT_CONFIG_COUNT:-0}" i=0 key
  case "$secs" in ''|*[!0-9]*|0) secs=120 ;; esac
  case "$n" in ''|*[!0-9]*) n=0 ;; esac
  while [ "$i" -lt "$n" ]; do
    eval "key=\"\${GIT_CONFIG_KEY_$i:-}\""
    [ "$key" = http.lowSpeedTime ] && return 0
    i=$((i + 1))
  done
  export "GIT_CONFIG_KEY_$n=http.lowSpeedLimit" "GIT_CONFIG_VALUE_$n=1000"
  export "GIT_CONFIG_KEY_$((n + 1))=http.lowSpeedTime" "GIT_CONFIG_VALUE_$((n + 1))=$secs"
  export GIT_CONFIG_COUNT=$((n + 2))
}

# git_net — run a git command that touches the network under a HARD wall-clock
# ceiling (#401), so a call wedged in ANY phase (connect, TLS, a blocking
# credential helper — none of which the low-speed check above can see) is ended
# rather than left to hold a slot for the workflow's whole run limit. Use it in
# place of bare `git` for every harness fetch/push/clone/ls-remote; every such
# call is already written to survive a failed network op, so it survives a
# timed-out one too (`timeout` exits 124, or 137 after the KILL).
#
# Knob: GIT_NET_HARD_SECONDS (default 600) — the absolute ceiling, well above any
# healthy single-ref fetch/push yet far below the tens of minutes a wedged call
# cost; non-numeric or 0 falls back to the default. --kill-after=10 sends KILL
# ten seconds after the TERM so a git child that ignores TERM still dies.
#
# Fail-open: with no `timeout` binary on the host the call runs bare and the
# low-speed check stays the only backstop — git_net is then never worse than the
# bare `git` it replaces.
git_net() {
  local hard="${GIT_NET_HARD_SECONDS:-600}"
  case "$hard" in ''|*[!0-9]*|0) hard=600 ;; esac
  if command -v timeout >/dev/null 2>&1; then
    timeout --kill-after=10 "$hard" git "$@"
  else
    git "$@"
  fi
}
